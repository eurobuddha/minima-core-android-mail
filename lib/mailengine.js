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
  var LEASE_WAIT_MS = 1000, LEASE_TRIES = 180;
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
    var seen = {}, seenCount = 0;
    var backfill = { active: false, floor: 0, target: 0, done: false, steps: 0 };
    var lastTip = 0, lastScanTip = 0, scanning = false, lastScanMs = 0;
    var listeners = { change: [], incoming: [] };
    function emit(what, v) { listeners[what].forEach(function (f) { try { f(v); } catch (e) { log('MM-E-LISTENER'); } }); }

    /** One node command; cb exactly once. An exception thrown by cb itself is reported (fixed code), never swallowed silently;
     *  a pass it interrupted is freed by tick()'s watchdog. */
    function nodeCmd(command, cb) {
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
        try { id = ID.fromSeed(resp.seed, COMMS_CONTEXT); } catch (e) { return cb(errorOf('Could not derive the Mail identity.')); }
        resp = null; r = null;
        identity = id; me = id.publicId();
        cb(null);
      });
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
    function withLease(op, cb) {
      var token = H.to(g.AXNACL.randomBytes(16)), tries = 0;
      (function attempt() {
        store.leaseAcquire(token, function (won) {
          if (won) {
            var freed = false;
            return op(function () { if (freed) return; freed = true; store.leaseRelease(token); });
          }
          if (!later || ++tries >= LEASE_TRIES) return cb(errorOf('Another Mail send is still in progress on this node. Try again in a moment.', 'busy'));
          later(attempt, LEASE_WAIT_MS);
        });
      })();
    }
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
      var state = {}; state['99'] = '0x' + blobHex;
      var command = 'send amount:' + MSG_AMOUNT + ' address:' + CHAINMAIL + ' tokenid:0x00 state:' + JSON.stringify(state);
      withLease(function (release) {
        MM.sendpin.pinMinimaSend(nodeCmd, command, { minCoinage: MAIL_MIN_COINAGE }, function (pinned) {
          signed(pinned, function (r) {
            release();
            if (r && r.status === true) return cb(null, r);
            if (r && r.pending === true) return cb(errorOf('The node put this send in its Pending list instead of posting it (Mail needs WRITE permission). Approve or deny it there.', 'pending'));
            cb(errorOf((r && (r.error || r.message)) || 'message send failed'));
          });
        });
      }, cb);
    }
    /** Send a message. base = { message, subject?, type?, image? }. cb(err, localRow). SUBJECT is part of the thread key. */
    function sendMessage(toPublicId, base, cb) {
      if (!identity) return cb(errorOf('Mail is not ready yet.'));
      if (!ID.isValidPublicId(String(toPublicId || ''))) return cb(errorOf('Invalid recipient mail id.'));
      var to = canonicalKey(toPublicId);
      if (!isConfirmed(to)) return cb(errorOf("Confirm the recipient's Mail key first."));
      var subject = String((base && base.subject) || '').slice(0, 200);
      var rid = randomId(), date = Date.now();
      var wire = { from: me, fromname: store.metaGet('myname') || '', to: to, subject: subject, message: base.message || '',
        randomid: rid, date: date, type: base.type || 'text', payaddr: mypayaddr, image: base.image };
      var blob;
      try { blob = seal(to, toWire(wire)); } catch (e) { return cb(errorOf('Could not seal the message.')); }
      if (sealedTooBig(blob)) return cb(errorOf('Message too large for one on-chain coin — shrink the image.'));
      currentBlock(function (block) {
        // recorded as POSTING before the coin is broadcast: the Outbox is truthful even if the send dies
        var local = { hashref: threadKey(me, to, subject), fromname: wire.fromname, frompublickey: me, topublickey: to, subject: subject,
          message: wire.message, randomid: rid, incoming: false, read: true, date: date, status: 'posting', sentblock: block,
          type: wire.type, image: base.image, payaddr: mypayaddr };
        if (local.image === undefined) delete local.image;
        store.addMessage(local, function (saveErr) {
        // nothing is broadcast unless its Outbox row is stored: a send with no local copy could never be retried or shown
        if (saveErr) return cb(errorOf('Mail could not save this message on the node, so it was not sent. Try again.', 'MM-E-SAVE'));
        emit('change');
        sendBlob(blob, function (err) {
          if (err) {
            store.setStatus(local.hashref, rid, { status: 'failed' });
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
      var m = store.getMessage(hashref, randomid);
      if (!m) return cb(errorOf('That message is no longer in the Outbox.'));
      if (m.incoming) return cb(errorOf('Only your own messages can be retried.'));
      var wire = { from: me, fromname: m.fromname || store.metaGet('myname') || '', to: m.topublickey, subject: m.subject || '', message: m.message || '',
        randomid: m.randomid, date: m.date, type: m.type || 'text', payaddr: mypayaddr, amount: m.amount, tokenid: m.tokenid, tokenname: m.tokenname,
        txpowid: m.txpowid, image: m.image };
      var blob;
      try { blob = seal(m.topublickey, toWire(wire)); } catch (e) { return cb(errorOf('Could not seal the message.')); }
      if (sealedTooBig(blob)) return cb(errorOf('Message too large for one on-chain coin — shrink the image.'));   // before anything is signed
      currentBlock(function (block) {
        store.freshStatus(hashref, randomid, function (st) {
          if (st !== 'failed') return cb(errorOf('That message is no longer in the Outbox.'));
          store.setStatus(hashref, randomid, { status: 'posting', sentblock: block }, 'failed');
          emit('change');
          sendBlob(blob, function (err) {
            if (err) { store.setStatus(hashref, randomid, { status: 'failed' }); emit('change'); return cb(err); }
            store.setStatus(hashref, randomid, { status: 'sent', sentblock: block });
            emit('change');
            cb(null, true);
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
    function queryCoins(depth, cb) {
      nodeCmd('coins address:' + CHAINMAIL + ' order:desc depth:' + depth, function (r) {
        cb(r && r.status === true && r.response && r.response.length !== undefined ? r.response : null);
      });
    }
    /** Ask for `depth` blocks, halving on refusal; cb({coins, depth}) with the depth ACTUALLY served (mail.js 318-334). */
    function queryCoinsDegrading(depth, cb) {
      var d = Math.max(MIN_DEPTH, Math.floor(depth));
      (function attempt() {
        queryCoins(d, function (coins) {
          if (coins) {
            if (d < depth) log('MM-W-DEPTH-REFUSED ' + depth + '>' + d);
            return cb({ coins: coins, depth: d });
          }
          if (d === MIN_DEPTH) return cb({ coins: null, depth: 0 });
          d = Math.max(MIN_DEPTH, Math.floor(d / 2));
          attempt();
        });
      })();
    }
    /** Trial-decrypt a page of coins into the store (mail.js processCoins). cb({fresh, paLearned, lastFresh}). */
    /*
     * Trial-decrypt a page of coins into the store (mail.js processCoins). cb({fresh, paLearned, lastFresh, failed}).
     * A coin counts as seen only once its row is STORED or it is positively not mail for us; a failed write leaves it
     * unseen and sets `failed`, so the caller does not move a cursor past it and the next pass tries again (audit S3).
     * The stores' answers are counted, never chained, so synchronous answers cannot nest the stack.
     */
    function processCoins(coins, historical, cb) {
      var out = { fresh: 0, paLearned: false, lastFresh: null, failed: false }, paSeen = {}, waiting = 1;
      var settle = function () { if (--waiting === 0) cb(out); };
      var stored = function (seenKey, local) {
        waiting++;
        store.addMessage(local, function (err, isNew) {
          if (err) { if (seen[seenKey]) { delete seen[seenKey]; seenCount--; } out.failed = true; }
          else if (isNew) { out.fresh++; out.lastFresh = local; }
          settle();
        });
      };
      for (var i = 0; i < coins.length; i++) {
        var coin = coins[i], blob = statePort99(coin);
        if (!blob) continue;
        var seenKey = (coin && coin.coinid) || ('b:' + blob);
        if (seen[seenKey]) continue;
        if (seenCount > 40000) { seen = {}; seenCount = 0; }
        seen[seenKey] = true; seenCount++;
        try {   // one coin at a time: whatever one message holds, the rest of the page is still read
          var o = null;
          try { o = ID.open(identity, blob); } catch (e) { o = null; }
          if (!o || !o.valid) continue;
          var m;
          try { m = JSON.parse(H.utf8Decode(o.plaintext)); } catch (e) { continue; }
          if (!m || typeof m !== 'object' || typeof m.from !== 'string') continue;
          if (o.fromPublicId !== m.from) continue;            // signed-from must equal the claimed sender
          if (m.to !== me) continue;                           // addressed to me
          var payaddr = txt(m.payaddr, 90);
          if (payaddr && !paSeen[m.from]) {
            paSeen[m.from] = true;
            var cur = store.metaGet('pa:' + m.from), blk = Number(coin.created) || 0, known = store.metaGet('pab:' + m.from);
            if (cur !== payaddr && learnPayaddr(cur, known, blk, historical)) { store.metaSet('pa:' + m.from, payaddr); store.metaSet('pab:' + m.from, blk); out.paLearned = true; }
            else if (cur === payaddr && blk > (Number(known) || 0)) store.metaSet('pab:' + m.from, blk);
          }
          if (m.type === 'payaddr-req' || m.type === 'payaddr-reply') continue;   // control coins are not mail
          stored(seenKey, localOf(m));
        } catch (e) { log('MM-E-COIN'); }   // no coin id: which coin failed here would say this node is its recipient
      }
      settle();
    }
    function saveStatus() {
      store.metaSet('mm-status', { tip: lastTip, lastScanMs: lastScanMs, backfill: backfillStatus() });
    }
    /** The LIVE pass: every block since the last successful scan (mail.js scanOnce). cb(fresh). */
    function scanOnce(cb) {
      currentBlock(function (block) {
        if (!block) return cb(0);
        lastTip = block;
        var prevTip = Number(store.metaGet('scanned_tip_block') || 0);
        queryCoinsDegrading(depthForGap(block, prevTip), function (q) {
          if (!q.coins) return cb(0);
          var covered = block - q.depth;
          processCoins(q.coins, false, function (out) {
            store.markConfirmed(block);
            lastScanMs = Date.now();
            if (out.failed) log('MM-E-STORE');   // the cursors stay where they were: the next pass reads this window again
            else {
              store.metaSet('scanned_tip_block', block);
              var floor = Number(store.metaGet('mail_floor_block') || 0);
              if (!floor || covered < floor) store.metaSet('mail_floor_block', covered);
              if (prevTip && prevTip < covered && !backfill.done) { backfill.active = true; backfill.target = Math.max(backfill.target, prevTip); }
            }
            saveStatus();
            emit('change');   // always: the freshness line moved (and maybe the inbox and a learned pay address)
            if (out.fresh && out.lastFresh) emit('incoming', { count: out.fresh, message: out.lastFresh, name: nameOf(out.lastFresh) });
            cb(out.fresh);
          });
        });
      });
    }
    /** ONE backfill step: BACKFILL_CHUNK more blocks below the floor, persisted (mail.js backfillStep). cb(stillActive). */
    function backfillStep(cb) {
      currentBlock(function (tip) {
        if (!tip) return cb(false);
        var floor = Number(store.metaGet('mail_floor_block') || 0);
        if (!floor) { floor = Math.max(1, tip - POLL_DEPTH); store.metaSet('mail_floor_block', floor); }
        if (floor <= 1) { backfill.active = false; backfill.done = true; saveStatus(); return cb(false); }
        var target = nextFloorTarget(floor);
        queryCoinsDegrading(tip - target, function (q) {
          if (!q.coins || (tip - q.depth) >= floor) {
            backfill.active = false; backfill.done = true;
            log('MM-I-SWEEP-END');
            saveStatus(); emit('change');
            return cb(false);
          }
          processCoins(q.coins, true, function (out) {
            if (out.failed) { log('MM-E-STORE'); saveStatus(); return cb(backfill.active); }   // the floor stays: this step runs again
            var reached = tip - q.depth;
            store.metaSet('mail_floor_block', reached);
            backfill.floor = reached; backfill.steps++;
            if (backfill.target && reached <= backfill.target) { backfill.active = false; backfill.target = 0; }

            saveStatus(); emit('change');
            cb(backfill.active);
          });
        });
      });
    }
    /** Live pass, then at most ONE backfill step. cb(fresh). */
    var scanStart = 0, PASS_WATCHDOG_MS = 5 * 60 * 1000;
    function scan(cb) {
      if (scanning) return cb(0);
      scanning = true; scanStart = Date.now();
      store.refresh(function () {   // what the page changed (new outgoing rows to confirm, recipient approvals)
        scanOnce(function (fresh) {
          if (!backfill.active) { scanning = false; return cb(fresh); }
          backfillStep(function () { scanning = false; cb(fresh); });
        });
      });
    }
    /** service.js's heartbeat (NEWBLOCK and the 10-second timer): a new tip scans; a quiet chain still steps a running backfill. */
    function tick(cb) {
      cb = cb || function () {};
      var now = Date.now();
      store.watchdog(now);
      if (scanning && now - scanStart > PASS_WATCHDOG_MS) { log('MM-W-PASSWATCHDOG'); scanning = false; renewing = false; }
      if (!identity || scanning) return cb(0);
      currentBlock(function (tip) {
        if (tip && tip !== lastScanTip) { lastScanTip = tip; return scan(function (fresh) { renewAddresses(function () { cb(fresh); }); }); }
        if (backfill.active) { scanning = true; scanStart = Date.now(); return store.refresh(function () { backfillStep(function () { scanning = false; cb(0); }); }); }
        cb(0);
      });
    }
    function startBackfill() {
      backfill.active = true; backfill.done = false;
      backfill.floor = Number(store.metaGet('mail_floor_block') || 0);
      saveStatus(); emit('change');
      return backfillStatus();
    }
    function backfillStatus() {
      return { active: backfill.active, done: backfill.done, steps: backfill.steps, floor: Number(store.metaGet('mail_floor_block') || 0), target: backfill.target };
    }
    /** What the freshness line needs. In the page it is what service.js last recorded. */
    function status() {
      var s = store.metaGet('mm-status') || {};
      return { tip: s.tip || 0, scannedTip: Number(store.metaGet('scanned_tip_block') || 0), lastScanMs: s.lastScanMs || 0,
        scanning: opts.host === 'service' ? scanning : false, backfill: s.backfill || backfillStatus() };
    }

    // ---- read model ------------------------------------------------------------------------------------------------
    function nameOf(m) {
      var c = store.getContact(m.frompublickey);
      return (c && c.username) || m.fromname || MM.addr.display(m.frompublickey);
    }
    function mineThread(t) { return !!(me && t.last && (t.last.frompublickey === me || t.last.topublickey === me)); }
    function otherOf(m) { if (!m || !identity) return ''; return m.incoming ? m.frompublickey : m.topublickey; }
    function threadSummary(t) {
      var other = otherOf(t.last);
      return { hashref: t.hashref, unread: t.unread, count: t.count, last: t.last, other: other, words: MM.addr.display(other), subject: t.last.subject || '' };
    }
    function threads() { return store.threads().filter(mineThread).map(threadSummary); }
    function archivedThreads() { return store.archivedThreads().filter(mineThread).map(threadSummary); }
    function thread(hashref) {
      var rows = store.thread(hashref);
      if (!rows.length || !rows.every(function (m) { return mineThread({ last: m }); })) return [];
      if (store.markThreadRead(hashref)) emit('change');
      return rows;
    }
    function threadWith(peer, subject) {
      if (!identity) return [];
      var h = threadKey(me, canonicalKey(peer), subject || '');
      if (store.markThreadRead(h)) emit('change');
      return store.thread(h);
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
      return store.all().filter(function (m) { return m && !m.incoming && m.frompublickey === me && match(m.status || 'sent'); })
        .sort(function (a, b) { return (b.date || 0) - (a.date || 0); });
    }
    /**
     * A message left "posting" by a page that closed mid-send (a phone WebView is killed often) would sit in the Outbox
     * with no Retry for ever. After STALE_POSTING_MS it is marked failed, so Retry is offered: Retry re-posts the SAME
     * randomid, which the recipient's store de-duplicates, so a send that did reach the chain cannot double up there.
     * Never a payment (its money may have moved). The page calls this once after boot.
     */
    function failStalePosting() {
      var cut = Date.now() - STALE_POSTING_MS, n = 0;
      outbox().forEach(function (m) {
        if (m.status === 'posting' && m.type !== 'payment' && (m.date || 0) < cut) { store.setStatus(m.hashref, m.randomid, { status: 'failed' }, 'posting'); n++; }
      });
      if (n) emit('change');
      return n;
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
        if (parts[1] && looksLikeMinimaAddress(parts[1].trim())) store.metaSet('pa:' + d.key, parts[1].trim());
        store.addContact(d.key, name || '');
        emit('change'); cb(null, { publicId: d.key });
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
    var NOTICE = 'mail-address-notice', RENEW_MS = 4 * 60 * 60 * 1000;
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
    function noticeOwed(key) { return !store.metaGet(NOTICE) && !store.metaGet('mail-address-off:' + key); }
    /** cb(null, true) = show the notice now. A beacon already on chain means it was published before: nothing to ask. */
    function publishNoticeDue(cb) {
      if (!identity || !noticeOwed(me)) return cb(null, false);
      checkOwnBeacon(function (err, proof) {
        if (err) return cb(null, false);   // not known yet: neither asked nor posted
        if (proof) { store.metaSet(NOTICE, 'published-before'); return cb(null, false); }
        cb(null, true);
      });
    }
    function answerPublishNotice(publish, cb) {
      if (!identity) return cb(errorOf('Mail identity unavailable'));
      store.metaSet(NOTICE, publish === true ? 'publish' : 'declined');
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
    function renewAddresses(cb) {
      cb = cb || function () {};
      if (renewing || !identity) return cb();
      renewing = true;
      var jobs = publications(), keys = [], k;
      for (k in jobs) if (jobs.hasOwnProperty(k)) keys.push(k);
      var i = 0;
      (function next() {
        if (i >= keys.length) { renewing = false; return cb(); }
        var key = keys[i++], job = publications()[key];
        if (!job || job.next > Date.now()) return next();
        var card = job.card;
        if (!card || key !== card.key || !MM.addr.verify(key, card.sig, card.phrase)) return next();
        job.next = Date.now() + RENEW_MS;
        updatePublication(key, job);
        MM.addr.find(nodeCmd, card.phrase, 1000, null, function (err, found) {
          if (err) return next();
          if (found) {
            if (found.key === key) { job.pending = false; updatePublication(key, job); if (key === me && !store.metaGet(NOTICE)) store.metaSet(NOTICE, 'published-before'); }
            return next();
          }
          if (job.pending) return next();
          if (key === me && noticeOwed(key)) { job.next = 0; updatePublication(key, job); return next(); }   // never the first post before the notice is answered
          var state = { 0: MM.addr.tag(card.phrase), 1: key, 2: '0x' + card.sig };
          var command = 'send amount:' + MSG_AMOUNT + ' address:' + MM.addr.ADDRESS + ' tokenid:0x00 state:' + JSON.stringify(state);
          withLease(function (release) {
            MM.sendpin.pinMinimaSend(nodeCmd, command, { minCoinage: MAIL_MIN_COINAGE }, function (pinned) {
              if (pinned.indexOf(' fromaddress:') < 0) { release(); return next(); }   // nothing signable to pay from: as the desktop, again in four hours
              job.pending = true; updatePublication(key, job);   // an unknown send outcome must survive a restart
              signed(pinned, function (reply) {
                release();
                if (reply && reply.pending !== true && typeof reply.status === 'boolean') { job.pending = false; updatePublication(key, job); }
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
      outbox: outbox, sent: sent, failStalePosting: failStalePosting, confirmRecipient: confirmRecipient,
      retrySend: retrySend, discardFailed: discardFailed, addContact: addContact, renameContact: renameContact, removeContact: removeContact,
      deleteThread: deleteThread, setArchived: setArchived, setName: setName, setTheme: setTheme,
      publishNoticeDue: publishNoticeDue, answerPublishNotice: answerPublishNotice, checkOwnBeacon: checkOwnBeacon, setPublication: setPublication,
      renewAddresses: renewAddresses, contacts: contacts, shareString: shareString, resolveDetail: resolveDetail,
      on: function (what, fn) { listeners[what].push(fn); },
      ready: function () { return !!identity; },
      _processCoins: processCoins, _currentBlock: currentBlock
    };
  }

  MM.engine = {
    create: create, CHAINMAIL: CHAINMAIL, MSG_AMOUNT: MSG_AMOUNT, MXUSD: MXUSD, MAX_SEALED_BYTES: MAX_SEALED_BYTES,
    threadKey: threadKey, depthForGap: depthForGap, nextFloorTarget: nextFloorTarget, localOf: localOf, learnPayaddr: learnPayaddr,
    toWire: toWire, statePort99: statePort99, looksLikeMinimaAddress: looksLikeMinimaAddress, sealedTooBig: sealedTooBig,
    limits: { POLL_DEPTH: POLL_DEPTH, WINDOW_DEPTH: WINDOW_DEPTH, MIN_DEPTH: MIN_DEPTH, BACKFILL_CHUNK: BACKFILL_CHUNK, GAP_MARGIN: GAP_MARGIN }
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
