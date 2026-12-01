/**
 * service.js (1.99.0, scaffold): loads the vendored Rhino-safe crypto chain that Minima Mail's background receiver will
 * run on, so the Rhino gate (test/rhino.sh) proves it executes under the node's own engine. No mail logic yet.
 */
MDS.load('vendor/atomix/rhino_shim.js');   // MUST be first: Uint8Array.slice/.fill that Rhino lacks
MDS.load('vendor/atomix/nacl.js');
MDS.load('vendor/atomix/blake.js');
MDS.load('vendor/atomix/sha256.js');
MDS.load('vendor/atomix/sha512.js');
MDS.load('vendor/atomix/hex.js');
MDS.load('vendor/atomix/flow.js');
MDS.load('vendor/atomix/ax_sodium.js');
MDS.load('vendor/atomix/identity.js');
MDS.load('vendor/atomix/mdsw.js');
MDS.load('vendor/atomix/signgate.js');
MDS.load('vendor/atomix/prng.js');
MDS.load('lib/version.js');
MDS.load('lib/words.js');

MDS.init(function (msg) {
    if (msg.event === 'inited') MDS.log('[minimamail] scaffold ' + MM.VERSION + ' loaded');
});
