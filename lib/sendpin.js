/*
 * sendpin.js: pin a MINIMA `send` to one wallet-signable address (` fromaddress:`), a callback port of the
 * MINIMA path of Pandamonium main/sendpin.js.
 *
 * Why: a shared node's wallet can hold anyone-can-spend beacon dust with no private key. `send` picks the smallest
 * coin first, grabs that dust and fails to sign it. `fromaddress:` restricts funding to one address, so we name the
 * smallest SIGNABLE coin's address that covers the amount (checkaddress -> simple:true), else the smallest signable
 * address whose coins together cover it. Best effort: no candidate leaves the command unchanged.
 *
 * Left out of the port, on purpose: the desktop's coin reservation (main/reserve.js, an Electron-side ledger this
 * MiniDapp does not have) and token pins (token sends are never beacon-polluted; Mail sends only MINIMA here).
 *
 * Amounts are compared and summed EXACTLY as integers of 10^-44 (BigInt, as AtomiX's lib/decimal.js does in the
 * same Rhino), never as floats: a coin a hair short must never read as covering. ES5 syntax, callback style.
 */
(function (g) {
  'use strict';
  var MM = g.MM = g.MM || {};
  var SCALE = 44, MAX_PROBES = 16;

  /** A plain decimal string -> BigInt units of 10^-44; null for anything else. Truncates past 44 places, never rounds. */
  function toUnits(v) {
    var m = /^([0-9]+)(?:\.([0-9]+))?$/.exec(String(v == null ? '' : v).trim());
    if (!m) return null;
    var f = (m[2] || '');
    while (f.length < SCALE) f += '0';
    return BigInt(m[1] + f.substring(0, SCALE));
  }

  /**
   * cmd(command, cb(reply)) runs one node command. command must be a `send … tokenid:0x00 …` with no fromaddress.
   * opts.minCoinage: only coins at least that many blocks deep (the node will not spend a younger one). cb(command).
   */
  function pinMinimaSend(cmd, command, opts, cb) {
    var c = String(command), o = opts || {};
    if (c.indexOf(';') >= 0 || !/^send\s/.test(c) || / fromaddress:/.test(c) || !/ tokenid:0x00( |$)/.test(c)) return cb(c);
    var am = / amount:([0-9.]+)( |$)/.exec(c), need = am ? toUnits(am[1]) : null;
    if (need === null) return cb(c);
    var zero = BigInt(0);
    coinSearch(cmd, o.minCoinage, function (r) {
      var list = (r && r.status === true && r.response && r.response.length !== undefined) ? r.response : [];
      var mine = [];
      for (var i = 0; i < list.length; i++) {
        var x = list[i], u = x ? toUnits(x.amount) : null, a = String((x && x.address) || '');
        // I3: only an address of the node's own forms is ever put after fromaddress:
        if (u !== null && u > zero && (/^0x[0-9A-Fa-f]{64}$/.test(a) || /^Mx[0-9A-Za-z]{40,80}$/.test(a))) mine.push({ address: a, units: u });
      }
      var checked = {};
      function signable(addr, next) {
        if (checked.hasOwnProperty(addr)) return next(checked[addr]);
        cmd('checkaddress address:' + addr, function (chk) {
          checked[addr] = !!(chk && chk.response && chk.response.simple);
          next(checked[addr]);
        });
      }
      // at most MAX_PROBES addresses are asked about: each answer nests a frame chain in the node's synchronous Rhino
      function firstSignable(cands, i, done) {
        if (i >= cands.length || i >= MAX_PROBES) return done(null);
        signable(cands[i], function (ok) { if (ok) return done(cands[i]); firstSignable(cands, i + 1, done); });
      }
      function cmp(a, b) { return a < b ? -1 : a > b ? 1 : 0; }
      // (1) one coin that covers the amount on its own, smallest first
      var single = mine.filter(function (x) { return x.units >= need; }).sort(function (a, b) { return cmp(a.units, b.units); })
        .map(function (x) { return x.address; });
      firstSignable(single, 0, function (addr) {
        if (addr) return cb(c + ' fromaddress:' + addr);
        // (2) the smallest address whose coins TOGETHER cover it (the node then combines the coins at that address)
        var totals = {}, order = [];
        mine.forEach(function (x) { if (!totals.hasOwnProperty(x.address)) { totals[x.address] = zero; order.push(x.address); } totals[x.address] += x.units; });
        var covering = order.filter(function (a) { return totals[a] >= need; }).sort(function (a, b) { return cmp(totals[a], totals[b]); });
        firstSignable(covering, 0, function (addr2) { cb(addr2 ? c + ' fromaddress:' + addr2 : c); });
      });
    });
  }

  /**
   * The wallet's sendable MINIMA coins (the pin step's search, also Mail's "is the node answering?" probe: the node
   * serves it under its database read lock, which a stuck `send` can hold up). cb(reply).
   */
  function coinSearch(cmd, minCoinage, cb) {
    var n = Number(minCoinage) > 0 ? Math.floor(Number(minCoinage)) : 0;
    cmd('coins relevant:true sendable:true checkmempool:true tokenid:0x00' + (n ? ' coinage:' + n : ''), cb);
  }

  MM.sendpin = { pinMinimaSend: pinMinimaSend, coinSearch: coinSearch, toUnits: toUnits };
})(typeof globalThis !== 'undefined' ? globalThis : this);
