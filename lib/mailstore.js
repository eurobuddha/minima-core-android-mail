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

  var MAX_MESSAGES = 50000;
  var LEASE_TTL_MS = 5 * 60 * 1000;   // a send whose context died (page closed mid-send) frees the lease after this
  var SAFE = /^[0-9A-Za-z:_.\-]*$/;
  var MUTABLE = ['status', 'read', 'sentblock'];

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
  function create(sqlFn, onError) {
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
    }

    var TABLES = [
      'CREATE TABLE IF NOT EXISTS `mm_msg` (`hashref` varchar(64) NOT NULL, `rid` varchar(800) NOT NULL, `j` text NOT NULL, `status` varchar(16) NOT NULL, `rd` int NOT NULL, `sentblock` bigint NOT NULL, `dt` bigint NOT NULL, PRIMARY KEY (`hashref`, `rid`))',
      'CREATE TABLE IF NOT EXISTS `mm_contact` (`pid` varchar(160) NOT NULL PRIMARY KEY, `name` text NOT NULL)',
      'CREATE TABLE IF NOT EXISTS `mm_meta` (`k` varchar(400) NOT NULL PRIMARY KEY, `v` text NOT NULL)',
      'CREATE TABLE IF NOT EXISTS `mm_lease` (`id` int NOT NULL PRIMARY KEY, `owner` varchar(80) NOT NULL, `ts` bigint NOT NULL)'
    ];

    /** init(cb(err)): tables, the lease row, then a full load. */
    function init(cb) {
      var i = 0, failed = null;
      (function next() {
        if (i < TABLES.length) return exec(TABLES[i++], function (r) { if (!r || r.status !== true) failed = true; next(); });
        if (failed) return cb(errCode('Mail could not open its database.', 'MM-E-SQLINIT'));
        // the lease row exists once; a duplicate key here is expected and ignored
        exec("INSERT INTO `mm_lease` (`id`, `owner`, `ts`) VALUES (1, '', 0)", function () { refresh(cb); });
      })();
    }

    function rowMessage(row) {
      var m = JSON.parse(unhx(row.J));
      m.status = row.STATUS; m.read = row.RD === '1'; m.sentblock = Number(row.SENTBLOCK) || 0;
      return m;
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
        var cbs = waiting; waiting = null; journal = null;
        cbs.forEach(function (f) { if (f) f(err); });
      });
    }
    function readAll(cb) {
      var have = mem.messages, firstLoad = true, k;
      for (k in have) if (have.hasOwnProperty(k)) { firstLoad = false; break; }
      var cols = firstLoad ? '*' : '`hashref`, `rid`, `status`, `rd`, `sentblock`';
      exec('SELECT ' + cols + ' FROM `mm_msg`', function (r) {
        if (!r || r.status !== true) return cb(errCode('Mail could not read its database.', 'MM-E-SQLREAD'));
        var next = {}, missing = [];
        (r.rows || []).forEach(function (row) {
          var key;
          try {
            if (firstLoad) { var m = rowMessage(row); next[keyOf(m)] = m; return; }
            key = row.HASHREF + '|' + unhx(row.RID);
          } catch (e) { report('MM-E-ROW'); return; }
          if (have[key]) { have[key].status = row.STATUS; have[key].read = row.RD === '1'; have[key].sentblock = Number(row.SENTBLOCK) || 0; next[key] = have[key]; }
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
            return loadSmall(cb);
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
    function loadSmall(cb) {
      exec('SELECT * FROM `mm_contact`', function (rc) {
        exec('SELECT * FROM `mm_meta`', function (rm) {
          if (!rc || rc.status !== true || !rm || rm.status !== true) return cb(new Error('Mail could not read its database.'));
          var contacts = {}, meta = {};
          (rc.rows || []).forEach(function (row) { contacts[row.PID] = { publicId: row.PID, username: unhx(row.NAME) }; });
          (rm.rows || []).forEach(function (row) { try { meta[row.K] = JSON.parse(unhx(row.V)); } catch (e) { report('MM-E-META'); } });
          mem.contacts = contacts; mem.meta = meta;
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
      var copy = JSON.parse(JSON.stringify(imm));
      copy.status = m.status || 'received'; copy.read = !!m.read; copy.sentblock = Number(m.sentblock) || 0;
      exec('INSERT INTO `mm_msg` (`hashref`, `rid`, `j`, `status`, `rd`, `sentblock`, `dt`) VALUES ('
        + lit(m.hashref) + ', ' + lit(hx(m.randomid)) + ', ' + lit(hx(JSON.stringify(imm))) + ', ' + lit(copy.status) + ', '
        + (copy.read ? 1 : 0) + ', ' + lit(copy.sentblock) + ', ' + lit(Number(m.date) || 0) + ')', function (r) {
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
    }
    function trim() {
      var all = values(mem.messages);
      if (all.length <= MAX_MESSAGES) return;
      all.sort(function (a, b) { return (a.date || 0) - (b.date || 0); });
      for (var i = 0; i < all.length - MAX_MESSAGES; i++) removeRow(all[i]);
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
    /** Patch status / read / sentblock of one message. onlyIf: the status it must still have in SQL for the write to apply. */
    function setStatus(hashref, randomid, patch, onlyIf, cb) {
      var m = getMessage(hashref, randomid);
      if (!m) { if (cb) cb(new Error('gone')); return false; }
      var sets = [];
      if (patch.status !== undefined) { m.status = patch.status; sets.push('`status`=' + lit(patch.status)); }
      if (patch.read !== undefined) { m.read = !!patch.read; sets.push('`rd`=' + (patch.read ? 1 : 0)); }
      if (patch.sentblock !== undefined) { m.sentblock = Number(patch.sentblock) || 0; sets.push('`sentblock`=' + lit(m.sentblock)); }
      if (!sets.length) { if (cb) cb(null); return true; }
      write('UPDATE `mm_msg` SET ' + sets.join(', ') + ' WHERE `hashref`=' + lit(hashref) + ' AND `rid`=' + lit(hx(randomid))
        + (onlyIf ? ' AND `status`=' + lit(onlyIf) : ''), function (r) { if (cb) cb(r && r.status === true ? null : new Error('not saved')); });
      return true;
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
    /** sent -> confirmed once the chain is at or past the block it was sent at (main/mail-store.js markConfirmed). */
    function markConfirmed(block) {
      var ch = false;
      values(mem.messages).forEach(function (m) { if (!m.incoming && m.status === 'sent' && m.sentblock && block >= m.sentblock) { m.status = 'confirmed'; ch = true; } });
      if (ch) write("UPDATE `mm_msg` SET `status`='confirmed' WHERE `status`='sent' AND `sentblock`>0 AND `sentblock`<=" + lit(block));
      return ch;
    }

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
    function metaGet(k) { return mem.meta[k]; }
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

    // ---- the cross-context send lease ------------------------------------------------------------------------------
    /*
     * One row (id 1) names the context sending right now. The page and service.js are separate JS contexts, so
     * AX.signgate (per context) cannot keep them apart, and on a node without minimaCore's synchronised
     * Wallet.signData two concurrent sends can sign one Winternitz leaf twice. A compare-and-set UPDATE then a read of
     * the owner decides who won (AtomiX mdsw.js ethLock, the same pattern). A context that died mid-send is taken over
     * after LEASE_TTL_MS.
     */
    function leaseAcquire(token, cb) {
      if (!SAFE.test(token) || !token) throw new Error('mailstore: bad lease token');
      var now = Date.now();
      exec('UPDATE `mm_lease` SET `owner`=' + lit(token) + ', `ts`=' + lit(now) + " WHERE `id`=1 AND (`owner`='' OR `ts`<" + lit(now - LEASE_TTL_MS) + ' OR `owner`=' + lit(token) + ')', function () {
        exec('SELECT `owner` FROM `mm_lease` WHERE `id`=1', function (r) {
          cb(!!(r && r.status === true && r.rows && r.rows[0] && r.rows[0].OWNER === token));
        });
      });
    }
    function leaseRelease(token, cb) {
      exec('UPDATE `mm_lease` SET `owner`=' + "''" + ' WHERE `id`=1 AND `owner`=' + lit(token), function () { if (cb) cb(); });
    }

    return {
      init: init, refresh: refresh, exec: exec, watchdog: watchdog,
      addMessage: addMessage, all: all, threads: threads, archivedThreads: archivedThreads, archivedSet: archivedSet, thread: thread,
      deleteThread: deleteThread, setArchived: setArchived, getMessage: getMessage, deleteFailed: deleteFailed, setStatus: setStatus,
      freshStatus: freshStatus, markThreadRead: markThreadRead, unreadCount: unreadCount, markConfirmed: markConfirmed,
      contacts: contacts, addContact: addContact, renameContact: renameContact, getContact: getContact, removeContact: removeContact,
      metaGet: metaGet, metaSet: metaSet, leaseAcquire: leaseAcquire, leaseRelease: leaseRelease,
      _idle: function () { return !busy && !queue.length; }
    };
  }

  MM.store = { create: create, hx: hx, unhx: unhx, MAX_MESSAGES: MAX_MESSAGES, LEASE_TTL_MS: LEASE_TTL_MS };
})(typeof globalThis !== 'undefined' ? globalThis : this);
