/*
 * rhino_driver.js: the Rhino gate. Runs the REAL service.js (its own MDS.load chain, every file) under the node's actual
 * engine, Rhino 1.7.14, as ServiceJSRunner runs it: -version 200, -opt -1, setMaximumInterpreterStackDepth(1024), no
 * timers, every MDS.cmd / MDS.sql callback re-entered synchronously FROM JAVA (as MDSJS does), on a Java thread with a
 * 512 KB stack. Against the scripted node and the H2 stand-in it boots from a DUMMY seed, receives the desktop's own
 * vectors, a flood of messages in ONE block (arguments[0]: a file of sealed blobs from test/gen_flood.cjs), 400 rows
 * written by another context, and checks that nothing about any message leaves through notify / log / comms.
 * Rhino shell globals used: load, readFile, print, quit, java, Packages. Run from the repository root (test/rhino.sh).
 */
setTimeout = undefined; clearTimeout = undefined;   // the service scope has no timers
load('test/minisql.js');
load('test/fakenode.js');
var FLOODFILE = arguments[0];
var V = JSON.parse(readFile('test/vectors.json'));
var FLOOD = FLOODFILE ? JSON.parse(readFile(FLOODFILE)) : [];
var CH = FakeNode.chain(), NODE = FakeNode.node({ chain: CH, seed: V.seeds.me }), DB = MiniSQL.create();
var NOTES = [], COMMS = [], LOGS = [], MAIN = null, FAILS = 0;
var ONE = new java.util.ArrayList(); ONE.add('x');
function viaJava(fn) { ONE.forEach(function () { fn(); }); }          // a callback entered from Java, as MDSJS does
function copyOf(r) { return JSON.parse(JSON.stringify(r)); }
var MDS = {
    load: function (f) { load(f); },
    cmd: function (c, cb) { var r = NODE.cmd(c); if (cb) viaJava(function () { cb(copyOf(r)); }); },
    sql: function (q, cb) { var r = DB.sql(q); if (cb) viaJava(function () { cb(copyOf(r)); }); },
    log: function (s) { LOGS.push(String(s)); },
    notify: function (s) { NOTES.push(String(s)); },
    comms: { solo: function (s) { COMMS.push(String(s)); } },
    init: function (cb) { MAIN = cb; }
};
function check(ok, what) { if (ok) print('  ok   ' + what); else { FAILS++; print('  FAIL ' + what); } }
function stored() { return DB.sql('SELECT `hashref` FROM `mm_msg`').rows.length; }
function hex64(pair) { return new Array(33).join(pair); }
function mailCoin(blob, i) {
    return { coinid: '0x' + (70000 + i).toString(16), address: '0x434841494E4D41494C', amount: '0.000000001', tokenid: '0x00',
        created: String(CH.tip), state: [{ port: 99, type: 1, data: '0x' + blob }] };
}

/** Run fn on a thread like the node's service thread: small Java stack, the interpreter's 1024-frame limit. */
function onServiceThread(name, fn) {
    var thrown = null;
    var t = new java.lang.Thread(null, new java.lang.Runnable({ run: function () {
        Packages.org.mozilla.javascript.Context.getCurrentContext().setMaximumInterpreterStackDepth(1024);
        try { fn(); } catch (e) { thrown = String(e); }
    } }), 'SERVICEJS', 524288);
    t.setUncaughtExceptionHandler(new java.lang.Thread.UncaughtExceptionHandler({ uncaughtException: function (th, e) { thrown = 'UNCAUGHT ' + String(e).substring(0, 80); } }));
    t.start(); t.join();
    if (thrown !== null) check(false, name + ' threw: ' + thrown);
}

onServiceThread('loading service.js', function () { load('service.js'); });
check(typeof MAIN === 'function', 'service.js loaded its whole MDS.load chain and registered MDS.init');
onServiceThread('inited', function () { MAIN({ event: 'inited' }); });
check(SVC.booted === true, 'booted from the vault seed (WRITE trust)');
var me = SVC.engine.myIdentity();
check(me.publicId === V.me.publicId, 'publicId equals the desktop libsodium identity for the same seed');
check(me.words === V.me.phrase, 'six words equal the desktop: ' + me.words);

// 1. the store's ordered queue: thousands of statements queued inside one synchronous callback
var many = MM.store.create(function (q, cb) { MDS.sql(q, cb); }, function () {});
var ranAfter = false;
onServiceThread('5000 statements queued from one callback', function () {
    many.exec('SELECT `k` FROM `mm_meta`', function () { for (var i = 0; i < 5000; i++) many.metaSet('stress' + i, i); });
    many.exec('SELECT `k` FROM `mm_meta`', function () { ranAfter = true; });
});
check(many._idle() && ranAfter, '5000 statements queued from one Java-entered callback: all executed, the queue is idle, a later one ran');
for (var i = 0; i < 5000; i++) DB.sql("DELETE FROM `mm_meta` WHERE `k`='stress" + i + "'");

// 2. the desktop's vectors through NEWBLOCK
for (i = 0; i < V.sealed.length; i++) CH.mail.push(mailCoin(V.sealed[i].blob, i));
CH.tip++;
COMMS.length = 0;
onServiceThread('NEWBLOCK with the desktop vectors', function () { MAIN({ event: 'NEWBLOCK', data: {} }); });
// the per-tick decrypt budget (8 s) may carry some to the next ticks, as on a slow phone
for (var k = 0; k < 10 && SVC.engine.backfillStatus().queued; k++) onServiceThread('timer', function () { MAIN({ event: 'MDS_TIMER_10SECONDS', data: {} }); });
var count = 0; SVC.engine.threads().forEach(function (t) { count += t.count; });
check(count === 5, '5 rows: text, subject, a 14 000-character photo, a 48 982-byte phone photo, and the stranger\'s pay-address request shown (not answered); not the one for someone else');
check(NOTES.length >= 1 && NOTES.every(function (n) { return n === 'New mail' || /^\d+ new messages$/.test(n); }), 'notifications carry no sender and no text: ' + NOTES.join(' / '));
check(COMMS.length >= 1 && JSON.parse(COMMS[0]).mm === 'changed', 'told the page "changed"');
check(CH.mail.length === V.sealed.length, 'a STRANGER\'s pay-address request is not answered automatically (P5)');

// 3. 400 rows written by ANOTHER context, then the service's next pass refreshes over them (audit S5)
var other = MM.store.create(function (q, cb) { cb(DB.sql(q)); }, function () {});
other.init(function () {});
for (i = 0; i < 400; i++) other.addMessage({ hashref: hex64('ab'), randomid: 'x' + i, frompublickey: V.me.publicId,
    topublickey: V.peer.publicId, incoming: false, read: true, date: i, status: 'sent', sentblock: 1, type: 'text', message: 'm' });
CH.tip++;
var before = NODE.log.length;
onServiceThread('a pass over 400 rows another context added', function () { MAIN({ event: 'NEWBLOCK', data: {} }); });
var after = NODE.log.length;
CH.tip++;
onServiceThread('the next pass', function () { MAIN({ event: 'NEWBLOCK', data: {} }); });
check(after > before && NODE.log.length > after, 'a pass over 400 rows another context wrote ran, and the next one too (nothing latched)');
DB.sql("DELETE FROM `mm_msg` WHERE `hashref`='" + hex64('ab') + "'");

// 4. a flood of valid messages in ONE block, over successive ticks
var base = stored();
for (i = 0; i < FLOOD.length; i++) CH.mail.push(mailCoin(FLOOD[i], 100 + i));
CH.tip++;
var ticks = 0, t0 = java.lang.System.currentTimeMillis();
while (stored() < base + FLOOD.length && ticks < FLOOD.length + 10) {
    onServiceThread('flood tick ' + ticks, function () { MAIN({ event: ticks ? 'MDS_TIMER_10SECONDS' : 'NEWBLOCK', data: {} }); });
    ticks++;
}
check(stored() === base + FLOOD.length, 'a flood of ' + FLOOD.length + ' messages in one block: all ' + (stored() - base) + ' stored over ' + ticks + ' tick(s), '
    + Math.round((java.lang.System.currentTimeMillis() - t0) / 1000) + ' s, no error');

// 4b. audit W2 regression (relist.js): 30 coins carrying ONE 46 KB foreign blob cost their hashing once, not every block
var peerId = AX.identity.fromSeed(V.seeds.peer, 'minima-comms');
var bigForeign = AX.identity.seal(peerId, V.peer.publicId, AX.hex.utf8(new Array(23001).join('x')));
for (i = 0; i < 30; i++) CH.mail.push(mailCoin(bigForeign, 5000 + i));
var tickMs = [];
for (var b = 0; b < 5; b++) {
    CH.tip++;
    var tb = java.lang.System.currentTimeMillis();
    onServiceThread('relist tick ' + b, function () { MAIN({ event: 'NEWBLOCK', data: {} }); });
    tickMs.push(java.lang.System.currentTimeMillis() - tb);
}
check(tickMs.slice(1).every(function (t) { return t < 1500; }), 'one foreign blob in 30 coins: paid once (' + tickMs[0] + ' ms), later blocks ' + tickMs.slice(1).join(' / ') + ' ms');

// 5. the page's scan request, a round trip, the beacon
COMMS.length = 0;
onServiceThread('the page asks for a scan', function () { MAIN({ event: 'MDSCOMMS', data: { public: false, message: JSON.stringify({ mm: 'scan', from: 'page' }) } }); });
check(COMMS.length === 1, 'answered the page\'s scan request');
var sent = null;
onServiceThread('a send from the service', function () {
    SVC.engine.sendMessage(V.peer.publicId, { message: 'round trip under Rhino', subject: 'R' }, function (err, row) { sent = err ? String(err.message) : row; });
});
check(sent && sent.status === 'sent', 'sealed and posted through the pin and the lease: ' + (sent && sent.status));
var peer = AX.identity.fromSeed(V.seeds.peer, 'minima-comms');
var blob = CH.mail[CH.mail.length - 1].state[0].data;
var opened = AX.identity.openValid(peer, blob);
var wire = opened && JSON.parse(AX.hex.utf8Decode(opened.plaintext));
check(wire && wire.message === 'round trip under Rhino' && wire.to === V.peer.publicId && opened.fromPublicId === V.me.publicId, 'the peer identity opens it, signature valid');
check(CH.beacons.length === 0, 'no address beacon before the one-time notice is answered');
// the PAGE (another context, its own store on the same database) answers the notice; the service acts on the page's
// request with a fresh view (audit S9: before 2.3.10 its stale mirror posted nothing here)
var pageStore = MM.store.create(function (q, cb) { MDS.sql(q, cb); }, function () {});
var pageEngine = MM.engine.create({ cmd: AX.mds.cmd, store: pageStore, host: 'page', log: function () {} });
onServiceThread('the page answers the notice and asks for a renew', function () {
    pageEngine.boot(function () { pageEngine.answerPublishNotice(true, function () {}); });
    MAIN({ event: 'MDSCOMMS', data: { public: false, message: JSON.stringify({ mm: 'renew', from: 'page' }) } });
});
check(CH.beacons.length === 1, 'the service posts the signed card once the notice is answered');
var proof = null;
SVC.engine.checkOwnBeacon(function (err, pr) { proof = err ? String(err.message) : pr; });
check(proof && proof.block === CH.tip, 'and finds its own beacon on chain (signature verified under Rhino)');

// 6. nothing about any message left through the node's broadcast channels
var said = (LOGS.join('\n') + NOTES.join('\n') + COMMS.join('\n'));
var leaks = ['hello from the desktop', 'Thursday', 'Lunch', 'Peer', 'round trip', 'flood ', V.peer.publicId.substring(2, 40), V.me.publicId.substring(2, 40), V.peer.phrase, V.me.phrase]
    .filter(function (x) { return said.indexOf(x) >= 0; });
check(!leaks.length && !/[0-9a-fA-F]{40}/.test(said), 'no content, name, key, words or hex in any notify / log / comms line' + (leaks.length ? ': ' + leaks.join(',') : ''));
var dump = (DB.log.join('\n') + LOGS.join('\n') + NOTES.join('\n') + COMMS.join('\n')).toLowerCase();
check(dump.indexOf(V.seeds.me.substring(2)) < 0 && dump.indexOf('dummy phrase') < 0, 'the seed and phrase appear in no SQL, log, notification or comms');

if (FAILS) { print('RHINO GATE FAILED: ' + FAILS); quit(1); }
print('RHINO GATE OK');
