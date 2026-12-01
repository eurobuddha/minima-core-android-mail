/*
 * shell.js: the page side of Minima Mail. It gives the vendored desktop panel (vendor/desktop/mail.js, byte-identical to
 * Pandamonium renderer/mail.js) the exact surface it was written against:
 *   - D = { api, esc, el, toast, copy, showPrompt, showConfirm, showActionSheet, scanQR, TOK }   (renderer/app.js MailPanel.init)
 *   - api = the window.mcd mail calls (main/preload.js), as Promises over lib/mailengine.js
 * and wires MDS: boot on "inited", reload the store when service.js says "changed".
 *
 * Nothing here shortens an identifier: keys, addresses and ids are shown and copied whole (RULE 1).
 */
(function (g) {
  'use strict';
  var MM = g.MM, AX = g.AX, doc = g.document;

  // ---- small UI helpers (renderer/app.js equivalents, in the page's own look: lib/shell.css) ------------------------
  function el(id) { return doc.getElementById(id); }
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  var toastTimer = null;
  function toast(msg, kind) {
    var t = el('toast');
    if (!t) return;
    t.className = 'toast' + (kind ? ' ' + kind : '');
    t.textContent = String(msg == null ? '' : msg);
    t.style.display = '';
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.style.display = 'none'; }, 3200);
  }
  function copy(text) {
    var s = String(text == null ? '' : text);
    var fallback = function () {
      var ta = doc.createElement('textarea');
      ta.value = s; ta.setAttribute('readonly', ''); ta.style.position = 'fixed'; ta.style.opacity = '0';
      doc.body.appendChild(ta); ta.select();
      var ok = false;
      try { ok = doc.execCommand('copy'); } catch (e) { ok = false; }
      ta.remove();
      return ok;
    };
    var said = function (ok) { toast(ok ? I18N.t('Copied ✓') : I18N.t('Copy failed: select the text and copy it by hand'), ok ? 'ok' : 'err'); };
    if (g.navigator && g.navigator.clipboard && g.navigator.clipboard.writeText) {
      return g.navigator.clipboard.writeText(s).then(function () { said(true); }, function () { said(fallback()); });
    }
    said(fallback());
    return Promise.resolve();
  }
  /** Focus in, Escape cancels, focus goes back to what opened it. Returns the "give focus back" function. */
  function modalize(ov, cancel, first) {
    var opener = doc.activeElement;
    ov.addEventListener('keydown', function (e) { if (e.key === 'Escape') { e.stopPropagation(); cancel(); } });
    if (first && first.focus) first.focus();
    return function () { if (opener && opener.isConnected && opener.focus) opener.focus(); };
  }
  function showActionSheet(title, items, message, onCancel) {
    if (el('sheetOv')) return;
    var rows = items.map(function (it, i) { return '<button type="button" class="btn ' + (it.danger ? 'btn--danger' : 'btn--outline') + ' btn--full" data-i="' + i + '">' + esc(it.label) + '</button>'; }).join('');
    doc.body.insertAdjacentHTML('beforeend', '<div class="overlay" id="sheetOv"><div class="modal" role="dialog" aria-modal="true">'
      + '<div class="modal__title">' + esc(title) + '</div>' + (message ? '<div class="view__desc">' + esc(message) + '</div>' : '') + rows
      + '<button type="button" class="btn btn--outline btn--full" id="sheetCancel">' + I18N.th('Cancel') + '</button></div></div>');
    var ov = el('sheetOv'), back = function () {};
    var close = function () { if (ov && ov.isConnected) { ov.remove(); back(); } };
    var cancel = function () { close(); if (onCancel) onCancel(); };
    back = modalize(ov, cancel, el('sheetCancel'));
    ov.querySelectorAll('button[data-i]').forEach(function (b) { b.onclick = function () { close(); var it = items[parseInt(b.dataset.i, 10)]; if (it && it.onclick) it.onclick(); }; });
    el('sheetCancel').onclick = cancel;
    ov.onclick = function (e) { if (e.target.id === 'sheetOv') cancel(); };
  }
  function showPrompt(title, initial, placeholder, opts) {
    opts = opts || {};
    return new Promise(function (resolve) {
      if (el('promptOv')) { resolve(null); return; }
      doc.body.insertAdjacentHTML('beforeend', '<div class="overlay" id="promptOv"><div class="modal" role="dialog" aria-modal="true">'
        + '<div class="modal__title">' + esc(title) + '</div>' + (opts.message ? '<div class="view__desc">' + esc(opts.message) + '</div>' : '')
        + '<input class="field__input" id="promptInput" type="' + (opts.password ? 'password' : 'text') + '" value="' + esc(initial || '') + '" placeholder="' + esc(placeholder || '') + '" autocomplete="off" />'
        + '<div class="seg"><button type="button" class="btn btn--outline btn--full" id="promptCancel">' + I18N.th('Cancel') + '</button>'
        + '<button type="button" class="btn btn--primary btn--full" id="promptOk">' + esc(opts.ok || I18N.t('OK')) + '</button></div></div></div>');
      var ov = el('promptOv'), inp = el('promptInput'), back = function () {};
      if (title === I18N.t('Restore from a backup') && engine.ready() && engine.isRestored()) {
        var seedBtn = doc.createElement('button');
        seedBtn.type = 'button'; seedBtn.className = 'btn btn--outline btn--full'; seedBtn.id = 'promptSeed';
        seedBtn.textContent = I18N.t("Use this node's own identity instead");
        ov.querySelector('.modal').appendChild(seedBtn);
        seedBtn.onclick = function () { done(null); backToSeed(); };
      }
      var done = function (v) { if (ov && ov.isConnected) { ov.remove(); back(); } resolve(v); };
      back = modalize(ov, function () { done(null); }, inp);
      if (!opts.password) inp.select();
      inp.onkeydown = function (e) { if (e.key === 'Enter') done(inp.value); };
      el('promptOk').onclick = function () { done(inp.value); };
      el('promptCancel').onclick = function () { done(null); };
      ov.onclick = function (e) { if (e.target.id === 'promptOv') done(null); };
    });
  }
  var confirmQueue = Promise.resolve();
  function showConfirm(title, message, okLabel, danger) {
    var ask = function () {
      return new Promise(function (resolve) {
        doc.body.insertAdjacentHTML('beforeend', '<div class="overlay" id="confirmOv"><div class="modal" role="alertdialog" aria-modal="true">'
          + '<div class="modal__title">' + esc(title) + '</div><div class="view__desc">' + esc(message || '') + '</div>'
          + '<div class="seg"><button type="button" class="btn btn--outline btn--full" id="cfCancel">' + I18N.th('Cancel') + '</button>'
          + '<button type="button" class="btn ' + (danger ? 'btn--danger' : 'btn--primary') + ' btn--full" id="cfOk">' + esc(okLabel || I18N.t('OK')) + '</button></div></div></div>');
        var ov = el('confirmOv'), back = function () {};
        var done = function (v) { ov.remove(); back(); resolve(v); };
        back = modalize(ov, function () { done(false); }, el('cfCancel'));
        el('cfOk').onclick = function () { done(true); };
        el('cfCancel').onclick = function () { done(false); };
        ov.onclick = function (e) { if (e.target === ov) done(false); };
      });
    };
    var answer = confirmQueue.then(ask);
    confirmQueue = answer.then(function () {}, function () {});
    return answer;
  }
  /** No camera in a MiniDapp page yet: say so; the panel then lets the person paste instead. */
  function scanQR() {
    toast(I18N.t('Scanning is not available here yet: paste the Mail key or contact link instead.'), 'err');
    return Promise.reject(new Error('no camera'));
  }

  // ---- the engine on this page -------------------------------------------------------------------------------------
  var saveErrorSaid = '';
  function pageLog(text) { try { if (g.MDS && g.MDS.log) g.MDS.log('[minimamail page] ' + text); } catch (e) { /* logging must never break the page */ } }
  /*
   * The node's mds.js never calls back when an HTTP request fails (postMDSFail). A read or an SQL statement that is
   * never answered would wedge the store's ordered queue for the life of the page, so those get an answer after
   * NO_REPLY_MS ("no reply"; a late real reply is ignored). A SIGNING command gets no such timer, on purpose: freeing
   * its turn while the node may still be signing is how one Winternitz leaf gets signed twice (vendor/atomix/signgate.js).
   */
  var NO_REPLY_MS = 60000;
  function answered(fn, cb) {
    var done = false, t = setTimeout(function () { if (!done) { done = true; cb({ status: false, pending: false, error: 'no reply from the node' }); } }, NO_REPLY_MS);
    fn(function (r) { if (done) return; done = true; clearTimeout(t); cb(r); });
  }
  function nodeCmd(command, cb) {
    // mds.js prints every reply to the console when the page was opened with ?MDS_LOGGING; the vault reply holds the seed
    if (/^vault\s/.test(command)) g.MDS.logging = false;
    if (AX.signgate.signs(command)) return AX.mds.cmd(command, cb);
    answered(function (k) { AX.mds.cmd(command, k); }, cb);
  }
  var store = MM.store.create(function (q, cb) { g.MDS.logging = false; answered(function (k) { g.MDS.sql(q, k); }, cb); }, function (text) {
    pageLog(text);
    if (text !== saveErrorSaid) { saveErrorSaid = text; toast(I18N.t('Mail could not save a change on this node. It will try again.'), 'err'); }
  });
  var engine = MM.engine.create({ cmd: nodeCmd, store: store, host: 'page', log: pageLog, later: function (fn, ms) { setTimeout(fn, ms); } });
  engine.on('change', function () { if (g.MailPanel) g.MailPanel.onUpdate(); });
  // the wallet locked or WRITE trust was revoked: the keys are gone; show the unlock / grant screen (audit S10)
  // keys dropped: the panel starts over, except under a draft being written (compose open, or a reply typed): that is
  // kept, and anything it tries fails closed until trust is back (third audit INFO)
  engine.on('lost', function () {
    booted = null;
    var reply = document.getElementById('mmReply');
    if (document.getElementById('mmDoSend') || (reply && reply.value)) return;
    if (g.MailPanel) { g.MailPanel.reset(); g.MailPanel.render(); }
  });
  // a page closed while holding the send lease frees it (best effort: the request may not leave in time)
  g.addEventListener('pagehide', function () { try { engine.releaseLease(); } catch (e) { /* nothing to free */ } });

  /** cbP(fn, a, b, …): call a callback-style engine function as a Promise. */
  function cbP(fn) {
    var args = Array.prototype.slice.call(arguments, 1);
    return new Promise(function (resolve, reject) { fn.apply(null, args.concat([function (err, v) { if (err) reject(err); else resolve(v); }])); });
  }
  var booted = null;
  function init() {
    if (!booted) {
      booted = cbP(engine.boot);
      booted.catch(function () { booted = null; });   // a refused boot (no WRITE trust yet, a locked wallet) is asked again next time
    }
    return booted;
  }
  function fresh() { return init().then(function () { return new Promise(function (resolve) { store.refresh(function () { resolve(); }); }); }); }
  function read(fn) { return function () { var a = arguments; return fresh().then(function () { return fn.apply(null, a); }); }; }

  var SOURCE_TEXT = {
    link: 'From a contact link you pasted, not from their signed messages: check the whole address with them.',
    backup: 'From a restored backup, not from their signed messages: check the whole address with them.',
    typed: 'An address you typed for them before, not from their signed messages: check it.',
    unknown: 'Not from their signed messages: check the whole address with them.'
  };
  function labelSource(addr, src) {
    var tries = 0;
    (function look() {
      var hint = el('mmPayHint'), inp = el('mmPayAddr');
      if (hint && inp && inp.value.trim() === addr) { hint.textContent = I18N.t(SOURCE_TEXT[src] || SOURCE_TEXT.unknown); return; }
      if (++tries < 50) setTimeout(look, 20);
    })();
  }
  var sendFundsPeer = null;
  /** One dialog per unresolved payment to this peer: "it was paid" / "it was not paid" (recorded), or stop here. */
  function checkOpenPayments(peer) {
    return new Promise(function (resolve) { engine.ageIntents(resolve); }).then(function () { return checkOpenNow(peer); });
  }
  function checkOpenNow(peer) {
    var open = peer ? engine.openPayments(peer) : [];
    if (!open.length) return Promise.resolve();
    var m = open[0];
    if (m.ps !== 'unknown') {
      // still being sent, or waiting in the Pending list: nothing to check yet, and no new payment meanwhile (A3)
      return new Promise(function (resolve, reject) {
        showActionSheet(I18N.t('A payment to them is still in progress'), [],
          I18N.t('A payment to them is still being sent or waits for approval in the node\'s Pending list:\n\nTo {addr}\n{amount} {token}\n\nWait for it before paying again.', { addr: m.paidto || '', amount: m.amount, token: m.tokenname || '' }),
          function () { reject(new Error(I18N.t('Not paying again while a payment to them is in progress.'))); });
      });
    }
    return new Promise(function (resolve, reject) {
      var decided = function (err) { if (err) { toast(err.message, 'err'); reject(err); } else resolve(); };
      showActionSheet(I18N.t('A payment to them has no known outcome'), [
        { label: I18N.t('I have checked: it WAS paid'), onclick: function () { engine.decidePayment(m.hashref, m.randomid, true, decided); } },
        { label: I18N.t('I have checked: it was NOT paid'), onclick: function () { engine.decidePayment(m.hashref, m.randomid, false, decided); } }
      ], I18N.t('Before paying again, check your balance and History for this payment:\n\nTo {addr}\n{amount} {token}', { addr: m.paidto || '', amount: m.amount, token: m.tokenname || '' }),
      function () { reject(new Error(I18N.t('Not paying again until that payment is checked.'))); });
    }).then(function () { return checkOpenPayments(peer); });
  }
  /** Ask service.js (the only scanner) for something; resolves when it says "changed", or after 20 s regardless. */
  var waiters = [];
  function askService(what) {
    return init().then(function () {
      return new Promise(function (resolve) {
        var done = false, finish = function () { if (done) return; done = true; store.refresh(function () { resolve(true); }); };
        waiters.push(finish);
        setTimeout(finish, 20000);
        g.MDS.comms.solo(JSON.stringify({ mm: what, from: 'page' }));
      });
    });
  }
  /** Beacons have one sender, service.js: a publication turned on is posted there, now rather than at its next tick. */
  function renewSoon(id) { g.MDS.comms.solo(JSON.stringify({ mm: 'renew', from: 'page' })); return id; }
  // ---- backup and restore (phase F) -----------------------------------------------------------------------------
  var BACKUP_NAME = 'minimamail-backup.json';
  /** Hand the container to the person: a download where the WebView allows one, else the clipboard. Returns what to say. */
  function deliver(text) {
    try {
      var url = g.URL.createObjectURL(new g.Blob([text], { type: 'application/json' })), a = doc.createElement('a');
      a.href = url; a.download = BACKUP_NAME; a.style.display = 'none';
      doc.body.appendChild(a); a.click(); a.remove();
      setTimeout(function () { g.URL.revokeObjectURL(url); }, 60000);
      // a WebView may silently ignore a download: never claim it worked; offer the text as well (re-audit)
      setTimeout(function () {
        showConfirm(I18N.t('Backup ready'), I18N.t('A download of {file} was started. If no file appeared, copy the backup text instead and save it in a file. It holds your private keys: keep it safe.', { file: BACKUP_NAME }),
          I18N.t('Copy backup text')).then(function (yes) { if (yes) copy(text); });
      }, 0);
      return BACKUP_NAME + ' — ' + I18N.t('if no file appeared, use Copy');
    } catch (e) {
      copy(text);
      return I18N.t('the clipboard (this browser cannot download files): paste it into a file and keep it safe');
    }
  }
  /** Ask the person for the backup file; resolves its text. (A test may pass the text instead.) */
  function pickFile() {
    return new Promise(function (resolve, reject) {
      var inp = doc.createElement('input');
      inp.type = 'file'; inp.accept = '.json,application/json'; inp.style.display = 'none';
      inp.onchange = function () {
        var f = inp.files && inp.files[0]; inp.remove();
        if (!f) return reject(new Error(I18N.t('No file chosen.')));
        var rd = new g.FileReader();
        rd.onload = function () { resolve(String(rd.result || '')); };
        rd.onerror = function () { reject(new Error(I18N.t('Could not read that file.'))); };
        rd.readAsText(f);
      };
      inp.addEventListener('cancel', function () { inp.remove(); reject(new Error(I18N.t('No file chosen.'))); });
      doc.body.appendChild(inp);
      inp.click();
    });
  }
  /** Twice, before the mail and contacts now in this MiniDapp are deleted (re-audit). */
  function confirmWipe() {
    if (!engine.threads().length && !engine.contacts().length) return Promise.resolve();
    return showConfirm(I18N.t('Replace this identity?'), I18N.t('Restoring replaces the identity and DELETES the mail and contacts now in this MiniDapp.'), I18N.t('Continue'), true)
      .then(function (one) {
        if (!one) throw new Error(I18N.t('Nothing was changed.'));
        return showConfirm(I18N.t('Delete the current mail?'), I18N.t('This cannot be undone. Make a backup first if you may need it.'), I18N.t('Delete and restore'), true);
      }).then(function (two) { if (!two) throw new Error(I18N.t('Nothing was changed.')); });
  }
  /** Back to this node's own (seed) identity, from the Restore dialog, after two confirmations. */
  function backToSeed() {
    return showConfirm(I18N.t("Use this node's own identity?"), I18N.t('The restored identity is removed from this MiniDapp, with its mail and contacts here. Make a backup first if you may need it.'), I18N.t('Continue'), true)
      .then(function (one) { return one && showConfirm(I18N.t('Remove the restored identity?'), I18N.t('This cannot be undone.'), I18N.t('Remove'), true); })
      .then(function (two) {
        if (!two) return;
        return cbP(engine.forgetRestored).then(function () {
          booted = null;
          g.MDS.comms.solo(JSON.stringify({ mm: 'reboot', from: 'page' }));
          g.MailPanel.reset(); g.MailPanel.render();
        });
      });
  }
  function exportBackup(pass) {
    return init().then(function () { return cbP(engine.checkTrust); })   // the keys leave only while the node still trusts us
      .then(function () { return MM.backup.encrypt(pass, JSON.stringify(engine.backupRoot())); }).then(deliver);
  }
  function importBackup(pass, text) {
    var file = text != null ? Promise.resolve(String(text)) : pickFile();   // the picker opens at once, inside the click
    return init().then(function () { return file; }).then(function (json) { return MM.backup.decrypt(pass, json); }).then(function (plain) {
      var root;
      try { root = JSON.parse(plain); } catch (e) { throw new Error('Not a Minima Mail backup.'); }
      // a damaged backup is refused BEFORE anyone is asked to delete anything
      return cbP(engine.restoreRoot, Object.assign({}, root, { validateOnly: true }))
        .then(confirmWipe).then(function () { return cbP(engine.restoreRoot, root); });
    }).then(function (id) {
      booted = Promise.resolve(id);                                      // the panel's next mailInit sees the restored identity
      g.MDS.comms.solo(JSON.stringify({ mm: 'reboot', from: 'page' }));  // service.js takes it up from the keystore
      return id;
    });
  }

  var api = {
    appVersion: function () { return Promise.resolve(MM.VERSION); },
    mailInit: function () { return init(); },
    mailThreads: read(engine.threads),
    mailArchivedThreads: read(engine.archivedThreads),
    mailOutbox: read(engine.outbox),
    mailSent: read(engine.sent),
    mailContacts: read(engine.contacts),
    mailStatus: read(engine.status),
    mailThread: read(engine.thread),
    mailThreadWith: read(engine.threadWith),
    mailReadMessage: read(engine.readMessage),
    mailShare: read(engine.shareString),
    mailAddressWords: function () { return Promise.resolve(MM.WORDS.slice()); },
    mailResolveDetail: function (v) { return init().then(function () { return cbP(engine.resolveDetail, v); }); },
    mailResolveAddress: function (v) { return init().then(function () { return cbP(engine.resolveDetail, v); }).then(function (d) { return d.key; }); },
    mailSend: function (to, base) { return init().then(function () { return cbP(engine.sendMessage, to, base || {}); }); },
    mailScan: function () { return askService('scan'); },
    mailBackfill: function () { return askService('backfill'); },
    mailPublishNotice: function () { return init().then(function () { return cbP(engine.publishNoticeDue); }); },
    mailPublishAnswer: function (publish) { return init().then(function () { return cbP(engine.answerPublishNotice, publish); }).then(renewSoon); },
    mailPublishAddress: function (key, enabled) { return init().then(function () { return cbP(engine.setPublication, key, enabled); }).then(renewSoon); },
    mailCheckOwnBeacon: function () { return init().then(function () { return cbP(engine.checkOwnBeacon); }); },
    mailConfirmRecipient: function (key) { return init().then(function () { return cbP(engine.confirmRecipient, key); }); },
    mailRetry: function (h, r) { return init().then(function () { return cbP(engine.retrySend, h, r); }); },
    mailDiscard: function (h, r) { return init().then(function () { return cbP(engine.discardFailed, h, r); }); },
    mailAddContact: function (share, name) {
      return init().then(function () { return cbP(engine.addContact, share, name); }).catch(function (e) {
        if (!e || e.code !== 'confirm') throw e;
        // the whole-key check the panel shows before a first send, here before a contact is saved (audit W4)
        var d = e.detail;
        return showConfirm(I18N.t('Is this the right person?'),
          I18N.t('This key is known only from six words found on chain, or from mail it sent. Six words can be imitated by another key. Check the whole Mail key with the person, by another way, before you save it:\n\n{key}', { key: d.key }),
          I18N.t('Yes, save this key')).then(function (yes) {
          if (!yes) throw new Error(I18N.t('Not saved.'));
          return cbP(engine.confirmRecipient, d.key).then(function () { return cbP(engine.addContact, share, name); });
        });
      });
    },
    mailRenameContact: function (peer, name) { return init().then(function () { return cbP(engine.renameContact, peer, name); }); },
    mailRemoveContact: function (peer) { return init().then(function () { return cbP(engine.removeContact, peer); }); },
    mailDeleteThread: function (h) { return init().then(function () { return cbP(engine.deleteThread, h); }); },
    mailSetArchived: function (h, on) { return init().then(function () { return cbP(engine.setArchived, h, on); }); },
    mailSetName: function (n) { return init().then(function () { return cbP(engine.setName, n); }); },
    mailSetTheme: function (t) { return init().then(function () { return cbP(engine.setTheme, t); }); },
    mailPayOptions: function () {
      // the panel asks for the pay options when Send funds opens (after the peer's address): first, every payment to this
      // peer whose outcome is unknown must be looked at by the owner (audit P1)
      return init().then(function () { return checkOpenPayments(sendFundsPeer); }).then(function () { return cbP(engine.payOptions); });
    },
    mailPay: function (to, payaddr, amount, tokenid, tokenname, memo, subject) {
      return init().then(function () { return cbP(engine.pay, to, payaddr, amount, tokenid, tokenname, memo, subject); });
    },
    mailRequestPayaddr: function (peer) { return init().then(function () { return cbP(engine.requestPayaddr, peer); }); },
    mailResolvePayaddr: read(function (peer) {
      sendFundsPeer = peer;
      var a = engine.resolvePayaddr(peer), src = engine.payaddrSource(peer);
      // the panel says "Auto-filled from their messages." for any known address; only a signed message earns that. For
      // any other source the hint is corrected to say where it came from (audit P3); the panel's own Send confirmation
      // then shows the WHOLE address before anything moves.
      if (a && src !== 'mail') labelSource(a, src);
      return a;
    }),
    payCheck: function (txid, tokenid, amount, msgid) { return init().then(function () { return cbP(engine.payCheck, txid, tokenid, amount, msgid); }); },
    mailExportBackup: exportBackup,
    mailImportBackup: importBackup,
    mailReceivingAddr: read(function () { return engine.myIdentity().payaddr; }),
    onMail: function () { return function () {}; }
  };

  // I2: only the api the panel itself uses is reachable from the page's global scope; the engine and the store
  // (sendBlob, the lease, SQL) stay in this closure
  g.MMShell = { api: api };
  // the language of the phone / browser when it is one of the four (the desktop's own pick rule), else English
  try { I18N.set(I18N.pick(g.navigator && g.navigator.language)); } catch (e) { /* English */ }
  g.MailPanel.init({ api: api, esc: esc, el: el, toast: toast, copy: copy, showPrompt: showPrompt, showConfirm: showConfirm,
    showActionSheet: showActionSheet, scanQR: scanQR, TOK: g.TOK });

  g.MDS.init(function (msg) {
    g.MDS.logging = false;   // I10: mds.js prints every request and reply when opened with ?MDS_LOGGING; off before the first SQL
    if (msg.event === 'inited') { g.MailPanel.render(); return; }
    // waiting for WRITE trust or an unlock: try again; otherwise make sure the node STILL trusts us (a lock or a revoked
    // trust drops the keys from this page too, not only at the next send)
    if (msg.event === 'NEWBLOCK' || msg.event === 'MDS_TIMER_60SECONDS') {
      if (!booted) { if (msg.event === 'NEWBLOCK') g.MailPanel.render(); return; }
      if (engine.ready()) engine.checkTrust(function () {});
      engine.observeLease();   // the page watches for a dead signer too, so a node without its service still clears one (C1)
      return;
    }
    if (msg.event === 'MDSCOMMS') {
      var d = msg.data || {}, m = null;
      if (d.public) return;
      try { m = JSON.parse(d.message); } catch (e) { return; }
      if (!m || m.from !== 'service' || m.mm !== 'changed') return;
      var w = waiters; waiters = [];
      w.forEach(function (f) { f(); });
      if (booted) store.refresh(function () { g.MailPanel.onUpdate(); });
    }
  });
  g.MDS.logging = false;   // MDS.init sets it from the URL synchronously: switch it off before anything is asked
})(window);
