/*
 * rhino_driver.js (scaffold gate): runs service.js's whole MDS.load chain under the node's own Rhino 1.7.14 with
 * ServiceJSRunner's flags and no timers, then derives the identity from a DUMMY seed and opens / seals against the
 * DESKTOP's libsodium vectors (test/vectors.json). Rhino shell globals: load, readFile, print, quit.
 */
setTimeout = undefined; clearTimeout = undefined;
var V = JSON.parse(readFile('test/vectors.json')), MAIN = null, FAILS = 0;
var MDS = { load: function (f) { load(f); }, log: function () {}, init: function (cb) { MAIN = cb; },
    cmd: function (c, cb) { if (cb) cb({ status: true, response: { random: '0x' + new Array(65).join('5a') } }); } };
function check(ok, what) { if (ok) print('  ok   ' + what); else { FAILS++; print('  FAIL ' + what); } }
load('service.js');
check(typeof MAIN === 'function', 'service.js loaded its whole MDS.load chain');
var me = AX.identity.fromSeed(V.seeds.me, 'minima-comms'), peer = AX.identity.fromSeed(V.seeds.peer, 'minima-comms');
check(me.publicId() === V.me.publicId, 'publicId equals the desktop libsodium identity');
var n = 0;
V.sealed.forEach(function (s) { var o = AX.identity.openValid(s.to === 'me' ? me : peer, s.blob); if (o && AX.hex.utf8Decode(o.plaintext) === s.wire) n++; });
check(n === V.sealed.length, 'all ' + V.sealed.length + ' desktop-sealed blobs open byte-exact, signatures valid');
check(AX.identity.open(me, V.sealed.filter(function (s) { return s.name === 'notme'; })[0].blob) === null, 'a blob for someone else does not open');
AX.prng.initService(function (err) { check(!err, 'service entropy wired'); });
var blob = AX.identity.seal(me, V.peer.publicId, AX.hex.utf8('round trip'));
var back = AX.identity.openValid(peer, blob);
check(back && AX.hex.utf8Decode(back.plaintext) === 'round trip' && back.fromPublicId === V.me.publicId, 'seal under Rhino, open with the peer key');
if (FAILS) { print('RHINO GATE FAILED: ' + FAILS); quit(1); }
print('RHINO GATE OK');
