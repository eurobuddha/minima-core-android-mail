#!/usr/bin/env node
/*
 * gen_flood.cjs N OUT: N valid messages from the dummy peer to the dummy me (seeds from test/vectors.json), sealed fast
 * under V8 with the SAME vendored code, for the Rhino gate's flood cases (Rhino would take ~0.6 s to seal each).
 */
const fs = require("node:fs"), vm = require("node:vm"), path = require("node:path"), nodeCrypto = require("node:crypto");
const ROOT = path.resolve(__dirname, ".."), N = Number(process.argv[2] || 60), OUT = process.argv[3];
const sb = { Uint8Array, Int8Array, Uint16Array, Uint32Array, Int32Array, Float64Array, ArrayBuffer, DataView, Array, Object, Math, Date, JSON,
  Error, TypeError, RangeError, parseInt, String, Number, Boolean, Symbol, Map, Set, BigInt, Function, RegExp };
sb.globalThis = sb;
const ctx = vm.createContext(sb);
for (const f of ["rhino_shim", "nacl", "blake", "sha256", "sha512", "hex", "ax_sodium", "identity"])
  vm.runInContext(fs.readFileSync(path.join(ROOT, "vendor/atomix", f + ".js"), "utf8"), ctx);
const AX = vm.runInContext("AX", ctx), V = JSON.parse(fs.readFileSync(path.join(ROOT, "test/vectors.json"), "utf8"));
AX.sodium.setPRNG((x, n) => { const b = nodeCrypto.randomBytes(n); for (let i = 0; i < n; i++) x[i] = b[i]; });
const me = AX.identity.fromSeed(V.seeds.me, "minima-comms"), peer = AX.identity.fromSeed(V.seeds.peer, "minima-comms");
const out = [];
for (let i = 0; i < N; i++) {
  const w = JSON.stringify({ from: peer.publicId(), fromname: "", to: me.publicId(), subject: "", message: "flood " + i,
    randomid: nodeCrypto.randomBytes(32).toString("hex"), date: 1767225600000 + i, type: "text", payaddr: "" });
  out.push(AX.identity.seal(peer, me.publicId(), AX.hex.utf8(w)));
}
fs.writeFileSync(OUT, JSON.stringify(out));
