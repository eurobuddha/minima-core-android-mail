/*
 * run.js (scaffold): the vendored service-side chain, loaded in service.js's own order into a Rhino-like vm context
 * (no require, Buffer, TextEncoder, crypto or timers), checked against the DESKTOP's libsodium vectors.
 */
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
const ROOT = path.resolve(__dirname, "..");
const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf8");
const V = JSON.parse(read("test/vectors.json"));

function context() {
  const sandbox = { Uint8Array, Uint32Array, Int32Array, Float64Array, ArrayBuffer, DataView, Array, Object, Math, Date, JSON, Error, TypeError, RangeError,
    parseInt, parseFloat, isNaN, isFinite, String, Number, Boolean, Symbol, Map, Set, BigInt, Function, RegExp, MDS: { init() {}, log() {}, load() {} } };
  sandbox.globalThis = sandbox;
  const ctx = vm.createContext(sandbox);
  for (const m of read("service.js").matchAll(/MDS\.load\('([^']+)'\)/g)) vm.runInContext(read(m[1]), ctx, { filename: m[1] });
  return ctx;
}
test("lib/version.js is dapp.conf's version", () => {
  assert.equal(vm.runInContext("MM.VERSION", context()), JSON.parse(read("dapp.conf")).version);
});
test("the vendored chain derives the desktop identity and opens every desktop-sealed vector", () => {
  const ctx = context(), AX = vm.runInContext("AX", ctx);
  const me = AX.identity.fromSeed(V.seeds.me, "minima-comms"), peer = AX.identity.fromSeed(V.seeds.peer, "minima-comms");
  assert.equal(me.publicId(), V.me.publicId);
  assert.equal(peer.publicId(), V.peer.publicId);
  for (const s of V.sealed) {
    const o = AX.identity.openValid(s.to === "me" ? me : peer, s.blob);
    assert.ok(o, s.name);
    assert.equal(AX.hex.utf8Decode(o.plaintext), s.wire);
  }
});
