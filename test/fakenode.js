/*
 * fakenode.js: a scripted Minima node for the tests: the commands Minima Mail runs, answered in the node's reply
 * shape ({ status, pending, response | error }). ES5, so the Node vm harness and the Rhino gate share it. One chain
 * can back several "nodes" (wallets), so a message posted by one identity is scanned and opened by another.
 *
 * It holds only fixed DUMMY seeds and made-up addresses; no real coin, key or address is in here.
 */
(function (g) {
  'use strict';
  function chain() { return { tip: 1000, mail: [], beacons: [], payments: [], txpows: {}, seq: 0 }; }

  /** node(opts): opts.chain (shared), opts.seed, opts.writemode (default true), opts.locked, opts.payaddr, opts.walletCoins. */
  function node(opts) {
    var ch = opts.chain, log = [];
    // this wallet's own coin addresses: distinct per node, so two fake nodes never share an address
    var own = function (b) { return '0x' + rep(b, 2) + String(opts.payaddr || opts.seed || rep('00', 32)).substring(2, 62); };
    var self = {
      log: log, writemode: opts.writemode !== false, locked: !!opts.locked, failSend: null, refuseDepthOver: 0, pendingUids: {},
      mine: [opts.payaddr || ('0x' + rep('be', 32))],
      // the wallet's DEFAULT addresses (64 normally, 32 under -blockaskeyuses): distinct per node (seed)
      defaults: (function () { var n = opts.defaults == null ? 64 : opts.defaults, out = []; for (var i = 0; i < n; i++) out.push('0x' + ('0000' + i.toString(16)).slice(-4) + String(opts.payaddr || opts.seed).substring(2, 62)); return out; })(),
      balances: [{ tokenid: '0x00', confirmed: '10', sendable: '5.5' },
        { tokenid: '0x7D39745FBD29049BE29850B55A18BF550E4D442F930F86266E34193D89042A90', confirmed: '100', sendable: '100', token: 'MxUSD', details: { decimals: 8 } }],
      walletCoins: opts.walletCoins || [
        { coinid: '0x' + rep('c1', 32), address: own('a1'), amount: '5', tokenid: '0x00' },
        { coinid: '0x' + rep('c2', 32), address: own('a2'), amount: '0.5', tokenid: '0x00' },
        { coinid: '0x' + rep('c3', 32), address: own('d3'), amount: '0.000000001', tokenid: '0x00' }   // beacon-dust stand-in: not signable
      ],
      signable: opts.signable || [own('a1'), own('a2')],
      cmd: function (command, cb) { log.push(command); var r = answer(command); if (cb) cb(r); return r; }
    };
    self.mine = self.mine.concat(self.defaults);
    /** READ trust: the command goes to the node's Pending list (CommandRunner) under a fresh uid. */
    function queued(c) {
      ch.puid = (ch.puid || 0) + 1;
      var uid = '0x' + ('0000' + ch.puid.toString(16)).slice(-4) + 'AB';
      self.pendingUids[uid] = c;
      return { status: false, pending: true, pendinguid: uid, error: 'This command needs to be confirmed and is now pending..' };
    }
    /** The owner approves (the command runs as 0x00) or denies it; returns the MDS_PENDING event data. */
    self.decide = function (uid, accept) {
      var c = self.pendingUids[uid]; delete self.pendingUids[uid];
      if (!accept) return { uid: uid, accept: false, status: false, result: {} };
      var w = self.writemode; self.writemode = true; var r = answer(c); self.writemode = w;
      return { uid: uid, accept: true, status: r.status, result: r };
    };
    function rep(s, n) { var o = ''; for (var i = 0; i < n; i++) o += s; return o; }
    function ok(response) { return { status: true, pending: false, response: response }; }
    function param(c, name) { var m = new RegExp('(?:^| )' + name + ':(\\S+)').exec(c); return m ? m[1] : null; }
    function answer(c) {
      var verb = c.split(' ')[0];
      if (verb === 'checkmode') return ok({ writemode: self.writemode, dblocked: self.locked });
      if (verb === 'random') { ch.rnd = (ch.rnd || 0) + 1; var hx = ('00000000' + ch.rnd.toString(16)).slice(-8); return ok({ random: '0x' + rep(hx, 16) }); }   // distinct entropy per call, like a node
      if (verb === 'checkpending') return ok({ pending: !!self.pendingUids[param(c, 'uid')] });
      if (verb === 'vault') {
        if (!self.writemode) return queued(c);
        return ok({ phrase: 'DUMMY PHRASE NOT A WALLET', seed: opts.seed, locked: self.locked });
      }
      if (verb === 'getaddress') return ok({ address: opts.payaddr || ('0x' + rep('be', 32)), miniaddress: '' });
      if (verb === 'block') return ok({ block: String(ch.tip) });
      if (verb === 'checkaddress') {
        if (!/^(0x[0-9A-Fa-f]{64}|Mx[0-9A-Za-z]{40,80})$/.test(param(c, 'address') || '')) return { status: false, pending: false, error: 'Invalid address' };
        return ok({ address: param(c, 'address'), simple: self.signable.indexOf(param(c, 'address')) >= 0, relevant: self.mine.indexOf(param(c, 'address')) >= 0 || self.walletCoins.some(function (w) { return w.address === param(c, 'address'); }) });
      }
      if (verb === 'scripts') {
        return ok(self.defaults.map(function (a) { return { address: a, miniaddress: 'Mx' + rep('D', 40), simple: true, default: true, track: true }; })
          .concat([{ address: '0x' + rep('99', 32), simple: false, default: false, track: true }, { address: '0x' + rep('98', 32), simple: true, default: false, track: true }]));
      }
      if (verb === 'balance') return ok(self.balances.map(function (b) { var o = JSON.parse(JSON.stringify(b)); if (param(c, 'tokendetails') !== 'true') delete o.details; return o; }));
      if (verb === 'history') return ok({ txpows: ch.payments.map(function (p) { return { txpowid: p.txpowid, header: { timemilli: String(p.at) }, body: { txn: { inputs: ch.txpows[p.txpowid].inputs || [], outputs: ch.txpows[p.txpowid].outputs } } }; }) });
      if (verb === 'txpow') {
        var t = ch.txpows[param(c, 'onchain') || param(c, 'txpowid')];
        if (param(c, 'onchain')) return ok(t ? { found: true, block: String(t.block || ch.tip), tip: String(ch.tip), confirmations: String(ch.tip - (t.block || ch.tip)) } : { found: false });
        return t ? ok({ txpowid: param(c, 'txpowid'), body: { txn: { inputs: t.inputs || [], outputs: t.outputs } } }) : { status: false, pending: false, error: 'not found' };
      }
      if (verb === 'coins') {
        if (param(c, 'relevant') === 'true') return ok(self.walletCoins.slice());
        var addr = param(c, 'address'), depth = Number(param(c, 'depth') || 0);
        if (self.refuseDepthOver && depth > self.refuseDepthOver) return { status: false, pending: false, error: 'too deep' };
        var list = addr === '0x434841494E4D41494C' ? ch.mail : addr === '0x4D41494C4144445231' ? ch.beacons : [];
        var st = param(c, 'state'), simple = param(c, 'simplestate') === 'true';
        return ok(list.filter(function (x) { return x.created >= ch.tip - depth && (!st || (x.state[0] && String(x.state[0].data).toUpperCase() === st.toUpperCase())); })
          .sort(function (a, b) { return b.created - a.created; })
          .map(function (x) {
            if (!simple) return x;
            var o = {}, k, y = {};   // Coin.toJSON(simplestate): { "<port>": "<data>" }
            x.state.forEach(function (v) { o[String(v.port)] = v.data; });
            for (k in x) if (x.hasOwnProperty(k)) y[k] = x[k];
            y.state = o;
            return y;
          }));
      }
      if (verb === 'send') {
        if (!self.writemode || self.queueSends) return queued(c);   // queueSends: trust revoked between checkmode and the send
        if (self.failSend) return { status: false, pending: false, error: self.failSend };
        var m = / state:(\{[^ ]*\})(?: |$)/.exec(c), state = m ? JSON.parse(m[1]) : {}, ports = [];
        for (var k in state) if (state.hasOwnProperty(k)) ports.push({ port: Number(k), type: 1, data: /^0x[0-9a-fA-F]+$/.test(state[k]) ? '0x' + state[k].substring(2).toUpperCase() : state[k] });
        var coin = { coinid: '0x' + (1000000 + (++ch.seq)).toString(16) + rep('0', 56), address: param(c, 'address'), amount: param(c, 'amount'),
          tokenid: param(c, 'tokenid') || '0x00', created: String(ch.tip), state: ports };
        var txid = '0x' + ('00000000' + (++ch.seq).toString(16)).slice(-8) + rep('7e', 28);
        if (coin.address === '0x434841494E4D41494C') ch.mail.push(coin);
        else if (coin.address === '0x4D41494C4144445231') ch.beacons.push(coin);
        else ch.payments.push({ txpowid: txid, address: coin.address, amount: coin.amount, tokenid: coin.tokenid, command: c, at: Date.now() });
        var isTok = coin.tokenid !== '0x00';
        ch.txpows[txid] = { block: ch.tip, inputs: [{ address: param(c, 'fromaddress') || self.mine[0], tokenid: coin.tokenid }],
          outputs: [{ address: coin.address, tokenid: coin.tokenid, amount: isTok ? '0.000000001' : coin.amount, tokenamount: isTok ? coin.amount : undefined }] };
        return ok({ txpowid: txid });
      }
      return { status: false, pending: false, error: 'fakenode: unscripted command ' + verb };
    }
    return self;
  }
  g.FakeNode = { chain: chain, node: node };
})(typeof globalThis !== 'undefined' ? globalThis : this);
