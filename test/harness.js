/*
 * harness.js: loads Minima Mail's service-side code into an isolated vm context that has only what Rhino has (no
 * require, Buffer, TextEncoder, crypto or WebAssembly; no timers unless a test asks for the page's), in service.js's
 * own MDS.load order, with a scripted node (test/fakenode.js) and the H2 stand-in (test/minisql.js) behind MDS.
 */
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
const ROOT = path.resolve(__dirname, "..");
const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf8");
const LOADS = [...read("service.js").matchAll(/MDS\.load\('([^']+)'\)/g)].map((m) => m[1]);

/** Shared fixtures (a chain and SQL databases) live in their own context, so every host sees the same objects. */
const fixtures = vm.createContext({ Array, Object, JSON, Math, Date, String, Number, RegExp, Error });
vm.runInContext(read("test/minisql.js"), fixtures, { filename: "test/minisql.js" });
vm.runInContext(read("test/fakenode.js"), fixtures, { filename: "test/fakenode.js" });
const MiniSQL = fixtures.MiniSQL, FakeNode = fixtures.FakeNode;

/**
 * host({ node, db, page }): one JS context running the engine against `node` (FakeNode.node) and `db` (MiniSQL).
 * page: true gives it timers and an engine created as the page creates it (with `later`).
 */
/** Every line any host sent to MDS.log / MDS.notify / MDS.comms in this process (the leak test reads it last). */
const said = [];
function host(o) {
  const out = { logs: [], notes: [], comms: [], init: null };
  const push = (arr, s) => { arr.push(String(s)); said.push(String(s)); };
  const MDS = {
    // holdSends: a send reaches the chain but its answer never comes (the audit's fault injection)
    cmd: (c, cb) => { const r = o.node.cmd(c); if (o.holdSends && /^send /.test(c)) { out.held = (out.held || 0) + 1; return; } if (o.async) setTimeout(() => cb && cb(JSON.parse(JSON.stringify(r))), 0); else if (cb) cb(JSON.parse(JSON.stringify(r))); },
    sql: (q, cb) => { const r = o.db.sql(q); if (o.async) setTimeout(() => cb && cb(JSON.parse(JSON.stringify(r))), 0); else if (cb) cb(JSON.parse(JSON.stringify(r))); },
    log: (s) => push(out.logs, s),
    notify: (s) => push(out.notes, s),
    comms: { solo: (s) => push(out.comms, s) },
    init: (cb) => { out.init = cb; },
    load: () => {}
  };
  const sandbox = {
    Uint8Array, Int8Array, Uint16Array, Uint32Array, Int32Array, Float64Array, ArrayBuffer, DataView, Array, Object, Math, Date, JSON,
    Error, TypeError, RangeError, parseInt, parseFloat, isNaN, isFinite, String, Number, Boolean, Symbol, Map, Set, BigInt, Function, RegExp,
    encodeURIComponent, decodeURIComponent, MDS
  };
  if (o.page) { sandbox.setTimeout = setTimeout; sandbox.clearTimeout = clearTimeout; sandbox.performance = { now: () => (o.monotonic ? o.monotonic() : performance.now()) }; }
  sandbox.globalThis = sandbox;
  const ctx = vm.createContext(sandbox);
  for (const f of LOADS) vm.runInContext(read(f), ctx, { filename: f });
  const store = vm.runInContext("MM.store", ctx).create((q, cb) => MDS.sql(q, cb), (t) => push(out.logs, t), o.limits);
  const engine = vm.runInContext("MM.engine", ctx).create({ cmd: vm.runInContext("AX.mds.cmd", ctx), store, host: o.page ? "page" : "service",
    log: (t) => push(out.logs, t), later: o.page ? (fn, ms) => setTimeout(fn, Math.min(ms, 5)) : undefined,
    leaseTimes: o.page ? { wait: 5, max: 150, signing: 100, beat: 20, prefence: 300 } : undefined });
  const made = Object.assign(out, { ctx, MDS, store, engine, MM: vm.runInContext("MM", ctx), AX: vm.runInContext("AX", ctx) });
  HOSTS.push(made);
  return made;
}
/**
 * Every host made since the last releaseAll(). A page that still holds the send lease heartbeats for ever (a 5 ms timer
 * here); a test that fails before releasing it used to keep its file's process alive indefinitely. releaseAll() after
 * each test ends every such loop AND returns the hosts that still held one without declaring it (host.leaseMayStay =
 * true), so the caller can fail that test: a leak can never be hidden by the clean-up.
 */
const HOSTS = [];
function releaseAll() {
  const leaked = HOSTS.filter((h) => h.engine._leaseLive && h.engine._leaseLive() && !h.leaseMayStay);
  for (const h of HOSTS) { try { h.engine.releaseLease(); } catch (err) { /* nothing held */ } }
  HOSTS.length = 0;
  return leaked.length;
}

/** cb-style -> Promise */
const p = (fn, ...a) => new Promise((res, rej) => fn(...a, (e, v) => (e ? rej(e) : res(v))));
const done = (fn, ...a) => new Promise((res) => fn(...a, (v) => res(v)));

module.exports = { ROOT, read, LOADS, MiniSQL, FakeNode, host, releaseAll, p, done, said, vectors: JSON.parse(read("test/vectors.json")) };
