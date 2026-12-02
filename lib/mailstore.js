/*
 * mailstore.js: Minima Mail's local store on the MiniDapp's own H2 database (MDS.sql), with the SAME synchronous API
 * as Pandamonium main/mail-store.js (messages / contacts / meta, keyed hashref|randomid as the native CommsDb), so the
 * engine ports from main/mail.js nearly line for line.
 *
 * How: an in-memory mirror answers every read; every change is written through to SQL at once, one statement at a time
 * in order (the page's MDS.sql is asynchronous and parallel; Rhino's is synchronous). The page and service.js each keep
 * a mirror of the same tables, so refresh() re-reads what the other context changed: the mutable columns of every row,
 * the full row only for rows this mirror has not seen.
 *
 * Nothing peer- or user-written reaches SQL as text: free text travels hex-encoded (UTF-8 -> hex), and every other
 * literal must match SAFE (hex ids, numbers, fixed words) or the write throws. So no escaping rule of H2's matters.
 *
 * Tables: mm_msg (hashref, rid = hex(randomid), j = hex(JSON of the immutable fields), status, rd, sentblock, dt),
 * mm_contact (pid, name = hex), mm_meta (k, v = hex(JSON)), mm_lease (the cross-context send lease, see lease*).
 *
 * ES5 and callback style: the service loads this file.
 */
(function (g) {
  'use strict';
  var MM = g.MM = g.MM || {};
  var H = g.AX.hex;

  var MAX_MESSAGES = 50000, MAX_BYTES = 32 * 1024 * 1024;
  var SAFE = /^[0-9A-Za-z:_.\-]*$/;
  // columns that change after a row is written (everything else is in the immutable `j`):
  //   pt = posting since (ms, set at each send attempt), bh = SHA-256 of the blob last posted (how its coin is recognised
  //   on chain), claim = the token of the Retry that owns a posting attempt
  //   puid = the node's Pending-list uid when the send was queued for approval instead of posted (audit W7)
  //   ps = a payment's state (intent / queued / paid / unknown / checked-paid), tx = its txpowid (audit P1)
  var MUTABLE = ['status', 'read', 'sentblock', 'postingSince', 'bh', 'puid', 'ps', 'txpowid'];

  function hx(s) { return H.to(H.utf8(String(s))); }
  function unhx(h) { return H.utf8Decode(H.from(String(h || ''))); }
  function lit(v) {
    if (typeof v === 'number') { if (!isFinite(v)) throw new Error('mailstore: bad number'); return String(Math.floor(v)); }
    v = String(v == null ? '' : v);
    if (!SAFE.test(v)) throw new Error('mailstore: unsafe SQL literal');
    return "'" + v + "'";
  }
  var keyOf = function (m) { return m.hashref + '|' + m.randomid; };
  function errCode(text, code) { var e = new Error(text); e.code = code; return e; }

  /** create(sqlFn, onError): sqlFn(statement, cb(result)) is MDS.sql; onError(text) hears a failed write. */
  function create(sqlFn, onError, limits) {
    var MAXM = (limits && limits.maxMessages) || MAX_MESSAGES, MAXB = (limits && limits.maxBytes) || MAX_BYTES;
    var mem = { messages: {}, contacts: {}, meta: {} };
    var queue = [], busy = false;
    var report = onError || function () {};

    /**
     * Run statements strictly in order; cb(result) for each. The queue is drained by a LOOP, never by recursion: in the
     * node MDSJS.sql calls back synchronously from Java, so a drain that recursed through callbacks nested real stack per
     * statement and a few hundred writes overflowed it (StackOverflowError / "Exceeded maximum stack depth"; Rhino runs
     * no JS finally for a Java Error), leaving the store busy for good. Here a synchronous answer simply lets the loop go
     * on, an asynchronous one (the page) resumes the loop from its callback, and a throwing callback is reported and
     * skipped. lastMove lets watchdog() free a queue whose answer never came (the page's mds.js never answers a failed
     * HTTP request).
     */
    var lastMove = 0, WATCHDOG_MS = 5 * 60 * 1000;
    function exec(statement, cb) {
      queue.push([statement, cb]);
      if (!busy) drain();
    }
    function drain() {
      busy = true;
      while (queue.length) {
        var job = queue.shift(), answered = false, inCall = true;
        lastMove = Date.now();
        (function (job) {
          sqlFn(job[0], function (r) {
            if (answered) return; answered = true;
            lastMove = Date.now();
            try { if (job[1]) job[1](r); } catch (e) { report('MM-E-SQLCB'); }
            if (!inCall) drain();   // an asynchronous answer resumes the loop
          });
        })(job);
        inCall = false;
        if (!answered) return;     // waiting for an asynchronous answer
      }
      busy = false;
    }
    /** Free a queue stuck behind an answer that will never come. Returns true when it had to. */
    function watchdog(now) {
      if (!busy || (now || Date.now()) - lastMove < WATCHDOG_MS) return false;
      report('MM-W-SQLWATCHDOG');
      busy = false;
      if (queue.length) drain();
      return true;
    }
    function write(statement, cb) {
      exec(statement, function (r) {
        if (!r || r.status !== true) report('MM-E-SQLWRITE');   // never r.error: H2 quotes the failing statement, i.e. the hex of the message
        if (cb) cb(r);
      });
      bump(statement);
    }
    /*
     * Change counters (audit W3): every write to mm_msg / mm_contact / mm_meta also adds 1 to that table's row in mm_rev.
     * A refresh reads mm_rev first and re-reads only a table some OTHER context changed: its counter moved by more than
     * this context's own increments executed so far (counted in their callbacks, in queue order, so exactly those that
     * ran before the read). The service no longer re-reads whole tables every block, nor the page on every screen.
     */
    var revSeen = {}, revMine = { msg: 0, contact: 0, meta: 0 };
    function bump(statement) {
      var m = /^(?:INSERT INTO|MERGE INTO|UPDATE|DELETE FROM) `mm_(msg|contact|meta)`/.exec(statement);
      if (!m) return;
      exec('UPDATE `mm_rev` SET `n`=`n`+1 WHERE `t`=' + lit(m[1]), function (r) { if (r && r.status === true) revMine[m[1]]++; });
    }

    var TABLES = [
      'CREATE TABLE IF NOT EXISTS `mm_msg` (`hashref` varchar(64) NOT NULL, `rid` varchar(800) NOT NULL, `j` text NOT NULL, `status` varchar(16) NOT NULL, `rd` int NOT NULL, `sentblock` bigint NOT NULL, `dt` bigint NOT NULL, `pt` bigint NOT NULL, `bh` varchar(64) NOT NULL, `claim` varchar(40) NOT NULL, `puid` varchar(80) NOT NULL, `ps` varchar(16) NOT NULL, `tx` varchar(140) NOT NULL, PRIMARY KEY (`hashref`, `rid`))',
      'CREATE TABLE IF NOT EXISTS `mm_contact` (`pid` varchar(160) NOT NULL PRIMARY KEY, `name` text NOT NULL)',
      'CREATE TABLE IF NOT EXISTS `mm_meta` (`k` varchar(400) NOT NULL PRIMARY KEY, `v` text NOT NULL)',
      'CREATE TABLE IF NOT EXISTS `mm_lease` (`id` int NOT NULL PRIMARY KEY, `owner` varchar(80) NOT NULL, `epoch` bigint NOT NULL, `ts` bigint NOT NULL, `signing` bigint NOT NULL)',
      'CREATE TABLE IF NOT EXISTS `mm_rev` (`t` varchar(16) NOT NULL PRIMARY KEY, `n` bigint NOT NULL)'
    ];

    /** init(cb(err)): tables, the lease row, then a full load. */
    function init(cb) {
      var i = 0, failed = null;
      (function next() {
        if (i < TABLES.length) return exec(TABLES[i++], function (r) { if (!r || r.status !== true) failed = true; next(); });
        if (failed) return cb(errCode('Mail could not open its database.', 'MM-E-SQLINIT'));
        // the lease row and the three counters exist once: inserted only when missing (I7: no duplicate-key error per boot)
        exec('SELECT `id` FROM `mm_lease`', function (rl) {
          if (rl && rl.status === true && !(rl.rows || []).length) exec("INSERT INTO `mm_lease` (`id`, `owner`, `epoch`, `ts`, `signing`) VALUES (1, '', 0, 0, 0)");
          exec('SELECT * FROM `mm_rev`', function (rr) {
            var have = {};
            ((rr && rr.rows) || []).forEach(function (row) { have[row.T] = true; });
            ['msg', 'contact', 'meta'].forEach(function (t) { if (!have[t]) exec('INSERT INTO `mm_rev` (`t`, `n`) VALUES (' + lit(t) + ', 0)'); });
            refresh(cb);
          });
        });
      })();
    }

    function rowMessage(row) {
      var m = JSON.parse(unhx(row.J));
      mutables(m, row);
      return m;
    }
    function mutables(m, row) {
      m.status = row.STATUS; m.read = row.RD === '1'; m.sentblock = Number(row.SENTBLOCK) || 0;
      m.postingSince = Number(row.PT) || 0; m.bh = row.BH || ''; m.puid = row.PUID || ''; m.ps = row.PS || '';
      if (row.TX) m.txpowid = row.TX; else delete m.txpowid;
    }

    /*
     * Re-read what changed in SQL (the other context's writes). cb(err). Calls made while one runs share it. What this
     * context adds or removes while the read is in flight is journalled and re-applied, so a read that started before
     * a local write can never undo it in the mirror.
     */
    var waiting = null, journal = null;
    function refresh(cb) {
      if (waiting) { waiting.push(cb); return; }
      waiting = [cb]; journal = { added: {}, removed: {} };
      readAll(function (err) {
        leaseRead(function () {
          var cbs = waiting; waiting = null; journal = null;
          cbs.forEach(function (f) { if (f) f(err); });
        });
      });
    }
    var loaded = false;
    function readAll(cb) {
      exec('SELECT * FROM `mm_rev`', function (rv) {
        var n = {}, changed = {};
        ((rv && rv.rows) || []).forEach(function (row) { n[row.T] = Number(row.N) || 0; });
        ['msg', 'contact', 'meta'].forEach(function (t) {
          changed[t] = !loaded || !(rv && rv.status === true) || n[t] !== (revSeen[t] || 0) + revMine[t];
          revSeen[t] = n[t] || 0; revMine[t] = 0;
        });
        loaded = true;
        if (!changed.msg) return loadSmall(changed, cb);
        readMessages(changed, cb);
      });
    }
    function readMessages(changed, cb) {
      var have = mem.messages, firstLoad = true, k;
      for (k in have) if (have.hasOwnProperty(k)) { firstLoad = false; break; }
      var cols = firstLoad ? '*' : '`hashref`, `rid`, `status`, `rd`, `sentblock`, `pt`, `bh`, `puid`, `ps`, `tx`';
      exec('SELECT ' + cols + ' FROM `mm_msg`', function (r) {
        if (!r || r.status !== true) return cb(errCode('Mail could not read its database.', 'MM-E-SQLREAD'));
        var next = {}, missing = [];
        (r.rows || []).forEach(function (row) {
          var key;
          try {
            if (firstLoad) { var m = rowMessage(row); next[keyOf(m)] = m; return; }
            key = row.HASHREF + '|' + unhx(row.RID);
          } catch (e) { report('MM-E-ROW'); return; }
          if (have[key]) { mutables(have[key], row); next[key] = have[key]; }
          else missing.push(row);
        });
        // many rows this mirror has not seen (another context added them): one full read, not one statement each
        if (missing.length > 20) {
          return exec('SELECT * FROM `mm_msg`', function (all) {
            if (!all || all.status !== true) return cb(errCode('Mail could not read its database.', 'MM-E-SQLREAD'));
            (all.rows || []).forEach(function (row) { try { var m = rowMessage(row); if (!next[keyOf(m)]) next[keyOf(m)] = m; } catch (e) { report('MM-E-ROW'); } });
            missing = []; finishRead();
          });
        }
        var i = 0;
        function finishRead() {
            var j;
            for (j in journal.added) if (journal.added.hasOwnProperty(j) && mem.messages[j]) next[j] = mem.messages[j];
            for (j in journal.removed) if (journal.removed.hasOwnProperty(j)) delete next[j];
            mem.messages = next;
            return loadSmall(changed, cb);
        }
        (function fetch() {
          if (i >= missing.length) return finishRead();
          var row = missing[i++];
          exec('SELECT * FROM `mm_msg` WHERE `hashref`=' + lit(row.HASHREF) + ' AND `rid`=' + lit(row.RID), function (one) {
            try { if (one && one.rows && one.rows[0]) { var m = rowMessage(one.rows[0]); next[keyOf(m)] = m; } } catch (e) { report('MM-E-ROW'); }
            fetch();
          });
        })();
      });
    }
    function loadSmall(changed, cb) {
      var none = { status: true, rows: null };
      var c = function (f) { if (changed.contact) exec('SELECT * FROM `mm_contact`', f); else f(none); };
      var m = function (f) { if (changed.meta) exec('SELECT * FROM `mm_meta`', f); else f(none); };
      c(function (rc) {
        m(function (rm) {
          if (!rc || rc.status !== true || !rm || rm.status !== true) return cb(errCode('Mail could not read its database.', 'MM-E-SQLREAD'));
          if (rc.rows) { var contacts = {}; rc.rows.forEach(function (row) { contacts[row.PID] = { publicId: row.PID, username: unhx(row.NAME) }; }); mem.contacts = contacts; }
          if (rm.rows) { var meta = {}; rm.rows.forEach(function (row) { try { meta[row.K] = JSON.parse(unhx(row.V)); } catch (e) { report('MM-E-META'); } }); mem.meta = meta; }
          cb(null);
        });
      });
    }

    // ---- messages ------------------------------------------------------------------------------------------------
    /** Insert-if-new by (hashref, randomid). Returns true when it was new. cb(err) hears the SQL outcome. */
    /**
     * Insert-if-new by (hashref, randomid), WRITE FIRST: the mirror gets the row only once SQL has stored it (audit S3).
     * cb(err, isNew): err = not stored (the caller must not act as if it were: no broadcast, no cursor past it);
     * isNew false = already there (in the mirror, or in SQL from another context: a duplicate key).
     */
    function addMessage(m, cb) {
      cb = cb || function () {};
      var k = keyOf(m);
      if (mem.messages[k]) return cb(null, false);
      if (!/^[0-9a-f]{64}$/.test(String(m.hashref))) return cb(errCode('Mail could not store a message.', 'MM-E-HASHREF'));
      var imm = {}, f;
      for (f in m) if (m.hasOwnProperty(f) && MUTABLE.indexOf(f) < 0 && m[f] !== undefined) imm[f] = m[f];
      if (imm.arr === undefined) imm.arr = Date.now();   // this node's arrival time: what eviction orders by (never the sender's date)
      var copy = JSON.parse(JSON.stringify(imm));
      copy.status = m.status || 'received'; copy.read = !!m.read; copy.sentblock = Number(m.sentblock) || 0;
      copy.postingSince = Number(m.postingSince) || 0; copy.bh = /^[0-9a-f]{64}$/.test(String(m.bh || '')) ? m.bh : '';
      copy.ps = /^[a-z-]{0,16}$/.test(String(m.ps || '')) ? String(m.ps || '') : '';
      copy.txpowid = /^0x[0-9a-fA-F]{2,128}$/.test(String(m.txpowid || '')) ? m.txpowid : undefined;
      var statement = 'INSERT INTO `mm_msg` (`hashref`, `rid`, `j`, `status`, `rd`, `sentblock`, `dt`, `pt`, `bh`, `claim`, `puid`, `ps`, `tx`) VALUES ('
        + lit(m.hashref) + ', ' + lit(hx(m.randomid)) + ', ' + lit(hx(JSON.stringify(imm))) + ', ' + lit(copy.status) + ', '
        + (copy.read ? 1 : 0) + ', ' + lit(copy.sentblock) + ', ' + lit(Number(m.date) || 0) + ', ' + lit(copy.postingSince) + ', ' + lit(copy.bh) + ", '', '', " + lit(copy.ps) + ', ' + lit(copy.txpowid || '') + ')';
      exec(statement, function (r) {
        if (r && r.status === true) {
          mem.messages[k] = copy;
          if (journal) journal.added[k] = true;
          trim();
          return cb(null, true);
        }
        // a duplicate key: another context stored it first (H2's own words; the text is only matched, never logged)
        if (r && /unique|primary key/i.test(String(r.error || ''))) return cb(null, false);
        report('MM-E-SQLWRITE');
        cb(errCode('Mail could not store a message.', 'MM-E-SQLWRITE'));
      });
      bump(statement);
    }
    /*
     * Bounded by count AND by bytes of stored content (audit W3 / S6). What goes first: threads the owner never wrote in
     * (unsolicited) before threads they took part in, each oldest by THIS node's arrival time; never by the sender's date,
     * which a sender chooses (a future date used to evict genuine history and pin the sender's thread on top).
     */
    function sizeOf(m) { return (m.message ? m.message.length : 0) + (m.image ? m.image.length : 0) + (m.subject ? m.subject.length : 0) + 300; }
    function trim() {
      var all = values(mem.messages).filter(function (m) { return m.type !== 'payment'; }), bytes = 0, i;   // payment rows and intents are never evicted
      for (i = 0; i < all.length; i++) bytes += sizeOf(all[i]);
      if (all.length <= MAXM && bytes <= MAXB) return;
      var mine = {};
      all.forEach(function (m) { if (!m.incoming) mine[m.hashref] = true; });
      all.sort(function (a, b) {
        var pa = mine[a.hashref] ? 1 : 0, pb = mine[b.hashref] ? 1 : 0;
        return pa !== pb ? pa - pb : (a.arr || a.date || 0) - (b.arr || b.date || 0);
      });
      var count = all.length;
      for (i = 0; i < all.length && (count > MAXM || bytes > MAXB); i++) { removeRow(all[i]); count--; bytes -= sizeOf(all[i]); }
    }
    function forget(k) { delete mem.messages[k]; if (journal) journal.removed[k] = true; }
    function removeRow(m) {
      forget(keyOf(m));
      write('DELETE FROM `mm_msg` WHERE `hashref`=' + lit(m.hashref) + ' AND `rid`=' + lit(hx(m.randomid)));
    }
    function values(o) { var a = [], k; for (k in o) if (o.hasOwnProperty(k)) a.push(o[k]); return a; }
    function all() { return values(mem.messages); }

    function allThreadRows() {
      var byRef = {};
      values(mem.messages).forEach(function (m) {
        var t = byRef[m.hashref] || (byRef[m.hashref] = { hashref: m.hashref, last: null, unread: 0, count: 0 });
        t.count++;
        if (m.incoming && !m.read) t.unread++;
        if (!t.last || (m.date || 0) >= (t.last.date || 0)) t.last = m;
      });
      return values(byRef).sort(function (a, b) { return ((b.last && b.last.date) || 0) - ((a.last && a.last.date) || 0); });
    }
    function archivedSet() { var s = {}, k; for (k in mem.meta) if (mem.meta.hasOwnProperty(k) && k.indexOf('arch:') === 0 && mem.meta[k]) s[k.substring(5)] = true; return s; }
    function threads() { var a = archivedSet(); return allThreadRows().filter(function (t) { return !a[t.hashref]; }); }
    function archivedThreads() { var a = archivedSet(); return allThreadRows().filter(function (t) { return !!a[t.hashref]; }); }
    function thread(hashref) { return values(mem.messages).filter(function (m) { return m.hashref === hashref; }).sort(function (a, b) { return (a.date || 0) - (b.date || 0); }); }
    function getMessage(hashref, randomid) { return mem.messages[hashref + '|' + randomid]; }

    /** Remove a payment INTENT that never moved money (the node refused it, or the owner / the node's Pending list said
     *  it was not paid). Only a row still in an intent state: the SQL repeats that condition. cb(err). */
    function deleteIntent(hashref, randomid, cb, unresolvedToo) {
      var m = getMessage(hashref, randomid);
      var cond = unresolvedToo ? " AND (`ps`='intent' OR `ps`='unknown' OR `ps`='queued')" : " AND `ps`='intent'";
      write('DELETE FROM `mm_msg` WHERE `hashref`=' + lit(hashref) + ' AND `rid`=' + lit(hx(randomid)) + cond, function (r) {
        if (r && r.status === true && m && (unresolvedToo ? /^(intent|unknown|queued)$/.test(m.ps) : m.ps === 'intent')) forget(keyOf(m));
        if (cb) cb(r && r.status === true ? null : errCode('not saved', 'MM-E-SQLWRITE'));
      });
    }
    function deleteThread(hashref) {
      thread(hashref).forEach(function (m) { forget(keyOf(m)); });
      write('DELETE FROM `mm_msg` WHERE `hashref`=' + lit(hashref));
      if (mem.meta['arch:' + hashref]) metaSet('arch:' + hashref, null);
    }
    function setArchived(hashref, on) { metaSet('arch:' + hashref, on ? true : null); }

    /** Remove ONE message, and only an outgoing one that FAILED and is not a payment (its money may have moved:
     *  main/mail-store.js deleteFailed, 0.20.11/0.20.12). The SQL delete repeats the status condition. */
    function deleteFailed(hashref, randomid) {
      var m = getMessage(hashref, randomid);
      if (!m || m.incoming || m.status !== 'failed' || m.type === 'payment') return false;
      forget(keyOf(m));
      write('DELETE FROM `mm_msg` WHERE `hashref`=' + lit(hashref) + ' AND `rid`=' + lit(hx(randomid)) + " AND `status`='failed'");
      return true;
    }
    /**
     * Patch status / read / sentblock / postingSince / bh of one message. Without onlyIf the mirror follows a successful
     * write. With onlyIf (the status the row must still have in SQL) the outcome of the conditional UPDATE is READ BACK
     * and the mirror takes what SQL holds, so a write that did not apply never shows as if it had (audit W5).
     * cb(err, appliedOrNot).
     */
    function setStatus(hashref, randomid, patch, onlyIf, cb) {
      cb = cb || function () {};
      var m = getMessage(hashref, randomid);
      if (!m) return cb(errCode('gone', 'MM-E-GONE'), false);
      var sets = [], next = {};
      if (patch.status !== undefined) { next.status = patch.status; sets.push('`status`=' + lit(patch.status)); }
      if (patch.read !== undefined) { next.read = !!patch.read; sets.push('`rd`=' + (patch.read ? 1 : 0)); }
      if (patch.sentblock !== undefined) { next.sentblock = Number(patch.sentblock) || 0; sets.push('`sentblock`=' + lit(next.sentblock)); }
      if (patch.postingSince !== undefined) { next.postingSince = Number(patch.postingSince) || 0; sets.push('`pt`=' + lit(next.postingSince)); }
      if (patch.bh !== undefined) { next.bh = String(patch.bh); sets.push('`bh`=' + lit(next.bh)); }
      if (patch.puid !== undefined) { next.puid = String(patch.puid); sets.push('`puid`=' + lit(next.puid)); }
      if (patch.ps !== undefined) { next.ps = String(patch.ps); sets.push('`ps`=' + lit(next.ps)); }
      if (patch.txpowid !== undefined) { next.txpowid = String(patch.txpowid) || undefined; sets.push('`tx`=' + lit(String(patch.txpowid))); }
      if (!sets.length) return cb(null, true);
      var where = ' WHERE `hashref`=' + lit(hashref) + ' AND `rid`=' + lit(hx(randomid));
      var cond = !onlyIf ? '' : typeof onlyIf === 'object' ? ' AND `ps`=' + lit(onlyIf.ps) : ' AND `status`=' + lit(onlyIf);
      write('UPDATE `mm_msg` SET ' + sets.join(', ') + where + cond, function (r) {
        if (!r || r.status !== true) return cb(errCode('not saved', 'MM-E-SQLWRITE'), false);
        if (!onlyIf) { for (var f in next) if (next.hasOwnProperty(f)) m[f] = next[f]; return cb(null, true); }
        exec('SELECT * FROM `mm_msg`' + where, function (rr) {
          var row = rr && rr.status === true && rr.rows && rr.rows[0];
          if (!row) { forget(keyOf(m)); return cb(null, false); }
          mutables(m, row);
          cb(null, typeof onlyIf === 'object' ? row.PS === next.ps : row.STATUS === next.status);
        });
      });
    }
    /**
     * Retry's claim (audit W5): one conditional UPDATE failed -> posting stamped with this attempt's token, then the row
     * read back. Only the attempt whose token is in the row may post; a row deleted or claimed meanwhile is refused.
     * cb(owned).
     */
    function claimRetry(hashref, randomid, token, now, cb) {
      if (!SAFE.test(token) || !token) throw new Error('mailstore: bad claim token');
      var where = ' WHERE `hashref`=' + lit(hashref) + ' AND `rid`=' + lit(hx(randomid));
      write("UPDATE `mm_msg` SET `status`='posting', `pt`=" + lit(now) + ', `claim`=' + lit(token) + where + " AND `status`='failed'", function () {
        exec('SELECT * FROM `mm_msg`' + where, function (r) {
          var row = r && r.status === true && r.rows && r.rows[0], m = getMessage(hashref, randomid);
          if (!row) { if (m) forget(keyOf(m)); return cb(false); }
          if (m) mutables(m, row);
          cb(row.CLAIM === token && row.STATUS === 'posting');
        });
      });
    }
    /** A paid row's first receipt is posted by ONE context: the one whose token the conditional UPDATE stored. cb(bool). */
    function claimReceipt(hashref, randomid, token, cb) {
      if (!SAFE.test(token) || !token) throw new Error('mailstore: bad claim token');
      var where = ' WHERE `hashref`=' + lit(hashref) + ' AND `rid`=' + lit(hx(randomid));
      write('UPDATE `mm_msg` SET `claim`=' + lit(token) + where + " AND `ps`='paid' AND `bh`='' AND `claim`=''", function () {
        exec('SELECT * FROM `mm_msg`' + where, function (r) {
          var row = r && r.status === true && r.rows && r.rows[0], m = getMessage(hashref, randomid);
          if (!row) { if (m) forget(keyOf(m)); return cb(false); }
          if (m) mutables(m, row);
          cb(row.CLAIM === token);
        });
      });
    }
    /** The status SQL holds NOW (not the mirror's): what Retry re-checks right before it posts. cb(status or null). */
    function freshStatus(hashref, randomid, cb) {
      exec('SELECT `status` FROM `mm_msg` WHERE `hashref`=' + lit(hashref) + ' AND `rid`=' + lit(hx(randomid)), function (r) {
        cb(r && r.status === true && r.rows && r.rows[0] ? r.rows[0].STATUS : null);
      });
    }
    function markThreadRead(hashref) {
      var ch = false;
      thread(hashref).forEach(function (m) { if (m.incoming && !m.read) { m.read = true; ch = true; } });
      if (ch) write('UPDATE `mm_msg` SET `rd`=1 WHERE `hashref`=' + lit(hashref) + ' AND `rd`=0');
      return ch;
    }
    function unreadCount() { return values(mem.messages).filter(function (m) { return m.incoming && !m.read; }).length; }

    // ---- contacts --------------------------------------------------------------------------------------------------
    function contacts() { return values(mem.contacts); }
    function saveContact(c) {
      mem.contacts[c.publicId] = c;
      write('MERGE INTO `mm_contact` (`pid`, `name`) KEY(`pid`) VALUES (' + lit(c.publicId) + ', ' + lit(hx(c.username || '')) + ')');
    }
    function addContact(publicId, username) { saveContact({ publicId: publicId, username: username || '' }); }
    function renameContact(publicId, username) { var c = mem.contacts[publicId] || { publicId: publicId }; c.username = username || ''; saveContact(c); }
    function getContact(publicId) { return mem.contacts[publicId] || null; }
    function removeContact(publicId) { delete mem.contacts[publicId]; write('DELETE FROM `mm_contact` WHERE `pid`=' + lit(publicId)); }

    // ---- meta ------------------------------------------------------------------------------------------------------
    /** Remove every message and contact (a restore replaces the previous identity's mail, as on the desktop). cb(err). */
    function clearMail(cb) {
      write('DELETE FROM `mm_msg`', function (r) {
        write('DELETE FROM `mm_contact`', function (r2) {
          if (!r || r.status !== true || !r2 || r2.status !== true) return cb(errCode('Mail could not clear its database.', 'MM-E-SQLWRITE'));
          var k; for (k in mem.messages) if (mem.messages.hasOwnProperty(k)) forget(k);
          mem.contacts = {};
          cb(null);
        });
      });
    }
    function metaGet(k) { return mem.meta[k]; }
    function metaKeys(prefix) { var out = [], k; for (k in mem.meta) if (mem.meta.hasOwnProperty(k) && k.indexOf(prefix) === 0) out.push(k); return out; }
    /** null / undefined removes the key. */
    function metaSet(k, v, cb) {
      if (!SAFE.test(k)) throw new Error('mailstore: unsafe meta key');
      if (v === null || v === undefined) {
        delete mem.meta[k];
        return write('DELETE FROM `mm_meta` WHERE `k`=' + lit(k), cb);
      }
      mem.meta[k] = JSON.parse(JSON.stringify(v));
      write('MERGE INTO `mm_meta` (`k`, `v`) KEY(`k`) VALUES (' + lit(k) + ', ' + lit(hx(JSON.stringify(v))) + ')', cb);
    }

    /**
     * Write k only if NO context has written it yet (a plain INSERT: the primary key refuses a second), then read back
     * what is stored and keep that. cb(stored value). Used where two contexts must never give two answers (myaddr:).
     */
    function metaInsertOnce(k, v, cb) {
      if (!SAFE.test(k)) throw new Error('mailstore: unsafe meta key');
      var statement = 'INSERT INTO `mm_meta` (`k`, `v`) VALUES (' + lit(k) + ', ' + lit(hx(JSON.stringify(v))) + ')';
      exec(statement, function () {   // a refusal here is the expected answer when it is already there: not reported
        exec('SELECT * FROM `mm_meta` WHERE `k`=' + lit(k), function (r) {
          var row = r && r.status === true && r.rows && r.rows[0], got;
          try { got = row ? JSON.parse(unhx(row.V)) : undefined; } catch (e) { got = undefined; }
          if (got !== undefined) mem.meta[k] = got;
          cb(got);
        });
      });
      bump(statement);
    }

    // ---- the cross-context send lease (audit S1: fenced, never taken from a signer by time) -------------------------
    /*
     * One row (id 1): owner (a random token per attempt, '' = free), epoch (+1 on every acquisition), ts (the holder's
     * last heartbeat), signing (when the holder started a signing command, 0 = none). The page and service.js are separate
     * JS contexts and, on a node whose Wallet.signData is not synchronised, two sends signing at once can use one
     * Winternitz leaf twice, so:
     *   - a holder that has STARTED SIGNING is never displaced by time: only leaseObserve, which judges it dead by
     *     OBSERVATION on one context's own clock, ever clears its mark (third audit C1);
     *   - a holder that is not signing may be displaced only after IDLE_TTL_MS without a heartbeat (it died mid-pin);
     *   - signing is FENCED: the holder marks `signing` conditioned on its owner token AND epoch, and signs only if that
     *     mark is read back; a holder that was displaced can therefore never sign afterwards;
     *   - the service never waits; it (noSteal) never displaces a SIGNER, but it does take over a lease whose holder has
     *     no signing mark and no heartbeat for IDLE_TTL_MS (a page killed between acquire and release, audit N1), so
     *     beacons, auto-replies and queued receipts do not stop until a page next sends.
     */
    var IDLE_TTL_MS = 60 * 1000;
    function leaseRead(cb) {
      exec('SELECT * FROM `mm_lease` WHERE `id`=1', function (r) {
        var row = r && r.status === true && r.rows && r.rows[0];
        mem.lease = row ? { owner: row.OWNER || '', epoch: Number(row.EPOCH) || 0, ts: Number(row.TS) || 0, signing: Number(row.SIGNING) || 0 } : null;
        cb(mem.lease);
      });
    }
    /** The lease as last read by this context (refresh reads it too): for views, which cannot wait for SQL. */
    function leaseSnapshot() { return mem.lease || null; }
    /*
     * A signer is judged dead by OBSERVATION, never by comparing clocks (third audit C1): the lease's marks were written
     * with another context's clock, which may be skewed or may step. leaseObserve reads the lease; a holder with a
     * signing mark is remembered as (owner, epoch, ts, signing) together with THIS context's time. It is cleared only when
     * calls on this same context's clock, each at most maxGap after the one before (a negative or longer gap, i.e. a
     * sleep or a clock step, starts the watch again), have seen the identical tuple for DEAD_AFTER_MS; the clearing
     * UPDATE carries the whole tuple in its WHERE clause. A live holder heartbeats every 15 s (ts changes), so it is
     * never cleared whatever the clocks do. The epoch moves on, so the dead holder's fence (owner AND epoch) can never
     * pass again, and its late heartbeat and release (conditioned on its token) do nothing. cb(lease). now: for tests.
     */
    var DEAD_AFTER_MS = 5 * 60 * 1000, watch = null;
    /** minCount: observations the watch must also have made (the service's clock can step forward in small jumps). */
    function leaseObserve(maxGap, cb, now, probe, minCount) {
      now = now === undefined ? Date.now() : now;
      leaseRead(function (l) {
        var done = function (x) { if (cb) cb(x); };
        if (!l || !l.owner || !(l.signing > 0) || !SAFE.test(l.owner)) { watch = null; return done(l); }
        var key = l.owner + '|' + l.epoch + '|' + l.ts + '|' + l.signing;
        if (!watch || watch.key !== key || now - watch.last < 0 || now - watch.last > maxGap) { watch = { key: key, since: now, last: now, n: 1 }; return done(l); }
        watch.last = now; watch.n++;
        if (now - watch.since < DEAD_AFTER_MS || watch.n < (minCount || 0)) return done(l);
        // last, the node itself must answer (audit R1): a `send` can wait without bound behind its database lock, so an
        // unchanged mark is no proof while the node does not answer. Not answering: keep watching, clear nothing.
        (probe || function (k) { k(true); })(function (answering) {
          if (!answering) return done(l);
          watch = null;
          exec("UPDATE `mm_lease` SET `owner`='', `epoch`=`epoch`+1, `signing`=0 WHERE `id`=1 AND `owner`=" + lit(l.owner) + ' AND `epoch`=' + lit(l.epoch)
            + ' AND `ts`=' + lit(l.ts) + ' AND `signing`=' + lit(l.signing), function () { leaseRead(done); });
        });
      });
    }
    /** cb({ won, epoch, signing (another holder is signing), owner }). now: for tests. */
    function leaseAcquire(token, noSteal, cb, now) {
      if (!SAFE.test(token) || !token) throw new Error('mailstore: bad lease token');
      now = now || Date.now();
      var idle = ' OR (`signing`=0 AND `ts`<' + lit(now - IDLE_TTL_MS) + ')';
      var free = noSteal ? "(`owner`=''" + idle + ')' : "(`owner`='' OR `owner`=" + lit(token) + idle + ')';
      exec('UPDATE `mm_lease` SET `owner`=' + lit(token) + ', `epoch`=`epoch`+1, `ts`=' + lit(now) + ', `signing`=0 WHERE `id`=1 AND ' + free, function () {
        leaseRead(function (l) {
          cb({ won: !!(l && l.owner === token), epoch: l ? l.epoch : 0, signing: !!(l && l.owner !== token && l.signing > 0), owner: l ? l.owner : '' });
        });
      });
    }
    function leaseHeartbeat(token, now) {
      exec('UPDATE `mm_lease` SET `ts`=' + lit(now || Date.now()) + ' WHERE `id`=1 AND `owner`=' + lit(token));
    }
    /** The fence: cb(true) only if this token still holds THIS epoch and the signing mark is now recorded. */
    function leaseSigning(token, epoch, cb, now) {
      now = now || Date.now();
      exec('UPDATE `mm_lease` SET `signing`=' + lit(now) + ', `ts`=' + lit(now) + ' WHERE `id`=1 AND `owner`=' + lit(token) + ' AND `epoch`=' + lit(epoch), function () {
        leaseRead(function (l) { cb(!!(l && l.owner === token && l.epoch === epoch && l.signing > 0)); });
      });
    }
    function leaseRelease(token, cb) {
      exec("UPDATE `mm_lease` SET `owner`='', `signing`=0 WHERE `id`=1 AND `owner`=" + lit(token), function () { if (cb) cb(); });
    }

    return {
      init: init, refresh: refresh, exec: exec, watchdog: watchdog,
      addMessage: addMessage, all: all, threads: threads, archivedThreads: archivedThreads, archivedSet: archivedSet, thread: thread,
      deleteThread: deleteThread, deleteIntent: deleteIntent, setArchived: setArchived, getMessage: getMessage, deleteFailed: deleteFailed, setStatus: setStatus,
      freshStatus: freshStatus, claimRetry: claimRetry, claimReceipt: claimReceipt, markThreadRead: markThreadRead, unreadCount: unreadCount,
      contacts: contacts, addContact: addContact, renameContact: renameContact, getContact: getContact, removeContact: removeContact,
      metaGet: metaGet, metaKeys: metaKeys, metaSet: metaSet, metaInsertOnce: metaInsertOnce, clearMail: clearMail,
      leaseAcquire: leaseAcquire, leaseHeartbeat: leaseHeartbeat, leaseSigning: leaseSigning, leaseRelease: leaseRelease, leaseRead: leaseRead,
      leaseSnapshot: leaseSnapshot, leaseObserve: leaseObserve, DEAD_AFTER_MS: DEAD_AFTER_MS,
      _idle: function () { return !busy && !queue.length; }
    };
  }

  MM.store = { create: create, hx: hx, unhx: unhx, MAX_MESSAGES: MAX_MESSAGES };
})(typeof globalThis !== 'undefined' ? globalThis : this);
