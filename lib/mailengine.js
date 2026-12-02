/*
 * mailengine.js: Minima Mail's engine, a callback port of Pandamonium main/mail.js (at
 * 11f658f91c82e72c3020628ddc931625084d5437) for a MiniDapp. The SAME file runs in the page (browser) and in
 * service.js (Rhino 1.7.14: no async/await, no timers, synchronous MDS.cmd), so it is ES5 and callback style.
 *
 * The node is a dumb transport. Every message is a 0.000000001 MINIMA coin to the shared CHAINMAIL address
 * 0x434841494E4D41494C with the sealed blob in coin state port 99; the inbox is the set of coins there that this
 * identity can open. The identity is derived from the node seed (`vault action:seed`, needs WRITE permission) at
 * every boot, kept in memory only, and never written anywhere; the seed itself is dropped the moment it is used.
 *
 * Who does what: service.js is the only scanner (one writer of the scan cursors), the page sends and reads. Both
 * share the SQL store (lib/mailstore.js), and every `send` from either goes through one cross-context lease.
 */
(function (g) {
  'use strict';
  var MM = g.MM = g.MM || {};
  var AX = g.AX, H = AX.hex, ID = AX.identity, S = AX.sodium;

  var CHAINMAIL = '0x434841494E4D41494C';
  var MSG_AMOUNT = '0.000000001';
  var MXUSD = '0x7D39745FBD29049BE29850B55A18BF550E4D442F930F86266E34193D89042A90';
  var COMMS_CONTEXT = 'minima-comms';          // HKDF infos "minima-comms-box-v1" / "minima-comms-sign-v1"
  // The phone's own cap (apks/mail MainActivity.java:2117). The desktop's 32 000 exists only because its Parlons
  // Node admin RPC refuses a body over 65 536 bytes; an MDS command has no such cap (MDSCompleteHandler).
  var MAX_SEALED_BYTES = 49000;
  // depth is BLOCKS, not coins (main/mail.js 23-39)
  var POLL_DEPTH = 32, WINDOW_DEPTH = 1024, MIN_DEPTH = 4, BACKFILL_CHUNK = 512, GAP_MARGIN = 8;
  var MAIL_MIN_COINAGE = 4;                    // main/mail.js 40-49: the pin never names a coin the node will not spend yet
  // the page's wait for the send lease: retry each second; a NON-signing holder is displaced after 60 s without a
  // heartbeat (lib/mailstore.js IDLE_TTL_MS), so 90 s covers it; a SIGNING holder is waited for at most 60 s, then refused
  var LEASE_WAIT_MS = 1000, LEASE_WAIT_MAX_MS = 90 * 1000, LEASE_SIGNING_WAIT_MS = 60 * 1000, LEASE_BEAT_MS = 15 * 1000;
  var STALE_POSTING_MS = 10 * 60 * 1000;

  // ---- pure helpers (exported for the tests) -----------------------------------------------------------------------
  function threadKey(a, b, subject) { return H.to(S.sha256Bytes(H.utf8([a, b].sort().join('') + (subject || '')))); }
  function canonicalKey(k) { return '0x' + String(k).replace(/^0x/i, '').toLowerCase(); }
  function depthForGap(tip, prevTip) {
    var gap = prevTip ? Math.max(0, tip - prevTip) : 0;
    return Math.min(WINDOW_DEPTH, Math.max(POLL_DEPTH, gap + GAP_MARGIN));
  }
  function nextFloorTarget(floor) { return Math.max(1, floor - BACKFILL_CHUNK); }
  function txt(v, n) { return (typeof v === 'string' ? v : typeof v === 'number' && isFinite(v) ? String(v) : '').slice(0, n); }
  function opt(v, n) { return v == null ? undefined : txt(v, n); }
  /** The stored row of one opened message (main/mail.js localOf): capped primitives only. */
  function localOf(m) {
    var subject = txt(m.subject, 1000), date = parseInt(txt(m.date, 15), 10);
    var o = { hashref: threadKey(m.from, m.to, subject), fromname: txt(m.fromname, 64), frompublickey: m.from,
      topublickey: m.to, subject: subject, message: txt(m.message, 200000), randomid: txt(m.randomid, 128), incoming: true, read: false,
      date: date > 0 ? date : Date.now(), status: 'received', sentblock: 0, type: txt(m.type, 32) || 'text',
      amount: opt(m.amount, 64), tokenid: opt(m.tokenid, 80), tokenname: opt(m.tokenname, 200), txpowid: opt(m.txpowid, 80), image: opt(m.image, 400000), payaddr: txt(m.payaddr, 90) };
    for (var k in o) if (o.hasOwnProperty(k) && o[k] === undefined) delete o[k];
    return o;
  }
  /** main/mail.js learnPayaddr: never an older address over a newer one; a backfill never replaces one of unknown age. */
  function learnPayaddr(cur, knownBlock, coinBlock, historical) {
    if (!cur) return true;
    var k = Number(knownBlock) || 0, c = Number(coinBlock) || 0;
    if (k && c) return c >= k;
    if (k) return false;
    return !historical;
  }
  function toWire(m) {
    var o = { from: m.from, fromname: m.fromname || '', to: m.to, subject: m.subject || '', message: m.message || '',
      randomid: m.randomid, date: m.date, type: m.type || 'text', payaddr: m.payaddr || '' };
    if (m.type === 'payment') { o.amount = m.amount; o.tokenid = m.tokenid; o.tokenname = m.tokenname; o.txpowid = m.txpowid; }
    if (m.type === 'image') o.image = m.image || '';
    return JSON.stringify(o);
  }
  function statePort99(coin) {
    var st = coin && coin.state;
    if (!st) return '';
    if (st.length !== undefined) { for (var i = 0; i < st.length; i++) if (st[i] && parseInt(st[i].port, 10) === 99) return String(st[i].data || st[i].value || ''); return ''; }
    if (typeof st === 'object') return String(st['99'] || '');
    return '';
  }
  function looksLikeMinimaAddress(a) {
    a = String(a || '').trim();
    if (/^Mx[0-9A-Za-z]+$/.test(a)) return a.length >= 40 && a.length <= 80;
    if (a.indexOf('0x') === 0) return /^0x[0-9A-Fa-f]{64}$/.test(a);
    return false;
  }
  function sealedTooBig(blobHex) { return String(blobHex).length / 2 > MAX_SEALED_BYTES; }
  function errorOf(text, code) { var e = new Error(text); if (code) e.code = code; return e; }
  /** One node command, nothing else: no ';' (the node runs each piece), no control character, not empty, not huge. */
  function unsafeCommand(c) { return typeof c !== 'string' || !c.replace(/\s/g, '') || c.length > 100000 || /[;\x00-\x1f\x7f]/.test(c); }

  /**
   * create(opts): one engine per JS context.
   *   opts.cmd(command, cb(reply))   one node command (AX.mds.cmd: refuses ';' and control characters)
   *   opts.store                     a lib/mailstore.js instance
   *   opts.host                      'page' | 'service'
   *   opts.log(code)                 FIXED codes only. In service.js MDS.log goes to MinimaLogger, which broadcasts a
   *                                  MINIMALOG event to every MiniDapp: nothing about a message, a sender, a key, a coin
   *                                  or a count of received mail may ever be passed here.
   *   opts.later(fn, ms)             a timer when the host has one (the page); absent in Rhino
   */
  function create(opts) {
    var cmd = opts.cmd, store = opts.store, log = opts.log || function () {}, later = opts.later || null;
    var identity = null, me = '', mypayaddr = '';
    var seen = {};
    var backfill = { active: false, floor: 0, done: false, steps: 0, manual: false };
    var lastTip = 0, lastScanTip = 0, scanning = false, lastScanMs = 0;
    var listeners = { change: [], incoming: [], lost: [] };
    function emit(what, v) { listeners[what].forEach(function (f) { try { f(v); } catch (e) { log('MM-E-LISTENER'); } }); }

    /** One node command; cb exactly once. An exception thrown by cb itself is reported (fixed code), never swallowed silently;
     *  a pass it interrupted is freed by tick()'s watchdog. */
    function nodeCmd(command, cb) {
      // I10: a command with ';' or a control character is refused HERE, by this code's own check and with a fixed code,
      // before the vendored wrapper is ever called: AtomiX's mdsw.unsafe() would log the WHOLE command under its own
      // name, and in the service that log is broadcast to every MiniDapp
      if (unsafeCommand(command)) { log('MM-E-UNSAFE-COMMAND'); return cb({ status: false, pending: false, error: 'unsafe command' }); }
      var done = false;
      try { cmd(command, function (r) { if (done) return; done = true; cb(r); }); }
      catch (e) {
        if (!done) { done = true; cb({ status: false, error: 'node command failed' }); }
        else log('MM-E-CMDCB');
      }
    }
    function currentBlock(cb) {
      nodeCmd('block', function (r) {
        var b = r && r.status === true && r.response ? (r.response.block != null ? r.response.block : r.response) : 0;
        cb(parseInt(b, 10) || 0);
      });
    }

    // ---- identity (re-derived at every boot; never persisted) -------------------------------------------------------
    function permErr() { return errorOf('Minima Mail needs WRITE permission on this node: open MiniHub, give Minima Mail WRITE trust. Mail carries on by itself within a block.', 'permission'); }
    function lockedErr() { return errorOf('Unlock the node wallet and reopen Mail to create your identity.', 'locked'); }
    var booting = null, bootStart = 0;
    function boot(cb) {
      if (identity) return cb(null, myIdentity());
      if (booting && Date.now() - bootStart < 120000) { booting.push(cb); return; }   // a boot that threw mid-way is started again
      booting = (booting || []).concat([cb]); bootStart = Date.now();
      var finish = function (err) { var cbs = booting; booting = null; cbs.forEach(function (f) { f(err, err ? null : myIdentity()); }); };
      // 1. trust and lock, said plainly before anything waits on a silently-pending vault read (AtomiX boot.js)
      nodeCmd('checkmode', function (r) {
        var resp = r && r.response;
        if (resp && resp.writemode === false) return finish(permErr());
        if (resp && resp.dblocked === true) return finish(lockedErr());
        AX.prng.init(function (err) {
          if (err) return finish(err);
          store.init(function (err2) {
            if (err2) return finish(err2);
            deriveFromSeed(function (err3) {
              if (err3) return finish(err3);
              bindOwner();
              ensureOwnPublication();
              nodeCmd('getaddress', function (ga) {
                var gr = (ga && ga.status === true && ga.response) || {};
                var a = gr.miniaddress || gr.address || '';
                if (looksLikeMinimaAddress(a)) { mypayaddr = a; if (store.metaGet('mypayaddr') !== a) store.metaSet('mypayaddr', a); }
                finish(null);
              });
            });
          });
        });
      });
    }
    /** The seed lives only inside this function's reply; nothing here logs, stores or returns it. */
    function deriveFromSeed(cb) {
      nodeCmd('vault action:seed', function (r) {
        if (r && r.pending === true) return cb(permErr());
        var resp = (r && r.status === true && r.response) || {};
        if (resp.locked !== false || typeof resp.seed !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(resp.seed)) return cb(lockedErr());
        var id;
        try { id = derive(resp.seed); } catch (e) { return cb(errorOf('Could not derive the Mail identity.')); }
        resp = null; r = null;
        // an identity restored from a backup takes precedence (as on the phone), kept encrypted under a seed-bound key
        var restored = openKeystore();
        identity = restored || id; me = identity.publicId();
        if (restored) { wipe(id.boxSk); wipe(id.signSk); }
        cb(null);
      });
    }
    /**
     * HKDF-SHA256(seed, "minima-comms-box-v1" / "-sign-v1") -> X25519 + Ed25519, as vendor/atomix/identity.js fromSeed
     * does, but here, so the byte arrays THIS code holds (the seed bytes and both HKDF outputs) are overwritten after use
     * (audit S11). Best effort only: the seed also exists as a JS string in the node's reply, and the vendored primitives
     * keep their own intermediates; neither can be erased from JavaScript.
     */
    function derive(seedHex) {
      var seed = H.from(seedHex), bs = null, ss = null;
      try {
        wipe(storeKey);
        storeKey = S.hkdfSha256(seed, H.utf8('minima-mail-mds-store-v1'), 32);   // seals a restored identity (keystore)
        bs = S.hkdfSha256(seed, H.utf8(COMMS_CONTEXT + '-box-v1'), 32);
        ss = S.hkdfSha256(seed, H.utf8(COMMS_CONTEXT + '-sign-v1'), 32);
        var box = S.boxSeedKeypair(bs), sign = S.signSeedKeypair(ss);
        return ID.fromKeys(box.publicKey, box.privateKey, sign.publicKey, sign.privateKey);
      } finally {
        wipe(seed); wipe(bs); wipe(ss);
      }
    }
    function wipe(u8) { if (u8 && u8.length) for (var i = 0; i < u8.length; i++) u8[i] = 0; }

    // ---- an identity restored from a backup (phase F) ------------------------------------------------------------
    /*
     * The keystore: a restored identity's four keys, sealed with nacl.secretbox under HKDF(node seed,
     * "minima-mail-mds-store-v1"). It lives in mm_meta, so the MiniDapp's plain-file H2 database never holds a usable
     * private key; a different node seed cannot open it (the seed-derived identity is used instead, and the change is
     * handled as any identity change).
     */
    var storeKey = null;
    function keysConsistent(k) {
      try {
        return k.boxSk.length === 32 && k.signSk.length === 64 && H.to(g.AXNACL.box.keyPair.fromSecretKey(k.boxSk).publicKey) === H.to(k.boxPk)
          && H.to(k.signSk.slice(32, 64)) === H.to(k.signPk);
      } catch (e) { return false; }
    }
    function openKeystore() {
      var ks = store.metaGet('mm-keystore');
      if (!ks || !storeKey) return null;
      try {
        var plain = g.AXNACL.secretbox.open(H.from(ks.b), H.from(ks.n), storeKey);
        if (!plain) { log('MM-W-KEYSTORE'); return null; }
        var o = JSON.parse(H.utf8Decode(plain)); wipe(plain);
        var k = { boxPk: H.from(o.boxPk), boxSk: H.from(o.boxSk), signPk: H.from(o.signPk), signSk: H.from(o.signSk) };
        if (!keysConsistent(k)) { log('MM-W-KEYSTORE'); return null; }
        return ID.fromKeys(k.boxPk, k.boxSk, k.signPk, k.signSk);
      } catch (e) { log('MM-W-KEYSTORE'); return null; }
    }
    /** The backup's root object (identity keys as hex, name, contacts, messages WITH subjects as the phone writes them). */
    function backupRoot() {   // the page calls checkTrust first (lib/shell.js exportBackup)
      if (!identity) throw errorOf('Mail is not ready yet.');
      return {
        identity: { boxPk: H.to(identity.boxPk), boxSk: H.to(identity.boxSk), signPk: H.to(identity.signPk), signSk: H.to(identity.signSk) },
        name: store.metaGet('myname') || '',
        contacts: store.contacts().map(function (c) { return { name: c.username || '', key: c.publicId, payaddr: store.metaGet('pa:' + c.publicId) || '' }; }),
        messages: store.all().filter(function (m) { return m.frompublickey === me || m.topublickey === me; }).map(function (m) {
          return { hashref: m.hashref, fromname: m.fromname || '', from: m.frompublickey, to: m.topublickey, subject: m.subject || '', message: m.message || '',
            randomid: m.randomid, incoming: !!m.incoming, read: !!m.read, date: m.date, status: m.status || '', type: m.type || 'text', amount: m.amount,
            tokenid: m.tokenid, tokenname: m.tokenname, txpowid: m.txpowid, image: m.image, payaddr: m.payaddr || '', sentblock: m.sentblock || 0 };
        })
      };
    }
    /**
     * Install a backup's root (mail.js importBackup): everything is validated BEFORE anything changes; then the keys go
     * into the keystore, this context switches identity, and the previous identity's mail and contacts are cleared (as
     * the desktop does: confidentiality on a shared or repurposed node). cb(err, myIdentity).
     */
    function restoreRoot(root, cb) {
      var kd = (root && root.identity) || {}, hex = /^[0-9a-fA-F]+$/;
      if (!kd.boxPk || !kd.boxSk || !kd.signPk || !kd.signSk || ![kd.boxPk, kd.boxSk, kd.signPk, kd.signSk].every(function (x) { return typeof x === 'string' && hex.test(x); }))
        return cb(errorOf('Backup is missing the identity keys.'));
      var k = { boxPk: H.from(kd.boxPk), boxSk: H.from(kd.boxSk), signPk: H.from(kd.signPk), signSk: H.from(kd.signSk) };
      if (k.boxPk.length !== 32 || k.signPk.length !== 32 || !keysConsistent(k)) return cb(errorOf('Backup identity keys are inconsistent (corrupt file).'));
      if (root && root.validateOnly) return cb(null, true);
      if (!storeKey) return cb(errorOf('Mail is not ready yet.'));
      var rows = [];
      ((root.messages && root.messages.length !== undefined) ? root.messages : []).forEach(function (m) {
        if (!m || !/^[0-9a-f]{64}$/.test(String(m.hashref)) || typeof m.randomid !== 'string' || !m.randomid || m.randomid.length > 128) return;
        var row = { hashref: m.hashref, fromname: txt(m.fromname, 64), frompublickey: txt(m.from, 132), topublickey: txt(m.to, 132), subject: txt(m.subject, 1000),
          message: txt(m.message, 200000), randomid: m.randomid, incoming: !!m.incoming, read: !!m.read, date: parseInt(m.date, 10) || Date.now(),
          status: /^(received|sent|confirmed|failed|posting)$/.test(String(m.status)) ? (m.status === 'posting' ? 'failed' : m.status) : (m.incoming ? 'received' : 'sent'),
          sentblock: Number(m.sentblock) || 0, type: txt(m.type, 32) || 'text', amount: opt(m.amount, 64), tokenid: opt(m.tokenid, 80), tokenname: opt(m.tokenname, 200),
          txpowid: opt(m.txpowid, 80), image: opt(m.image, 400000), payaddr: txt(m.payaddr, 90) };
        for (var f in row) if (row.hasOwnProperty(f) && row[f] === undefined) delete row[f];
        rows.push(row);
      });
      var nonce = g.AXNACL.randomBytes(24);
      var sealed = g.AXNACL.secretbox(H.utf8(JSON.stringify({ boxPk: kd.boxPk, boxSk: kd.boxSk, signPk: kd.signPk, signSk: kd.signSk })), nonce, storeKey);
      store.clearMail(function (err) {
        if (err) return cb(err);
        store.metaSet('mm-keystore', { n: H.to(nonce), b: H.to(sealed) });
        if (identity) { wipe(identity.boxSk); wipe(identity.signSk); }
        identity = ID.fromKeys(k.boxPk, k.boxSk, k.signPk, k.signSk); me = identity.publicId();
        bindOwner();
        ensureOwnPublication();
        if (root.name != null) store.metaSet('myname', String(root.name).slice(0, 64));
        ((root.contacts && root.contacts.length !== undefined) ? root.contacts : []).forEach(function (c) {
          if (!c || !ID.isValidPublicId(String(c.key || ''))) return;
          store.addContact(canonicalKey(c.key), String(c.name || '').slice(0, 64));
          if (c.payaddr && looksLikeMinimaAddress(String(c.payaddr))) { store.metaSet('pa:' + canonicalKey(c.key), String(c.payaddr)); store.metaSet('pas:' + canonicalKey(c.key), 'backup'); }
        });
        var left = rows.length + 1, fail = false;
        var one = function (e) { if (e) fail = true; if (--left === 0) { emit('change'); cb(fail ? errorOf('Some messages of the backup could not be stored.') : null, myIdentity()); } };
        rows.forEach(function (row) { store.addMessage(row, one); });
        one(null);
      });
    }
    /** Back to the identity derived from the node seed (the keystore is removed). Used by tests and a future reset. */
    /** Back to the identity derived from the node seed: the keystore goes, the keys are dropped, and the next boot derives
     *  the seed identity (an identity change: bindOwner). The restored identity's mail and contacts are cleared. cb(err). */
    function forgetRestored(cb) {
      store.clearMail(function (err) {
        if (err) return cb(err);
        store.metaSet('mm-keystore', null, function () { dropKeys('restore'); cb(null); });
      });
    }
    function isRestored() { return !!store.metaGet('mm-keystore'); }
    /**
     * The wallet locked or WRITE trust was revoked (audit S10): drop the keys from memory (overwriting the secret halves
     * this code holds), stop scanning, notifying and publishing. The next boot derives them again once trust returns.
     */
    function dropKeys(why) {
      if (identity) { wipe(identity.boxSk); wipe(identity.signSk); }
      wipe(storeKey); storeKey = null;
      identity = null; me = ''; booting = null; work = []; queuedCoin = {}; pendingLive = null; pendingBack = null;
      log('MM-W-KEYS-DROPPED ' + why);
      emit('lost', why);
    }
    /** Cheap trust check before any work: checkmode. cb(null) to go on, cb(err) when the keys were dropped. */
    function checkTrust(cb, retried) {
      nodeCmd('checkmode', function (r) {
        var resp = r && r.status === true && r.response;
        // fail CLOSED: no answer, or an answer without the two fields, is not trust (nothing signs, decrypts or exports);
        // asked once more first, so one dropped answer does not throw the keys away
        if (!resp || typeof resp.writemode !== 'boolean' || typeof resp.dblocked !== 'boolean') {
          if (!retried) return checkTrust(cb, true);
          dropKeys('unknown'); return cb(errorOf('Could not confirm this node still trusts Minima Mail. Try again in a moment.', 'trust'));
        }
        if (resp.writemode === false) { dropKeys('permission'); return cb(permErr()); }
        if (resp.dblocked === true) { dropKeys('locked'); return cb(lockedErr()); }
        cb(null);
      });
    }
    /**
     * The identity is bound to the stored state (audit W9). mm-owner keeps the publicId (a public key, never a secret); a
     * different one at boot means the node's seed changed under this database (a wallet restore): the old identity's
     * card and relays stop being published, the history cursors restart for the new identity, and the one-time notice
     * is asked again (it is per identity). Other identities' threads stay stored but hidden (mineThread).
     */
    function bindOwner() {
      var owner = store.metaGet('mm-owner');
      if (owner === me) return;
      if (owner) {
        log('MM-W-IDENTITY-CHANGED');
        store.metaSet('mail-address-publications', {});
        ['scanned_tip_block', 'mail_floor_block', 'mm-gaps', 'mm-status', 'mm-autoreply'].forEach(function (k) { store.metaSet(k, null); });
        // what was learned or decided FOR the previous identity: peers' pay addresses, whole-key confirmations, payment
        // claims and checks, held requests, addresses handed to its peers (re-audit)
        ['pa:', 'pad:', 'pas:', 'recipient-ok:', 'payclaim:', 'paychecked:', 'payreq:', 'myaddr:'].forEach(function (p) {
          store.metaKeys(p).forEach(function (k) { store.metaSet(k, null); });
        });
        backfill = { active: false, floor: 0, done: false, steps: 0, manual: false };
      }
      store.metaSet('mm-owner', me);
    }
    function myIdentity() {
      return { publicId: me, words: me && MM.addr.phrase(me), link: me && MM.addr.link(me), published: !!publications()[me] && !noticeOwed(me),
        name: store.metaGet('myname') || '', payaddr: store.metaGet('mypayaddr') || mypayaddr || '',
        theme: store.metaGet('theme') === 'dark' ? 'dark' : 'light' };
    }
    function seal(toPublicId, wire) { return ID.seal(identity, toPublicId, H.utf8(wire)); }
    function randomId() { return H.to(g.AXNACL.randomBytes(32)); }

    // ---- send ------------------------------------------------------------------------------------------------------
    /** Run op(release) holding the cross-context lease. The page waits for it; the service (no timers) gives up at once. */
    /**
     * Run op(lease) holding the cross-context send lease (lib/mailstore.js: fenced, never taken from a signer by time).
     * lease.sign(command, done(reply)) signs only after the fence is read back; lease.release() frees it. The page waits
     * (heartbeating once it holds it); if another holder is SIGNING it gives up after LEASE_SIGNING_WAIT_MS rather than
     * ever signing alongside. The service (no timers) never waits and never displaces anyone.
     */
    var heldRelease = null;   // the page's current lease, released on unload
    var FENCE_FRESH_MS = 60 * 1000;
    var LT = opts.leaseTimes || {};
    var PREFENCE_MS = LT.prefence || 60 * 1000;
    var WAIT_MS = LT.wait || LEASE_WAIT_MS, WAIT_MAX_MS = LT.max || LEASE_WAIT_MAX_MS, SIGNING_WAIT_MS = LT.signing || LEASE_SIGNING_WAIT_MS, BEAT_MS = LT.beat || LEASE_BEAT_MS;
    function withLease(op, cb) {
      var token = (opts.host === 'service' ? 's' : 'p') + H.to(g.AXNACL.randomBytes(16)), t0 = Date.now(), noSteal = !later, tries = 0;
      (function attempt() {
        store.leaseAcquire(token, noSteal, function (res) {
          if (res.won) {
            var freed = false, epoch = res.epoch, outstanding = false, fenced = false, expired = false;
            // the page must reach the fence within PREFENCE_MS of acquiring (audit 2.6.27 b): a throw inside an
            // asynchronous pin callback is swallowed (MM-E-CMDCB) and would otherwise hold the lease for the page's life
            if (later) later(function () {
              if (fenced || freed) return;
              expired = true; log('MM-E-PREFENCE'); release();
              cb(errorOf('Mail took too long preparing this send. Nothing was sent; try again.', 'busy'));
            }, PREFENCE_MS);
            var beat = function () { if (freed) return; store.leaseHeartbeat(token); later(beat, BEAT_MS); };
            if (later) later(beat, BEAT_MS);
            var release = function () { if (freed) return; freed = true; if (heldRelease === abandon) heldRelease = null; store.leaseRelease(token); };
            // the page is going away (pagehide, audit W4b): with a signing command still outstanding the mark must stay,
            // or a reload could check off or pay while the node is still signing; the heartbeat stops, so the lease's
            // tuple stops changing and the observation path (C1) clears it about 5 minutes later
            var abandon = function () {
              if (!outstanding) return release();
              freed = true; if (heldRelease === abandon) heldRelease = null;
            };
            heldRelease = abandon;
            /*
             * A throw inside these callbacks would be swallowed by the store's SQL queue (MM-E-SQLCB) and leave the lease
             * held, its heartbeat running, and the caller never answered (audit I3). Before signing: release and fail.
             * Once a signing command may have gone out: stop the heartbeat, KEEP the mark (the C1 observation clears it)
             * and answer "outcome unknown" (a payment intent stays for the service to resolve; a message shows failed).
             */
            try {
              return op({
                release: release,
                sign: function (command, done) {
                  if (expired) return;   // already answered "nothing was sent": never sign, never answer twice
                  fenced = true;
                  var t = Date.now();
                  store.leaseSigning(token, epoch, function (ok) {
                    // the fence is only as good as its freshness (audit W3): a read-back that took over FENCE_FRESH_MS (a
                    // suspended page, a stalled node) or ran backwards (a clock step) is not proof: never sign on it
                    var took = Date.now() - t;
                    if (!ok || took < 0 || took > FENCE_FRESH_MS) return done({ status: false, pending: false, leaseLost: true });   // displaced: never sign
                    outstanding = true;
                    try { signed(command, function (r) { outstanding = false; done(r); }); }
                    catch (e) {
                      log('MM-E-SIGNTHROW');
                      freed = true; if (heldRelease === abandon) heldRelease = null;
                      done({ status: false, pending: false, unknown: true, error: 'Mail hit an internal error while sending; the outcome is unknown.' });
                    }
                  });
                }
              });
            } catch (e) {
              log('MM-E-LEASEOP');
              if (outstanding) { freed = true; if (heldRelease === abandon) heldRelease = null; return; }
              if (freed) return;   // it had finished (and answered) before the throw
              release();
              return cb(errorOf('Mail hit an internal error before sending. Nothing was sent; try again.', 'MM-E-LEASEOP'));
            }
          }
          // bounded by the attempts made too: a clock stepping backwards must not make the wait endless
          var waited = Math.max(Date.now() - t0, ++tries * WAIT_MS);
          if (!later) return cb(errorOf('Another Mail send is in progress on this node. Try again in a moment.', 'busy'));
          if (res.signing && waited >= SIGNING_WAIT_MS) return cb(errorOf('Another send is still being signed on this node — try again in a few minutes.', 'busy'));
          if (waited >= WAIT_MAX_MS) return cb(errorOf('Another Mail send is in progress on this node. Try again in a moment.', 'busy'));
          later(attempt, WAIT_MS);
        });
      })();
    }
    function releaseLease() { if (heldRelease) heldRelease(); }
    /** For tests: this context still holds the lease and heartbeats it. */
    function leaseLive() { return !!heldRelease; }
    /** One signing command at a time per context (AX.signgate), and its reply. */
    function signed(command, cb) {
      AX.signgate.submit(function (release) {
        nodeCmd(command, function (r) { release(); cb(r); });
      });
    }
    /**
     * Post one sealed blob. cb(err, reply). `pending:true` is a command QUEUED for the owner's approval, never a post
     * (the desktop counts it as sent: mail.js 146): it is reported as an error so the message shows as failed.
     */
    function sendBlob(blobHex, cb) {
      // I2: only a sealed blob this engine made: lower-case hex, whole bytes, within the cap
      if (typeof blobHex !== 'string' || !/^[0-9a-f]+$/.test(blobHex) || blobHex.length % 2 || sealedTooBig(blobHex)) return cb(errorOf('Not a sealed message.', 'MM-E-BLOB'));
      var state = {}; state['99'] = '0x' + blobHex;
      var command = 'send amount:' + MSG_AMOUNT + ' address:' + CHAINMAIL + ' tokenid:0x00 state:' + JSON.stringify(state);
      withLease(function (lease) {
        MM.sendpin.pinMinimaSend(nodeCmd, command, { minCoinage: MAIL_MIN_COINAGE }, function (pinned) {
          lease.sign(pinned, function (r) {
            lease.release();
            if (r && r.leaseLost) return cb(errorOf('Another Mail send took over on this node. Nothing was sent; try again.', 'busy'));
            if (r && r.status === true) return cb(null, r);
            if (r && r.pending === true) {
              var pe = errorOf('The node put this send in its Pending list instead of posting it (Mail needs WRITE permission). Approve or deny it there.', 'pending');
              pe.pendinguid = /^(0x)?[0-9A-Za-z]{1,78}$/.test(String(r.pendinguid || '')) ? String(r.pendinguid) : '';
              return cb(pe);
            }
            cb(errorOf((r && (r.error || r.message)) || 'message send failed'));
          });
        });
      }, cb);
    }
    /** Send a message. base = { message, subject?, type?, image? }. cb(err, localRow). SUBJECT is part of the thread key. */
    function sendMessage(toPublicId, base, cb) {
      if (!identity) return cb(errorOf('Mail is not ready yet.'));
      checkTrust(function (lost) { if (lost) return cb(lost); sendChecked(toPublicId, base, cb); });
    }
    function sendChecked(toPublicId, base, cb) {
      if (!ID.isValidPublicId(String(toPublicId || ''))) return cb(errorOf('Invalid recipient mail id.'));
      ensureAddr(canonicalKey(toPublicId), function (e) { if (e) return cb(e); sendWithAddr(toPublicId, base, cb); });
    }
    function sendWithAddr(toPublicId, base, cb) {
      var to = canonicalKey(toPublicId);
      if (!isConfirmed(to)) return cb(errorOf("Confirm the recipient's Mail key first."));
      var subject = String((base && base.subject) || '').slice(0, 200);
      var rid = randomId(), date = Date.now();
      var wire = { from: me, fromname: store.metaGet('myname') || '', to: to, subject: subject, message: base.message || '',
        randomid: rid, date: date, type: base.type || 'text', payaddr: addrOf(to), image: base.image,
        amount: base.amount, tokenid: base.tokenid, tokenname: base.tokenname, txpowid: base.txpowid };
      var blob;
      try { blob = seal(to, toWire(wire)); } catch (e) { return cb(errorOf('Could not seal the message.')); }
      if (sealedTooBig(blob)) return cb(errorOf('Message too large for one on-chain coin — shrink the image.'));
      currentBlock(function (block) {
        // recorded as POSTING before the coin is broadcast: the Outbox is truthful even if the send dies
        var local = { hashref: threadKey(me, to, subject), fromname: wire.fromname, frompublickey: me, topublickey: to, subject: subject,
          message: wire.message, randomid: rid, incoming: false, read: true, date: date, status: 'posting', sentblock: block,
          type: wire.type, image: base.image, payaddr: wire.payaddr, postingSince: Date.now(), bh: blobHash(blob),
          amount: base.amount, tokenid: base.tokenid, tokenname: base.tokenname, txpowid: base.txpowid };
        ['image', 'amount', 'tokenid', 'tokenname', 'txpowid'].forEach(function (f) { if (local[f] === undefined) delete local[f]; });
        store.addMessage(local, function (saveErr) {
        // nothing is broadcast unless its Outbox row is stored: a send with no local copy could never be retried or shown
        if (saveErr) return cb(errorOf('Mail could not save this message on the node, so it was not sent. Try again.', 'MM-E-SAVE'));
        emit('change');
        sendBlob(blob, function (err) {
          if (err) {
            // queued for approval: failed here, with the Pending uid kept, so an approval later shows it as sent (W7)
            store.setStatus(local.hashref, rid, err.pendinguid ? { status: 'failed', puid: err.pendinguid } : { status: 'failed' });
            local.status = 'failed'; emit('change');
            return cb(err);
          }
          store.setStatus(local.hashref, rid, { status: 'sent', sentblock: block });
          local.status = 'sent'; emit('change');
          cb(null, local);
        });
        });
      });
    }

    /**
     * Re-seal and re-post a message the chain never took (mail.js retrySend). The randomid is REUSED, so the recipient's
     * dedup (hashref|randomid) folds a double delivery into one. Right before posting, the row's status is read again
     * from SQL (not the mirror): Delete or another Retry may have run meanwhile, and a message posted after its row was
     * deleted would be on chain with no local copy. cb(err, true).
     */
    function retrySend(hashref, randomid, cb) {
      if (!identity) return cb(errorOf('Mail is not ready yet.'));
      checkTrust(function (lost) { if (lost) return cb(lost); retryChecked(hashref, randomid, cb); });
    }
    function retryChecked(hashref, randomid, cb) {
      var mm = store.getMessage(hashref, randomid);
      if (mm && !mm.incoming) return ensureAddr(mm.topublickey, function (e) { if (e) return cb(e); retryWithAddr(hashref, randomid, cb); });
      retryWithAddr(hashref, randomid, cb);
    }
    function retryWithAddr(hashref, randomid, cb) {
      var m = store.getMessage(hashref, randomid);
      if (!m) return cb(errorOf('That message is no longer in the Outbox.'));
      if (m.incoming) return cb(errorOf('Only your own messages can be retried.'));
      if (m.type === 'payment' && m.ps && m.ps !== 'paid') return cb(errorOf('This payment\'s outcome is not known: nothing is re-sent. Check your balance and History.'));
      var wire = { from: me, fromname: m.fromname || store.metaGet('myname') || '', to: m.topublickey, subject: m.subject || '', message: m.message || '',
        randomid: m.randomid, date: m.date, type: m.type || 'text', payaddr: addrOf(m.topublickey), amount: m.amount, tokenid: m.tokenid, tokenname: m.tokenname,
        txpowid: m.txpowid, image: m.image };
      var blob;
      try { blob = seal(m.topublickey, toWire(wire)); } catch (e) { return cb(errorOf('Could not seal the message.')); }
      if (sealedTooBig(blob)) return cb(errorOf('Message too large for one on-chain coin — shrink the image.'));   // before anything is signed
      var waiting = function (next) {
        if (!m.puid) return next();
        nodeCmd('checkpending uid:' + m.puid, function (r) {
          if (r && r.status === true && r.response && r.response.pending === true)
            return cb(errorOf("This message is waiting for approval in the node's Pending list. Approve or deny it there first.", 'pending'));
          store.setStatus(hashref, randomid, { puid: '' }, null, function () { next(); });
        });
      };
      waiting(function () {
      currentBlock(function (block) {
        // the claim (audit W5): only the attempt whose token the row now holds may post; a row deleted or claimed by
        // another page meanwhile is refused before anything is signed
        var token = H.to(g.AXNACL.randomBytes(16));
        store.claimRetry(hashref, randomid, token, Date.now(), function (owned) {
          if (!owned) { emit('change'); return cb(errorOf('That message is no longer in the Outbox.')); }
          store.setStatus(hashref, randomid, { sentblock: block, bh: blobHash(blob) });
          emit('change');
          sendBlob(blob, function (err) {
            if (err) { store.setStatus(hashref, randomid, err.pendinguid ? { status: 'failed', puid: err.pendinguid } : { status: 'failed' }, 'posting'); emit('change'); return cb(err); }
            store.setStatus(hashref, randomid, { status: 'sent', sentblock: block }, 'posting');
            emit('change');
            cb(null, true);
          });
        });
      });
      });
    }
    /** Delete one FAILED outgoing message from the Outbox; never a payment row, never one that may be on chain. */
    function discardFailed(hashref, randomid, cb) {
      if (!store.deleteFailed(String(hashref), String(randomid))) return cb(errorOf('Only a message that failed to send can be deleted.'));
      emit('change'); cb(null, true);
    }

    // ---- scan (service.js) -----------------------------------------------------------------------------------------
    /*
     * The receive pipeline, bounded (audit W1 / W2 / S6):
     *   listing  a pass LISTS coins (the live window since the cursor, or one backfill window) and queues each blob it
     *            has not seen, keyed by the SHA-256 of the blob (not the coin id: one transaction with many outputs to the
     *            mail address is one blob, decrypted once); only MINIMA coins, only blobs a sender could have made
     *            (at most MAX_SEALED_BYTES), anything else is dropped before any crypto;
     *   opening  each tick opens at most OPEN_PER_TICK blobs and stops after OPEN_BUDGET_MS, carrying the rest to the next
     *            tick (the 10-second timer keeps it moving on a quiet chain);
     *   cursor   the live cursor / backfill floor move only when every blob their window listed is stored or known not
     *            to be ours (S3), so a carried or failed blob is never skipped.
     * `seen` is a bounded FIFO of blob hashes (evicts the oldest, never resets: a reset let a flood force repeat work).
     */
    var OPEN_PER_TICK = 25, OPEN_BUDGET_MS = 8000, SEEN_MAX = 20000, QUEUE_MAX = 5000;
    var seenOrder = [], work = [], windowFailed = false, pendingLive = null, pendingBack = null;
    function blobHash(blob) { return H.to(S.sha256Bytes(H.from(blob))); }
    function markSeen(h) {
      if (seen[h]) return;
      seen[h] = true; seenOrder.push(h);
      while (seenOrder.length > SEEN_MAX) delete seen[seenOrder.shift()];
    }
    function queryWindow(depth, coinage, cb) {
      nodeCmd('coins address:' + CHAINMAIL + ' tokenid:0x00 order:desc depth:' + depth + (coinage ? ' coinage:' + coinage : ''), function (r) {
        cb(r && r.status === true && r.response && r.response.length !== undefined ? r.response : null);
      });
    }
    /** The live window, halving on refusal; cb({coins, depth}) with the depth ACTUALLY served (mail.js 318-334). */
    function queryCoinsDegrading(depth, cb) {
      var d = Math.max(MIN_DEPTH, Math.floor(depth));
      while (true) {   // a loop, not recursion: the node answers synchronously in the service
        var got = null, answered = false;
        queryWindow(d, 0, function (coins) { got = coins; answered = true; });
        if (!answered) return cb({ coins: null, depth: 0 });   // only a synchronous host scans
        if (got) { if (d < depth) log('MM-W-DEPTH-REFUSED ' + depth + '>' + d); return cb({ coins: got, depth: d }); }
        if (d === MIN_DEPTH) return cb({ coins: null, depth: 0 });
        d = Math.max(MIN_DEPTH, Math.floor(d / 2));
      }
    }
    /** Queue what a window listed. Returns how many blobs were new. */
    /*
     * Listing is CHEAP (audit W2 regression): a coin already handled is skipped by its coin id before anything is decoded
     * or hashed (coinDone, a bounded FIFO); the blob is hashed later, inside the per-tick budget, at most once per coin.
     */
    var coinDone = {}, coinOrder = [], queuedCoin = {}, COINS_MAX = 40000, HASH_PER_TICK = 200;
    function markCoin(id) {
      if (coinDone[id]) return;
      coinDone[id] = true; coinOrder.push(id);
      while (coinOrder.length > COINS_MAX) delete coinDone[coinOrder.shift()];
    }
    function enqueue(coins, historical) {
      var n = 0;
      for (var i = 0; i < coins.length && work.length < QUEUE_MAX; i++) {
        var coin = coins[i], id = coin && String(coin.coinid || '');
        if (!coin || !/^0x[0-9a-fA-F]{1,128}$/.test(id) || coinDone[id] || queuedCoin[id]) continue;
        if (String(coin.tokenid).toLowerCase() !== '0x00' || String(coin.address).toUpperCase() !== CHAINMAIL.toUpperCase()) { markCoin(id); continue; }
        var blob = statePort99(coin);
        if (!/^0x[0-9a-fA-F]+$/.test(blob) || blob.length - 2 > 2 * MAX_SEALED_BYTES || blob.length % 2) { markCoin(id); continue; }   // not a sealed blob anyone could send
        queuedCoin[id] = true; n++;
        work.push({ coinid: id, blob: blob, created: Number(coin.created) || 0, historical: historical });
      }
      if (work.length >= QUEUE_MAX) windowFailed = true;   // more than one queue's worth: list this window again later
      return n;
    }
    /** Open up to the budget; cb({ fresh, lastFresh, paLearned }). */
    function openSome(cb) {
      var out = { fresh: 0, paLearned: false, lastFresh: null }, t0 = Date.now(), opened = 0, waiting = 1;
      var settle = function () { if (--waiting === 0) cb(out); };
      var paSeen = {}, hashed = 0, own = {}, inflight = {};
      store.all().forEach(function (x) { if (!x.incoming && x.bh && x.status !== 'confirmed') own[x.bh] = true; });
      while (work.length && opened < OPEN_PER_TICK && hashed < HASH_PER_TICK && Date.now() - t0 < OPEN_BUDGET_MS) {
        var w = work.shift();
        delete queuedCoin[w.coinid];
        w.hash = blobHash(w.blob); hashed++;                                     // inside the budget, once per coin
        if (own[w.hash]) { confirmOwn(w.hash, w.created); markSeen(w.hash); markCoin(w.coinid); continue; }   // our own coin: on chain
        if (seen[w.hash] || inflight[w.hash]) { markCoin(w.coinid); continue; }   // another coin carrying a blob already done / being stored
        opened++;
        var m = null;
        try { m = openMail(w, paSeen, out); } catch (e) { log('MM-E-COIN'); }
        if (!m) { markSeen(w.hash); markCoin(w.coinid); continue; }   // positively not mail for us (or a control coin)
        waiting++;
        inflight[w.hash] = true;
        (function (w, local) {
          store.addMessage(local, function (err, isNew) {
            delete inflight[w.hash];
            if (err) { windowFailed = true; }                         // stays unseen: the window is listed and queued again
            else { markSeen(w.hash); markCoin(w.coinid); if (isNew && !w.historical) { out.fresh++; out.lastFresh = local; } }
            settle();
          });
        })(w, m);
      }
      settle();
    }
    /** One blob: the stored row it becomes, or null. Learns the sender's pay address (mail.js 377-386). */
    function openMail(w, paSeen, out) {
      var o = openRaw(w.blob);
      if (!o || !o.valid) return null;
      var m = JSON.parse(H.utf8Decode(o.plaintext));
      if (!m || typeof m !== 'object' || typeof m.from !== 'string' || typeof m.to !== 'string') return null;
      if (o.fromPublicId !== m.from) return null;                    // signed-from must equal the claimed sender, as written
      if (!/^[0-9a-fA-F]{64}$/.test(String(m.randomid))) return null;   // I8: every client writes 32 random bytes as hex
      if (m.to !== me) return null;                                  // addressed to me
      learnFrom(m, out);
      if (m.type === 'payaddr-req' && !w.historical && !knownPeer(m.from)) return requestRow(m);   // a stranger asks: the owner decides (P5)
      if (m.type === 'payaddr-req' || m.type === 'payaddr-reply') { maybeAutoReply(m, w.historical); return null; }   // control coins are not mail
      var local = localOf(m), now = Date.now();
      // a date from the future is the sender's choice, not a fact: shown as arrival time (the claim is kept beside it)
      if (local.date > now + 10 * 60 * 1000) { local.claimeddate = local.date; local.date = now; }
      return local;
    }
    /**
     * Open a sealed blob EXACTLY as the desktop's mailcrypto.open does (I4): the sender id is compared as the sender wrote
     * it. The vendored AX.identity.open returns it lower-cased, which would accept a claimed `from` whose case differs
     * from the signed one, a message the desktop and the phone reject. { valid, fromPublicId (raw), plaintext } or null.
     */
    function openRaw(blobHex) {
      var cipher = H.from(blobHex);
      if (cipher.length <= 48) return null;                                   // crypto_box_SEALBYTES
      var pt = S.sealOpen(cipher, identity.boxPk, identity.boxSk);
      if (!pt) return null;
      var p = JSON.parse(H.utf8Decode(pt)), from = typeof p.f === 'string' ? p.f : '';
      if (!ID.isValidPublicId(from)) return { valid: false, fromPublicId: from, plaintext: new Uint8Array(0) };
      var body = H.from(String(p.b || '')), sig = H.from(String(p.s || ''));
      if (sig.length !== 64) return { valid: false, fromPublicId: from, plaintext: body };
      var fb = H.from(from);
      return { valid: !!S.signVerify(sig, H.concat(fb, body), fb.slice(32, 64)), fromPublicId: from, plaintext: body };
    }
    /**
     * Learn a peer's pay address from its SIGNED message (audit P3). Anyone can copy a peer's old sealed blob into a new
     * coin, so neither the coin's block nor our in-memory `seen` set may decide: a message already stored never updates
     * it, and an address is replaced only by a message with a strictly NEWER signed date (the date is inside the
     * signature; a future one counts as now). The date is kept beside the address (pad:), and its source (pas:).
     */
    function learnFrom(m, out) {
      var payaddr = txt(m.payaddr, 90);
      if (!payaddr || !looksLikeMinimaAddress(payaddr)) return;
      if (m.type !== 'payaddr-req' && m.type !== 'payaddr-reply' && store.getMessage(threadKey(m.from, m.to, txt(m.subject, 1000)), txt(m.randomid, 128))) return;
      var date = Math.min(parseInt(txt(m.date, 15), 10) || 0, Date.now() + 10 * 60 * 1000), known = Number(store.metaGet('pad:' + m.from)) || 0;
      if (date <= known) return;
      if (store.metaGet('pa:' + m.from) !== payaddr) out.paLearned = true;
      store.metaSet('pa:' + m.from, payaddr); store.metaSet('pad:' + m.from, date); store.metaSet('pas:' + m.from, 'mail');
    }
    /** Where a peer's pay address came from: 'mail' (its signed message), 'link', 'backup', 'typed', or ''. */
    function payaddrSource(peer) { return store.metaGet('pas:' + canonicalKey(peer)) || (store.metaGet('pa:' + canonicalKey(peer)) ? 'unknown' : ''); }
    /** When every listed blob is done: move the live cursor / the backfill floor (only then: audit S3). */
    function commitWindows() {
      if (work.length || windowFailed) return;
      if (pendingLive) {
        var L = pendingLive; pendingLive = null;
        store.metaSet('scanned_tip_block', L.block);
        var floor = Number(store.metaGet('mail_floor_block') || 0);
        if (!floor) store.metaSet('mail_floor_block', L.covered);
        else if (L.prevTip && L.prevTip < L.covered && !backfill.done) {
          // a hole between what was covered and this window (the app was shut): the contiguous floor restarts at this
          // window, the hole is remembered, and the backfill walks down through it
          var gaps = store.metaGet('mm-gaps') || [];
          gaps.unshift({ resume: floor, top: L.prevTip });
          store.metaSet('mm-gaps', gaps.slice(0, 8));
          store.metaSet('mail_floor_block', L.covered);
          backfill.active = true;
        }
      }
      if (pendingBack) {
        var B = pendingBack; pendingBack = null;
        var gaps2 = store.metaGet('mm-gaps') || [], newFloor = B.reached;
        if (gaps2.length && newFloor <= gaps2[0].top + 1) {                 // the hole is closed: join the older coverage
          newFloor = gaps2[0].resume; gaps2.shift(); store.metaSet('mm-gaps', gaps2);
          if (!gaps2.length && !backfill.manual) backfill.active = false;   // a gap sweep ends when its holes are closed
        }
        store.metaSet('mail_floor_block', newFloor);
        backfill.floor = newFloor; backfill.steps++;
      }
    }
    /**
     * Pay addresses learned from mail (pa: / pab:) are bounded (audit W3): kept for contacts and for everyone the owner
     * has written to; of the rest only the PA_MAX most recently learned stay. A flood of senders cannot grow them for ever.
     */
    var PA_MAX = 200;
    function trimPayaddrs() {
      var keep = {}, rest = [];
      store.contacts().forEach(function (c) { keep[c.publicId] = true; });
      store.all().forEach(function (m) { if (!m.incoming) keep[m.topublickey] = true; });
      store.metaKeys('pa:').forEach(function (k) { var id = k.substring(3); if (!keep[id]) rest.push({ id: id, b: Number(store.metaGet('pad:' + id)) || 0 }); });
      if (rest.length <= PA_MAX) return;
      rest.sort(function (a, b) { return b.b - a.b; });
      rest.slice(PA_MAX).forEach(function (x) { ['pa:', 'pad:', 'pas:'].forEach(function (p) { store.metaSet(p + x.id, null); }); });
    }
    function saveStatus() {
      store.metaSet('mm-status', { tip: lastTip, lastScanMs: lastScanMs, backfill: backfillStatus() });
    }
    /** List the live window: every block since the last committed cursor. */
    function listLive(block, cb) {
      var prevTip = Number(store.metaGet('scanned_tip_block') || 0);
      queryCoinsDegrading(depthForGap(block, prevTip), function (q) {
        if (!q.coins) return cb(false);
        windowFailed = false;
        enqueue(q.coins, false);
        var covered = block - q.depth;
        pendingLive = { block: block, covered: pendingLive ? Math.min(pendingLive.covered, covered) : covered, prevTip: prevTip };
        cb(true);
      });
    }
    /** List ONE backfill window, only the blocks still needed: [max(floor - chunk, hole top + 1), floor - 1]. */
    function listBack(tip, cb) {
      var floor = Number(store.metaGet('mail_floor_block') || 0);
      if (!floor) { floor = Math.max(1, tip - POLL_DEPTH); store.metaSet('mail_floor_block', floor); }
      var gaps = store.metaGet('mm-gaps') || [];
      if (floor <= 1) { backfill.active = false; backfill.done = true; return cb(); }
      var target = nextFloorTarget(floor);
      if (gaps.length) target = Math.max(target, gaps[0].top + 1);
      queryWindow(tip - target, tip - floor + 1, function (coins) {
        if (!coins) {                                    // the node serves no further back: the honest end
          backfill.active = false; backfill.done = true; backfill.manual = false;
          log('MM-I-SWEEP-END'); return cb();
        }
        windowFailed = false;
        enqueue(coins, true);
        pendingBack = { reached: target };
        cb();
      });
    }
    var scanStart = 0, PASS_WATCHDOG_MS = 5 * 60 * 1000;
    /**
     * One heartbeat (service.js: NEWBLOCK and the 10-second timer). A new tip lists the live window; with nothing queued
     * a running backfill lists its next window; then up to the budget of queued blobs is opened, and finished windows
     * are committed. cb(fresh).
     */
    function tick(cb) {
      cb = cb || function () {};
      var now = Date.now();
      store.watchdog(now);
      observeLease();   // a signer seen unchanged for 5 minutes no longer blocks beacons, receipts or check-offs (C1)
      if (scanning && now - scanStart > PASS_WATCHDOG_MS) { log('MM-W-PASSWATCHDOG'); scanning = false; renewing = false; }
      if (!identity || scanning) return cb(0);
      scanning = true; scanStart = now;
      var finish = function (fresh) { scanning = false; cb(fresh); };
      checkTrust(function (lost) {
      if (lost) return finish(0);
      store.refresh(function () {   // what the page changed (new outgoing rows to confirm, recipient approvals)
        currentBlock(function (tip) {
          if (!tip) return finish(0);
          lastTip = tip;
          var listed = function () {
            openSome(function (out) {
              commitWindows();
              trimPayaddrs();
              expireStalePosting();
              lastScanMs = Date.now();
              saveStatus();
              emit('change');   // the freshness line moved (and maybe the inbox and a learned pay address)
              if (out.fresh && out.lastFresh) emit('incoming', { count: out.fresh, message: out.lastFresh, name: nameOf(out.lastFresh) });
              sendReplies(function () { reconcilePayments(function () { renewBeacons(function () { finish(out.fresh); }); }); });
            });
          };
          if (tip !== lastScanTip || (windowFailed && !work.length)) { lastScanTip = tip; return listLive(tip, function () { listed(); }); }
          if (backfill.active && !work.length && !pendingBack && !pendingLive) return listBack(tip, listed);
          listed();
        });
      });
      });
    }
    /** The page's "Check now": the same heartbeat, now. */
    function scan(cb) { tick(cb); }
    /**
     * The node's answer to a command it had queued for approval (MDS_PENDING { uid, accept, status, result }), as seen by
     * service.js. A message whose send was approved is "sent" (the chain then confirms it); a denied one stays failed
     * with its Retry free; a beacon job is freed either way (approved: the next find sees it; denied: posted again).
     */
    function onPending(d, cb) {
      cb = cb || function () {};
      var uid = String((d && d.uid) || '');
      if (!uid) return cb();
      store.refresh(function () {
        var ok = !!(d.accept && d.status);
        var pays = store.all().filter(function (m) { return m.puid === uid && m.type === 'payment' && m.ps === 'queued'; });
        if (pays.length) return onPaymentDecided(pays[0], d, function () { emit('change'); cb(); });
        store.all().forEach(function (m) {
          if (m.puid === uid) store.setStatus(m.hashref, m.randomid, ok ? { status: 'sent', puid: '' } : { puid: '' }, ok ? 'failed' : null);
        });
        var jobs = publications(), k;
        for (k in jobs) if (jobs.hasOwnProperty(k) && jobs[k].puid === uid) { var j = jobs[k]; j.pending = false; j.puid = ''; if (!ok) j.next = 0; updatePublication(k, j); }
        emit('change');
        cb();
      });
    }
    /** What service.js does for the page's requests: always on a FRESH view of what the page just wrote (audit S9). */
    function renewNow(cb) { store.refresh(function () { renewBeacons(cb); }); }
    function backfillNow(cb) { store.refresh(function () { cb(startBackfill()); }); }
    /** "Fetch older mail": walk down as far as the node serves. */
    function startBackfill() {
      backfill.active = true; backfill.done = false; backfill.manual = true;
      backfill.floor = Number(store.metaGet('mail_floor_block') || 0);
      saveStatus(); emit('change');
      return backfillStatus();
    }
    function backfillStatus() {
      var gaps = store.metaGet('mm-gaps') || [];
      return { active: backfill.active, done: backfill.done, steps: backfill.steps, floor: Number(store.metaGet('mail_floor_block') || 0),
        target: gaps.length ? gaps[0].top : 0, queued: work.length };
    }
    /** What the freshness line needs. In the page it is what service.js last recorded. */
    function status() {
      var s = store.metaGet('mm-status') || {};
      return { tip: s.tip || 0, scannedTip: Number(store.metaGet('scanned_tip_block') || 0), lastScanMs: s.lastScanMs || 0,
        scanning: opts.host === 'service' ? scanning : false, backfill: s.backfill || backfillStatus() };
    }

    // ---- payments in Minima and MxUSD (mail.js 212-291, payverify.js) ------------------------------------------------
    /*
     * Mail pays in MINIMA and MxUSD only (the phone's PaymentCurrency). The money moves with one `send`, signed through
     * the same fenced lease; the receipt is an ordinary sealed message of type "payment" carrying the txpowid. Rules:
     *   - money is never sent twice by this code: a failure after the node may have accepted it is reported as such and
     *     never retried; Retry on a payment row re-sends only the RECEIPT (the money is not in it);
     *   - `pending:true` is a command QUEUED for approval (F8): no receipt goes out until the node reports it approved
     *     (MDS_PENDING, handled by service.js), with the txpowid it then has; a denial sends nothing;
     *   - an amount is passed as the person typed it, truncated (never rounded) to the token's decimals.
     */
    var PAY_NAMES = { '0x00': 'Minima' }; PAY_NAMES[MXUSD.toLowerCase()] = 'MxUSD';
    var payDecimals = { '0x00': 44 };
    function payOptionsFrom(balances) {
      var minima = { tokenid: '0x00', name: 'Minima', balance: '0' }, mxusd = { tokenid: MXUSD, name: 'MxUSD', balance: '0' };
      (balances && balances.length !== undefined ? balances : []).forEach(function (row) {
        var id = String((row && row.tokenid) || '').toLowerCase();
        var cur = id === '0x00' ? minima : id === MXUSD.toLowerCase() ? mxusd : null;
        if (!cur) return;
        // `balance tokendetails:true` puts the token's decimal places under details (balance.java 327-335)
        if (cur === mxusd && row.details && Number(row.details.decimals) >= 0) payDecimals[id] = Number(row.details.decimals);
        var bal = String(row.sendable != null ? row.sendable : row.confirmed != null ? row.confirmed : '0');
        if (/^[0-9]+(\.[0-9]+)?$/.test(bal) && /[1-9]/.test(bal)) cur.balance = bal;
      });
      return [minima, mxusd];
    }
    function payOptions(cb) {
      nodeCmd('balance tokendetails:true', function (r) { cb(null, r && r.status === true && r.response && r.response.length !== undefined ? payOptionsFrom(r.response) : []); });
    }
    /** "12.3456789" truncated to `decimals` places, never rounded; '' when nothing of value is left. */
    function truncAmount(amount, decimals) {
      var m = /^([0-9]*)\.?([0-9]*)$/.exec(String(amount));
      if (!m) return '';
      var i = (m[1] || '0').replace(/^0+(?=\d)/, ''), f = (m[2] || '').substring(0, Math.max(0, decimals)).replace(/0+$/, '');
      var out = f ? i + '.' + f : i;
      return /[1-9]/.test(out) ? out : '';
    }
    /** pay(to, payaddr, amount, tokenid, tokenname, memo, subject, cb(err, result)). */
    function pay(toPublicId, payaddr, amount, tokenid, tokenname, memo, subject, cb) {
      if (!identity) return cb(errorOf('Mail is not ready yet.'));
      checkTrust(function (lost) {
        if (lost) return cb(lost);
        ageIntents(function () { payChecked(toPublicId, payaddr, amount, tokenid, memo, subject, cb); });
      });
    }
    /**
     * An intent with no answer for STALE_POSTING_MS becomes "unknown" (third audit B2): the service does it every tick,
     * and the page does it too (Send funds, check-off), so a node without a running service never leaves a payment
     * that blocks its peer and cannot be checked off. The move is conditional on the row still being "intent" in SQL,
     * so page and service can never disagree, nor undo a "paid" the other wrote. cb().
     */
    function ageIntents(cb) {
      var cut = Date.now() - STALE_POSTING_MS;
      var old = store.all().filter(function (m) { return m.type === 'payment' && !m.incoming && m.ps === 'intent' && (m.postingSince || m.date || 0) < cut; });
      var i = 0;
      (function next() {
        if (i >= old.length) { if (old.length) emit('change'); return cb(); }
        var m = old[i++];
        store.setStatus(m.hashref, m.randomid, { ps: 'unknown' }, { ps: 'intent' }, function () { next(); });
      })();
    }
    /*
     * A payment is recorded BEFORE any money moves (audit P1): an INTENT row (type "payment", outgoing, the recipient's
     * pay address in `paidto`, the amount exactly as it will be sent, the token, a receipt id chosen now) is stored under
     * the same write-first rule as messages, and only then is the `send` signed. Its pay state (`ps`):
     *   intent   the send is being signed, or its answer never came: shown as "outcome unknown" (lib/strings.js view)
     *   queued   the node put it in its Pending list (uid kept): resolved by MDS_PENDING or later by checkpending + chain
     *   paid     the node answered with a txpowid: the receipt (this same row, same randomid) is sent; Retry re-sends
     *            only the receipt
     *   unknown  no answer for 10 minutes and nothing found on chain: never auto-retried, never deletable; the owner
     *            dismisses it in the Send-funds flow by saying what they found ("checked-paid" / "checked-notpaid")
     * service.js resolves intent / unknown / queued to PAID when the node's own history shows a transaction paying that
     * address that amount of that token after the intent was written; it never resolves anything to "not paid" by
     * itself (only the node's own denial in the Pending list, or the owner, can say that).
     */
    var PAY_UI_WAIT_MS = 120 * 1000, MATCH_WINDOW_MS = 60 * 60 * 1000;
    function payChecked(toPublicId, payaddr, amount, tokenid, memo, subject, cb) {
      if (!ID.isValidPublicId(String(toPublicId || ''))) return cb(errorOf('Invalid recipient mail id.'));
      var to = canonicalKey(toPublicId);
      if (!isConfirmed(to)) return cb(errorOf("Confirm the recipient's Mail key first."));
      // a payment to them still being sent, queued or of unknown outcome blocks another, whoever calls (third audit INFO)
      if (openPayments(to).length) return cb(errorOf('A payment to them has no known outcome yet. Check it before paying again.', 'open-payment'));
      var payName = PAY_NAMES[String(tokenid).toLowerCase()];
      if (!payName) return cb(errorOf('Mail sends Minima and MxUSD only.'));
      tokenid = payName === 'MxUSD' ? MXUSD : '0x00';
      subject = String(subject || '').slice(0, 200);
      payaddr = String(payaddr || '').trim();
      if (!looksLikeMinimaAddress(payaddr)) return cb(errorOf('Invalid pay address.'));   // rejects a Mail key too, and any injection
      if (!/^[0-9]*\.?[0-9]+$/.test(String(amount))) return cb(errorOf('Invalid amount.'));
      var dec = payDecimals[tokenid.toLowerCase()];
      if (dec == null) return cb(errorOf('Could not read how many decimal places ' + payName + ' has. Try again in a moment.'));
      var frac = (String(amount).split('.')[1] || '').replace(/0+$/, '');
      // what the review showed is what is sent: more places than the token has is refused, never cut or rounded
      if (frac.length > dec) return cb(errorOf(payName + ' has ' + dec + ' decimal places: enter at most ' + dec + '.'));
      var amt = truncAmount(amount, dec);
      if (!amt) return cb(errorOf('Invalid amount.'));
      var answered = false, finish = function (err, v) { if (answered) return; answered = true; cb(err, v); };
      nodeCmd('checkaddress address:' + payaddr, function (chk) {
        if (!chk || chk.status !== true) return finish(errorOf("Couldn't validate the recipient address — not sending."));
        var row = { hashref: threadKey(me, to, subject), fromname: store.metaGet('myname') || '', frompublickey: me, topublickey: to, subject: subject,
          message: String(memo || '').slice(0, 2000), randomid: randomId(), incoming: false, read: true, date: Date.now(), status: 'posting', sentblock: 0,
          type: 'payment', amount: amt, tokenid: tokenid, tokenname: payName, paidto: payaddr, payaddr: addrOf(to), ps: 'intent', postingSince: Date.now() };
        store.addMessage(row, function (saveErr) {
          if (saveErr) return finish(errorOf('Mail could not record this payment on the node, so nothing was sent. Try again.', 'MM-E-SAVE'));
          emit('change');
          // the page cannot wait for ever on a signing command: after PAY_UI_WAIT_MS it says the outcome is unknown
          // (the command stays outstanding and the lease stays held; the intent row shows the truth when it comes)
          if (later) later(function () { finish(errorOf('Payment may have been submitted — the node has not answered. Check your balance and History before paying again.', 'unknown')); }, PAY_UI_WAIT_MS);
          var command = 'send amount:' + amt + ' address:' + payaddr + ' tokenid:' + tokenid;
          withLease(function (lease) {
            var go = function (cmdText) {
              lease.sign(cmdText, function (r) {
                lease.release();
                var drop = function (e) { store.deleteIntent(row.hashref, row.randomid, function () { emit('change'); finish(e); }); };
                if (r && r.leaseLost) return drop(errorOf('Another Mail send took over on this node. Nothing was sent; try again.', 'busy'));
                if (r && r.unknown) return finish(errorOf('Payment may have been submitted — the node has not answered. Check your balance and History before paying again.', 'unknown'));   // the intent stays
                if (r && r.pending === true) {
                  var uid = /^(0x)?[0-9A-Za-z]{1,78}$/.test(String(r.pendinguid || '')) ? String(r.pendinguid) : '';
                  // from intent, else from unknown; never over paid (audit W2: a late answer must not undo what the
                  // service already found on chain)
                  // ... and from an owner's check-off too (audit R2): the payment IS waiting in the Pending list, so the row
                  // goes back to queued with its uid and blocks a new payment again. Only `paid` is protected.
                  var queued = { ps: 'queued', puid: uid }, from = ['intent', 'unknown', 'checked-notpaid', 'checked-paid'];
                  (function tryFrom(i) {
                    if (i >= from.length) return emit('change');
                    store.setStatus(row.hashref, row.randomid, queued, { ps: from[i] }, function (e1, ok) { if (ok) emit('change'); else tryFrom(i + 1); });
                  })(0);
                  return finish(errorOf("The payment is waiting for approval in the node's Pending list. Approve it there; the receipt is sent once it is approved. Do not pay again.", 'pending'));
                }
                if (!r || r.status !== true) return drop(errorOf((r && (r.error || r.message)) || 'payment failed'));   // the node refused: nothing moved
                if (!store.metaGet('pa:' + to)) { store.metaSet('pa:' + to, payaddr); store.metaSet('pas:' + to, 'typed'); }
                var txpowid = String((r.response && r.response.txpowid) || '');
                markPaid(row, txpowid, function (receiptErr) {
                  finish(null, { status: 'sent', type: 'payment', amount: amt, tokenid: tokenid, tokenname: payName, txpowid: txpowid, receiptFailed: !!receiptErr });
                });
              });
            };
            if (tokenid !== '0x00') return go(command);
            MM.sendpin.pinMinimaSend(nodeCmd, command, { minCoinage: MAIL_MIN_COINAGE }, go);
          }, function (e) { store.deleteIntent(row.hashref, row.randomid, function () { emit('change'); finish(e); }); });   // never signed
        });
      });
    }
    /** The money moved (txpowid known): record it, then send the receipt (this row, same randomid). cb(receiptErr). */
    function markPaid(row, txpowid, cb) {
      // a reply without a usable id never blanks one already recorded (audit W2)
      var patch = { ps: 'paid', puid: '' };
      if (/^0x[0-9a-fA-F]{2,128}$/.test(txpowid)) patch.txpowid = txpowid;
      store.setStatus(row.hashref, row.randomid, patch, null, function () {
        emit('change');
        sendReceiptFor(store.getMessage(row.hashref, row.randomid) || row, cb);
      });
    }
    /** Seal and post the receipt for a PAID row (no money in it). cb(err). */
    function sendReceiptFor(m, cb) {
      if (!identity || m.ps !== 'paid') return cb(errorOf('Not a paid payment.'));
      // the page's late answer and the service's history match can both get here: one conditional UPDATE decides which
      // of them posts the receipt (third audit INFO); a crash after the claim leaves the row posting -> failed -> Retry
      ensureAddr(m.topublickey, function (e) {   // before the claim: a failure here leaves the receipt owed, not claimed
        if (e) return cb(e);
        store.claimReceipt(m.hashref, m.randomid, 'rc' + randomId().substring(0, 30), function (mine) {
          if (!mine) return cb(null);
          sendReceiptWithAddr(m, cb);
        });
      });
    }
    function sendReceiptWithAddr(m, cb) {
      var wire = { from: me, fromname: m.fromname || store.metaGet('myname') || '', to: m.topublickey, subject: m.subject || '', message: m.message || '',
        randomid: m.randomid, date: m.date, type: 'payment', payaddr: addrOf(m.topublickey), amount: m.amount, tokenid: m.tokenid, tokenname: m.tokenname, txpowid: m.txpowid || '' };
      var blob;
      try { blob = seal(m.topublickey, toWire(wire)); } catch (e) { return cb(errorOf('Could not seal the receipt.')); }
      store.setStatus(m.hashref, m.randomid, { status: 'posting', postingSince: Date.now(), bh: blobHash(blob) });
      sendBlob(blob, function (err) {
        store.setStatus(m.hashref, m.randomid, err ? { status: 'failed' } : { status: 'sent' }, 'posting');
        emit('change');
        cb(err || null);
      });
    }
    function openPayments(peer) {
      return store.all().filter(function (m) {
        return m.type === 'payment' && !m.incoming && (m.ps === 'intent' || m.ps === 'unknown' || m.ps === 'queued') && (!peer || m.topublickey === canonicalKey(peer));
      });
    }
    /*
     * The owner's check (audit A3): only on a payment whose outcome is UNKNOWN, never on one still being sent (intent) or
     * waiting in the Pending list (queued), and never while the send lease shows a signing command outstanding. Neither
     * answer deletes anything: the row stays, with the address, amount and token, as "checked: paid" / "checked: not
     * paid", and it stays matchable, so a later answer or history match still makes it paid and sends the one receipt.
     */
    /*
     * Watch the send lease for a dead signer (third audit C1, lib/mailstore.js leaseObserve): service.js every tick
     * (10 s / each block), the page every MDS_TIMER_60SECONDS. Observations further apart than OBSERVE_GAP_MS start
     * again, so a stopped clock, a sleep or a clock step never adds up to "five minutes unchanged".
     */
    var OBSERVE_GAP_MS = 2 * 60 * 1000;
    /*
     * The observer's own five minutes must be real (audit 2.6.27 a): a wall clock stepping forward in steps under the
     * 2-minute gap would otherwise add up to "five minutes" in seconds. The page measures with performance.now()
     * (monotonic); service.js (Rhino has no performance clock) also needs OBSERVE_MIN_TICKS observations, about four of
     * its ten-second ticks a minute, so the five minutes cannot pass in fewer than ~4 minutes of real ticking.
     */
    var OBSERVE_MIN_TICKS = 25;
    function monotonic() { return g.performance && typeof g.performance.now === 'function' ? g.performance.now() : undefined; }
    function observeLease(cb) {
      var page = !!later, now = page ? monotonic() : undefined;
      store.leaseObserve(OBSERVE_GAP_MS, function (l) { if (cb) cb(l); }, now, nodeAnswers, page && now !== undefined ? 0 : OBSERVE_MIN_TICKS);
    }
    /**
     * Is the node answering at all? (audit R1) The node has no command timeout and its database locks are plain locks,
     * so a `send` can wait without bound; a mark that stopped changing proves nothing while a read is held up too. One
     * read, the pin step's own coin search (lib/sendpin.js coinSearch); on the page the shell's 60 s no-reply watchdog
     * bounds it; in service.js commands are synchronous. cb(true) only on a real answer.
     */
    function nodeAnswers(cb) { MM.sendpin.coinSearch(nodeCmd, MAIL_MIN_COINAGE, function (r) { cb(!!(r && r.status === true)); }); }
    var HELD_TEXT = 'A send is still being signed on this node. Close or reload any Mail window that is sending; once no send is running, this clears by itself after about 5 minutes while Mail or its service is running.';
    function decidePayment(hashref, randomid, paid, cb) {
      ageIntents(function () { decideAged(hashref, randomid, paid, cb); });
    }
    function decideAged(hashref, randomid, paid, cb) {
      var m = store.getMessage(hashref, randomid);
      if (!m || m.type !== 'payment' || m.incoming || m.ps !== 'unknown') return cb(errorOf('Only a payment whose outcome is unknown can be checked off.', 'not-unknown'));
      nodeAnswers(function (answering) {
        // a node that does not answer may still be holding the first send: nothing can be checked off now (R1)
        if (!answering) return cb(errorOf('The node is not answering, so a payment cannot be checked off now. Try again when the node responds.', 'node-unresponsive'));
        decideAnswered(hashref, randomid, paid, m, cb);
      });
    }
    function decideAnswered(hashref, randomid, paid, m, cb) {
      store.leaseRead(function (l) {   // re-read AFTER the node answered
        // held until the mark is actually gone: a live signer, or a dead one not yet observed long enough (C1)
        // a lease that cannot be read proves nothing: refused (audit I2)
        if (!l) return cb(errorOf('Mail could not read whether a send is still being signed on this node. Try again in a moment.', 'lease-unread'));
        if (l.signing > 0) return cb(errorOf(HELD_TEXT + ' Then check this payment.', 'signing'));
        // only from "unknown" IN SQL (audit W1): another context may just have recorded it paid; that stands
        store.setStatus(hashref, randomid, { ps: paid ? 'checked-paid' : 'checked-notpaid' }, { ps: 'unknown' }, function (err, applied) {
          emit('change');
          if (err || !applied) return cb(errorOf('Only a payment whose outcome is unknown can be checked off.', 'not-unknown'));
          store.metaSet('paychecked:' + randomid, { paid: !!paid, at: Date.now(), to: m.paidto, amount: m.amount, tokenid: m.tokenid });
          cb(null, true);
        });
      });
    }
    /**
     * service.js, every tick while any payment is unresolved or a paid one still owes its receipt: look for the
     * transaction in the node's own history; send owed receipts. Never resolves to "not paid".
     */
    function reconcilePayments(cb) {
      var open = store.all().filter(function (m) { return m.type === 'payment' && !m.incoming && /^(intent|unknown|queued|checked-paid|checked-notpaid)$/.test(m.ps || ''); }), owed = store.all().filter(function (m) { return m.type === 'payment' && !m.incoming && m.ps === 'paid' && m.status === 'posting' && !m.bh; });
      if (!open.length && !owed.length) return cb();
      var sendOwed = function () {
        var i = 0;
        (function next() { if (i >= owed.length) return cb(); sendReceiptFor(owed[i++], function () { next(); }); })();
      };
      if (!open.length) return sendOwed();
      nodeCmd('history action:list relevant:true max:200', function (r) {
        var txs = (r && r.status === true && r.response && r.response.txpows) || [], used = {};
        store.all().forEach(function (m) { if (m.type === 'payment' && !m.incoming && m.txpowid) used[String(m.txpowid).toLowerCase()] = true; });
        var queuedLeft = [];
        /*
         * A history match must tie the transaction to THIS intent (audit A4): an output paying exactly the intent's
         * address, amount and token; written between 2 minutes before the intent and MATCH_WINDOW_MS after its last
         * attempt; not already used by another payment; at least one INPUT belonging to this wallet (we paid it); on
         * chain (at least one confirmation). Two open intents with the same address, amount and token, or more than one
         * candidate for one intent: nothing is decided, the owner checks. At most 3 matches are checked per tick
         * (each check is a few node commands, answered synchronously in the service).
         */
        var sameKey = {};
        open.forEach(function (m) { var k = (m.paidto + '|' + m.amount + '|' + m.tokenid).toLowerCase(); sameKey[k] = (sameKey[k] || 0) + 1; });
        var todo = [];
        open.forEach(function (m) {
          var k = (m.paidto + '|' + m.amount + '|' + m.tokenid).toLowerCase(), cands = [];
          if (sameKey[k] === 1) {
            var from = (m.date || 0) - 120000, to = (m.postingSince || m.date || 0) + MATCH_WINDOW_MS;
            for (var i = 0; i < txs.length; i++) {
              var t = txs[i], id = String((t && t.txpowid) || '').toLowerCase(), when = Number(t && t.header && t.header.timemilli) || 0;
              if (!id || (used[id] && id !== String(m.txpowid || '').toLowerCase()) || !when || when < from || when > to) continue;   // its own id is not "used" (W2)
              var outs = (t.body && t.body.txn && t.body.txn.outputs) || [];
              for (var j = 0; j < outs.length; j++) {
                var o = outs[j];
                if (!o || String(o.address) !== m.paidto || String(o.tokenid).toUpperCase() !== String(m.tokenid).toUpperCase()) continue;
                var a = units(m.tokenid === '0x00' ? o.amount : o.tokenamount);
                if (a !== null && a === units(m.amount)) { cands.push(t); break; }
              }
            }
          }
          if (cands.length === 1 && todo.length < 3) todo.push({ m: m, t: cands[0] });
          else {
            if (m.ps === 'queued') queuedLeft.push(m);
            else if (m.ps === 'intent' && Date.now() - (m.postingSince || m.date || 0) > STALE_POSTING_MS) store.setStatus(m.hashref, m.randomid, { ps: 'unknown' }, { ps: 'intent' });
          }
        });
        var x = 0;
        var afterMatches = function () {        // a queued one the node no longer holds (decided while we could not hear it) and not found on chain: unknown
        var k = 0;
        (function next() {
          if (k >= queuedLeft.length) { emit('change'); return sendOwed(); }
          var q = queuedLeft[k++];
          if (!q.puid) { store.setStatus(q.hashref, q.randomid, { ps: 'unknown' }, { ps: 'queued' }); return next(); }
          nodeCmd('checkpending uid:' + q.puid, function (c) {
            if (!(c && c.status === true && c.response && c.response.pending === true)) store.setStatus(q.hashref, q.randomid, { ps: 'unknown', puid: '' }, { ps: 'queued' });
            next();
          });
        })();
        };
        (function check() {
          if (x >= todo.length) return afterMatches();
          var item = todo[x++], m = item.m, t = item.t, id = String(t.txpowid);
          var ins = ((t.body && t.body.txn && t.body.txn.inputs) || []).filter(function (c) { return c && /^0x[0-9A-Fa-f]{64}$/.test(String(c.address)); }).slice(0, 8);
          var ours = false, n = 0;
          (function input() {
            if (ours || n >= ins.length) {
              if (!ours) { if (m.ps === 'queued') queuedLeft.push(m); return check(); }   // not our transaction: never ours to claim
              return nodeCmd('txpow onchain:' + id, function (on) {
                if (on && on.status === true && on.response && on.response.found === true && Number(on.response.confirmations) >= 1) {
                  used[id.toLowerCase()] = true;
                  owed.push(m); store.setStatus(m.hashref, m.randomid, { ps: 'paid', txpowid: id, puid: '' }); m.ps = 'paid'; m.txpowid = id;
                } else if (m.ps === 'queued') queuedLeft.push(m);
                check();
              });
            }
            nodeCmd('checkaddress address:' + ins[n++].address, function (c) { if (c && c.status === true && c.response && c.response.relevant === true) ours = true; input(); });
          })();
        })();
      });
    }
    /** MDS_PENDING for a queued payment: approved -> paid (+ receipt); denied -> the node says nothing moved: removed. */
    function onPaymentDecided(m, d, cb) {
      if (!(d.accept && d.status)) { store.metaSet('paychecked:' + m.randomid, { paid: false, at: Date.now(), by: 'pending-list' }); return store.deleteIntent(m.hashref, m.randomid, function () { cb(); }, true); }
      var txpowid = String((d.result && d.result.response && d.result.response.txpowid) || '');
      if (!identity) { store.setStatus(m.hashref, m.randomid, { ps: 'paid', txpowid: txpowid, puid: '' }); return cb(); }   // receipt once keys are back
      markPaid(m, txpowid, function () { cb(); });
    }

    /*
     * The receiving address given to each peer (audit A1): always one of the wallet's DEFAULT addresses, the ones a
     * seed-phrase restore recreates (Wallet.initDefaultKeys: 64 on a normal node, 32 under -blockaskeyuses, 8 on a test
     * network). They are listed with `scripts` (default:true, simple:true). A key made any other way sits at a later
     * index that a seed-only restore does not regenerate, so money sent to it would be invisible after a recovery: Mail
     * never asks the node for a new address. Each peer is assigned, once and for good (myaddr:<peer>), the default
     * address used by the FEWEST peers so far (ties in address order): with no more peers than default addresses every
     * peer has its own; beyond that, addresses are shared and verification says so (payCheck). If the node lists no
     * default address, the one `getaddress` gave is used for everyone, and no payment can be tied to a sender.
     */
    var defaultAddrs = null;
    function loadDefaults(cb) {
      if (defaultAddrs) return cb(defaultAddrs);
      nodeCmd('scripts', function (r) {
        var list = (r && r.status === true && r.response && r.response.length !== undefined) ? r.response : [];
        var a = [];
        for (var i = 0; i < list.length; i++) {
          var x = list[i];
          if (x && x.default === true && x.simple === true && /^0x[0-9A-Fa-f]{64}$/.test(String(x.address))) a.push(String(x.address));
        }
        a.sort();
        if (a.length) defaultAddrs = a;
        cb(a);
      });
    }
    var HEX64 = /^0x[0-9A-Fa-f]{64}$/;
    /** What goes on the wire as "pay me here": the stored assignment, only if it is an address (audit I1). */
    function addrOf(peer) { var a = store.metaGet('myaddr:' + peer); return HEX64.test(String(a || '')) ? a : mypayaddr; }
    function addrErr() {
      log('MM-E-ADDR');
      return errorOf('Mail could not record the receiving address for this correspondent. Nothing was sent; try again.', 'MM-E-ADDR');
    }
    /** cb(err): err when the peer's assignment could not be stored or read back as an address (never another address). */
    function ensureAddr(peer, cb) {
      if (!peer) return cb(null);
      var have = store.metaGet('myaddr:' + peer);
      if (have !== undefined) return cb(HEX64.test(String(have)) ? null : addrErr());
      loadDefaults(function (list) {
        if (!list.length) return cb(null);   // the node lists no default address: the getaddress one for everyone (README)
        var use = {};
        list.forEach(function (a) { use[a.toLowerCase()] = 0; });
        store.metaKeys('myaddr:').forEach(function (k) { var a = String(store.metaGet(k)).toLowerCase(); if (use.hasOwnProperty(a)) use[a]++; });
        var pick = list.slice().sort(function (x, y) { return (use[x.toLowerCase()] - use[y.toLowerCase()]) || (x < y ? -1 : x > y ? 1 : 0); })[0];
        // written only if no context assigned one first; the stored one is what is used (never two addresses per peer)
        store.metaInsertOnce('myaddr:' + peer, pick, function (got) { cb(HEX64.test(String(got || '')) ? null : addrErr()); });
      });
    }
    /** The peers an address of ours was given to. */
    function peersOf(addr) {
      var a = String(addr).toLowerCase(), out = [];
      store.metaKeys('myaddr:').forEach(function (k) { if (String(store.metaGet(k)).toLowerCase() === a) out.push(k.substring(7)); });
      return out;
    }

    // ---- the pay-address handshake (mail.js 278-291, 387-401) --------------------------------------------------------
    /** A sealed control message (payaddr-req / payaddr-reply): no local row, my pay address inside. cb(err, sent). */
    function sendControl(toPublicId, type, cb) {
      if (!identity || !ID.isValidPublicId(String(toPublicId || ''))) return cb(null, false);
      var wireTo = canonicalKey(toPublicId);
      ensureAddr(wireTo, function (e) { if (e) return cb(e, false); sendControlWithAddr(wireTo, type, cb); });
    }
    function sendControlWithAddr(wireTo, type, cb) {
      var wire = { from: me, fromname: store.metaGet('myname') || '', to: wireTo, subject: '', message: '', randomid: randomId(),
        date: Date.now(), type: type, payaddr: addrOf(wireTo) };
      var blob;
      try { blob = seal(wire.to, toWire(wire)); } catch (e) { return cb(null, false); }
      sendBlob(blob, function (err) { cb(err || null, !err); });
    }
    function requestPayaddr(peer, cb) { checkTrust(function (lost) { if (lost) return cb(lost); sendControl(peer, 'payaddr-req', function () { cb(null, true); }); }); }
    function resolvePayaddr(peer) { return store.metaGet('pa:' + canonicalKey(peer)) || store.metaGet('pa:' + peer) || ''; }
    /*
     * Auto-answer a LIVE pay-address request with my address, bounded: an attacker can post unlimited requests from fresh
     * keys and every reply is a real coin and a signing operation. At most AUTO_REPLY_MAX_PER_HOUR replies in all, one
     * per peer per AUTO_REPLY_PEER_COOLDOWN_MS, each request id once; never while walking history. Replies are sent after
     * the tick's decrypt work, and only if the lease is free (the service never waits).
     */
    var AUTO_REPLY_MAX_PER_HOUR = 24, AUTO_REPLY_PEER_COOLDOWN_MS = 10 * 60 * 1000;
    var repliedReq = {}, repliedCount = 0, replyQueue = [];
    /** A peer the owner already trusts with an address: a saved contact, or someone the owner has written to. */
    function knownPeer(peer) {
      if (store.getContact(peer)) return true;
      var all = store.all();
      for (var i = 0; i < all.length; i++) if (!all[i].incoming && all[i].topublickey === peer) return true;
      return false;
    }
    /**
     * Auto-answer a LIVE pay-address request (audit P5): only from a KNOWN peer (above), at most one per peer per
     * 10 minutes and AUTO_REPLY_MAX_PER_HOUR in all. The counters are kept in the database (mm-autoreply), so a restart
     * does not reset them. A stranger's request is not answered: it is shown as a message (requestRow), and the owner
     * shares the address by adding the sender to the contacts (then answered once: answerHeldRequest).
     */
    function maybeAutoReply(m, historical) {
      if (m.type !== 'payaddr-req' || historical) return;
      var rid = txt(m.randomid, 128);
      if (repliedReq[rid]) return;
      if (repliedCount > 2000) { repliedReq = {}; repliedCount = 0; }
      repliedReq[rid] = true; repliedCount++;
      if (!knownPeer(m.from)) return;
      var now = Date.now(), st = store.metaGet('mm-autoreply') || { t: [], p: {} };
      st.t = (st.t || []).filter(function (t) { return now - t < 3600000; });
      st.p = st.p || {};
      for (var k in st.p) if (st.p.hasOwnProperty(k) && now - st.p[k] > AUTO_REPLY_PEER_COOLDOWN_MS) delete st.p[k];
      if (st.t.length >= AUTO_REPLY_MAX_PER_HOUR || now - (st.p[m.from] || 0) <= AUTO_REPLY_PEER_COOLDOWN_MS) return;
      st.t.push(now); st.p[m.from] = now;
      store.metaSet('mm-autoreply', st);
      replyQueue.push(m.from);
    }
    var PAYREQ_MAX = 200;
    function requestRow(m) {
      store.metaSet('payreq:' + m.from, { at: Date.now() });
      var held = store.metaKeys('payreq:');
      if (held.length > PAYREQ_MAX) {   // strangers' held requests are bounded, oldest dropped first
        var at = function (k) { return (store.metaGet(k) || {}).at || 0; };
        held.sort(function (a, b) { return at(a) - at(b); }).slice(0, held.length - PAYREQ_MAX).forEach(function (k) { store.metaSet(k, null); });
      }
      var row = localOf({ from: m.from, to: m.to, fromname: m.fromname, subject: '', randomid: m.randomid, date: m.date, type: 'text',
        message: 'They asked for your Minima receiving address. Mail did not share it. To share it, add them to your contacts: Mail then answers their request once.' });
      return row;
    }
    /** After the owner adds a contact: answer that peer's held request, once. cb(). */
    function answerHeldRequest(peer, cb) {
      if (!store.metaGet('payreq:' + peer)) return cb();
      store.metaSet('payreq:' + peer, null);
      sendControl(peer, 'payaddr-reply', function () { cb(); });
    }
    function sendReplies(cb) {
      var list = replyQueue; replyQueue = [];
      var i = 0;
      (function next() {
        if (i >= list.length) return cb();
        sendControl(list[i++], 'payaddr-reply', function () { next(); });
      })();
    }

    /*
     * Has a payment that a message CLAIMS really reached this wallet? (payverify.js) "received" only when the outputs of
     * that token id paying this wallet add up to EXACTLY the claimed amount; anything else, or any failed read, is
     * "unverified". A txid counts for the FIRST message that claims it (kept in meta), at most 12 looks per payment.
     */
    var PV = { tries: {}, status: {} }, PV_MAX_TRIES = 12, PV_MAX_OUTPUTS = 64, PV_MAX_ADDRESSES = 16;
    function units(s) {
      var m = /^([0-9]{1,40})(?:\.([0-9]{1,44}))?$/.exec(String(s == null ? '' : s).trim());
      if (!m) return null;
      var f = m[2] || ''; while (f.length < 44) f += '0';
      return BigInt(m[1] + f);
    }
    /*
     * Has the payment a message CLAIMS really reached this wallet FROM ITS SENDER? (audit P2) "received" only when all of:
     *   - the transaction is on chain at least PAY_MIN_DEPTH blocks deep;
     *   - none of its inputs is this wallet's (our own spend and its change are never someone's payment);
     *   - the outputs of that token paying addresses this wallet handed to THAT sender (addrpeer:, see ensureAddr) add up
     *     to exactly the claimed amount;
     *   - this message is the first to claim that transaction (payclaim:, bounded).
     * Anything else, or any failed read, is "unverified" (shown as "Payment claimed — not verified").
     */
    var PAY_MIN_DEPTH = 3, PAYCLAIM_MAX = 500;
    function payCheck(txid, tokenid, amount, msgid, cb) {
      txid = String(txid || ''); tokenid = String(tokenid || '');
      var want = units(amount), key = (txid + '|' + tokenid + '|' + amount + '|' + msgid).toLowerCase();
      if (!/^0x[0-9A-Fa-f]{2,130}$/.test(txid) || !/^0x[0-9A-Fa-f]{2,130}$/.test(tokenid) || want === null || want === BigInt(0) || !msgid) return cb(null, 'unverified');
      var row = null;
      store.all().forEach(function (m) { if (m.randomid === msgid && m.incoming && m.type === 'payment') row = m; });
      if (!row) return cb(null, 'unverified');
      // a verdict once reached is the row's own and never changes; its transaction is consumed for good (audit A2)
      if (row.ps === 'verified') return cb(null, 'received');
      var sender = row.frompublickey, ok = store.metaGet('payok:' + txid.toLowerCase());
      if (ok && ok.m !== msgid) return cb(null, 'unverified');          // this transaction already verified another receipt
      var claimKey = 'payclaim:' + txid.toLowerCase(), owner = store.metaGet(claimKey);
      if (owner && owner.m !== msgid) return cb(null, 'unverified');   // claimed by an earlier message
      if (!owner && /^[0-9A-Za-z]{1,128}$/.test(String(msgid))) { store.metaSet(claimKey, { m: String(msgid), s: sender, at: Date.now() }); trimClaims(); }
      var verdict = function (st) {
        if (st === 'received') {
          store.metaSet('payok:' + txid.toLowerCase(), { m: String(msgid), s: sender, at: Date.now() });   // never evicted
          store.setStatus(row.hashref, row.randomid, { ps: 'verified' });
        }
        cb(null, st);
      };
      if ((PV.tries[key] || 0) >= PV_MAX_TRIES) return cb(null, 'unverified');
      PV.tries[key] = (PV.tries[key] || 0) + 1;
      nodeCmd('txpow onchain:' + txid, function (on) {
        if (!on || on.status !== true || !on.response || on.response.found !== true || !(Number(on.response.confirmations) >= PAY_MIN_DEPTH)) return cb(null, 'unverified');
        nodeCmd('txpow txpowid:' + txid, function (tx) {
          var txn = tx && tx.status === true && tx.response && tx.response.body && tx.response.body.txn;
          var outs = txn && txn.outputs, ins = (txn && txn.inputs) || [];
          if (!outs || outs.length === undefined) return cb(null, 'unverified');
          var checks = [], i;
          for (i = 0; i < ins.length && i < PV_MAX_OUTPUTS; i++) if (ins[i] && /^0x[0-9A-Fa-f]{64}$/.test(String(ins[i].address))) checks.push({ addr: String(ins[i].address), input: true });
          var candidates = [];
          for (i = 0; i < outs.length && i < PV_MAX_OUTPUTS; i++) {
            var o = outs[i];
            if (!o || String(o.tokenid).toUpperCase() !== tokenid.toUpperCase()) continue;
            var amt = units(tokenid === '0x00' ? o.amount : o.tokenamount), addr = String(o.address || '');
            if (amt === null || !/^0x[0-9A-Fa-f]{64}$/.test(addr)) continue;
            if (peersOf(addr).indexOf(sender) < 0) continue;   // not an address given to THIS sender
            candidates.push({ addr: addr, amt: amt });
          }
          if (!candidates.length) { PV.status[key] = 'unverified'; return cb(null, 'unverified'); }
          // an address shared with other peers: a claim on the same transaction by ANY of them makes it undecidable
          var rivals = {};
          candidates.forEach(function (c) { peersOf(c.addr).forEach(function (pp) { if (pp !== sender) rivals[pp] = true; }); });
          var contested = store.all().some(function (x) { return x.incoming && x.type === 'payment' && rivals[x.frompublickey] && String(x.txpowid || '').toLowerCase() === txid.toLowerCase(); });
          if (contested) return cb(null, 'unverified');
          candidates.forEach(function (c) { checks.push({ addr: c.addr, input: false, amt: c.amt }); });
          if (checks.length > PV_MAX_ADDRESSES) return cb(null, 'unverified');
          var sum = BigInt(0), j = 0, own = false;
          (function next() {
            if (j >= checks.length) return verdict(!own && sum === want ? 'received' : 'unverified');
            var c = checks[j++];
            nodeCmd('checkaddress address:' + c.addr, function (r) {
              var mine = !!(r && r.status === true && r.response && r.response.relevant === true);
              if (c.input && mine) own = true;              // our own transaction
              if (!c.input && mine) sum += c.amt;
              next();
            });
          })();
        });
      });
    }
    /** Only UNVERIFIED claims are bounded (verified ones live in payok:, never evicted): PAYCLAIM_PER_SENDER per sender,
     *  so one sender's junk claims can only push out that sender's own; PAYCLAIM_MAX in all. Oldest first. */
    var PAYCLAIM_PER_SENDER = 50;
    function trimClaims() {
      var keys = store.metaKeys('payclaim:'), bySender = {};
      keys.forEach(function (k) { var v = store.metaGet(k) || {}; (bySender[v.s || ''] = bySender[v.s || ''] || []).push(k); });
      var drop = [], at = function (k) { return (store.metaGet(k) || {}).at || 0; };
      Object.keys(bySender).forEach(function (s) {
        var ks = bySender[s].sort(function (a, b) { return at(a) - at(b); });
        if (ks.length > PAYCLAIM_PER_SENDER) drop = drop.concat(ks.slice(0, ks.length - PAYCLAIM_PER_SENDER));
      });
      var rest = keys.filter(function (k) { return drop.indexOf(k) < 0; }).sort(function (a, b) { return at(a) - at(b); });
      if (rest.length > PAYCLAIM_MAX) drop = drop.concat(rest.slice(0, rest.length - PAYCLAIM_MAX));
      drop.forEach(function (k) { store.metaSet(k, null); });
    }

    // ---- read model ------------------------------------------------------------------------------------------------
    function nameOf(m) {
      var c = store.getContact(m.frompublickey);
      return (c && c.username) || m.fromname || MM.addr.display(m.frompublickey);
    }
    /**
     * What the panel is given for a payment whose outcome is not known (audit P1): the row as "Posting" (no Retry, no
     * Delete) with the facts in its text: the WHOLE address, the amount and the token, and what to do.
     */
    function view(m) {
      if (!m || m.type !== 'payment' || m.incoming || !/^(intent|unknown|queued|checked-paid|checked-notpaid)$/.test(m.ps || '')) return m;
      var v = {}, k;
      for (k in m) if (m.hasOwnProperty(k)) v[k] = m[k];
      var facts = ' To ' + (m.paidto || '') + ': ' + m.amount + ' ' + (m.tokenname || '') + '.';
      if (m.ps === 'queued') v.message = 'Waiting for approval in the node\'s Pending list — do not pay again.' + facts;
      else if (m.ps === 'checked-paid') v.message = 'You checked and marked this payment as paid.' + facts;
      else if (m.ps === 'checked-notpaid') v.message = 'You checked and marked this payment as NOT paid. If the node later shows it was sent, Mail records it as paid.' + facts;
      else v.message = 'Payment outcome unknown — check your balance and History before paying again.' + facts;
      var l = store.leaseSnapshot();
      if ((m.ps === 'intent' || m.ps === 'unknown') && l && l.signing > 0) v.message += ' ' + HELD_TEXT;
      if (m.message) v.message += ' Note: ' + m.message;
      v.status = m.ps === 'checked-paid' ? 'sent' : m.ps === 'checked-notpaid' ? 'failed' : 'posting';
      return v;
    }
    function mineThread(t) { return !!(me && t.last && (t.last.frompublickey === me || t.last.topublickey === me)); }
    function otherOf(m) { if (!m || !identity) return ''; return m.incoming ? m.frompublickey : m.topublickey; }
    function threadSummary(t) {
      var other = otherOf(t.last);
      return { hashref: t.hashref, unread: t.unread, count: t.count, last: view(t.last), other: other, words: MM.addr.display(other), subject: t.last.subject || '' };
    }
    function threads() { return store.threads().filter(mineThread).map(threadSummary); }
    function archivedThreads() { return store.archivedThreads().filter(mineThread).map(threadSummary); }
    function thread(hashref) {
      var rows = store.thread(hashref);
      if (!rows.length || !rows.every(function (m) { return mineThread({ last: m }); })) return [];
      if (store.markThreadRead(hashref)) emit('change');
      return rows.map(view);
    }
    function threadWith(peer, subject) {
      if (!identity) return [];
      var h = threadKey(me, canonicalKey(peer), subject || '');
      if (store.markThreadRead(h)) emit('change');
      return store.thread(h).map(view);
    }
    function readMessage(hashref, randomid) {
      var m = store.getMessage(hashref, randomid);
      if (!m || !mineThread({ last: m })) return null;
      if (m.incoming && !m.read) { store.setStatus(hashref, randomid, { read: true }); emit('change'); }
      var peer = otherOf(m);
      return { message: m, peer: peer, words: MM.addr.display(peer) };
    }
    function outgoing(match) {
      if (!me) return [];
      return store.all().map(view).filter(function (m) { return m && !m.incoming && m.frompublickey === me && match(m.status || 'sent'); })
        .sort(function (a, b) { return (b.date || 0) - (a.date || 0); });
    }
    /**
     * A message left "posting" by a page that closed mid-send (a phone WebView is killed often) would sit in the Outbox
     * with no Retry for ever. service.js marks it failed once its CURRENT attempt is STALE_POSTING_MS old (postingSince,
     * set at every attempt, so a Retry in flight is never flipped: audit W6) and its coin has not been seen on chain
     * (a coin that is seen confirms it instead). The English says "not seen on chain", not "never sent" (lib/strings.js).
     * Never a payment (its money may have moved).
     */
    function expireStalePosting() {
      var cut = Date.now() - STALE_POSTING_MS, n = 0;
      outbox().forEach(function (m) {
        // a message, or a payment RECEIPT whose money is known to have moved (ps "paid"; Retry then re-sends the receipt
        // only): never an intent, whose outcome is the money's (reconcilePayments)
        if (m.status === 'posting' && (m.type !== 'payment' || m.ps === 'paid') && (m.postingSince || m.date || 0) < cut) { store.setStatus(m.hashref, m.randomid, { status: 'failed' }, 'posting'); n++; }
      });
      return n;
    }
    /**
     * "Confirmed" means this message's OWN coin was seen on chain (audit S7): service.js recognises it among the coins it
     * lists at the mail address by the SHA-256 of the blob it posted, and records the block it is in. Until then a
     * submitted message stays "sent" (shown as waiting to be seen on chain); reaching some block height proves nothing.
     */
    function confirmOwn(h, created) {
      var rows = store.all();
      for (var i = 0; i < rows.length; i++) {
        var m = rows[i];
        if (!m.incoming && m.bh === h && m.status !== 'confirmed') { store.setStatus(m.hashref, m.randomid, { status: 'confirmed', sentblock: created }); return true; }
      }
      return false;
    }
    function outbox() { return outgoing(function (st) { return st === 'posting' || st === 'failed'; }); }
    function sent() { return outgoing(function (st) { return st === 'sent' || st === 'confirmed'; }); }
    function contacts() { var jobs = publications(); return store.contacts().map(function (c) { return { publicId: c.publicId, username: c.username, words: MM.addr.display(c.publicId), published: !!jobs[c.publicId] }; }); }
    /** Add a contact from a share string ("key|payaddr"), a contact link, a whole key or known six words (mail.js addContact). */
    function addContact(share, name, cb) {
      var parts = String(share || '').split('|');
      resolveDetail(share, function (err, d) {
        if (err) return cb(err);
        if (!ID.isValidPublicId(d.key)) return cb(errorOf("That doesn't look like a valid mail id."));
        // audit W4 (stricter than the desktop): a key found only from six words on chain, or known only from mail it sent,
        // becomes a trusted contact only after its WHOLE key is confirmed, exactly as before a first send
        if (d.confirm) { var e = errorOf('Confirm the whole Mail key before saving this contact.', 'confirm'); e.detail = d; return cb(e); }
        if (parts[1] && looksLikeMinimaAddress(parts[1].trim())) { store.metaSet('pa:' + d.key, parts[1].trim()); store.metaSet('pas:' + d.key, 'link'); }
        store.addContact(d.key, name || '');
        emit('change');
        answerHeldRequest(d.key, function () { cb(null, { publicId: d.key }); });
      });
    }
    function renameContact(peer, name, cb) {
      if (!ID.isValidPublicId(String(peer || ''))) return cb(errorOf('Invalid mail id.'));
      store.renameContact(canonicalKey(peer), String(name || '').trim());
      emit('change'); cb(null, { publicId: canonicalKey(peer) });
    }
    function removeContact(peer, cb) {
      if (peer !== me && publications()[peer]) updatePublication(peer, null);
      store.removeContact(peer);
      emit('change'); cb(null, true);
    }
    function deleteThread(hashref, cb) { store.deleteThread(hashref); emit('change'); cb(null, true); }
    function setArchived(hashref, on, cb) { store.setArchived(hashref, !!on); emit('change'); cb(null, true); }
    function setName(name, cb) { store.metaSet('myname', String(name || '').slice(0, 64)); emit('change'); cb(null, myIdentity()); }
    /** Mail's own Paper / Dark (the phone's Design.java; meta "theme", Paper unless set). */
    function setTheme(theme, cb) { store.metaSet('theme', theme === 'dark' ? 'dark' : 'light'); cb(null, myIdentity()); }
    function shareString() { var pa = store.metaGet('mypayaddr') || mypayaddr; return pa ? me + '|' + pa : me; }

    /**
     * Who an entry in the To field is (mail.js resolveDetail): a contact link or a whole key resolves at once; six words
     * resolve against keys this install already knows. cb(err, { key, via, confirm }).
     */
    function resolveDetail(input, cb) {
      var text = String(input || '').trim();
      var linked = MM.addr.direct(text);
      if (linked) return cb(null, { key: linked, via: 'link', confirm: false });
      var raw = text.split('|')[0].trim();
      if (/^(?:0x)?[0-9a-fA-F]{128}$/.test(raw)) return cb(null, { key: canonicalKey(raw), via: 'key', confirm: false });
      var words = MM.addr.normalize(text);
      if (!words) return cb(errorOf('Enter six address words, a contact link or a Mail key.'));
      var how = {}, rank = { contact: 3, sent: 2, received: 1 };
      var note = function (k, via) {
        if (typeof k !== 'string' || !/^(?:0x)?[a-fA-F0-9]{128}$/.test(k)) return;
        k = canonicalKey(k);
        if ((rank[how[k]] || 0) < rank[via]) how[k] = via;
      };
      note(me, 'contact');
      store.contacts().forEach(function (c) { note(c.publicId, 'contact'); });
      store.all().forEach(function (m) {
        if (m.incoming) { note(m.frompublickey, 'received'); note(m.topublickey, 'contact'); }
        else { note(m.topublickey, 'sent'); note(m.frompublickey, 'contact'); }
      });
      var matches = [];
      for (var k in how) if (how.hasOwnProperty(k) && MM.addr.phrase(k) === words) matches.push(k);
      if (matches.length > 1) return cb(errorOf('Multiple contacts match. Ask for a contact link.'));
      var finish = function (out) {
        out.confirm = (out.via === 'beacon' || out.via === 'received') && !store.metaGet(okKey(out.key));
        if (out.confirm) unconfirmed[out.key] = true;
        cb(null, out);
      };
      if (matches.length) return finish({ key: matches[0], via: how[matches[0]] });
      var info = {};
      MM.addr.find(nodeCmd, words, 1500, info, function (err, found) {
        if (err) return cb(err);
        if (!found) return cb(errorOf('No published address found on this node. Ask the recipient to publish their address or share their contact link.'));
        currentBlock(function (tip) { finish({ key: found.key, via: 'beacon', block: found.block || 0, first: info.first || 0, tip: tip }); });
      });
    }

    /*
     * Six words are 66 bits: someone can search for a key with the same words and publish it, or mail you from it. For a
     * key known only from a beacon or only from mail it sent, the first send needs the whole key confirmed (mail.js 543-560).
     */
    var unconfirmed = {};
    function okKey(key) { return 'recipient-ok:' + key; }
    function isConfirmed(key) { return !unconfirmed[key] || !!store.metaGet(okKey(key)) || !!store.getContact(key); }
    function confirmRecipient(key, cb) {
      if (!MM.addr.isKey(key)) return cb(errorOf('Invalid Mail key'));
      key = key.toLowerCase(); store.metaSet(okKey(key), true); delete unconfirmed[key];
      cb(null, true);
    }

    // ---- the six-word address: publication (mail.js 594-694) ------------------------------------------------------
    /** The one-time notice is answered per identity (audit W9): a new seed on the same database is asked again. */
    function noticeKey() { return 'mail-address-notice:' + me; }
    var RENEW_MS = 4 * 60 * 60 * 1000, RENEW_PER_CALL = 3;
    function publications() { return store.metaGet('mail-address-publications') || {}; }
    function updatePublication(key, entry) {
      var all = publications(), next = {}, k;
      for (k in all) if (all.hasOwnProperty(k)) next[k] = all[k];
      if (entry) next[key] = entry; else delete next[key];
      store.metaSet('mail-address-publications', next);
    }
    /** Only user-enabled, signed public cards are kept; publishing is the default for this identity, as on the phone. */
    function ensureOwnPublication() {
      if (!store.metaGet('mail-address-off:' + me) && !publications()[me]) updatePublication(me, { card: MM.addr.card(identity), next: 0, pending: false });
    }
    /** The one-time notice (0.19.9): the card is public and permanent and ties the Mail address to a wallet address. */
    function noticeOwed(key) { return !store.metaGet(noticeKey()) && !store.metaGet('mail-address-off:' + key); }
    /** cb(null, true) = show the notice now. A beacon already on chain means it was published before: nothing to ask. */
    function publishNoticeDue(cb) {
      if (!identity || !noticeOwed(me)) return cb(null, false);
      checkOwnBeacon(function (err, proof) {
        if (err) return cb(null, false);   // not known yet: neither asked nor posted
        if (proof) { store.metaSet(noticeKey(), 'published-before'); return cb(null, false); }
        cb(null, true);
      });
    }
    function answerPublishNotice(publish, cb) {
      if (!identity) return cb(errorOf('Mail identity unavailable'));
      store.metaSet(noticeKey(), publish === true ? 'publish' : 'declined');
      if (publish !== true) return setPublication(me, false, cb);
      var job = publications()[me];
      if (job) { job.next = 0; updatePublication(me, job); }
      setPublication(me, true, cb);
    }
    function checkOwnBeacon(cb) {
      if (!identity) return cb(errorOf('Mail identity unavailable'));
      MM.addr.find(nodeCmd, MM.addr.phrase(me), 1500, null, function (err, proof) {
        if (err) return cb(err);
        if (!proof) return cb(null, null);
        if (proof.key !== me) return cb(errorOf('Address conflict'));
        cb(null, { block: proof.block || 0 });
      });
    }
    /** Turn publication of a card on or off: this identity's own, or a contact's card (relayed) found on chain. cb(err, myIdentity). */
    function setPublication(key, enable, cb) {
      if (!MM.addr.isKey(key)) return cb(errorOf('Invalid Mail key'));
      key = key.toLowerCase();
      if (!enable) {
        if (key === me) store.metaSet('mail-address-off:' + key, true);
        updatePublication(key, null);
        return cb(null, myIdentity());
      }
      var done = function (card) {
        if (!card || card.key !== key) return cb(errorOf('A verified contact card is required for publication.'));
        if (key === me) store.metaSet('mail-address-off:' + key, false);
        if (!publications()[key]) updatePublication(key, { card: card, next: 0, pending: false });
        cb(null, myIdentity());
      };
      if (key === me) return done(MM.addr.card(identity));
      if (!store.contacts().some(function (c) { return c.publicId === key; })) return done(null);
      MM.addr.find(nodeCmd, MM.addr.phrase(key), 1500, null, function (err, card) { done(err ? null : card); });
    }
    /**
     * Post (or re-post) every enabled card that the chain no longer shows within 1000 blocks, at most every four hours
     * each. Runs in service.js only (its tick), so beacons have one sender. cb().
     */
    var renewing = false;
    function renewBeacons(cb) {
      cb = cb || function () {};
      if (renewing || !identity) return cb();
      renewing = true;
      var jobs = publications(), keys = [], k;
      for (k in jobs) if (jobs.hasOwnProperty(k)) keys.push(k);
      var i = 0, done = 0;
      (function next() {
        if (i >= keys.length) { renewing = false; return cb(); }
        var key = keys[i++], job = publications()[key];
        if (!job || job.next > Date.now()) return next();
        if (++done > RENEW_PER_CALL) return next();   // the rest at the next tick (each card nests several node commands)
        var card = job.card;
        if (!card || key !== card.key || !MM.addr.verify(key, card.sig, card.phrase)) return next();
        job.next = Date.now() + RENEW_MS;
        updatePublication(key, job);
        MM.addr.find(nodeCmd, card.phrase, 1000, null, function (err, found) {
          if (err) return next();
          if (found) {
            if (found.key === key) { job.pending = false; updatePublication(key, job); if (key === me && !store.metaGet(noticeKey())) store.metaSet(noticeKey(), 'published-before'); }
            return next();
          }
          if (job.pending) {
            // a beacon send queued in the node's Pending list (WRITE trust was revoked): free the job once the node no
            // longer holds it there (approved -> the next find sees it; denied -> posted again); an unknown outcome
            // without a uid is given up after an hour (audit W7)
            if (job.puid) return nodeCmd('checkpending uid:' + job.puid, function (r) {
              if (!(r && r.status === true && r.response && r.response.pending === true)) { job.pending = false; job.puid = ''; job.next = 0; updatePublication(key, job); }
              next();
            });
            if (Date.now() - (job.pendingAt || 0) > 60 * 60 * 1000) { job.pending = false; job.next = 0; updatePublication(key, job); }
            return next();
          }
          if (key === me && noticeOwed(key)) { job.next = 0; updatePublication(key, job); return next(); }   // never the first post before the notice is answered
          var state = { 0: MM.addr.tag(card.phrase), 1: key, 2: '0x' + card.sig };
          var command = 'send amount:' + MSG_AMOUNT + ' address:' + MM.addr.ADDRESS + ' tokenid:0x00 state:' + JSON.stringify(state);
          withLease(function (lease) {
            MM.sendpin.pinMinimaSend(nodeCmd, command, { minCoinage: MAIL_MIN_COINAGE }, function (pinned) {
              if (pinned.indexOf(' fromaddress:') < 0) { lease.release(); return next(); }   // nothing signable to pay from: as the desktop, again in four hours
              job.pending = true; job.pendingAt = Date.now(); updatePublication(key, job);   // an unknown send outcome must survive a restart
              lease.sign(pinned, function (reply) {
                lease.release();
                if (reply && reply.leaseLost) { job.pending = false; job.next = 0; updatePublication(key, job); return next(); }
                if (reply && reply.pending === true) { job.puid = /^(0x)?[0-9A-Za-z]{1,78}$/.test(String(reply.pendinguid || '')) ? String(reply.pendinguid) : ''; updatePublication(key, job); }
                else if (reply && typeof reply.status === 'boolean') { job.pending = false; updatePublication(key, job); }
                if (reply && reply.status === true) log('MM-I-BEACON');
                emit('change');
                next();
              });
            });
          }, function () { job.next = 0; updatePublication(key, job); next(); });   // the lease is busy: try again next tick
        });
      })();
    }

    return {
      boot: boot, myIdentity: myIdentity, sendMessage: sendMessage, sendBlob: sendBlob,
      scan: scan, tick: tick, startBackfill: startBackfill, backfillStatus: backfillStatus, status: status,
      threads: threads, archivedThreads: archivedThreads, thread: thread, threadWith: threadWith, readMessage: readMessage,
      outbox: outbox, sent: sent, expireStalePosting: expireStalePosting, confirmRecipient: confirmRecipient,
      retrySend: retrySend, releaseLease: releaseLease, observeLease: observeLease, _leaseLive: leaseLive, checkTrust: checkTrust, isRestored: isRestored, openPayments: openPayments, ageIntents: ageIntents, decidePayment: decidePayment,
      reconcilePayments: reconcilePayments, backupRoot: backupRoot, restoreRoot: restoreRoot, forgetRestored: forgetRestored,
      dropKeys: dropKeys, pay: pay, payOptions: payOptions, requestPayaddr: requestPayaddr,
      resolvePayaddr: resolvePayaddr, payaddrSource: payaddrSource, payCheck: payCheck, onPending: onPending, renewNow: renewNow, backfillNow: backfillNow, discardFailed: discardFailed, addContact: addContact, renameContact: renameContact, removeContact: removeContact,
      deleteThread: deleteThread, setArchived: setArchived, setName: setName, setTheme: setTheme,
      publishNoticeDue: publishNoticeDue, answerPublishNotice: answerPublishNotice, checkOwnBeacon: checkOwnBeacon, setPublication: setPublication,
      renewBeacons: renewBeacons, contacts: contacts, shareString: shareString, resolveDetail: resolveDetail,
      on: function (what, fn) { listeners[what].push(fn); },
      ready: function () { return !!identity; },
      _currentBlock: currentBlock, _cmd: nodeCmd
    };
  }

  MM.engine = {
    create: create, CHAINMAIL: CHAINMAIL, MSG_AMOUNT: MSG_AMOUNT, MXUSD: MXUSD, MAX_SEALED_BYTES: MAX_SEALED_BYTES,
    threadKey: threadKey, depthForGap: depthForGap, nextFloorTarget: nextFloorTarget, localOf: localOf, learnPayaddr: learnPayaddr,
    toWire: toWire, statePort99: statePort99, looksLikeMinimaAddress: looksLikeMinimaAddress, sealedTooBig: sealedTooBig,
    limits: { POLL_DEPTH: POLL_DEPTH, WINDOW_DEPTH: WINDOW_DEPTH, MIN_DEPTH: MIN_DEPTH, BACKFILL_CHUNK: BACKFILL_CHUNK, GAP_MARGIN: GAP_MARGIN }
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
