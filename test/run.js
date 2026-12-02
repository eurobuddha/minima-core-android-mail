/*
 * run.js: Minima Mail's offline tests (node --test test/run.js). Everything runs the production files inside a
 * Rhino-like vm context (test/harness.js) against a scripted node and an H2 stand-in. Interop is checked against
 * vectors made by the DESKTOP's own libsodium code (test/vectors.json, scripts/gen-vectors.cjs). Dummy seeds only.
 */
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs"), path = require("node:path");
const { ROOT, read, MiniSQL, FakeNode, host, releaseAll, p, done, said, vectors: V } = require("./harness");
// a failed test never leaves a lease heartbeat running (it hung a run); a test that ends holding one undeclared FAILS (I3)
test.afterEach(() => { const n = releaseAll(); if (n) throw new Error(n + " host(s) ended the test still holding the send lease (set host.leaseMayStay if intended)"); });
/** The page is gone (pagehide) while its send is outstanding: its mark stays until the observation path clears it (C1, W4b). */
async function pageGone(h) {
  h.engine.releaseLease();
  const t0 = Date.now();
  for (let i = 0; i <= 5; i++) await new Promise((r) => h.store.leaseObserve(120000, r, t0 + i * 60000));
}

const SEED_ME = V.seeds.me, SEED_PEER = V.seeds.peer;
function boot(h) { return p(h.engine.boot); }
function pair(extra) {
  const chain = FakeNode.chain();
  const me = FakeNode.node(Object.assign({ chain, seed: SEED_ME }, extra || {}));
  const db = MiniSQL.create();
  return { chain, me, db, svc: host({ node: me, db }), page: host({ node: me, db, page: true }) };
}
const blobOf = (name) => V.sealed.find((s) => s.name === name);
function coin(chain, blob, created) {
  chain.mail.push({ coinid: "0x" + (9000 + chain.mail.length).toString(16).padStart(64, "0"), address: "0x434841494E4D41494C", amount: "0.000000001",
    tokenid: "0x00", created: String(created || chain.tip), state: [{ port: 99, type: 1, data: "0x" + blob }] });
}

// ---------------------------------------------------------------- version and the vendored strings
test("lib/version.js is dapp.conf's version", () => {
  const conf = JSON.parse(read("dapp.conf"));
  const h = host({ node: FakeNode.node({ chain: FakeNode.chain(), seed: SEED_ME }), db: MiniSQL.create() });
  assert.equal(h.MM.VERSION, conf.version);
});
test("every English override in lib/strings.js still names a sentence of the vendored panel", () => {
  const src = read("lib/strings.js"), panel = read("vendor/desktop/mail.js") + read("vendor/desktop/paylabel.js");
  const keys = [...src.matchAll(/^\s*(['"])(.+?)\1:/gm)].map((m) => m[2]);
  assert.ok(keys.length >= 5);
  for (const k of keys) assert.ok(panel.includes(k), "missing in vendor/desktop/mail.js: " + k.slice(0, 60));
});

// ---------------------------------------------------------------- crypto interop with the desktop (libsodium)
test("the seed-derived identity, six words and link equal the desktop's", async () => {
  const { svc } = pair();
  const id = await boot(svc);
  assert.equal(id.publicId, V.me.publicId);
  assert.equal(id.words, V.me.phrase);
  assert.equal(id.link, V.me.link);
});
test("desktop-sealed blobs open (text, subject, photo at the renderer cap); one for someone else does not", async () => {
  const { svc, chain } = pair();
  await boot(svc);
  const heard = [];
  svc.engine.on("incoming", (ev) => heard.push(ev));
  for (const s of V.sealed) coin(chain, s.blob);
  chain.tip += 1;
  const fresh = await done(svc.engine.scan);
  assert.equal(fresh, 5, "text + subject + photo + phone-size photo + the stranger's address request shown as a message (P5); notme is not ours");
  const all = svc.store.all();
  for (const name of ["text", "subject", "image", "phoneimage"]) {
    const w = JSON.parse(blobOf(name).wire), m = all.find((x) => x.randomid === w.randomid);
    assert.ok(m, name);
    assert.equal(m.message, w.message); assert.equal(m.subject, w.subject); assert.equal(m.type, w.type);
    if (name === "image") assert.equal(m.image.length, 14000);
    if (name === "phoneimage") assert.equal(m.image, w.image, "a 48 982-byte phone photo, over the desktop's 32 000 cap, arrives whole");
  }
  assert.ok(!all.some((x) => x.randomid === JSON.parse(blobOf("notme").wire).randomid));
  assert.equal(svc.store.metaGet("pa:" + V.peer.publicId), "0x" + "ab".repeat(32), "the pay address is learned from the signed messages");
  assert.equal(heard.length, 1); assert.equal(heard[0].count, 5); assert.equal(heard[0].name, "Peer");
});
test("thread keys, scan depths, payaddr learning and the stored row match the desktop's own functions", () => {
  const h = host({ node: FakeNode.node({ chain: FakeNode.chain(), seed: SEED_ME }), db: MiniSQL.create() });
  const E = h.MM.engine;
  for (const t of V.threadKeys) assert.equal(E.threadKey(t.a, t.b, t.subject), t.hashref);
  for (const [tip, prev, d] of V.depthForGap) assert.equal(E.depthForGap(tip, prev), d);
  for (const [f, t] of V.nextFloorTarget) assert.equal(E.nextFloorTarget(f), t);
  for (const [cur, known, c, hist, want] of V.learnPayaddr) assert.equal(E.learnPayaddr(cur, known, c, hist), want);
  for (const k of Object.keys(V.limits)) assert.equal(E.limits[k], V.limits[k], k);
  const lo = E.localOf({ from: V.peer.publicId, to: V.me.publicId, subject: "S", message: "m", randomid: "r1", date: 1767225600000,
    type: "text", payaddr: "Mx" + "A".repeat(40), fromname: "N", amount: 5, nested: { x: 1 } });
  assert.deepEqual(JSON.parse(JSON.stringify(lo)), V.localOf);
});
test("the desktop opens what this MiniDapp seals (when the donor worktree is on disk)", async (t) => {
  const donor = process.env.DESKTOP_DONOR || path.join(require("node:os").homedir(), "Projects/minima/_worktrees/pd-atomix-0.20.06");
  if (!fs.existsSync(path.join(donor, "node_modules/libsodium-wrappers"))) return t.skip("donor not on disk");
  const mc = require(path.join(donor, "main/mailcrypto.js"));
  const chain = FakeNode.chain(), db = MiniSQL.create();
  const peer = host({ node: FakeNode.node({ chain, seed: SEED_PEER }), db });
  await boot(peer);
  const r = await p(peer.engine.sendMessage, V.me.publicId, { message: "from the MiniDapp", subject: "Hi" });
  const blob = chain.mail[0].state[0].data.slice(2);
  const meDesk = await mc.deriveIdentity(SEED_ME);
  const o = await mc.open(meDesk, blob);
  assert.ok(o && o.valid);
  assert.equal(o.fromPublicId, V.peer.publicId);
  const w = JSON.parse(Buffer.from(o.plaintext).toString("utf8"));
  assert.equal(w.message, "from the MiniDapp"); assert.equal(w.subject, "Hi"); assert.equal(w.to, V.me.publicId); assert.equal(w.randomid, r.randomid);
  assert.deepEqual(Object.keys(w), ["from", "fromname", "to", "subject", "message", "randomid", "date", "type", "payaddr"], "the desktop's wire field order");
});

// ---------------------------------------------------------------- boot gates and the seed
test("READ trust stops at a clear WRITE-permission error, a locked wallet at an unlock error", async () => {
  const a = pair({ writemode: false });
  await assert.rejects(boot(a.svc), (e) => e.code === "permission" && /WRITE permission/.test(e.message));
  const b = pair({ locked: true });
  await assert.rejects(boot(b.svc), (e) => e.code === "locked");
});
test("the seed and phrase never reach SQL, a log, a notification or a comms message", async () => {
  const { svc, page, db, chain } = pair();
  await boot(svc); await boot(page);
  coin(chain, blobOf("text").blob); chain.tip++;
  await done(svc.engine.scan);
  await p(page.engine.sendMessage, V.peer.publicId, { message: "x" });
  const seedHex = SEED_ME.slice(2).toLowerCase();
  const everything = [db.log.join("\n"), svc.logs.join("\n"), page.logs.join("\n"), svc.notes.join("\n"), page.comms.join("\n")].join("\n").toLowerCase();
  assert.ok(!everything.includes(seedHex), "seed found");
  assert.ok(!everything.includes("dummy phrase"), "phrase found");
  // and nothing peer- or user-written reaches SQL as text: every literal is hex or a fixed token
  for (const q of db.log) for (const m of q.matchAll(/'([^']*)'/g)) assert.match(m[1], /^[0-9A-Za-z:_.\-]*$/, q.slice(0, 80));
});

// ---------------------------------------------------------------- sending
test("a message is pinned to the smallest signable covering coin, posted to CHAINMAIL at 0.000000001, and marked sent", async () => {
  const { page, me, chain } = pair();
  await boot(page);
  const local = await p(page.engine.sendMessage, V.peer.publicId, { message: "hello", subject: "" });
  const send = me.log.find((c) => c.startsWith("send "));
  assert.match(send, /^send amount:0\.000000001 address:0x434841494E4D41494C tokenid:0x00 state:\{"99":"0x[0-9a-f]+"\} fromaddress:0xa2a2/);
  assert.equal(chain.mail.length, 1);
  assert.equal(local.status, "sent");
  assert.equal(page.engine.outbox().length, 0);
  assert.equal(page.engine.sent().length, 1);
  assert.equal(page.engine.sent()[0].sentblock, chain.tip);
});
test("pending:true (READ trust) is never success: the message is failed, nothing reached the chain", async () => {
  const { page, me, chain } = pair();
  await boot(page);
  me.queueSends = true;                                  // checkmode said WRITE, but the node queued the send itself
  await assert.rejects(p(page.engine.sendMessage, V.peer.publicId, { message: "x" }), (e) => e.code === "pending");
  assert.equal(chain.mail.length, 0);
  assert.equal(page.engine.outbox()[0].status, "failed");
});
test("a refused send is failed in the Outbox; an oversized blob is refused before anything is posted", async () => {
  const { page, me, chain } = pair();
  await boot(page);
  me.failSend = "Insufficient funds";
  await assert.rejects(p(page.engine.sendMessage, V.peer.publicId, { message: "x" }), /Insufficient funds/);
  assert.equal(page.engine.outbox()[0].status, "failed");
  me.failSend = null;
  await assert.rejects(p(page.engine.sendMessage, V.peer.publicId, { message: "", type: "image", image: "A".repeat(30000) }), /too large/);
  assert.equal(chain.mail.length, 0);
  assert.equal(page.engine.outbox().length, 1, "the oversized one never became a row");
});
test("the cross-context lease: the service gives up while the page holds it; the page waits it out", async () => {
  const { page, svc } = pair();
  await boot(page); await boot(svc);
  const res = await new Promise((r) => page.store.leaseAcquire("aaaa", false, r));
  assert.equal(res.won, true);
  await assert.rejects(p(svc.engine.sendMessage, V.peer.publicId, { message: "x" }), (e) => e.code === "busy");
  setTimeout(() => page.store.leaseRelease("aaaa"), 20);
  const r = await p(page.engine.sendMessage, V.peer.publicId, { message: "y" });
  assert.equal(r.status, "sent");
});
test("audit S1 fault injection: a send whose answer never comes keeps the lease; a second context does NOT sign; ONE chain send", async () => {
  const chain = FakeNode.chain(), node = FakeNode.node({ chain, seed: SEED_ME }), db = MiniSQL.create();
  const a = host({ node, db, page: true, holdSends: true }), b = host({ node, db, page: true });
  await boot(a); await boot(b);
  a.engine.sendMessage(V.peer.publicId, { message: "first" }, () => {});   // signs; its answer never comes
  for (let i = 0; i < 100 && !a.held; i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(a.held, 1, "the first send is outstanding");
  db.sql("UPDATE `mm_lease` SET `ts`=1 WHERE `id`=1");                      // and its heartbeat looks long stale
  await assert.rejects(p(b.engine.sendMessage, V.peer.publicId, { message: "second" }), (e) => e.code === "busy" && /still being signed/.test(e.message));
  assert.equal(chain.mail.length, 1, "one chain send");
  // the service never displaces anyone either
  const svc = host({ node, db });
  await boot(svc);
  await assert.rejects(p(svc.engine.sendMessage, V.peer.publicId, { message: "third" }), (e) => e.code === "busy");
  assert.equal(chain.mail.length, 1);
  a.engine.releaseLease();
});
test("lease rules: an idle holder is displaced after 60 s, a signer only after 30 min of silence; a displaced holder cannot sign", async () => {
  const db = MiniSQL.create(), node = FakeNode.node({ chain: FakeNode.chain(), seed: SEED_ME });
  const h = host({ node, db }); await done(h.store.init);
  const now = Date.now(), acq = (t, ns, at) => new Promise((r) => h.store.leaseAcquire(t, ns, r, at));
  const sig = (t, e, at) => new Promise((r) => h.store.leaseSigning(t, e, r, at));
  const a = await acq("aaaa", false, now);
  assert.equal((await acq("bbbb", false, now + 30000)).won, false, "idle 30 s: not yet");
  const b = await acq("bbbb", false, now + 61000);
  assert.equal(b.won, true, "idle 61 s: displaced");
  assert.equal(await sig("aaaa", a.epoch), false, "the displaced holder's fence fails: it cannot sign");
  assert.equal(await sig("bbbb", b.epoch, now + 61000), true);
  assert.equal((await acq("cccc", false, now + 25 * 60000)).won, false, "a signer, silent 25 min: still held");
  assert.equal((await acq("cccc", true, now + 40 * 60000)).won, false, "a signer is never displaced by time (C1): not by the service");
  assert.equal((await acq("cccc", false, now + 400 * 60000)).won, false, "nor by a page, whatever the clocks say");
});
test("round trip: the page of one node sends, the service of another receives, its page sees it", async () => {
  const chain = FakeNode.chain();
  const peerDb = MiniSQL.create(), meDb = MiniSQL.create();
  const peerNode = FakeNode.node({ chain, seed: SEED_PEER }), meNode = FakeNode.node({ chain, seed: SEED_ME });
  const peerPage = host({ node: peerNode, db: peerDb, page: true }), meSvc = host({ node: meNode, db: meDb }), mePage = host({ node: meNode, db: meDb, page: true });
  await boot(peerPage); await boot(meSvc); await boot(mePage);
  await p(peerPage.engine.sendMessage, V.me.publicId, { message: "round trip", subject: "Topic" });
  chain.tip++;
  assert.equal(await done(meSvc.engine.tick), 1);
  await done(mePage.store.refresh);
  const th = mePage.engine.threads();
  assert.equal(th.length, 1);
  assert.equal(th[0].other, V.peer.publicId); assert.equal(th[0].words, V.peer.phrase); assert.equal(th[0].subject, "Topic"); assert.equal(th[0].unread, 1);
  const msgs = mePage.engine.thread(th[0].hashref);
  assert.equal(msgs[0].message, "round trip");
  assert.equal(mePage.engine.threads()[0].unread, 0, "opening the thread reads it");
  // the sender's Sent row confirms once the receiving tick has passed its block
  chain.tip++;
  const peerSvc = host({ node: peerNode, db: peerDb });
  await boot(peerSvc);
  await done(peerSvc.engine.tick);
  await done(peerPage.store.refresh);
  assert.equal(peerPage.engine.sent()[0].status, "confirmed");
});
test("a reply lands in the same thread on both sides (subject-aware thread key)", async () => {
  const chain = FakeNode.chain();
  const a = host({ node: FakeNode.node({ chain, seed: SEED_PEER }), db: MiniSQL.create() });
  const b = host({ node: FakeNode.node({ chain, seed: SEED_ME }), db: MiniSQL.create() });
  await boot(a); await boot(b);
  const sent = await p(a.engine.sendMessage, V.me.publicId, { message: "q", subject: "S1" });
  chain.tip++; await done(b.engine.tick);
  const back = await p(b.engine.sendMessage, V.peer.publicId, { message: "a", subject: "S1" });
  assert.equal(back.hashref, sent.hashref);
});

// ---------------------------------------------------------------- the store
test("store: dedupe, refresh across contexts, deleteFailed rules, conditional status", async () => {
  const db = MiniSQL.create(), node = FakeNode.node({ chain: FakeNode.chain(), seed: SEED_ME });
  const a = host({ node, db }), b = host({ node, db });
  await done(a.store.init); await done(b.store.init);
  const row = (rid, extra) => Object.assign({ hashref: "ab".repeat(32), randomid: rid, frompublickey: V.me.publicId, topublickey: V.peer.publicId, incoming: false,
    read: true, date: 5, status: "failed", sentblock: 0, type: "text", message: "it's \"quoted\" ' text" }, extra || {});
  assert.equal(await p(a.store.addMessage, row("r1")), true);
  assert.equal(await p(a.store.addMessage, row("r1")), false, "same hashref|randomid");
  assert.equal(await p(b.store.addMessage, row("r1")), false, "stored by the other context: a duplicate key, not an error");
  a.store.addMessage(row("r2", { type: "payment" }));
  a.store.addMessage(row("r3", { incoming: true, status: "received" }));
  a.store.addMessage(row("r4", { status: "sent" }));
  await done(b.store.refresh);
  assert.equal(b.store.all().length, 4);
  assert.equal(b.store.getMessage("ab".repeat(32), "r1").message, "it's \"quoted\" ' text");
  assert.equal(b.store.deleteFailed("ab".repeat(32), "r2"), false, "never a payment");
  assert.equal(b.store.deleteFailed("ab".repeat(32), "r3"), false, "never an incoming one");
  assert.equal(b.store.deleteFailed("ab".repeat(32), "r4"), false, "never one that reached the chain");
  assert.equal(b.store.deleteFailed("ab".repeat(32), "r1"), true);
  await done(a.store.refresh);
  assert.equal(a.store.all().length, 3);
  // a status write conditioned on the old status does nothing when another context already moved it
  b.store.setStatus("ab".repeat(32), "r4", { status: "confirmed" });
  a.store.setStatus("ab".repeat(32), "r4", { status: "failed" }, "posting");
  await done(a.store.refresh);
  assert.equal(a.store.getMessage("ab".repeat(32), "r4").status, "confirmed");
  assert.equal(await done(a.store.freshStatus, "ab".repeat(32), "r4"), "confirmed");
});
test("store: a write made while a refresh is in flight is not undone by it (asynchronous SQL, as in the page)", async () => {
  const db = MiniSQL.create(), node = FakeNode.node({ chain: FakeNode.chain(), seed: SEED_ME });
  const a = host({ node, db, async: true }), other = host({ node, db });
  await done(a.store.init); await done(other.store.init);
  const row = (h, r) => ({ hashref: h.repeat(32), randomid: r, frompublickey: "x", topublickey: "y", incoming: true, read: false, date: 1, status: "received", sentblock: 0, type: "text" });
  await p(other.store.addMessage, row("ee", "o"));          // another context changed mm_msg: this refresh re-reads it
  const r = new Promise((res) => a.store.refresh(res));
  const w = p(a.store.addMessage, row("cd", "z"));           // stored while that read is in flight
  await r; await w;
  assert.ok(a.store.getMessage("cd".repeat(32), "z"), "kept");
  assert.ok(a.store.getMessage("ee".repeat(32), "o"), "and the other context's row arrived");
  await done(a.store.refresh);
  assert.ok(a.store.getMessage("cd".repeat(32), "z"));
});
test("store: a refresh re-reads only what ANOTHER context changed", async () => {
  const db = MiniSQL.create(), node = FakeNode.node({ chain: FakeNode.chain(), seed: SEED_ME });
  const a = host({ node, db }), b = host({ node, db });
  await done(a.store.init); await done(b.store.init);
  const reads = () => db.log.filter((q) => /^SELECT .* FROM `mm_(msg|meta|contact)`$/.test(q)).length;
  a.store.metaSet("x", 1);
  let before = reads(); await done(a.store.refresh);
  assert.equal(reads(), before, "its own writes: nothing re-read");
  b.store.metaSet("y", 2);
  before = reads(); await done(a.store.refresh);
  assert.equal(reads(), before + 1, "the other context's meta write: meta re-read, messages and contacts not");
  assert.equal(a.store.metaGet("y"), 2);
});
test("a gap left by a shut app is closed by the backfill; Fetch older mail walks further; a refused depth halves", async () => {
  const { svc, me, chain } = pair();
  await boot(svc);
  chain.tip = 10000;
  coin(chain, blobOf("text").blob, 9990);
  await done(svc.engine.tick);
  assert.equal(svc.store.metaGet("scanned_tip_block"), 10000);
  coin(chain, blobOf("subject").blob, 11000);       // arrived while the app was shut, below the next live window
  coin(chain, blobOf("image").blob, 8000);          // long before this install's first scan
  chain.tip = 13000;
  await done(svc.engine.tick);                      // live pass (1024 blocks): the hole below it is remembered
  assert.equal(svc.engine.backfillStatus().active, true);
  for (let i = 0; i < 20 && svc.engine.backfillStatus().active; i++) await done(svc.engine.tick);   // windows down through the hole
  assert.ok(svc.store.all().some((m) => m.subject === "Lunch"), "the message in the gap was recovered");
  assert.equal(svc.store.metaGet("mail_floor_block"), 9968, "the hole closed: the floor joined the older coverage");
  assert.ok(me.log.filter((c) => / coinage:/.test(c)).every((c) => { const d = +/depth:(\d+)/.exec(c)[1], a = +/coinage:(\d+)/.exec(c)[1]; return d - a < 512; }),
    "each backfill request lists only the window it still needs");
  assert.ok(!svc.store.all().some((m) => m.type === "image"), "older history waits for Fetch older mail");
  svc.engine.startBackfill();
  for (let i = 0; i < 40 && svc.engine.backfillStatus().active; i++) await done(svc.engine.tick);
  assert.ok(svc.store.all().some((m) => m.type === "image"), "the sweep reached block 8000");
  assert.equal(svc.engine.backfillStatus().done, true);
  me.refuseDepthOver = 20;                          // a node that refuses the window: the pass halves and says so
  chain.tip = 13100;
  await done(svc.engine.tick);
  assert.ok(svc.logs.some((l) => /MM-W-DEPTH-REFUSED 108>13/.test(l)), svc.logs.join("|"));
  assert.equal(svc.engine.status().scannedTip, 13100);
});
test("a send left Posting by a dead page is failed by the service after 10 minutes of ITS attempt; a seen coin confirms instead (W6 / S7)", async () => {
  const { page, svc, chain } = pair();
  await boot(page); await boot(svc);
  const h = page.MM.engine.threadKey(V.me.publicId, V.peer.publicId, "");
  const old = Date.now() - 11 * 60 * 1000;
  const row = (rid, extra) => Object.assign({ hashref: h, randomid: rid, frompublickey: V.me.publicId, topublickey: V.peer.publicId, incoming: false, read: true,
    date: old, status: "posting", sentblock: 1, type: "text", message: "m" }, extra);
  await p(page.store.addMessage, row("old", { postingSince: old }));
  await p(page.store.addMessage, row("pay", { postingSince: old, type: "payment" }));
  await p(page.store.addMessage, row("retrying", { postingSince: Date.now() }));                 // an old message whose Retry just started
  // a stale posting whose coin IS on chain: confirmed, not failed
  const sent = await p(page.engine.sendMessage, V.peer.publicId, { message: "on chain" });
  page.store.setStatus(sent.hashref, sent.randomid, { status: "posting", postingSince: old });
  chain.tip++;
  await done(svc.engine.tick);
  await done(page.store.refresh);
  const st = (rid) => page.store.getMessage(h, rid).status;
  assert.equal(st("old"), "failed");
  assert.equal(st("pay"), "posting", "never a payment");
  assert.equal(st("retrying"), "posting", "a Retry in flight is not flipped");
  assert.equal(page.store.getMessage(sent.hashref, sent.randomid).status, "confirmed");
});
test("S7: 'confirmed' only once the message's own coin is seen on chain, at that coin's block", async () => {
  const { page, svc, chain, me } = pair();
  await boot(page); await boot(svc);
  me.failSend = null;
  const sent = await p(page.engine.sendMessage, V.peer.publicId, { message: "x" });
  const coinOf = chain.mail.pop();                                   // submitted, but the coin is not on chain yet
  for (let i = 0; i < 5; i++) { chain.tip++; await done(svc.engine.tick); }
  await done(page.store.refresh);
  assert.equal(page.store.getMessage(sent.hashref, sent.randomid).status, "sent", "height alone proves nothing");
  coinOf.created = String(chain.tip + 1); chain.mail.push(coinOf); chain.tip++;
  await done(svc.engine.tick); await done(page.store.refresh);
  const m = page.store.getMessage(sent.hashref, sent.randomid);
  assert.equal(m.status, "confirmed"); assert.equal(m.sentblock, chain.tip);
});
test("W5: two pages retrying one failed message post it once; Retry after a Delete in another page posts nothing", async () => {
  const chain = FakeNode.chain(), node = FakeNode.node({ chain, seed: SEED_ME }), db = MiniSQL.create();
  const a = host({ node, db, page: true, async: true }), b = host({ node, db, page: true, async: true });
  await boot(a); await boot(b);
  node.failSend = "nope";
  await assert.rejects(p(a.engine.sendMessage, V.peer.publicId, { message: "twice?" }));
  node.failSend = null;
  await done(b.store.refresh);
  const m = a.engine.outbox()[0];
  const results = await Promise.allSettled([p(a.engine.retrySend, m.hashref, m.randomid), p(b.engine.retrySend, m.hashref, m.randomid)]);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1, "one Retry owns the attempt");
  assert.equal(chain.mail.length, 1, "one post");
  // Delete in one page while the other still shows the row as failed
  node.failSend = "nope";
  await assert.rejects(p(a.engine.sendMessage, V.peer.publicId, { message: "deleted" }));
  node.failSend = null;
  await done(b.store.refresh);
  const d = a.engine.outbox().find((x) => x.message === "deleted");
  assert.equal(await p(b.engine.discardFailed, d.hashref, d.randomid), true);
  await assert.rejects(p(a.engine.retrySend, d.hashref, d.randomid), /no longer in the Outbox/);
  assert.equal(chain.mail.length, 1, "nothing posted for the deleted row");
  // a conditional write that did not apply does not show in the mirror
  const ok = await new Promise((r) => a.store.setStatus(m.hashref, m.randomid, { status: "failed" }, "posting", (e, applied) => r(applied)));
  assert.equal(ok, false);
  assert.notEqual(a.store.getMessage(m.hashref, m.randomid).status, "failed");
});
test("resolveDetail: a contact link or a whole key resolves; known six words resolve; unknown words say so", async () => {
  const { page } = pair();
  await boot(page);
  assert.equal((await p(page.engine.resolveDetail, V.peer.link)).key, V.peer.publicId);
  assert.equal((await p(page.engine.resolveDetail, V.peer.publicId.toUpperCase().replace("0X", "0x"))).key, V.peer.publicId);
  assert.equal((await p(page.engine.resolveDetail, V.peer.publicId + "|Mx123")).key, V.peer.publicId);
  await assert.rejects(p(page.engine.resolveDetail, V.peer.phrase), /No published address/);
  await p(page.engine.sendMessage, V.peer.publicId, { message: "x" });
  const d = await p(page.engine.resolveDetail, V.peer.phrase.split("-").join(" "));
  assert.equal(d.key, V.peer.publicId); assert.equal(d.via, "sent");
});

// ---------------------------------------------------------------- six words: cards, beacons, the notice, confirmation
function beaconCount(chain) { return chain.beacons.length; }
test("the signed card is the desktop's, byte for byte", async () => {
  const { svc } = pair();
  await boot(svc);
  const id = svc.engine.myIdentity();
  assert.equal(id.words, V.cards.me.phrase);
  const card = svc.MM.addr.card(svc.AX.identity.fromSeed(V.seeds.me, "minima-comms"));
  assert.deepEqual(JSON.parse(JSON.stringify(card)), V.cards.me);
  assert.equal(svc.MM.addr.verify(V.cards.peer.key, V.cards.peer.sig, V.cards.peer.phrase), true);
  assert.equal(svc.MM.addr.verify(V.cards.peer.key, V.cards.me.sig, V.cards.peer.phrase), false);
});
test("nothing is published before the one-time notice; answered, the service posts the card and the page sees it", async () => {
  const { svc, page, chain, me } = pair();
  await boot(svc); await boot(page);
  assert.equal(await p(page.engine.publishNoticeDue), true);
  assert.equal(page.engine.myIdentity().published, false);
  chain.tip++; await done(svc.engine.tick);
  assert.equal(beaconCount(chain), 0, "the notice is owed: no post");
  await p(page.engine.answerPublishNotice, true);
  await done(svc.engine.renewNow);                    // what service.js runs for the page's request: no manual refresh (audit S9)
  assert.equal(beaconCount(chain), 1);
  const b = chain.beacons[0], st = {};
  b.state.forEach((v) => { st[v.port] = v.data; });
  assert.equal(st[0], svc.MM.addr.tag(V.me.phrase));
  assert.equal(st[1].toLowerCase(), V.me.publicId);
  assert.equal(st[2].toLowerCase(), "0x" + V.cards.me.sig);
  assert.match(me.log.filter((c) => c.includes("0x4D41494C4144445231")).pop(), /^send amount:0\.000000001 address:0x4D41494C4144445231 tokenid:0x00 state:.* fromaddress:0x[0-9a-f]{64}$/);
  const proof = await p(page.engine.checkOwnBeacon);
  assert.equal(proof.block, chain.tip);
  await done(page.store.refresh);
  assert.equal(page.engine.myIdentity().published, true);
  await done(svc.engine.renewBeacons);
  assert.equal(beaconCount(chain), 1, "renewed at most every four hours, and not while the chain shows it");
  // another install of the same identity finds it on chain: not asked again
  const other = host({ node: me, db: MiniSQL.create() });
  await boot(other);
  assert.equal(await p(other.engine.publishNoticeDue), false);
  assert.equal(other.store.metaGet("mail-address-notice:" + V.me.publicId), "published-before");
});
test("declining the notice turns publication off for good, until it is turned on", async () => {
  const { svc, page, chain } = pair();
  await boot(svc); await boot(page);
  const id = await p(page.engine.answerPublishNotice, false);
  assert.equal(id.published, false);
  await done(svc.engine.renewNow);
  assert.equal(beaconCount(chain), 0);
  await p(page.engine.setPublication, V.me.publicId, true);
  await done(svc.engine.renewNow);
  assert.equal(beaconCount(chain), 1);
});
test("six words resolve from a beacon; the first send to that key waits for the whole key to be confirmed", async () => {
  const chain = FakeNode.chain();
  const peerNode = FakeNode.node({ chain, seed: SEED_PEER }), peerDb = MiniSQL.create();
  const peerSvc = host({ node: peerNode, db: peerDb }), peerPage = host({ node: peerNode, db: peerDb, page: true });
  await boot(peerSvc); await boot(peerPage);
  await p(peerPage.engine.answerPublishNotice, true);
  await done(peerSvc.engine.renewNow);
  chain.tip += 5;
  const mePage = host({ node: FakeNode.node({ chain, seed: SEED_ME }), db: MiniSQL.create(), page: true });
  await boot(mePage);
  const d = await p(mePage.engine.resolveDetail, V.peer.phrase);
  assert.equal(d.key, V.peer.publicId); assert.equal(d.via, "beacon"); assert.equal(d.confirm, true);
  assert.equal(d.first, chain.tip - 5); assert.equal(d.tip, chain.tip);
  await assert.rejects(p(mePage.engine.sendMessage, d.key, { message: "hi" }), /Confirm the recipient/);
  await p(mePage.engine.confirmRecipient, d.key);
  assert.equal((await p(mePage.engine.sendMessage, d.key, { message: "hi" })).status, "sent");
  assert.equal((await p(mePage.engine.resolveDetail, V.peer.phrase)).confirm, false, "confirmed once, remembered");
});
test("a beacon whose key does not belong to the words, or whose signature fails, is ignored", async () => {
  const { page, chain } = pair();
  await boot(page);
  const tag = page.MM.addr.tag(V.peer.phrase);
  chain.beacons.push({ coinid: "0x01", address: "0x4D41494C4144445231", amount: "0.000000001", tokenid: "0x00", created: String(chain.tip),
    state: [{ port: 0, data: tag }, { port: 1, data: V.me.publicId }, { port: 2, data: "0x" + V.cards.me.sig }] });
  chain.beacons.push({ coinid: "0x02", address: "0x4D41494C4144445231", amount: "0.000000001", tokenid: "0x00", created: String(chain.tip),
    state: [{ port: 0, data: tag }, { port: 1, data: V.peer.publicId }, { port: 2, data: "0x" + V.cards.me.sig }] });
  await assert.rejects(p(page.engine.resolveDetail, V.peer.phrase), /No published address/);
});
test("a contact's card can be relayed once it is found on chain; a stranger's cannot", async () => {
  const chain = FakeNode.chain();
  const peerNode = FakeNode.node({ chain, seed: SEED_PEER }), peerDb = MiniSQL.create();
  const peerSvc = host({ node: peerNode, db: peerDb });
  await boot(peerSvc);
  await p(peerSvc.engine.answerPublishNotice, true);
  await done(peerSvc.engine.renewBeacons);
  const mePage = host({ node: FakeNode.node({ chain, seed: SEED_ME }), db: MiniSQL.create(), page: true });
  await boot(mePage);
  await assert.rejects(p(mePage.engine.setPublication, V.peer.publicId, true), /verified contact card/);
  mePage.store.addContact(V.peer.publicId, "Peer");
  await p(mePage.engine.setPublication, V.peer.publicId, true);
  assert.equal(mePage.engine.contacts()[0].published, true);
});

// ---------------------------------------------------------------- Outbox / Retry / Delete, archive, contacts, name, theme
test("Retry re-posts a failed message with the SAME randomid; the recipient keeps one copy", async () => {
  const chain = FakeNode.chain();
  const meNode = FakeNode.node({ chain, seed: SEED_ME });
  const page = host({ node: meNode, db: MiniSQL.create(), page: true });
  await boot(page);
  meNode.failSend = "Insufficient funds";
  await assert.rejects(p(page.engine.sendMessage, V.peer.publicId, { message: "again", subject: "S" }));
  const m = page.engine.outbox()[0];
  assert.equal(m.status, "failed");
  meNode.failSend = null;
  assert.equal(await p(page.engine.retrySend, m.hashref, m.randomid), true);
  assert.equal(page.engine.outbox().length, 0);
  assert.equal(page.engine.sent()[0].randomid, m.randomid);
  // the same coin twice (a retry of a send that did land) is one message on the other side
  chain.mail.push(JSON.parse(JSON.stringify(chain.mail[0])));
  chain.mail[1].coinid = "0x" + "99".repeat(32);
  const peer = host({ node: FakeNode.node({ chain, seed: SEED_PEER }), db: MiniSQL.create() });
  await boot(peer);
  chain.tip++;
  assert.equal(await done(peer.engine.tick), 1);
  assert.equal(peer.store.all().length, 1);
});
test("Retry refuses a row that is no longer failed in SQL (another context moved it) and posts nothing", async () => {
  const { page, svc, me, chain } = pair();
  await boot(page); await boot(svc);
  me.failSend = "nope";
  await assert.rejects(p(page.engine.sendMessage, V.peer.publicId, { message: "x" }));
  me.failSend = null;
  const m = page.engine.outbox()[0];
  await done(svc.store.refresh);
  svc.store.deleteFailed(m.hashref, m.randomid);        // Delete ran in the other context; this page's mirror still shows it
  await assert.rejects(p(page.engine.retrySend, m.hashref, m.randomid), /no longer in the Outbox/);
  assert.equal(chain.mail.length, 0);
  await assert.rejects(p(page.engine.retrySend, "00".repeat(32), "nothing"), /no longer in the Outbox/);
});
test("Delete takes only an outgoing, failed, non-payment message", async () => {
  const { page, me } = pair();
  await boot(page);
  me.failSend = "nope";
  await assert.rejects(p(page.engine.sendMessage, V.peer.publicId, { message: "x" }));
  const m = page.engine.outbox()[0];
  page.store.addMessage(Object.assign({}, m, { randomid: "pay1", type: "payment", status: "failed" }));
  await assert.rejects(p(page.engine.discardFailed, m.hashref, "pay1"), /Only a message that failed/);
  assert.equal(await p(page.engine.discardFailed, m.hashref, m.randomid), true);
  assert.equal(page.engine.outbox().length, 1, "the payment row stays");
});
test("archive, delete a thread, contacts (add from a share string, rename, remove), display name and theme", async () => {
  const chain = FakeNode.chain();
  const peer = host({ node: FakeNode.node({ chain, seed: SEED_PEER }), db: MiniSQL.create() });
  const me = host({ node: FakeNode.node({ chain, seed: SEED_ME }), db: MiniSQL.create(), page: true });
  await boot(peer); await boot(me);
  await p(me.engine.setName, "Barry");
  const sent = await p(me.engine.sendMessage, V.peer.publicId, { message: "named" });
  chain.tip++; await done(peer.engine.tick);
  assert.equal(peer.store.all()[0].fromname, "Barry", "the name travels on the wire");
  await p(me.engine.setArchived, sent.hashref, true);
  assert.equal(me.engine.threads().length, 0); assert.equal(me.engine.archivedThreads().length, 1);
  await p(me.engine.setArchived, sent.hashref, false);
  assert.equal(me.engine.threads().length, 1);
  await p(me.engine.deleteThread, sent.hashref);
  assert.equal(me.engine.threads().length, 0);
  const payaddr = "Mx" + "B".repeat(60);
  await p(me.engine.addContact, V.peer.publicId + "|" + payaddr, "Peer");
  assert.equal(me.engine.contacts()[0].username, "Peer");
  assert.equal(me.engine.contacts()[0].words, V.peer.phrase);
  assert.equal(me.store.metaGet("pa:" + V.peer.publicId), payaddr);
  await p(me.engine.renameContact, V.peer.publicId, "  Pat  ");
  assert.equal(me.engine.contacts()[0].username, "Pat");
  await p(me.engine.removeContact, V.peer.publicId);
  assert.equal(me.engine.contacts().length, 0);
  assert.equal((await p(me.engine.setTheme, "dark")).theme, "dark");
  assert.equal((await p(me.engine.setTheme, "anything")).theme, "light");
});

// ---------------------------------------------------------------- photos
test("a photo as big as the phone sends (sealed just under 49 000 bytes) goes through the MDS command path and arrives whole", async () => {
  const chain = FakeNode.chain();
  const meNode = FakeNode.node({ chain, seed: SEED_ME });
  const me = host({ node: meNode, db: MiniSQL.create(), page: true });
  const peer = host({ node: FakeNode.node({ chain, seed: SEED_PEER }), db: MiniSQL.create() });
  await boot(me); await boot(peer);
  const img = JSON.parse(blobOf("phoneimage").wire).image;
  await p(me.engine.sendMessage, V.peer.publicId, { message: "", subject: "", type: "image", image: img });
  const command = meNode.log.find((c) => c.startsWith("send "));
  const sealedBytes = (/"99":"0x([0-9a-f]+)"/.exec(command)[1].length) / 2;
  assert.ok(sealedBytes > 48000 && sealedBytes <= 49000, "sealed " + sealedBytes);
  assert.ok(command.length < 100000, "under AX.mds.cmd's 100 000-character guard: " + command.length);
  chain.tip++;
  assert.equal(await done(peer.engine.tick), 1);
  const got = peer.store.all()[0];
  assert.equal(got.type, "image"); assert.equal(got.image, img);
  // one character more than fits is refused before anything is signed
  await assert.rejects(p(me.engine.sendMessage, V.peer.publicId, { message: "", type: "image", image: img + "A".repeat(40) }), /too large/);
  assert.equal(chain.mail.length, 1);
});

// ---------------------------------------------------------------- the store's queue (audit W1 / S5)
test("store queue: a throwing callback is reported and skipped; async answers keep order; an answer that never comes is freed", async () => {
  const db = MiniSQL.create(), node = FakeNode.node({ chain: FakeNode.chain(), seed: SEED_ME });
  for (const async of [false, true]) {
    const h = host({ node, db, async });
    await done(h.store.init);
    const order = [];
    await new Promise((res) => {
      h.store.exec("SELECT `k` FROM `mm_meta`", () => { order.push(1); throw new Error("boom"); });
      h.store.exec("SELECT `k` FROM `mm_meta`", () => order.push(2));
      h.store.exec("SELECT `k` FROM `mm_meta`", () => { order.push(3); res(); });
    });
    assert.deepEqual(order, [1, 2, 3]);
    assert.ok(h.logs.includes("MM-E-SQLCB"));
    assert.ok(h.store._idle());
  }
  // a statement whose answer never comes: the watchdog frees the queue after 5 minutes
  let hold = false;
  const stuck = host({ node, db });
  const st = stuck.MM.store.create((q, cb) => { if (hold && /mm_contact/.test(q)) return; cb(db.sql(q)); }, () => {});
  await done(st.init.bind(null));
  hold = true;
  st.exec("SELECT * FROM `mm_contact`", () => {});
  let ran = false; st.exec("SELECT `k` FROM `mm_meta`", () => { ran = true; });
  assert.equal(ran, false);
  assert.equal(st.watchdog(Date.now() + 60000), false, "not before five minutes");
  assert.equal(st.watchdog(Date.now() + 6 * 60000), true);
  assert.equal(ran, true);
});

// ---------------------------------------------------------------- write first, then act (audit S3)
test("a failed outgoing INSERT sends nothing; a failed incoming INSERT does not move the cursor and is retried", async () => {
  const { page, svc, db, chain } = pair();
  await boot(page); await boot(svc);
  db.failNext(/^INSERT INTO `mm_msg`/);
  await assert.rejects(p(page.engine.sendMessage, V.peer.publicId, { message: "x" }), (e) => e.code === "MM-E-SAVE");
  assert.equal(chain.mail.length, 0, "nothing reached the chain");
  assert.equal(db.sql("SELECT `hashref` FROM `mm_msg`").rows.length, 0);
  // incoming
  chain.tip = 1100; coin(chain, blobOf("text").blob);
  db.failNext(/^INSERT INTO `mm_msg`/);
  await done(svc.engine.tick);
  assert.equal(db.sql("SELECT `hashref` FROM `mm_msg`").rows.length, 0);
  assert.notEqual(svc.store.metaGet("scanned_tip_block"), 1100, "the cursor did not pass the unstored message");
  chain.tip = 1101;
  await done(svc.engine.tick);
  assert.equal(db.sql("SELECT `hashref` FROM `mm_msg`").rows.length, 1, "stored on the next pass");
  assert.equal(svc.store.metaGet("scanned_tip_block"), 1101);
});

// ---------------------------------------------------------------- receive work is bounded (audit W2 / S6, I4, I8)
function countOpens(h) { let n = 0; const real = h.AX.sodium.sealOpen; h.AX.sodium.sealOpen = function () { n++; return real.apply(null, arguments); }; return () => n; }
test("many outputs carrying one blob are opened once; an oversized blob or a non-MINIMA coin is never opened", async () => {
  const { svc, chain } = pair();
  await boot(svc);
  const opens = countOpens(svc);
  chain.tip = 2000;
  for (let i = 0; i < 50; i++) coin(chain, blobOf("text").blob);
  coin(chain, "ab".repeat(49001));                                             // over any sender's cap
  chain.mail.push(Object.assign(JSON.parse(JSON.stringify(chain.mail[0])), { coinid: "0x" + "77".repeat(32), tokenid: "0x" + "12".repeat(32),
    state: [{ port: 99, data: "0x" + blobOf("subject").blob }] }));            // a token coin at the mail address
  await done(svc.engine.tick);
  assert.equal(opens(), 1, "one decryption for 50 copies, none for the oversized blob or the token coin");
  assert.equal(svc.store.all().length, 1);
  chain.tip++; await done(svc.engine.tick);
  assert.equal(opens(), 1, "and never again on the next pass");
});
test("a flood is opened at most 25 per tick, carried over, and the cursor moves only when all of it is done", async () => {
  const { svc, chain } = pair();
  await boot(svc);
  chain.tip = 3000;
  await done(svc.engine.tick);                                                 // cursor at 3000
  const fs = require("node:fs"), os = require("node:os"), f = path.join(os.tmpdir(), "mm-flood-" + process.pid + ".json");
  require("node:child_process").execFileSync("node", [path.join(ROOT, "test/gen_flood.cjs"), "60", f]);
  const flood = JSON.parse(fs.readFileSync(f, "utf8")); fs.unlinkSync(f);
  chain.tip = 3001;
  flood.forEach((b) => coin(chain, b));
  const opens = countOpens(svc);
  await done(svc.engine.tick);
  assert.equal(opens(), 25);
  assert.equal(svc.store.metaGet("scanned_tip_block"), 3000, "not past a window with blobs still queued");
  await done(svc.engine.tick); await done(svc.engine.tick);
  assert.equal(svc.store.all().length, 60);
  assert.equal(opens(), 60, "each opened exactly once");
  assert.equal(svc.store.metaGet("scanned_tip_block"), 3001);
});
test("I4 / I8: the sender id is compared as written (the desktop's verdicts); an odd randomid is refused", async () => {
  const { svc, chain } = pair();
  await boot(svc);
  for (const c of V.caseVectors) coin(chain, c.blob);
  chain.tip++; await done(svc.engine.tick);
  for (const c of V.caseVectors) assert.equal(svc.store.all().some((m) => m.message === "case " + c.name), c.desktopAccepts, c.name);
  // a validly signed message whose randomid is not 64 hex characters (e.g. odd unicode) is not stored
  const h = host({ node: FakeNode.node({ chain, seed: SEED_PEER }), db: MiniSQL.create() });
  await boot(h);
  const wire = JSON.stringify({ from: V.peer.publicId, fromname: "", to: V.me.publicId, subject: "", message: "odd id", randomid: "\u202e" + "x", date: 1, type: "text", payaddr: "" });
  const peerId = h.AX.identity.fromSeed(SEED_PEER, "minima-comms");
  coin(chain, h.AX.identity.seal(peerId, V.me.publicId, h.AX.hex.utf8(wire)));
  chain.tip++; await done(svc.engine.tick);
  assert.ok(!svc.store.all().some((m) => m.message === "odd id"));
});

// ---------------------------------------------------------------- bounded storage (audit W3 / S6)
test("eviction: unsolicited threads go before threads the owner wrote in, oldest by arrival; a future date is not believed", async () => {
  const db = MiniSQL.create(), node = FakeNode.node({ chain: FakeNode.chain(), seed: SEED_ME });
  const h = host({ node, db, limits: { maxMessages: 4 } });
  await done(h.store.init);
  const row = (hh, rid, extra) => Object.assign({ hashref: hh.repeat(32), randomid: rid, frompublickey: "p", topublickey: "me", incoming: true, read: false, date: 1, status: "received", sentblock: 0, type: "text", message: "m" }, extra || {});
  await p(h.store.addMessage, row("aa", "mine-out", { incoming: false, frompublickey: "me", topublickey: "p", status: "sent" }));   // the owner wrote here
  await p(h.store.addMessage, row("aa", "mine-in"));
  await p(h.store.addMessage, row("bb", "junk1", { date: 9e15 }));                     // a "future" date chosen by a sender
  await p(h.store.addMessage, row("bb", "junk2", { date: 9e15 }));
  await p(h.store.addMessage, row("cc", "new"));
  const left = h.store.all().map((m) => m.randomid).sort();
  assert.deepEqual(left, ["junk2", "mine-in", "mine-out", "new"], "the oldest unsolicited arrival went first, whatever its date");
  // the engine shows a future-dated message at its arrival time
  const { svc, chain } = pair();
  await boot(svc);
  const peerId = svc.AX.identity.fromSeed(SEED_PEER, "minima-comms");
  const wire = JSON.stringify({ from: V.peer.publicId, fromname: "", to: V.me.publicId, subject: "", message: "from the future", randomid: "c3".repeat(32), date: 9e15, type: "text", payaddr: "" });
  coin(chain, svc.AX.identity.seal(peerId, V.me.publicId, svc.AX.hex.utf8(wire)));
  chain.tip++; await done(svc.engine.tick);
  const m = svc.store.all().find((x) => x.message === "from the future");
  assert.ok(m.date <= Date.now() && m.claimeddate > Date.now(), "shown at arrival, the claim kept");
});
test("pay addresses learned from mail are bounded; contacts' and correspondents' are kept", async () => {
  const { svc } = pair();
  await boot(svc);
  for (let i = 0; i < 250; i++) { svc.store.metaSet("pa:0x" + String(i).padStart(128, "0"), "Mx" + "A".repeat(50)); svc.store.metaSet("pad:0x" + String(i).padStart(128, "0"), i); }
  svc.store.addContact("0x" + "0".repeat(128), "kept");
  svc.store.metaSet("pa:0x" + "0".repeat(128), "Mx" + "B".repeat(50)); svc.store.metaSet("pad:0x" + "0".repeat(128), -1);
  await done(svc.engine.tick);
  const pas = svc.store.metaKeys("pa:");
  assert.equal(pas.length, 201, "200 newest + the contact");
  assert.ok(pas.includes("pa:0x" + "0".repeat(128)));
  assert.ok(pas.includes("pa:0x" + String(249).padStart(128, "0")) && !pas.includes("pa:0x" + String(10).padStart(128, "0")));
});

test("W4: a contact added by six words found on chain needs the whole key confirmed first", async () => {
  const chain = FakeNode.chain();
  const peerSvc = host({ node: FakeNode.node({ chain, seed: SEED_PEER }), db: MiniSQL.create() });
  await boot(peerSvc);
  await p(peerSvc.engine.answerPublishNotice, true);
  await done(peerSvc.engine.renewBeacons);
  const me = host({ node: FakeNode.node({ chain, seed: SEED_ME }), db: MiniSQL.create(), page: true });
  await boot(me);
  await assert.rejects(p(me.engine.addContact, V.peer.phrase, "Peer"), (e) => e.code === "confirm" && e.detail.key === V.peer.publicId);
  assert.equal(me.engine.contacts().length, 0);
  await assert.rejects(p(me.engine.sendMessage, V.peer.publicId, { message: "x" }), /Confirm the recipient/, "and is still not trusted for sending");
  await p(me.engine.confirmRecipient, V.peer.publicId);
  await p(me.engine.addContact, V.peer.phrase, "Peer");
  assert.equal(me.engine.contacts()[0].publicId, V.peer.publicId);
});

// ---------------------------------------------------------------- Pending-list reconciliation (audit W7)
test("W7: a message queued for approval is failed with its Pending uid; approval makes it sent; Retry waits while it is queued", async () => {
  const { page, svc, me, chain } = pair();
  await boot(page); await boot(svc);
  me.queueSends = true;                                  // WRITE trust revoked between checkmode and the send
  await assert.rejects(p(page.engine.sendMessage, V.peer.publicId, { message: "queued" }), (e) => e.code === "pending");
  const m = page.engine.outbox()[0];
  assert.equal(m.status, "failed"); assert.ok(m.puid);
  await assert.rejects(p(page.engine.retrySend, m.hashref, m.randomid), /waiting for approval/);
  assert.equal(chain.mail.length, 0);
  me.queueSends = false;
  const ev = me.decide(m.puid, true);                    // the owner approves it in the Pending list: it posts
  assert.equal(chain.mail.length, 1);
  await done(svc.engine.onPending, ev);
  await done(page.store.refresh);
  assert.equal(page.store.getMessage(m.hashref, m.randomid).status, "sent", "reflected as sent, not left failed");
  // a denied one stays failed and its Retry is free again
  me.queueSends = true;
  await assert.rejects(p(page.engine.sendMessage, V.peer.publicId, { message: "denied" }));
  me.queueSends = false;
  const d = page.engine.outbox().find((x) => x.message === "denied");
  await done(svc.engine.onPending, me.decide(d.puid, false));
  await done(page.store.refresh);
  assert.equal(page.store.getMessage(d.hashref, d.randomid).status, "failed");
  assert.equal(await p(page.engine.retrySend, d.hashref, d.randomid), true);
});
test("W7: a beacon queued for approval is never stuck: a denial or a vanished Pending entry frees the card to be posted again", async () => {
  const { page, svc, me, chain } = pair();
  await boot(page); await boot(svc);
  await p(page.engine.answerPublishNotice, true);
  me.queueSends = true;
  await done(svc.engine.renewNow);
  const job = () => svc.store.metaGet("mail-address-publications")[V.me.publicId];
  assert.equal(job().pending, true); assert.ok(job().puid);
  assert.equal(chain.beacons.length, 0);
  await done(svc.engine.onPending, me.decide(job().puid, false));    // denied
  assert.equal(job().pending, false);
  me.queueSends = false;
  await done(svc.engine.renewNow);
  assert.equal(chain.beacons.length, 1, "posted once trust is back");
  // the other path: the Pending entry vanished while the service was away (no MDS_PENDING seen)
  const { page: p2, svc: s2, me: n2, chain: c2 } = pair();
  await boot(p2); await boot(s2);
  await p(p2.engine.answerPublishNotice, true);
  n2.queueSends = true; await done(s2.engine.renewNow);
  const uid = s2.store.metaGet("mail-address-publications")[V.me.publicId].puid;
  delete n2.pendingUids[uid]; n2.queueSends = false;
  const pubs = s2.store.metaGet("mail-address-publications"); pubs[V.me.publicId].next = 0; s2.store.metaSet("mail-address-publications", pubs);
  await done(s2.engine.renewNow);                        // checkpending: gone -> freed
  await done(s2.engine.renewNow);
  assert.equal(c2.beacons.length, 1);
});

// ---------------------------------------------------------------- identity lifecycle (audit W9 / S10)
test("W9: a different seed on the same database stops the old card, re-asks the notice, restarts cursors, hides old threads", async () => {
  const chain = FakeNode.chain(), db = MiniSQL.create();
  const a = host({ node: FakeNode.node({ chain, seed: SEED_ME }), db, page: true });
  await boot(a);
  await p(a.engine.answerPublishNotice, true);
  await p(a.engine.sendMessage, V.peer.publicId, { message: "old identity's mail" });
  a.store.metaSet("scanned_tip_block", 999);
  // the wallet is restored to another seed; Mail boots again on the same MDS database
  const b = host({ node: FakeNode.node({ chain, seed: "0x" + "33".repeat(32) }), db, page: true });
  await boot(b);
  const newId = b.engine.myIdentity().publicId;
  assert.ok(newId !== V.me.publicId && newId !== V.peer.publicId);
  assert.equal(b.store.metaGet("mm-owner"), newId);
  assert.deepEqual(b.store.metaGet("mail-address-publications")[V.me.publicId], undefined, "the old card is no longer published");
  assert.equal(await p(b.engine.publishNoticeDue), true, "the notice is asked again for the new identity");
  assert.equal(b.store.metaGet("scanned_tip_block"), undefined, "history is read again for the new identity");
  assert.equal(b.engine.threads().length, 0, "the old identity's threads are hidden");
  assert.equal(b.store.all().length, 1, "but not deleted");
});
test("S10: a locked wallet or revoked WRITE trust drops the keys: no decrypting, no notifying, no sending, until trust returns", async () => {
  const { svc, page, me, chain } = pair();
  await boot(svc); await boot(page);
  const heard = []; svc.engine.on("incoming", (e) => heard.push(e));
  const opens = countOpens(svc);
  me.writemode = false;
  coin(chain, blobOf("text").blob); chain.tip++;
  await done(svc.engine.tick);
  assert.equal(svc.engine.ready(), false, "the service dropped its keys");
  assert.equal(opens(), 0); assert.equal(heard.length, 0);
  me.writemode = true; me.locked = true;
  await assert.rejects(p(page.engine.sendMessage, V.peer.publicId, { message: "x" }), (e) => e.code === "locked");
  assert.equal(page.engine.ready(), false);
  assert.equal(chain.mail.length, 1, "nothing sent");
  me.locked = false;
  await boot(svc);
  chain.tip++; await done(svc.engine.tick);
  assert.equal(svc.store.all().length, 1, "after trust returns the message is received");
});

test("malformed coins (fuzz): nothing throws, nothing is stored, and the next real message still arrives", async () => {
  const { svc, chain } = pair();
  await boot(svc);
  const rnd = (n) => require("node:crypto").randomBytes(n).toString("hex");
  const states = [null, [], [{ port: 99 }], [{ port: 99, data: "" }], [{ port: 99, data: "0x" }], [{ port: 99, data: "0xZZ" }], [{ port: 99, data: "0x123" }],
    [{ port: 99, data: "not hex" }], [{ port: 99, data: 42 }], { 99: "0x" + rnd(10) }, [{ port: "99", data: "0x" + rnd(47) }], [{ port: 99, data: "0x" + rnd(48) }],
    [{ port: 99, data: "0x" + rnd(200) }], [{ port: 99, data: "0x" + rnd(2000) }]];
  for (let i = 0; i < 40; i++) states.push([{ port: 99, data: "0x" + rnd(50 + (i * 37) % 3000) }]);
  states.forEach((st, i) => chain.mail.push({ coinid: "0x" + i, address: "0x434841494E4D41494C", amount: "0.000000001", tokenid: "0x00", created: String(chain.tip), state: st }));
  chain.mail.push({ address: "0x434841494E4D41494C", created: String(chain.tip) });
  chain.tip++;
  await done(svc.engine.tick); await done(svc.engine.tick); await done(svc.engine.tick);
  assert.equal(svc.store.all().length, 0);
  coin(chain, blobOf("text").blob); chain.tip++;
  await done(svc.engine.tick);
  assert.equal(svc.store.all().length, 1);
});
test("I2 / I3: sendBlob takes only a sealed blob; the pin names only an address of the node's own forms", async () => {
  const { page, me } = pair();
  await boot(page);
  await assert.rejects(p(page.engine.sendBlob, "ZZ"), (e) => e.code === "MM-E-BLOB");
  await assert.rejects(p(page.engine.sendBlob, "abc"), (e) => e.code === "MM-E-BLOB");
  const bad = "0xa1 address:0x" + "be".repeat(32);
  me.walletCoins = [{ address: bad, amount: "5", tokenid: "0x00" }, { address: "0x" + "a2".repeat(32), amount: "1", tokenid: "0x00" }];
  me.signable.push(bad, "0x" + "a2".repeat(32));
  await p(page.engine.sendMessage, V.peer.publicId, { message: "x" });
  assert.match(me.log.filter((c) => c.startsWith("send ")).pop(), / fromaddress:0x(a2){32}$/);
});

// ---------------------------------------------------------------- payments in Minima and MxUSD (phase E)
const MXUSD_ID = "0x7D39745FBD29049BE29850B55A18BF550E4D442F930F86266E34193D89042A90";
function twoNodes() {
  const chain = FakeNode.chain();
  const meNode = FakeNode.node({ chain, seed: SEED_ME, payaddr: "0x" + "be".repeat(32) }), peerNode = FakeNode.node({ chain, seed: SEED_PEER, payaddr: "0x" + "cf".repeat(32) });
  const meDb = MiniSQL.create(), peerDb = MiniSQL.create();
  return { chain, meNode, peerNode, __meDb: meDb, mePage: host({ node: meNode, db: meDb, page: true }), meSvc: host({ node: meNode, db: meDb }),
    peerPage: host({ node: peerNode, db: peerDb, page: true }), peerSvc: host({ node: peerNode, db: peerDb }) };
}
test("pay options: Minima and MxUSD rows with the node's sendable balances", async () => {
  const { mePage } = twoNodes();
  await boot(mePage);
  const opts = await p(mePage.engine.payOptions);
  assert.deepEqual(opts.map((o) => [o.name, o.tokenid, o.balance]), [["Minima", "0x00", "5.5"], ["MxUSD", MXUSD_ID, "100"]]);
});
test("a Minima payment to the address the peer handed me: pinned, sent once, receipt opened, 'received' only once 3 deep (P2)", async () => {
  const t = twoNodes();
  for (const h of [t.mePage, t.meSvc, t.peerPage, t.peerSvc]) await boot(h);
  // the peer writes to me first: its message carries the address its wallet made for ME
  await p(t.peerPage.engine.sendMessage, V.me.publicId, { message: "invoice" });
  t.chain.tip++; await done(t.meSvc.engine.tick); await done(t.mePage.store.refresh);
  const handed = t.peerPage.store.metaGet("myaddr:" + V.me.publicId);
  assert.ok(/^0x[0-9a-f]{64}$/.test(handed));
  assert.equal(t.mePage.engine.resolvePayaddr(V.peer.publicId), handed);
  const r = await p(t.mePage.engine.pay, V.peer.publicId, handed, "1.25", "0x00", "Minima", "for lunch", "Lunch");
  assert.equal(r.status, "sent"); assert.ok(!r.receiptFailed);
  assert.equal(t.chain.payments.length, 1, "money sent once");
  assert.match(t.chain.payments[0].command, new RegExp("^send amount:1\\.25 address:" + handed + " tokenid:0x00 fromaddress:0x[0-9a-f]{64}$"));
  t.chain.tip++; await done(t.peerSvc.engine.tick); await done(t.peerPage.store.refresh);
  const got = t.peerPage.store.all().find((m) => m.type === "payment");
  assert.equal(got.amount, "1.25"); assert.equal(got.txpowid, r.txpowid); assert.equal(got.message, "for lunch");
  assert.equal(await p(t.peerPage.engine.payCheck, got.txpowid, got.tokenid, got.amount, got.randomid), "unverified", "1 block deep: not yet");
  t.chain.tip += 3;
  assert.equal(await p(t.peerPage.engine.payCheck, got.txpowid, got.tokenid, got.amount, got.randomid), "received");
  assert.equal(await p(t.peerPage.engine.payCheck, got.txpowid, got.tokenid, got.amount, "another-message"), "unverified", "a second message claiming the same txid");
});
test("P2: a claim naming the victim's own spend (its change), or a stranger's payment to the victim's default address, is never 'received'", async () => {
  const chain = FakeNode.chain();
  const victimAddr = "0x" + "be".repeat(32);
  const victim = FakeNode.node({ chain, seed: SEED_PEER, payaddr: victimAddr }), vdb = MiniSQL.create();
  const vSvc = host({ node: victim, db: vdb }), vPage = host({ node: victim, db: vdb, page: true });
  const attacker = host({ node: FakeNode.node({ chain, seed: SEED_ME }), db: MiniSQL.create(), page: true });
  await boot(vSvc); await boot(vPage); await boot(attacker);
  await p(vPage.engine.sendMessage, V.me.publicId, { message: "hi" });           // the victim handed the attacker an address
  const handed = vPage.store.metaGet("myaddr:" + V.me.publicId);
  const own = "0x" + "5a".repeat(32), stranger = "0x" + "6b".repeat(32), viaHanded = "0x" + "7c".repeat(32);
  chain.txpows[own] = { block: chain.tip - 10, inputs: [{ address: victimAddr }], outputs: [{ address: "0x" + "99".repeat(32), tokenid: "0x00", amount: "3" }, { address: handed, tokenid: "0x00", amount: "7" }] };
  chain.txpows[stranger] = { block: chain.tip - 10, inputs: [{ address: "0x" + "44".repeat(32) }], outputs: [{ address: victimAddr, tokenid: "0x00", amount: "7" }] };
  for (const [i, txid] of [[1, own], [2, stranger]]) {
    await p(attacker.engine.sendMessage, V.peer.publicId, { type: "payment", message: "invoice paid", amount: "7", tokenid: "0x00", tokenname: "Minima", txpowid: txid });
  }
  chain.tip++; await done(vSvc.engine.tick); await done(vPage.store.refresh);
  for (const got of vPage.store.all().filter((m) => m.type === "payment"))
    assert.equal(await p(vPage.engine.payCheck, got.txpowid, got.tokenid, got.amount, got.randomid), "unverified", got.txpowid);
});

test("an MxUSD payment is never pinned, is named MxUSD on the wire, and is sent exactly as reviewed (more places than the token has: refused)", async () => {
  const t = twoNodes();
  await boot(t.mePage);
  await p(t.mePage.engine.payOptions);                        // learns MxUSD's 8 decimals from balance tokendetails:true
  await assert.rejects(p(t.mePage.engine.pay, V.peer.publicId, "0x" + "cf".repeat(32), "2.123456789", MXUSD_ID.toLowerCase(), "USDT", "", ""), /8 decimal places/);
  assert.equal(t.chain.payments.length, 0, "nothing cut, nothing sent");
  const r = await p(t.mePage.engine.pay, V.peer.publicId, "0x" + "cf".repeat(32), "2.12345678", MXUSD_ID.toLowerCase(), "USDT", "", "");
  assert.equal(r.tokenname, "MxUSD"); assert.equal(r.amount, "2.12345678");
  assert.match(t.chain.payments[0].command, new RegExp("^send amount:2\\.12345678 address:0x(cf){32} tokenid:" + MXUSD_ID + "$"));
});
test("refused before any money moves: another token, a bad amount, a Mail key or an injected address, an unconfirmed key", async () => {
  const t = twoNodes();
  await boot(t.mePage);
  const pa = "0x" + "cf".repeat(32), go = (...a) => p(t.mePage.engine.pay, ...a);
  await assert.rejects(go(V.peer.publicId, pa, "1", "0x" + "12".repeat(32), "X", "", ""), /Minima and MxUSD only/);
  for (const bad of ["0", "-1", "1e5", "abc", "0.0000000000000000000000000000000000000000000001"]) await assert.rejects(go(V.peer.publicId, pa, bad, "0x00", "Minima", "", ""), /Invalid amount|decimal places/);
  await assert.rejects(go(V.peer.publicId, V.peer.publicId, "1", "0x00", "Minima", "", ""), /Invalid pay address/);
  await assert.rejects(go(V.peer.publicId, "Mx" + "A".repeat(40) + " address:0x" + "ee".repeat(32), "1", "0x00", "Minima", "", ""), /Invalid pay address/);
  assert.equal(t.chain.payments.length, 0);
});
test("F8: a payment the node QUEUES for approval sends no receipt; approval sends it with the real txpowid; a denial sends nothing", async () => {
  const t = twoNodes();
  await boot(t.mePage); await boot(t.meSvc);
  t.meNode.queueSends = true;
  await assert.rejects(p(t.mePage.engine.pay, V.peer.publicId, "0x" + "cf".repeat(32), "3", "0x00", "Minima", "", ""), (e) => e.code === "pending" && /Do not pay again/.test(e.message));
  assert.equal(t.chain.payments.length, 0); assert.equal(t.chain.mail.length, 0, "no receipt for a payment that may still be denied");
  t.meNode.queueSends = false;
  const uid = Object.keys(t.meNode.pendingUids)[0];
  const ev = t.meNode.decide(uid, true);
  assert.equal(t.chain.payments.length, 1);
  await done(t.meSvc.engine.onPending, ev);
  assert.equal(t.chain.mail.length, 1, "the receipt went out once approved");
  const rcpt = t.meSvc.store.all().find((m) => m.type === "payment");
  assert.equal(rcpt.txpowid, ev.result.response.txpowid);
  // denied
  t.meNode.queueSends = true;
  await assert.rejects(p(t.mePage.engine.pay, V.peer.publicId, "0x" + "cf".repeat(32), "4", "0x00", "Minima", "", ""));
  t.meNode.queueSends = false;
  const uid2 = Object.keys(t.meNode.pendingUids)[0];
  await done(t.meSvc.engine.onPending, t.meNode.decide(uid2, false));
  assert.equal(t.chain.payments.length, 1); assert.equal(t.chain.mail.length, 1);
});
test("a failed receipt is not a failed payment: the row stays, is never deletable, and Retry re-sends only the receipt", async () => {
  const t = twoNodes();
  await boot(t.mePage);
  const realCmd = t.meNode.cmd;
  t.meNode.cmd = (c, cb) => (/address:0x434841494E4D41494C/.test(c) ? (cb && cb({ status: false, pending: false, error: "receipt refused" }), { status: false }) : realCmd(c, cb));
  const r = await p(t.mePage.engine.pay, V.peer.publicId, "0x" + "cf".repeat(32), "1", "0x00", "Minima", "", "");
  assert.equal(r.status, "sent"); assert.equal(r.receiptFailed, true);
  const row = t.mePage.engine.outbox().find((m) => m.type === "payment");
  assert.equal(row.status, "failed");
  await assert.rejects(p(t.mePage.engine.discardFailed, row.hashref, row.randomid), /Only a message that failed/);
  t.meNode.cmd = realCmd;
  assert.equal(await p(t.mePage.engine.retrySend, row.hashref, row.randomid), true);
  assert.equal(t.chain.payments.length, 1, "the money was sent once");
  assert.equal(t.chain.mail.length, 1, "the receipt now");
});
test("P5: a stranger's pay-address request is NOT answered but shown; adding them as a contact answers it once", async () => {
  const t = twoNodes();
  await boot(t.peerPage); await boot(t.meSvc); await boot(t.mePage);
  await p(t.peerPage.engine.requestPayaddr, V.me.publicId);
  t.chain.tip++; await done(t.meSvc.engine.tick);
  assert.equal(t.chain.mail.length, 1, "no reply to a stranger");
  await done(t.mePage.store.refresh);
  const row = t.mePage.engine.thread(t.mePage.engine.threads()[0].hashref)[0];
  assert.match(row.message, /asked for your Minima receiving address\. Mail did not share it/);
  await p(t.mePage.engine.addContact, V.peer.publicId, "Peer");
  assert.equal(t.chain.mail.length, 2, "answered once the owner adds them");
  await boot(t.peerSvc);
  t.chain.tip++; await done(t.peerSvc.engine.tick); await done(t.peerPage.store.refresh);
  assert.equal(t.peerPage.engine.resolvePayaddr(V.me.publicId), t.mePage.store.metaGet("myaddr:" + V.peer.publicId));
});
test("P5: a contact's requests are answered at most once per 10 minutes and 24 an hour, and a restart does not reset the counters", async () => {
  const t = twoNodes();
  await boot(t.meSvc);
  const fakes = [];
  for (let i = 0; i < 26; i++) fakes.push(host({ node: FakeNode.node({ chain: t.chain, seed: "0x" + (i + 100).toString(16).padStart(64, "4") }), db: MiniSQL.create(), page: true }));
  for (const f of fakes) { await boot(f); t.meSvc.store.addContact(f.engine.myIdentity().publicId, "c"); }
  for (const f of fakes.slice(0, 20)) await p(f.engine.requestPayaddr, V.me.publicId);
  await p(fakes[0].engine.requestPayaddr, V.me.publicId);                     // the same peer again at once
  t.chain.tip++; await done(t.meSvc.engine.tick); await done(t.meSvc.engine.tick);
  const after20 = t.chain.mail.length;
  assert.equal(after20, 21 + 20, "20 replies, none twice");
  const restarted = host({ node: t.meNode, db: t.__meDb });
  await boot(restarted);
  for (const f of fakes.slice(20)) await p(f.engine.requestPayaddr, V.me.publicId);
  t.chain.tip++; await done(restarted.engine.tick); await done(restarted.engine.tick);
  assert.equal(t.chain.mail.length - after20, 6 + 4, "6 requests, only 4 more replies: 24 an hour, across the restart");
});
test("W2 regression: a coin is hashed once ever; re-listing the window on later blocks costs no hashing", async () => {
  const { svc, chain } = pair();
  await boot(svc);
  let hashes = 0; const real = svc.AX.sodium.sha256Bytes;
  svc.AX.sodium.sha256Bytes = function (u) { if (u.length > 1000) hashes++; return real.apply(null, arguments); };
  const opens = countOpens(svc);
  const foreign = blobOf("notme").blob;
  chain.tip = 2000;
  for (let i = 0; i < 30; i++) coin(chain, foreign);
  await done(svc.engine.tick);
  const first = hashes;
  assert.equal(opens(), 1, "one decryption for 30 coins of one blob");
  assert.ok(first <= 30, "each coin hashed at most once: " + first);
  for (let b = 0; b < 4; b++) { chain.tip++; await done(svc.engine.tick); }
  assert.equal(hashes, first, "nothing hashed again on the next four blocks");
  assert.equal(opens(), 1);
});

test("re-audit: checkmode that fails is NOT trust (fail closed); a refused command is never handed to the vendored logger", async () => {
  const { page, me, chain } = pair();
  await boot(page);
  const realCmd = me.cmd;
  me.cmd = (c, cb) => (c === "checkmode" ? (cb && cb({ status: false, error: "busy" }), null) : realCmd(c, cb));
  await assert.rejects(p(page.engine.sendMessage, V.peer.publicId, { message: "x" }), (e) => e.code === "trust");
  assert.equal(page.engine.ready(), false, "keys dropped");
  assert.throws(() => page.engine.backupRoot(), /not ready/);
  assert.equal(chain.mail.length, 0);
  me.cmd = realCmd;
  // I10: mdsw.unsafe would log the whole command; the engine refuses it first, with a fixed code only
  await boot(page);
  const logged = [];
  page.MDS.log = (s) => logged.push(String(s));
  const reply = await new Promise((res) => page.engine._cmd("balance; vault action:seed", res));
  assert.equal(reply.status, false);
  assert.ok(!me.log.some((c) => /balance; vault/.test(c)), "never reached the node");
  assert.ok(!logged.some((l) => /SECURITY AtomiX|vault/.test(l)), "and never logged: " + logged.join(" | "));
});

test("N1: a page killed while merely HOLDING the lease (no signing mark) does not stop the service beyond 60 s", async () => {
  const { page, svc, chain } = pair();
  await boot(page); await boot(svc);
  const held = await new Promise((r) => page.store.leaseAcquire("pdead", false, r));   // acquired, then the page died
  assert.equal(held.won, true);
  await assert.rejects(p(svc.engine.sendMessage, V.peer.publicId, { message: "x" }), (e) => e.code === "busy", "fresh: not taken");
  svc.store.exec("UPDATE `mm_lease` SET `ts`=1 WHERE `id`=1", () => {});            // no heartbeat for a long time
  const r = await p(svc.engine.sendMessage, V.peer.publicId, { message: "after takeover" });
  assert.equal(r.status, "sent");
  assert.equal(chain.mail.length, 1);
  // a holder with a LIVE signing mark is never taken by the service, even with an old heartbeat
  const db2 = svc.store; const tok = await new Promise((r2) => db2.leaseAcquire("psign", false, r2, Date.now()));
  await new Promise((r2) => db2.leaseSigning("psign", tok.epoch, r2));
  svc.store.exec("UPDATE `mm_lease` SET `ts`=1 WHERE `id`=1", () => {});
  await assert.rejects(p(svc.engine.sendMessage, V.peer.publicId, { message: "y" }), (e) => e.code === "busy");
  assert.equal(chain.mail.length, 1);
  // a mark the service has SEEN unchanged for 5 minutes of its own ticks is a dead signer: cleared, then sent (C1)
  svc.store.exec("UPDATE `mm_lease` SET `ts`=1, `signing`=1 WHERE `id`=1", () => {});
  await assert.rejects(p(svc.engine.sendMessage, V.peer.publicId, { message: "z" }), (e) => e.code === "busy", "old marks alone prove nothing");
  const t0 = Date.now();
  for (let i = 0; i <= 5; i++) await new Promise((r) => svc.store.leaseObserve(120000, r, t0 + i * 60000));
  assert.equal((await p(svc.engine.sendMessage, V.peer.publicId, { message: "z" })).status, "sent");
  assert.equal(chain.mail.length, 2);
});

test("P3: a stranger replaying a peer's OLD message after a service restart cannot roll its pay address back", async () => {
  const chain = FakeNode.chain();
  const A = "0x" + "a1".repeat(32), B = "0x" + "b2".repeat(32);
  const peerOld = host({ node: FakeNode.node({ chain, seed: SEED_PEER, payaddr: A }), db: MiniSQL.create(), page: true });
  const peerNew = host({ node: FakeNode.node({ chain, seed: SEED_PEER, payaddr: B }), db: MiniSQL.create(), page: true });
  const meNode = FakeNode.node({ chain, seed: SEED_ME }), db = MiniSQL.create();
  const svc1 = host({ node: meNode, db });
  await boot(peerOld); await boot(peerNew); await boot(svc1);
  await p(peerOld.engine.sendMessage, V.me.publicId, { message: "old" });
  chain.tip += 2; await done(svc1.engine.tick);
  await new Promise((r) => setTimeout(r, 5));
  await p(peerNew.engine.sendMessage, V.me.publicId, { message: "new: I moved wallets" });
  chain.tip += 2; await done(svc1.engine.tick);
  const Bd = peerNew.store.metaGet("myaddr:" + V.me.publicId);          // the address the peer's new wallet gave ME
  assert.ok(Bd && Bd !== peerOld.store.metaGet("myaddr:" + V.me.publicId));
  assert.equal(svc1.store.metaGet("pa:" + V.peer.publicId), Bd);
  const svc2 = host({ node: meNode, db });                 // the node restarted
  await boot(svc2);
  chain.tip += 50;
  chain.mail.push(Object.assign({}, chain.mail[0], { coinid: "0x" + "ee".repeat(32), created: String(chain.tip) }));
  chain.tip++; await done(svc2.engine.tick);
  assert.equal(svc2.store.metaGet("pa:" + V.peer.publicId), Bd, "not rolled back to the old address");
  assert.equal(svc2.engine.payaddrSource(V.peer.publicId), "mail");
});
test("P3: a pay address from a pasted link or a backup is labelled by its source, never 'from their messages'", async () => {
  const { page } = pair();
  await boot(page);
  await p(page.engine.addContact, V.peer.publicId + "|Mx" + "C".repeat(50), "Peer");
  assert.equal(page.engine.payaddrSource(V.peer.publicId), "link");
});

// ---------------------------------------------------------------- payment intents (re-audit P1 / P4 / W6)
test("P1: the payment is recorded before the money moves; a lost reply ends the wait as 'outcome unknown'; a reload shows it", async () => {
  const chain = FakeNode.chain(), node = FakeNode.node({ chain, seed: SEED_ME }), db = MiniSQL.create();
  const page = host({ node, db, page: true, holdSends: true });
  await boot(page);
  await assert.rejects(p(page.engine.pay, V.peer.publicId, "0x" + "cf".repeat(32), "1.5", "0x00", "Minima", "rent", ""), (e) => e.code === "unknown" && /may have been submitted/.test(e.message));
  assert.equal(chain.payments.length, 1, "the money did move (its answer never came)");
  const reload = host({ node, db, page: true });              // the WebView was killed; Mail is opened again
  await boot(reload);
  const th = reload.engine.threads();
  assert.equal(th.length, 1);
  const m = reload.engine.thread(th[0].hashref)[0];
  assert.equal(m.type, "payment"); assert.equal(m.status, "posting", "no Retry, no Delete");
  // the send's signing command is still outstanding (the page holds the lease): the note says when it can be checked (B1)
  assert.match(m.message, /^Payment outcome unknown — check your balance and History before paying again\. To 0x(cf){32}: 1\.5 Minima\. A send is still being signed on this node\. Close or reload any Mail window that is sending; once no send is running, this clears by itself after about 5 minutes while Mail or its service is running\. Note: rent$/);
  assert.equal(reload.engine.openPayments(V.peer.publicId).length, 1);
  page.engine.releaseLease();
});
test("P1: the service finds the payment in the node's history, marks it paid and sends exactly ONE receipt", async () => {
  const chain = FakeNode.chain(), node = FakeNode.node({ chain, seed: SEED_ME }), db = MiniSQL.create();
  const page = host({ node, db, page: true, holdSends: true }), svc = host({ node, db });
  await boot(page); await boot(svc);
  await assert.rejects(p(page.engine.pay, V.peer.publicId, "0x" + "cf".repeat(32), "2", "0x00", "Minima", "", ""));
  await pageGone(page);
  chain.tip++; await done(svc.engine.tick);
  await done(page.store.refresh);
  const m = page.store.all().find((x) => x.type === "payment");
  assert.equal(m.ps, "paid"); assert.equal(m.txpowid, chain.payments[0].txpowid);
  assert.equal(chain.mail.length, 1, "one receipt");
  for (let i = 0; i < 3; i++) { chain.tip++; await done(svc.engine.tick); }
  assert.equal(chain.mail.length, 1, "and only one");
  assert.equal(chain.payments.length, 1, "money never sent again");
});
test("P1: an intent the chain does not show stays unknown — never 'not paid' by itself — and only the owner dismisses it", async () => {
  const chain = FakeNode.chain(), node = FakeNode.node({ chain, seed: SEED_ME }), db = MiniSQL.create();
  const page = host({ node, db, page: true }), svc = host({ node, db });
  await boot(page); await boot(svc);
  const old = Date.now() - 11 * 60 * 1000;
  await p(page.store.addMessage, { hashref: page.MM.engine.threadKey(V.me.publicId, V.peer.publicId, ""), randomid: "77".repeat(32), frompublickey: V.me.publicId,
    topublickey: V.peer.publicId, incoming: false, read: true, date: old, status: "posting", sentblock: 0, type: "payment", amount: "9", tokenid: "0x00",
    tokenname: "Minima", paidto: "0x" + "cf".repeat(32), ps: "intent", postingSince: old, message: "" });
  chain.tip++; await done(svc.engine.tick); await done(page.store.refresh);
  const m = page.store.getMessage(page.MM.engine.threadKey(V.me.publicId, V.peer.publicId, ""), "77".repeat(32));
  assert.equal(m.ps, "unknown");
  await assert.rejects(p(page.engine.discardFailed, m.hashref, m.randomid));
  await assert.rejects(p(page.engine.retrySend, m.hashref, m.randomid), /outcome is not known/);
  await p(page.engine.decidePayment, m.hashref, m.randomid, false);
  assert.equal(page.engine.openPayments().length, 0);
  assert.equal(page.store.metaGet("paychecked:" + m.randomid).paid, false, "the owner's choice is recorded");
  assert.equal(page.store.getMessage(m.hashref, m.randomid).ps, "checked-notpaid", "and the row is kept");
});
test("P4: a queued payment approved while the service had no keys is reconciled later: paid, one receipt; a denied one stays unknown", async () => {
  const chain = FakeNode.chain(), node = FakeNode.node({ chain, seed: SEED_ME }), db = MiniSQL.create();
  const page = host({ node, db, page: true }), svc = host({ node, db });
  await boot(page);
  node.queueSends = true;
  await assert.rejects(p(page.engine.pay, V.peer.publicId, "0x" + "cf".repeat(32), "3", "0x00", "Minima", "", ""), (e) => e.code === "pending");
  await assert.rejects(p(page.engine.pay, V.peer.publicId, "0x" + "cf".repeat(32), "4", "0x00", "Minima", "", ""), (e) => e.code === "open-payment");
  const other = "0x" + "07".padStart(128, "0"); page.store.addContact(other, "other");   // a second payment goes to someone else
  await assert.rejects(p(page.engine.pay, other, "0x" + "cf".repeat(32), "4", "0x00", "Minima", "", ""), (e) => e.code === "pending");
  node.queueSends = false;
  const uids = Object.keys(node.pendingUids);
  node.decide(uids[0], true);                                   // approved while nobody listened
  node.decide(uids[1], false);                                  // denied while nobody listened
  assert.equal(chain.payments.length, 1);
  await boot(svc);                                              // the service gets its keys back later
  chain.tip++; await done(svc.engine.tick); await done(page.store.refresh);
  const rows = page.store.all().filter((x) => x.type === "payment");
  assert.equal(rows.find((x) => x.amount === "3").ps, "paid");
  assert.equal(rows.find((x) => x.amount === "4").ps, "unknown", "not on chain, decided unseen: unknown, never 'not paid'");
  assert.equal(chain.mail.length, 1, "one receipt, for the approved one");
});
test("W6: a payment RECEIPT stuck in Posting expires to failed after 10 minutes, and Retry re-sends the receipt only", async () => {
  const { page, svc, chain } = pair();
  await boot(page); await boot(svc);
  await p(page.engine.pay, V.peer.publicId, "0x" + "cf".repeat(32), "1", "0x00", "Minima", "", "");
  const m = page.store.all().find((x) => x.type === "payment");
  page.store.setStatus(m.hashref, m.randomid, { status: "posting", postingSince: Date.now() - 11 * 60 * 1000 });
  chain.mail.length = 0;                                       // as if the receipt never reached the chain
  chain.tip++; await done(svc.engine.tick); await done(page.store.refresh);
  assert.equal(page.store.getMessage(m.hashref, m.randomid).status, "failed");
  assert.equal(await p(page.engine.retrySend, m.hashref, m.randomid), true);
  assert.equal(chain.payments.length, 1); assert.equal(chain.mail.length, 1);
});
test("eviction never drops a payment row or an unresolved intent", async () => {
  const db = MiniSQL.create(), node = FakeNode.node({ chain: FakeNode.chain(), seed: SEED_ME });
  const h = host({ node, db, limits: { maxMessages: 2 } });
  await done(h.store.init);
  const row = (rid, extra) => Object.assign({ hashref: "ab".repeat(32), randomid: rid, frompublickey: "me", topublickey: "p", incoming: false, read: true, date: 1, status: "sent", sentblock: 0, type: "text", message: "m" }, extra || {});
  await p(h.store.addMessage, row("pay", { type: "payment", ps: "unknown", amount: "1", tokenid: "0x00" }));
  for (const r of ["a", "b", "c"]) await p(h.store.addMessage, row(r));
  assert.ok(h.store.getMessage("ab".repeat(32), "pay"), "kept");
  assert.equal(h.store.all().filter((m) => m.type !== "payment").length, 2);
});

test("re-audit adv.cjs E: an MDS_PENDING decision for an UNKNOWN uid sends no receipt and moves nothing", async () => {
  const { page, svc, me, chain } = pair();
  await boot(svc); await boot(page);
  me.queueSends = true;
  await assert.rejects(p(page.engine.pay, V.peer.publicId, "0x" + "cf".repeat(32), "1", "0x00", "Minima", "", ""), (e) => e.code === "pending");
  me.queueSends = false;
  await done(svc.engine.onPending, { uid: "0xDEAD", accept: true, status: true, result: { response: { txpowid: "0x" + "11".repeat(32) } } });
  assert.equal(chain.mail.length, 0); assert.equal(chain.payments.length, 0);
  await done(page.store.refresh);
  assert.equal(page.store.all().find((m) => m.type === "payment").ps, "queued", "the real intent is untouched");
});

// ---------------------------------------------------------------- receiving addresses (third audit A1)
test("A1: Mail never asks for a new address: no command the engine can issue contains 'newaddress'", () => {
  for (const f of ["lib/mailengine.js", "lib/sendpin.js", "lib/mailstore.js", "lib/shell.js", "service.js"]) {
    const code = read(f).replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    assert.ok(!/newaddress/i.test(code), f + " can issue newaddress");
  }
});
test("A1: each peer gets one of the wallet's DEFAULT addresses (scripts default+simple), least-used first, kept for good; shared beyond the count", async () => {
  for (const n of [64, 32]) {                      // a normal node, and a -blockaskeyuses node
    const chain = FakeNode.chain(), node = FakeNode.node({ chain, seed: SEED_ME, defaults: n }), db = MiniSQL.create();
    const page = host({ node, db, page: true });
    await boot(page);
    const peers = [];
    for (let i = 0; i < n + 3; i++) peers.push("0x" + (i + 7).toString(16).padStart(128, "0"));
    for (const peer of peers) { page.store.addContact(peer, "x"); await p(page.engine.sendMessage, peer, { message: "hi" }); }
    const given = peers.map((peer) => page.store.metaGet("myaddr:" + peer));
    assert.ok(given.every((a) => node.defaults.includes(a)), "only default addresses");
    assert.equal(new Set(given.slice(0, n)).size, n, n + " peers, " + n + " distinct addresses");
    assert.ok(given.slice(n).every((a) => given.slice(0, n).includes(a)), "beyond that, shared");
    assert.ok(!node.log.some((c) => /^newaddress/.test(c)));
    const again = host({ node, db, page: true }); await boot(again);
    await p(again.engine.sendMessage, peers[0], { message: "again" });
    assert.equal(again.store.metaGet("myaddr:" + peers[0]), given[0], "kept for good");
  }
});
test("A1: on an address shared by two peers, a claim on the same transaction by the other peer makes it 'not verified'", async () => {
  const chain = FakeNode.chain(), vNode = FakeNode.node({ chain, seed: SEED_ME, defaults: 1 }), vdb = MiniSQL.create();
  const vSvc = host({ node: vNode, db: vdb }), vPage = host({ node: vNode, db: vdb, page: true });
  const a = host({ node: FakeNode.node({ chain, seed: SEED_PEER }), db: MiniSQL.create(), page: true });
  const b = host({ node: FakeNode.node({ chain, seed: "0x" + "33".repeat(32) }), db: MiniSQL.create(), page: true });
  for (const h of [vSvc, vPage, a, b]) await boot(h);
  const bId = b.engine.myIdentity().publicId;
  await p(vPage.engine.sendMessage, V.peer.publicId, { message: "hi a" });
  vPage.store.addContact(bId, "b"); await p(vPage.engine.sendMessage, bId, { message: "hi b" });
  const shared = vPage.store.metaGet("myaddr:" + V.peer.publicId);
  assert.equal(vPage.store.metaGet("myaddr:" + bId), shared, "one default address: shared");
  const txid = "0x" + "5c".repeat(32);
  chain.txpows[txid] = { block: chain.tip, inputs: [{ address: "0x" + "44".repeat(32) }], outputs: [{ address: shared, tokenid: "0x00", amount: "5" }] };
  for (const h of [a, b]) await p(h.engine.sendMessage, V.me.publicId, { type: "payment", message: "", amount: "5", tokenid: "0x00", tokenname: "Minima", txpowid: txid });
  chain.tip += 5; await done(vSvc.engine.tick); await done(vPage.store.refresh);
  for (const m of vPage.store.all().filter((x) => x.incoming && x.type === "payment"))
    assert.equal(await p(vPage.engine.payCheck, m.txpowid, m.tokenid, m.amount, m.randomid), "unverified", "contested");
});

test("A2: one transaction verifies ONE receipt, forever: junk claims cannot evict it, and the verdict lives on the row", async () => {
  const chain = FakeNode.chain();
  const vNode = FakeNode.node({ chain, seed: SEED_ME }), vdb = MiniSQL.create();
  const vSvc = host({ node: vNode, db: vdb }), vPage = host({ node: vNode, db: vdb, page: true });
  const payer = host({ node: FakeNode.node({ chain, seed: SEED_PEER }), db: MiniSQL.create(), page: true });
  await boot(vSvc); await boot(vPage); await boot(payer);
  await p(vPage.engine.sendMessage, V.peer.publicId, { message: "hi" });
  const handed = vPage.store.metaGet("myaddr:" + V.peer.publicId);
  const txid = "0x" + "5b".repeat(32);
  chain.txpows[txid] = { block: chain.tip, inputs: [{ address: "0x" + "44".repeat(32) }], outputs: [{ address: handed, tokenid: "0x00", amount: "5" }] };
  const claim = (tx) => p(payer.engine.sendMessage, V.me.publicId, { type: "payment", message: "", amount: "5", tokenid: "0x00", tokenname: "Minima", txpowid: tx });
  await claim(txid);
  chain.tip += 5; await done(vSvc.engine.tick); await done(vPage.store.refresh);
  const first = vPage.store.all().find((x) => x.incoming && x.type === "payment");
  assert.equal(await p(vPage.engine.payCheck, first.txpowid, first.tokenid, first.amount, first.randomid), "received");
  // the payer floods junk claims (its own), then sends a SECOND receipt for the same transaction
  for (let i = 0; i < 600; i++) await claim("0x" + (i + 1).toString(16).padStart(64, "0"));
  await claim(txid);
  chain.tip += 2; for (let i = 0; i < 40; i++) await done(vSvc.engine.tick);
  await done(vPage.store.refresh);
  const pays = vPage.store.all().filter((x) => x.incoming && x.type === "payment");
  for (const j of pays.filter((x) => x.txpowid !== txid)) await p(vPage.engine.payCheck, j.txpowid, j.tokenid, j.amount, j.randomid);   // 600 junk claims stored
  const second = pays.find((x) => x.txpowid === txid && x.randomid !== first.randomid);
  assert.ok(second);
  assert.equal(await p(vPage.engine.payCheck, second.txpowid, second.tokenid, second.amount, second.randomid), "unverified", "the second receipt never");
  const fresh = host({ node: vNode, db: vdb, page: true }); await boot(fresh);        // a new session: verdicts come from the rows
  assert.equal(await p(fresh.engine.payCheck, first.txpowid, first.tokenid, first.amount, first.randomid), "received");
  assert.equal(await p(fresh.engine.payCheck, second.txpowid, second.tokenid, second.amount, second.randomid), "unverified");
  assert.ok(fresh.store.metaKeys("payclaim:").length <= 2000);
});

test("A3: 'not paid' is refused while the payment is still in flight; a checked-not-paid row is kept and flips to paid when the chain shows it", async () => {
  const chain = FakeNode.chain(), node = FakeNode.node({ chain, seed: SEED_ME }), db = MiniSQL.create();
  const page = host({ node, db, page: true, holdSends: true }), svc = host({ node, db });
  await boot(page); await boot(svc);
  await p(page.engine.pay, V.peer.publicId, "0x" + "cf".repeat(32), "3", "0x00", "Minima", "", "").catch(() => {});
  const open = page.engine.openPayments(V.peer.publicId);
  await assert.rejects(p(page.engine.decidePayment, open[0].hashref, open[0].randomid, false), (e) => e.code === "not-unknown");
  assert.equal(page.store.all().filter((x) => x.type === "payment").length, 1, "the only record is kept");
  // even an UNKNOWN one cannot be checked off while a signing command is outstanding
  page.store.setStatus(open[0].hashref, open[0].randomid, { ps: "unknown" });
  await assert.rejects(p(page.engine.decidePayment, open[0].hashref, open[0].randomid, false), (e) => e.code === "signing");
  await pageGone(page);
  await p(page.engine.decidePayment, open[0].hashref, open[0].randomid, false);
  assert.equal(page.store.getMessage(open[0].hashref, open[0].randomid).ps, "checked-notpaid");
  const shown = page.engine.thread(open[0].hashref)[0];
  assert.match(shown.message, /marked this payment as NOT paid.*To 0x(cf){32}: 3 Minima/);
  // the money had in fact moved: the service finds it and records it paid, with one receipt
  chain.tip++; await done(svc.engine.tick); await done(page.store.refresh);
  assert.equal(page.store.getMessage(open[0].hashref, open[0].randomid).ps, "paid");
  assert.equal(chain.mail.length, 1);
});

test("A4: the service resolves an intent only from OUR transaction, on chain, in its time window, and only when unambiguous", async () => {
  const PA = "0x" + "cf".repeat(32);
  const mk = async (extra) => {
    const chain = FakeNode.chain(), node = FakeNode.node({ chain, seed: SEED_ME }), db = MiniSQL.create();
    const page = host({ node, db, page: true }), svc = host({ node, db });
    await boot(page); await boot(svc);
    return { chain, node, db, page, svc };
  };
  const intent = async (h, rid, amount, t) => p(h.page.store.addMessage, { hashref: h.page.MM.engine.threadKey(V.me.publicId, V.peer.publicId, ""), randomid: rid,
    frompublickey: V.me.publicId, topublickey: V.peer.publicId, incoming: false, read: true, date: t, status: "posting", sentblock: 0, type: "payment", amount,
    tokenid: "0x00", tokenname: "Minima", paidto: PA, ps: "intent", postingSince: t, message: "" });
  const tx = (h, id, amount, at, ours, block) => {
    h.chain.txpows[id] = { block: block == null ? h.chain.tip - 2 : block, inputs: [{ address: ours ? h.node.mine[0] : "0x" + "44".repeat(32) }], outputs: [{ address: PA, tokenid: "0x00", amount }] };
    h.chain.payments.push({ txpowid: id, address: PA, amount, tokenid: "0x00", command: "x", at });
  };
  const ps = async (h, rid) => { await done(h.page.store.refresh); return h.page.store.getMessage(h.page.MM.engine.threadKey(V.me.publicId, V.peer.publicId, ""), rid).ps; };
  const now = Date.now();
  // T1 (adv2): a FOREIGN transaction paying that address that amount
  let h = await mk(); await intent(h, "71".repeat(32), "9", now - 60000); tx(h, "0x" + "f0".repeat(32), "9", now - 30000, false);
  h.chain.tip++; await done(h.svc.engine.tick);
  assert.equal(await ps(h, "71".repeat(32)), "intent", "a transaction without an input of ours is never ours"); assert.equal(h.chain.mail.length, 0);
  // our own transaction, but outside the time window (long after the intent)
  h = await mk(); await intent(h, "72".repeat(32), "9", now - 3 * 3600000); tx(h, "0x" + "f1".repeat(32), "9", now, true);
  h.chain.tip++; await done(h.svc.engine.tick);
  assert.notEqual(await ps(h, "72".repeat(32)), "paid", "outside the window");
  // ours, in the window, but not on chain yet: only once mined
  h = await mk(); await intent(h, "73".repeat(32), "9", now - 60000); tx(h, "0x" + "f2".repeat(32), "9", now - 30000, true, h.chain.tip);
  await done(h.svc.engine.tick);
  assert.equal(await ps(h, "73".repeat(32)), "intent", "0 confirmations: not yet");
  h.chain.tip++; await done(h.svc.engine.tick);
  assert.equal(await ps(h, "73".repeat(32)), "paid"); assert.equal(h.chain.mail.length, 1, "one receipt");
  // two open intents with the same address, amount and token: neither is decided
  h = await mk(); await intent(h, "74".repeat(32), "9", now - 60000); await intent(h, "75".repeat(32), "9", now - 50000); tx(h, "0x" + "f3".repeat(32), "9", now - 30000, true);
  h.chain.tip++; await done(h.svc.engine.tick);
  assert.equal(await ps(h, "74".repeat(32)), "intent"); assert.equal(await ps(h, "75".repeat(32)), "intent");
  // one intent, two candidate transactions: not decided
  h = await mk(); await intent(h, "76".repeat(32), "9", now - 60000); tx(h, "0x" + "f4".repeat(32), "9", now - 30000, true); tx(h, "0x" + "f5".repeat(32), "9", now - 20000, true);
  h.chain.tip++; await done(h.svc.engine.tick);
  assert.equal(await ps(h, "76".repeat(32)), "intent"); assert.equal(h.chain.mail.length, 0);
});

test("INFO: engine.pay itself refuses while a payment to that peer is open, whoever calls it", async () => {
  const chain = FakeNode.chain(), node = FakeNode.node({ chain, seed: SEED_ME }), db = MiniSQL.create();
  const page = host({ node, db, page: true, holdSends: true });
  await boot(page);
  await p(page.engine.pay, V.peer.publicId, "0x" + "cf".repeat(32), "3", "0x00", "Minima", "", "").catch(() => {});
  page.engine.releaseLease();
  await assert.rejects(p(page.engine.pay, V.peer.publicId, "0x" + "cf".repeat(32), "3", "0x00", "Minima", "", ""), (e) => e.code === "open-payment");
  assert.equal(page.store.all().filter((x) => x.type === "payment").length, 1);
});
test("INFO: a paid row's receipt is posted once even when the service and a page with a stale view both try", async () => {
  const chain = FakeNode.chain(), node = FakeNode.node({ chain, seed: SEED_ME }), db = MiniSQL.create();
  const page = host({ node, db, page: true }), svc = host({ node, db });
  await boot(page); await boot(svc);
  const t = Date.now();
  await p(page.store.addMessage, { hashref: page.MM.engine.threadKey(V.me.publicId, V.peer.publicId, ""), randomid: "78".repeat(32), frompublickey: V.me.publicId,
    topublickey: V.peer.publicId, incoming: false, read: true, date: t, status: "posting", sentblock: 0, type: "payment", amount: "2", tokenid: "0x00",
    tokenname: "Minima", paidto: "0x" + "cf".repeat(32), ps: "paid", txpowid: "0x" + "ee".repeat(32), postingSince: t, message: "" });
  await done(svc.store.refresh);
  await p(svc.engine.reconcilePayments);
  await p(page.engine.reconcilePayments);              // the page's mirror still shows no receipt posted
  assert.equal(chain.mail.length, 1, "one receipt");
});
test("INFO: a stranger's held pay-address requests are bounded (oldest dropped)", async () => {
  const t = twoNodes();
  await boot(t.peerPage); await boot(t.meSvc); await boot(t.mePage);
  for (let i = 0; i < 205; i++) t.meSvc.store.metaSet("payreq:0x" + i.toString(16).padStart(128, "0"), { at: Date.now() - 100000 + i });
  await p(t.peerPage.engine.requestPayaddr, V.me.publicId);
  t.chain.tip++; await done(t.meSvc.engine.tick);
  assert.ok(t.meSvc.store.metaKeys("payreq:").length <= 200);
  assert.ok(t.meSvc.store.metaGet("payreq:" + V.peer.publicId), "the newest is kept");
});
test("INFO: one unanswered checkmode is asked again before the keys are dropped", async () => {
  const chain = FakeNode.chain(), node = FakeNode.node({ chain, seed: SEED_ME }), db = MiniSQL.create();
  const page = host({ node, db, page: true });
  await boot(page);
  const real = node.cmd; let dropped = 1;
  node.cmd = (c) => (/^checkmode/.test(c) && dropped-- > 0 ? null : real(c));
  await p(page.engine.sendMessage, V.peer.publicId, { message: "still here" });
  assert.ok(page.engine.ready(), "keys kept");
  node.cmd = (c) => (/^checkmode/.test(c) ? null : real(c));
  await assert.rejects(p(page.engine.sendMessage, V.peer.publicId, { message: "x" }), (e) => e.code === "trust");
  assert.ok(!page.engine.ready(), "two in a row: fail closed");
  node.cmd = real;
});

test("C1: a signer is judged dead only by observation: 5 minutes unchanged on one clock, gaps of at most 2 minutes; never by clock comparison", async () => {
  const chain = FakeNode.chain(), node = FakeNode.node({ chain, seed: SEED_ME }), db = MiniSQL.create();
  const page = host({ node, db, page: true }), svc = host({ node, db });
  await boot(page); await boot(svc);
  const H = page.MM.engine.threadKey(V.me.publicId, V.peer.publicId, ""), t = Date.now() - 20 * 60 * 1000;
  await p(page.store.addMessage, { hashref: H, randomid: "79".repeat(32), frompublickey: V.me.publicId,
    topublickey: V.peer.publicId, incoming: false, read: true, date: t, status: "posting", sentblock: 0, type: "payment", amount: "2", tokenid: "0x00",
    tokenname: "Minima", paidto: "0x" + "cf".repeat(32), ps: "unknown", postingSince: t, message: "" });
  const dead = "pdead" + "0".repeat(20), obs = (s, at) => new Promise((r) => s.leaseObserve(120000, r, at)), read = (s) => new Promise((r) => s.leaseRead(r));
  const got = await new Promise((r) => page.store.leaseAcquire(dead, false, r, t));
  assert.ok(await new Promise((r) => page.store.leaseSigning(dead, got.epoch, r, t)));
  // held, with no promised time, until it is actually cleared
  await assert.rejects(p(page.engine.decidePayment, H, "79".repeat(32), false), (e) => e.code === "signing" && /clears by itself after about 5 minutes/.test(e.message) && !/\d\d:\d\d/.test(e.message));
  await done(page.store.refresh);
  assert.match(page.engine.thread(H)[0].message, /A send is still being signed on this node\. Close or reload any Mail window/);
  const T = Date.now();
  // observations 3 minutes apart (a sleep, a stopped service) restart the watch: never cleared
  for (let i = 0; i < 6; i++) await obs(svc.store, T + i * 180000);
  assert.equal((await read(svc.store)).owner, dead, "gaps over 2 minutes never add up");
  // a clock that steps BACK restarts it too
  await obs(svc.store, T + 2000000); await obs(svc.store, T + 2060000); await obs(svc.store, T + 1000000); await obs(svc.store, T + 1060000);
  assert.equal((await read(svc.store)).owner, dead);
  // a LIVE holder heartbeats: never cleared, however far apart the clocks
  for (let i = 0; i < 12; i++) { page.store.leaseHeartbeat(dead, t + 1 + i); await obs(svc.store, T + 3000000 + i * 60000); }
  assert.equal((await read(svc.store)).owner, dead, "a heartbeat changes the tuple");
  // unchanged for 5 minutes, observed every minute: cleared, fenced
  for (let i = 0; i <= 5; i++) await obs(svc.store, T + 4000000 + i * 60000);
  assert.equal((await read(svc.store)).owner, "", "freed");
  assert.equal(await new Promise((r) => page.store.leaseSigning(dead, got.epoch, r)), false, "the dead holder's fence never passes again");
  await p(page.engine.decidePayment, H, "79".repeat(32), false);
});
const skewJump = (mode) => async () => {
  // the third audit's poc2.js: a page payment in flight; the service's clock is 31 min ahead (skew), or the one clock
  // steps forward 31 min (jump). 2.6.16 cleared the LIVE signer and let a second tab pay again.
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const chain = FakeNode.chain(), node = FakeNode.node({ chain, seed: SEED_ME }), db = MiniSQL.create();
  const page = host({ node, db, page: true }), svc = host({ node, db });
  let held = null; const realCmd = page.MDS.cmd, realNow = Date.now, PA = "0x" + "cf".repeat(32);
  page.MDS.cmd = (c, cb) => { if (/^send amount:1\.5 /.test(c)) { held = { c, cb }; return; } realCmd(c, cb); };
  await boot(page); await boot(svc);
  try {
    p(page.engine.pay, V.peer.publicId, PA, "1.5", "0x00", "Minima", "", "").catch(() => {});
    await sleep(80);
    Date.now = () => realNow() + 31 * 60000; await done(svc.engine.tick); if (mode === "skew") Date.now = realNow;
    for (let i = 0; i < 3; i++) await done(svc.engine.tick);
    const l = await new Promise((r) => page.store.leaseRead(r));
    assert.ok(l.owner && l.signing > 0, "the live signer keeps its lease");
    const tab2 = host({ node, db, page: true }); await boot(tab2);
    const m = tab2.engine.openPayments(V.peer.publicId)[0];
    await assert.rejects(p(tab2.engine.decidePayment, m.hashref, m.randomid, false));
    await assert.rejects(p(tab2.engine.pay, V.peer.publicId, PA, "1.5", "0x00", "Minima", "", ""));
    const r1 = node.cmd(held.c); held.cb(JSON.parse(JSON.stringify(r1)));
    await sleep(60);
    assert.equal(chain.payments.length, 1, "the money moved once");
  } finally { Date.now = realNow; }
};
test("C1: a service clock 31 min ahead never clears a live signer (poc2 skew)", skewJump("skew"));
test("C1: a 31-minute clock step never clears a live signer (poc2 jump)", skewJump("jump"));
test("B2: with no service running, the page itself moves a stale intent to unknown (conditionally), so it can be checked off", async () => {
  const chain = FakeNode.chain(), node = FakeNode.node({ chain, seed: SEED_ME }), db = MiniSQL.create();
  const page = host({ node, db, page: true }), other = host({ node, db, page: true });
  await boot(page); await boot(other);
  const H = page.MM.engine.threadKey(V.me.publicId, V.peer.publicId, ""), old = Date.now() - 11 * 60 * 1000;
  const row = (rid) => ({ hashref: H, randomid: rid, frompublickey: V.me.publicId, topublickey: V.peer.publicId, incoming: false, read: true, date: old,
    status: "posting", sentblock: 0, type: "payment", amount: "2", tokenid: "0x00", tokenname: "Minima", paidto: "0x" + "cf".repeat(32), ps: "intent", postingSince: old, message: "" });
  await p(page.store.addMessage, row("7a".repeat(32)));
  await p(page.store.addMessage, row("7b".repeat(32)));
  // another context records 7b as PAID; this page's view is stale and must not undo it
  await done(other.store.refresh);
  await new Promise((r) => other.store.setStatus(H, "7b".repeat(32), { ps: "paid", txpowid: "0x" + "ee".repeat(32) }, null, r));
  await assert.rejects(p(page.engine.pay, V.peer.publicId, "0x" + "cf".repeat(32), "2", "0x00", "Minima", "", ""), (e) => e.code === "open-payment");
  assert.equal(page.store.getMessage(H, "7a".repeat(32)).ps, "unknown", "aged by the page");
  assert.equal(page.store.getMessage(H, "7b".repeat(32)).ps, "paid", "a paid row is never moved back");
  await p(page.engine.decidePayment, H, "7a".repeat(32), false);
  assert.equal(page.store.getMessage(H, "7a".repeat(32)).ps, "checked-notpaid");
});
test("ensureAddr: two contexts with stale views never give one peer two addresses (insert-once, read back)", async () => {
  const chain = FakeNode.chain(), node = FakeNode.node({ chain, seed: SEED_ME, defaults: 2 }), db = MiniSQL.create();
  const page = host({ node, db, page: true }), svc = host({ node, db });
  await boot(page); await boot(svc);
  const A = node.defaults.slice().sort()[0];
  svc.store.metaSet("myaddr:0x" + "09".padStart(128, "0"), A);   // the service already gave A to someone (the page has not seen it)
  await p(page.engine.sendMessage, V.peer.publicId, { message: "from the page" });   // page: A is least used -> A
  assert.equal(page.store.metaGet("myaddr:" + V.peer.publicId), A);
  await p(svc.engine.sendMessage, V.peer.publicId, { message: "from the service" });  // service: its view says A is taken -> would pick B
  assert.equal(svc.store.metaGet("myaddr:" + V.peer.publicId), A, "the stored assignment wins");
  await done(page.store.refresh); await done(svc.store.refresh);
  assert.equal(page.store.metaGet("myaddr:" + V.peer.publicId), A);
  assert.equal(svc.store.metaGet("myaddr:" + V.peer.publicId), A);
});

test("W4b: a page closed with its send still outstanding keeps the signing mark (no bypass by reload); the heartbeat stops; observation clears it", async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const chain = FakeNode.chain(), node = FakeNode.node({ chain, seed: SEED_ME }), db = MiniSQL.create();
  const page = host({ node, db, page: true, holdSends: true });
  await boot(page);
  await p(page.engine.pay, V.peer.publicId, "0x" + "cf".repeat(32), "3", "0x00", "Minima", "", "").catch(() => {});
  page.engine.releaseLease();                                  // pagehide
  const l1 = await new Promise((r) => page.store.leaseRead(r));
  assert.ok(l1.owner && l1.signing > 0, "the mark stays");
  await sleep(60);
  assert.equal((await new Promise((r) => page.store.leaseRead(r))).ts, l1.ts, "no heartbeat after the page went");
  const reload = host({ node, db, page: true }); await boot(reload);
  const m = reload.engine.openPayments(V.peer.publicId)[0];
  reload.store.setStatus(m.hashref, m.randomid, { ps: "unknown" });
  await assert.rejects(p(reload.engine.decidePayment, m.hashref, m.randomid, false), (e) => e.code === "signing", "a reload cannot bypass the hold");
  await pageGone(reload);
  await p(reload.engine.decidePayment, m.hashref, m.randomid, false);
});

test("W1: a check-off from a stale view never overwrites a 'paid' another context just wrote (poc B)", async () => {
  const chain = FakeNode.chain(), node = FakeNode.node({ chain, seed: SEED_ME }), db = MiniSQL.create();
  const page = host({ node, db, page: true }), other = host({ node, db, page: true });
  await boot(page); await boot(other);
  const H = page.MM.engine.threadKey(V.me.publicId, V.peer.publicId, ""), old = Date.now() - 20 * 60000, rid = "7c".repeat(32);
  await p(page.store.addMessage, { hashref: H, randomid: rid, frompublickey: V.me.publicId, topublickey: V.peer.publicId, incoming: false, read: true, date: old,
    status: "posting", sentblock: 0, type: "payment", amount: "2", tokenid: "0x00", tokenname: "Minima", paidto: "0x" + "cf".repeat(32), ps: "unknown", postingSince: old, message: "" });
  await done(other.store.refresh);
  await new Promise((r) => other.store.setStatus(H, rid, { ps: "paid", txpowid: "0x" + "ee".repeat(32) }, null, r));
  await assert.rejects(p(page.engine.decidePayment, H, rid, false), (e) => e.code === "not-unknown");
  await done(other.store.refresh);
  assert.equal(other.store.getMessage(H, rid).ps, "paid");
  assert.equal(page.store.metaGet("paychecked:" + rid), undefined, "nothing recorded when it did not apply");
});

test("W2: a late 'pending' answer never turns a paid row back to queued (poc C); a reply without an id never blanks one", async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  for (const late of [{ status: false, pending: true, pendinguid: "0x01AB", error: "pending" }, { status: true, response: {} }]) {
    const chain = FakeNode.chain(), node = FakeNode.node({ chain, seed: SEED_ME }), db = MiniSQL.create();
    let heldCb = null;
    const page = host({ node, db, page: true }), svc = host({ node, db });
    const realCmd = page.MDS.cmd; page.MDS.cmd = (c, cb) => { if (/^send amount:1\.5 /.test(c)) { node.cmd(c); heldCb = cb; return; } realCmd(c, cb); };
    await boot(page); await boot(svc);
    p(page.engine.pay, V.peer.publicId, "0x" + "cf".repeat(32), "1.5", "0x00", "Minima", "", "").catch(() => {});
    await sleep(80);
    assert.ok(heldCb);
    await done(svc.store.refresh);
    const m = svc.engine.openPayments(V.peer.publicId)[0];
    await new Promise((r) => svc.store.setStatus(m.hashref, m.randomid, { ps: "paid", txpowid: "0x" + "ee".repeat(32) }, null, r));
    heldCb(late);
    await sleep(40); await done(svc.store.refresh);
    const row = svc.store.getMessage(m.hashref, m.randomid);
    assert.equal(row.ps, "paid"); assert.equal(row.txpowid, "0x" + "ee".repeat(32));
  }
});
test("W2: a row's own txpowid does not stop the history match of that same row", async () => {
  const chain = FakeNode.chain(), node = FakeNode.node({ chain, seed: SEED_ME }), db = MiniSQL.create();
  const page = host({ node, db, page: true }), svc = host({ node, db });
  await boot(page); await boot(svc);
  const H = page.MM.engine.threadKey(V.me.publicId, V.peer.publicId, ""), t = Date.now() - 60000, T = "0x" + "f7".repeat(32), PA = "0x" + "cf".repeat(32);
  await p(page.store.addMessage, { hashref: H, randomid: "7d".repeat(32), frompublickey: V.me.publicId, topublickey: V.peer.publicId, incoming: false, read: true, date: t,
    status: "posting", sentblock: 0, type: "payment", amount: "9", tokenid: "0x00", tokenname: "Minima", paidto: PA, ps: "unknown", postingSince: t, txpowid: T, message: "" });
  chain.txpows[T] = { block: chain.tip - 2, inputs: [{ address: node.mine[0] }], outputs: [{ address: PA, tokenid: "0x00", amount: "9" }] };
  chain.payments.push({ txpowid: T, address: PA, amount: "9", tokenid: "0x00", command: "x", at: t + 1000 });
  chain.tip++; await done(svc.engine.tick); await done(page.store.refresh);
  assert.equal(page.store.getMessage(H, "7d".repeat(32)).ps, "paid");
});

test("W3: a fence read-back that took over 60 s, or ran backwards, is not proof: nothing is signed", async () => {
  for (const shift of [61000, -5000]) {
    const chain = FakeNode.chain(), node = FakeNode.node({ chain, seed: SEED_ME }), db = MiniSQL.create();
    const page = host({ node, db, page: true });
    await boot(page);
    const realSql = page.MDS.sql, realNow = Date.now;
    page.MDS.sql = (q, cb) => { if (/SET `signing`=/.test(q)) { const base = realNow(); Date.now = () => base + shift; } realSql(q, cb); };
    try {
      await assert.rejects(p(page.engine.pay, V.peer.publicId, "0x" + "cf".repeat(32), "1", "0x00", "Minima", "", ""), (e) => e.code === "busy");
    } finally { Date.now = realNow; page.MDS.sql = realSql; }
    assert.equal(chain.payments.length, 0, "never signed");
    assert.equal((await new Promise((r) => page.store.leaseRead(r))).signing, 0, "released: nothing was signed");
  }
});

test("I1: an assignment that cannot be stored, or a stored one that is not an address, fails the send: never another address", async () => {
  const chain = FakeNode.chain(), node = FakeNode.node({ chain, seed: SEED_ME }), db = MiniSQL.create();
  const page = host({ node, db, page: true });
  await boot(page);
  const realSql = page.MDS.sql;
  page.MDS.sql = (q, cb) => (/^INSERT INTO `mm_meta`/.test(q) && q.includes("'myaddr:") ? cb({ status: false, pending: false, error: "disk full" }) : realSql(q, cb));
  try {
    await assert.rejects(p(page.engine.sendMessage, V.peer.publicId, { message: "hi" }), (e) => e.code === "MM-E-ADDR");
  } finally { page.MDS.sql = realSql; }
  assert.equal(chain.mail.length, 0, "nothing sent");
  assert.ok(page.logs.includes("MM-E-ADDR"), "reported");
  page.store.metaSet("myaddr:" + V.peer.publicId, "0x1234");
  await assert.rejects(p(page.engine.sendMessage, V.peer.publicId, { message: "hi" }), (e) => e.code === "MM-E-ADDR");
  assert.equal(chain.mail.length, 0, "a stored value that is not an address never goes on the wire");
});

test("I2: the check-off is refused when the lease row cannot be read", async () => {
  const chain = FakeNode.chain(), node = FakeNode.node({ chain, seed: SEED_ME }), db = MiniSQL.create();
  const page = host({ node, db, page: true });
  await boot(page);
  const H = page.MM.engine.threadKey(V.me.publicId, V.peer.publicId, ""), old = Date.now() - 20 * 60000, rid = "7e".repeat(32);
  await p(page.store.addMessage, { hashref: H, randomid: rid, frompublickey: V.me.publicId, topublickey: V.peer.publicId, incoming: false, read: true, date: old,
    status: "posting", sentblock: 0, type: "payment", amount: "2", tokenid: "0x00", tokenname: "Minima", paidto: "0x" + "cf".repeat(32), ps: "unknown", postingSince: old, message: "" });
  const realSql = page.MDS.sql;
  page.MDS.sql = (q, cb) => (/^SELECT \* FROM `mm_lease`/.test(q) ? cb({ status: false, pending: false, error: "no reply from the node" }) : realSql(q, cb));
  try {
    await assert.rejects(p(page.engine.decidePayment, H, rid, false), (e) => e.code === "lease-unread");
  } finally { page.MDS.sql = realSql; }
  assert.equal(page.store.getMessage(H, rid).ps, "unknown");
  await p(page.engine.decidePayment, H, rid, false);
});

test("I3: a throw inside the lease's callbacks never leaves the lease held and the caller unanswered", async () => {
  const within = (pr, ms) => Promise.race([pr, new Promise((_, rej) => setTimeout(() => rej(new Error("no answer within " + ms + " ms")), ms))]);
  // before signing (the pin step throws): released, answered with an error
  {
    const chain = FakeNode.chain(), node = FakeNode.node({ chain, seed: SEED_ME }), db = MiniSQL.create();
    const page = host({ node, db, page: true });
    await boot(page);
    const realPin = page.MM.sendpin.pinMinimaSend;
    page.MM.sendpin.pinMinimaSend = () => { throw new Error("boom"); };   // our own code throws inside the lease callback
    await assert.rejects(within(p(page.engine.sendMessage, V.peer.publicId, { message: "x" }), 1000), (e) => e.code === "MM-E-LEASEOP");
    page.MM.sendpin.pinMinimaSend = realPin;
    assert.equal(chain.mail.length, 0);
    assert.equal(page.engine._leaseLive(), false, "no heartbeat left running");
    assert.equal((await new Promise((r) => page.store.leaseRead(r))).owner, "", "released");
  }
  // while signing (the send command throws): answered, heartbeat stopped, the mark KEPT for the observation path
  {
    const chain = FakeNode.chain(), node = FakeNode.node({ chain, seed: SEED_ME }), db = MiniSQL.create();
    const page = host({ node, db, page: true });
    await boot(page);
    const realSubmit = page.AX.signgate.submit;
    page.AX.signgate.submit = () => { throw new Error("boom"); };        // a throw at the signing step itself
    await assert.rejects(within(p(page.engine.sendMessage, V.peer.publicId, { message: "x" }), 1000));
    page.AX.signgate.submit = realSubmit;
    assert.equal(page.engine._leaseLive(), false, "no heartbeat left running");
    assert.ok((await new Promise((r) => page.store.leaseRead(r))).signing > 0, "the mark stays: the command may have gone out");
  }
});

test("R1: while the node does not answer (a send stuck behind its lock), no mark is cleared and nothing can be checked off (poc3 N2)", async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const realNow = Date.now; let shift = 0; Date.now = () => realNow() + shift;
  try {
    const chain = FakeNode.chain(), node = FakeNode.node({ chain, seed: SEED_ME }), db = MiniSQL.create();
    const page = host({ node, db, page: true }), svc = host({ node, db });
    let held = null, locked = false;
    // the node's lock: while the first send is inside it, a coin search gets no answer (the page's 60 s watchdog then says so)
    const lockable = (h) => { const real = h.MDS.cmd; h.MDS.cmd = (c, cb) => {
      if (/^send amount:1\.5 /.test(c) && !held) { held = { c, cb }; locked = true; return; }
      if (locked && /^coins relevant:true sendable:true/.test(c)) return cb({ status: false, pending: false, error: "no reply from the node" });
      real(c, cb); }; };
    lockable(page); lockable(svc);
    await boot(page); await boot(svc);
    p(page.engine.pay, V.peer.publicId, "0x" + "cf".repeat(32), "1.5", "0x00", "Minima", "", "").catch(() => {});
    await sleep(60);
    page.engine.releaseLease();                                       // pagehide: heartbeat stops, the mark stays
    for (let i = 0; i < 8; i++) { await done(svc.engine.tick); shift += 60000; }
    assert.ok((await new Promise((r) => svc.store.leaseRead(r))).signing > 0, "an unanswering node: the mark is never cleared");
    shift += 11 * 60000;
    const tab2 = host({ node, db, page: true }); lockable(tab2); await boot(tab2);
    const m = tab2.engine.openPayments(V.peer.publicId)[0];
    tab2.store.setStatus(m.hashref, m.randomid, { ps: "unknown" });
    await assert.rejects(p(tab2.engine.decidePayment, m.hashref, m.randomid, false), (e) => e.code === "node-unresponsive" && /node is not answering/.test(e.message));
    await assert.rejects(p(tab2.engine.pay, V.peer.publicId, "0x" + "cf".repeat(32), "1.5", "0x00", "Minima", "", ""));
    const r1 = node.cmd(held.c); locked = false; held.cb(JSON.parse(JSON.stringify(r1)));
    await sleep(300);   // the late answer's receipt gives up on the (still marked) lease before the clock is put back
    assert.equal(chain.payments.length, 1, "the money moved once");
  } finally { Date.now = realNow; }
});

test("R2: a late 'pending' answer for a payment already checked off puts it back to queued with its uid (poc3 N3); paid stays paid", async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  for (const checked of ["checked-notpaid", "checked-paid", "paid"]) {
    const chain = FakeNode.chain(), node = FakeNode.node({ chain, seed: SEED_ME }), db = MiniSQL.create();
    let heldCb = null;
    const page = host({ node, db, page: true }), svc = host({ node, db });
    const realCmd = page.MDS.cmd; page.MDS.cmd = (c, cb) => { if (/^send amount:1\.5 /.test(c)) { heldCb = cb; return; } realCmd(c, cb); };
    await boot(page); await boot(svc);
    p(page.engine.pay, V.peer.publicId, "0x" + "cf".repeat(32), "1.5", "0x00", "Minima", "", "").catch(() => {});
    await sleep(60); await done(svc.store.refresh);
    const m = svc.engine.openPayments(V.peer.publicId)[0];
    await new Promise((r) => svc.store.setStatus(m.hashref, m.randomid, { ps: checked }, null, r));
    heldCb({ status: false, pending: true, pendinguid: "0x01AB", error: "pending" });
    await sleep(40); await done(svc.store.refresh);
    const row = svc.store.getMessage(m.hashref, m.randomid);
    if (checked === "paid") { assert.equal(row.ps, "paid"); continue; }
    assert.equal(row.ps, "queued", checked + " -> queued"); assert.equal(row.puid, "0x01AB");
    assert.equal(svc.engine.openPayments(V.peer.publicId).length, 1, "it blocks a new payment again");
  }
});

test("2.6.27a: a wall clock stepping forward in small jumps never makes 5 minutes for the observer (page: monotonic; service: 25 ticks)", async () => {
  const realNow = Date.now; let shift = 0; Date.now = () => realNow() + shift;
  try {
    for (const who of ["service", "page"]) {
      const chain = FakeNode.chain(), node = FakeNode.node({ chain, seed: SEED_ME }), db = MiniSQL.create();
      const watcher = who === "page" ? host({ node, db, page: true }) : host({ node, db });
      await boot(watcher);
      const dead = "pdead" + "0".repeat(20);
      const got = await new Promise((r) => watcher.store.leaseAcquire(dead, false, r));
      await new Promise((r) => watcher.store.leaseSigning(dead, got.epoch, r));
      for (let i = 0; i < 8; i++) { shift += 100000; await new Promise((r) => watcher.engine.observeLease(r)); }   // 13 "minutes" in milliseconds
      assert.ok((await new Promise((r) => watcher.store.leaseRead(r))).signing > 0, who + ": not cleared");
    }
  } finally { Date.now = realNow; }
});
test("2.6.27b: a page that does not reach the fence within the limit releases the lease and answers 'nothing was sent'", async () => {
  const within = (pr, ms) => Promise.race([pr, new Promise((_, rej) => setTimeout(() => rej(new Error("no answer within " + ms + " ms")), ms))]);
  const chain = FakeNode.chain(), node = FakeNode.node({ chain, seed: SEED_ME }), db = MiniSQL.create();
  const page = host({ node, db, page: true });
  await boot(page);
  const realCmd = page.MDS.cmd;
  page.MDS.cmd = (c, cb) => { if (/^coins relevant:true sendable:true/.test(c)) return; realCmd(c, cb); };   // the pin step never comes back
  await assert.rejects(within(p(page.engine.sendMessage, V.peer.publicId, { message: "x" }), 2000), (e) => e.code === "busy" && /Nothing was sent/.test(e.message));
  page.MDS.cmd = realCmd;
  assert.equal(page.engine._leaseLive(), false);
  assert.equal((await new Promise((r) => page.store.leaseRead(r))).owner, "");
  assert.equal(chain.mail.length, 0);
});
test("2.6.27: a page waiting for the lease gives up even if the clock steps backwards meanwhile", async () => {
  const within = (pr, ms) => Promise.race([pr, new Promise((_, rej) => setTimeout(() => rej(new Error("no answer within " + ms + " ms")), ms))]);
  const realNow = Date.now;
  const chain = FakeNode.chain(), node = FakeNode.node({ chain, seed: SEED_ME }), db = MiniSQL.create();
  const page = host({ node, db, page: true });
  await boot(page);
  const other = "pother" + "0".repeat(20);
  const got = await new Promise((r) => page.store.leaseAcquire(other, false, r));
  await new Promise((r) => page.store.leaseSigning(other, got.epoch, r));   // another window is signing
  setTimeout(() => { Date.now = () => realNow() - 3600000; }, 20);        // mid-wait, the clock steps back an hour
  try {
    await assert.rejects(within(p(page.engine.sendMessage, V.peer.publicId, { message: "x" }), 2000), (e) => e.code === "busy");
  } finally { Date.now = realNow; }
});

// ---------------------------------------------------------------- LAST: nothing leaked through the broadcast channels
test("across this whole suite, no log / notify / comms line carried content, a name, a key, words or hex", () => {
  const text = said.join("\n");
  for (const x of ["hello", "Thursday", "Lunch", "round trip", "from the MiniDapp", "Barry", "Pat", "named", V.peer.phrase, V.me.phrase,
    V.peer.publicId.slice(2, 40), V.me.publicId.slice(2, 40)]) assert.ok(!text.includes(x), "leaked: " + x);
  assert.ok(!/[0-9a-fA-F]{40}/.test(text), "a hex run in: " + (text.match(/.*[0-9a-fA-F]{40}.*/) || [""])[0].slice(0, 60));
  assert.ok(said.length > 0);
});
