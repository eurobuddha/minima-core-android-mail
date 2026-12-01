/*
 * rhino_driver.js: the Rhino gate. Runs the REAL service.js (its own MDS.load chain, every file) under the node's actual
 * engine, Rhino 1.7.14 with the flags ServiceJSRunner uses (-version 200, -opt -1), with no timers (the service
 * scope has none), against the scripted node and the H2 stand-in. It boots from a DUMMY seed, receives the desktop's
 * own sealed vectors through NEWBLOCK, answers the page's scan request, and seals and opens a round trip.
 * Uses the Rhino shell's load / readFile / print / quit. Run from the repository root (test/rhino.sh does).
 */
setTimeout = undefined; clearTimeout = undefined;   // the service scope has no timers
load('test/minisql.js');
load('test/fakenode.js');
var V = JSON.parse(readFile('test/vectors.json'));
var CH = FakeNode.chain(), NODE = FakeNode.node({ chain: CH, seed: V.seeds.me }), DB = MiniSQL.create();
var NOTES = [], COMMS = [], LOGS = [], MAIN = null, FAILS = 0;
function copyOf(r) { return JSON.parse(JSON.stringify(r)); }
var MDS = {
    load: function (f) { load(f); },
    cmd: function (c, cb) { var r = NODE.cmd(c); if (cb) cb(copyOf(r)); },
    sql: function (q, cb) { var r = DB.sql(q); if (cb) cb(copyOf(r)); },
    log: function (s) { LOGS.push(String(s)); },
    notify: function (s) { NOTES.push(String(s)); },
    comms: { solo: function (s) { COMMS.push(String(s)); } },
    init: function (cb) { MAIN = cb; }
};
function check(ok, what) { if (ok) print('  ok   ' + what); else { FAILS++; print('  FAIL ' + what); } }

load('service.js');
check(typeof MAIN === 'function', 'service.js loaded its whole MDS.load chain and registered MDS.init');
MAIN({ event: 'inited' });
check(SVC.booted === true, 'booted from the vault seed (WRITE trust)');
var me = SVC.engine.myIdentity();
check(me.publicId === V.me.publicId, 'publicId equals the desktop libsodium identity for the same seed');
check(me.words === V.me.phrase, 'six words equal the desktop: ' + me.words);

for (var i = 0; i < V.sealed.length; i++) {
    CH.mail.push({ coinid: '0x' + (7000 + i).toString(16), address: '0x434841494E4D41494C', amount: '0.000000001', tokenid: '0x00',
        created: String(CH.tip), state: [{ port: 99, type: 1, data: '0x' + V.sealed[i].blob }] });
}
CH.tip++;
COMMS.length = 0;
MAIN({ event: 'NEWBLOCK', data: {} });
var stored = SVC.engine.threads();
check(stored.length === 2, 'NEWBLOCK scan stored the desktop vectors as 2 threads (no subject: text + photo; "Lunch")');
var count = 0; SVC.engine.threads().forEach(function (t) { count += t.count; });
check(count === 4, '4 messages: text, subject, a 14 000-character photo and a 48 982-byte phone photo; not the one for someone else, not the control coin');
check(NOTES.length === 1 && NOTES[0] === '4 new messages', 'one notification, with no sender and no text: ' + NOTES[0]);
check(COMMS.length === 1 && JSON.parse(COMMS[0]).mm === 'changed', 'told the page "changed"');

COMMS.length = 0;
MAIN({ event: 'MDSCOMMS', data: { public: false, message: JSON.stringify({ mm: 'scan', from: 'page' }) } });
check(COMMS.length === 1, 'answered the page\'s scan request');

var sent = null;
SVC.engine.sendMessage(V.peer.publicId, { message: 'round trip under Rhino', subject: 'R' }, function (err, row) { sent = err ? String(err.message) : row; });
check(sent && sent.status === 'sent', 'sealed and posted through the pin and the lease: ' + (sent && sent.status));
var peer = AX.identity.fromSeed(V.seeds.peer, 'minima-comms');
var blob = CH.mail[CH.mail.length - 1].state[0].data;
var opened = AX.identity.openValid(peer, blob);
var wire = opened && JSON.parse(AX.hex.utf8Decode(opened.plaintext));
check(wire && wire.message === 'round trip under Rhino' && wire.to === V.peer.publicId && opened.fromPublicId === V.me.publicId, 'the peer identity opens it, signature valid');
check(CH.beacons.length === 0, 'no address beacon before the one-time notice is answered');
SVC.engine.answerPublishNotice(true, function () {});
MAIN({ event: 'MDSCOMMS', data: { public: false, message: JSON.stringify({ mm: 'renew', from: 'page' }) } });
check(CH.beacons.length === 1, 'the service posts the signed card once the notice is answered');
var proof = null;
SVC.engine.checkOwnBeacon(function (err, pr) { proof = err ? String(err.message) : pr; });
check(proof && proof.block === CH.tip, 'and finds its own beacon on chain (signature verified under Rhino)');
// Everything that leaves through the node's broadcast channels (MDS.notify, MDS.log -> MINIMALOG to every MiniDapp,
// MDS.comms) carries no message content, no sender, no key and no hex of stored content.
var said = (LOGS.join('\n') + NOTES.join('\n') + COMMS.join('\n'));
var leaks = ['hello from the desktop', 'Thursday', 'Lunch', 'Peer', 'round trip', V.peer.publicId.substring(2, 40), V.me.publicId.substring(2, 40), V.peer.phrase, V.me.phrase]
    .filter(function (x) { return said.indexOf(x) >= 0; });
check(!leaks.length && !/[0-9a-fA-F]{40}/.test(said), 'no content, name, key, words or hex in any notify / log / comms line' + (leaks.length ? ': ' + leaks.join(',') : ''));
var dump = (DB.log.join('\n') + LOGS.join('\n') + NOTES.join('\n') + COMMS.join('\n')).toLowerCase();
check(dump.indexOf(V.seeds.me.substring(2)) < 0 && dump.indexOf('dummy phrase') < 0, 'the seed and phrase appear in no SQL, log, notification or comms');

if (FAILS) { print('RHINO GATE FAILED: ' + FAILS); quit(1); }
print('RHINO GATE OK');
