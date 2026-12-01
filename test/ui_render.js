/*
 * ui_render.js: the page, end to end in jsdom. index.html's scripts run in its order (all but the node-served mds.js,
 * replaced by an asynchronous MDS over the scripted node and the H2 stand-in), so the VERBATIM desktop panel renders
 * through lib/shell.js. A service engine on the same database delivers mail, the page is told "changed", and the
 * screens a person uses are driven by clicks. node --test test/ui_render.js
 *
 * jsdom is taken from this repo's node_modules when present, else from the sibling AtomiX MiniDapp's (no install).
 */
const test = require("node:test");
const assert = require("node:assert");
const path = require("node:path");
const { ROOT, read, MiniSQL, FakeNode, host, p, done, vectors: V } = require("./harness");

function loadJsdom() {
  try { return require("jsdom"); } catch (e) { /* fall through */ }
  return require(path.join(ROOT, "../atomix-mds/node_modules/jsdom"));
}
const { JSDOM } = loadJsdom();
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 3000) { const end = Date.now() + ms; while (Date.now() < end) { if (fn()) return true; await wait(20); } return false; }

function page(node, db) {
  const html = read("index.html").replace(/<script[^>]*><\/script>/g, "");
  const dom = new JSDOM(html, { runScripts: "outside-only", pretendToBeVisual: true, url: "https://127.0.0.1:9003/0x00/index.html" });
  const w = dom.window, sent = [];
  let main = null;
  const later = (cb, r) => setTimeout(() => cb && cb(JSON.parse(JSON.stringify(r))), 1);
  w.MDS = {
    cmd: (c, cb) => later(cb, node.cmd(c)),
    sql: (q, cb) => later(cb, db.sql(q)),
    log: () => {}, notify: () => {},
    comms: { solo: (s) => sent.push(JSON.parse(s)) },
    init: (cb) => { main = cb; w.MDS.logging = true; },   // as if opened with ?MDS_LOGGING
    loggingAt: []
  };
  const cmd0 = w.MDS.cmd, sql0 = w.MDS.sql;
  w.MDS.cmd = (c, cb) => { w.MDS.loggingAt.push(c.split(" ")[0] + ":" + w.MDS.logging); cmd0(c, cb); };
  w.MDS.sql = (q, cb) => { w.MDS.loggingAt.push("sql:" + w.MDS.logging); sql0(q, cb); };
  const scripts = [...read("index.html").matchAll(/<script src="([^"]+)"><\/script>/g)].map((m) => m[1]).filter((s) => s !== "mds.js");
  for (const s of scripts) w.eval(read(s) + "\n//# sourceURL=" + s);
  return { dom, w, doc: w.document, sent, fire: (ev) => main(ev), $: (sel) => w.document.querySelector(sel), $$: (sel) => [...w.document.querySelectorAll(sel)] };
}

test("no WRITE trust: the page says how to grant it (and nothing else happens)", async () => {
  const node = FakeNode.node({ chain: FakeNode.chain(), seed: V.seeds.me, writemode: false });
  const pg = page(node, MiniSQL.create());
  pg.fire({ event: "inited" });
  assert.ok(await until(() => /WRITE permission/.test((pg.$(".mm-empty") || {}).textContent || "")), pg.doc.body.textContent);
  assert.ok(!node.log.some((c) => c.startsWith("vault")), "the seed is not even asked for");
});

test("the verbatim desktop panel renders, receives, opens a thread, replies, and shows identifiers whole", async () => {
  const chain = FakeNode.chain();
  const meNode = FakeNode.node({ chain, seed: V.seeds.me }), meDb = MiniSQL.create();
  const pg = page(meNode, meDb);
  pg.fire({ event: "inited" });
  assert.ok(await until(() => pg.$(".mailapp .mm-title") && pg.$(".mailapp .mm-title").textContent === "Inbox"), "inbox drawn");
  assert.match(pg.$(".mm-self").textContent, new RegExp("you · " + V.me.phrase));
  assert.match(pg.$(".mm-empty").textContent, /No mail yet/);

  // the one-time publication notice, before anything is posted; answering it asks service.js (the beacon sender)
  assert.ok(await until(() => pg.$(".mm-dlg .mm-dtitle") && pg.$(".mm-dlg .mm-dtitle").textContent === "Publish your Mail address?"), "notice shown");
  assert.ok(!chain.beacons.length && !meNode.log.some((c) => c.startsWith("send ")), "nothing posted before the answer");
  pg.$(".mm-dlg .mm-dok").click();
  assert.ok(await until(() => pg.sent.some((m) => m.mm === "renew" && m.from === "page")), "the service is asked to post the card");
  assert.ok(await until(() => !pg.$(".mm-dlg")), "notice closed");

  // a peer on another node writes; this node's service.js receives it and tells the page
  const peer = host({ node: FakeNode.node({ chain, seed: V.seeds.peer }), db: MiniSQL.create(), page: true });
  await p(peer.engine.boot);
  await p(peer.engine.sendMessage, V.me.publicId, { message: "hello MiniDapp", subject: "" });
  chain.tip++;
  const svc = host({ node: meNode, db: meDb });
  await p(svc.engine.boot);
  assert.equal(await done(svc.engine.tick), 1);
  pg.fire({ event: "MDSCOMMS", data: { public: false, message: JSON.stringify({ mm: "changed", from: "service" }) } });
  assert.ok(await until(() => pg.$(".mm-row.mm-unread")), "an unread row appears");
  const row = pg.$(".mm-row.mm-unread");
  assert.equal(row.querySelector(".mm-nm").textContent, V.peer.phrase, "an unnamed sender shows as their six words");
  assert.match(row.querySelector(".mm-snip").textContent, /hello MiniDapp/);
  assert.equal(row.dataset.peer, V.peer.publicId, "the row carries the whole key");

  row.click();
  assert.ok(await until(() => pg.$(".mm-bub") && /hello MiniDapp/.test(pg.$(".mm-bub").textContent)), "thread opened");
  pg.$("#mmReply").value = "reply from the page";
  pg.$("#mmSend").click();
  assert.ok(await until(() => chain.mail.length === 2), "the reply reached the chain");
  assert.ok(await until(() => [...pg.$$(".mm-bub")].some((b) => /reply from the page/.test(b.textContent))), "the reply is in the thread");
  assert.match(meNode.log.find((c) => c.startsWith("send ")), / fromaddress:0x[0-9a-f]{64}$/);

  // Your key: the key and the share string are shown and copied WHOLE
  pg.w.MailPanel._open("key");
  assert.ok(await until(() => pg.$("#mmShare") && pg.$("#mmShare").textContent.startsWith("0x")));
  assert.equal(pg.$("#mmShare").textContent, V.me.publicId);
  assert.ok(await until(() => pg.$("#mmQr img")), "QR drawn");
  assert.equal(pg.$(".mm-idkey").textContent, V.me.phrase);

  // Settings: the MiniDapp's own words over the desktop's, and its version
  pg.w.MailPanel._open("settings");
  assert.ok(await until(() => pg.$("#mmVer") && pg.$("#mmVer").textContent === "v" + JSON.parse(read("dapp.conf")).version));
  assert.ok(pg.doc.body.textContent.includes("Minima Mail MiniDapp"));
  assert.ok(!pg.doc.body.textContent.includes("minimaCore Desktop"));

  // Check now asks the service (the only scanner)
  pg.w.MailPanel._open("inbox");
  assert.ok(await until(() => pg.$("#mmCheck")));
  pg.$("#mmCheck").click();
  assert.ok(await until(() => pg.sent.some((m) => m.mm === "scan" && m.from === "page")));
  pg.dom.window.close();
});

test("Outbox: a failed send shows Retry and Delete; Retry posts it and it moves to Sent", async () => {
  const chain = FakeNode.chain();
  const node = FakeNode.node({ chain, seed: V.seeds.me }), db = MiniSQL.create();
  const pg = page(node, db);
  pg.fire({ event: "inited" });
  assert.ok(await until(() => pg.$(".mm-dlg .mm-dcancel")));
  pg.$(".mm-dlg .mm-dcancel").click();                  // "Don't publish"
  node.failSend = "Insufficient funds";
  await pg.w.MMShell.api.mailSend(V.peer.publicId, { message: "will fail" }).catch(() => {});
  node.failSend = null;
  pg.w.MailPanel._open("outbox");
  assert.ok(await until(() => pg.$("[data-retry]") && pg.$("[data-discard]")), "Retry and Delete offered");
  pg.$("[data-retry]").click();
  assert.ok(await until(() => chain.mail.length === 1), "re-posted");
  pg.w.MailPanel._open("sent");
  assert.ok(await until(() => pg.$(".mm-srow .mm-stat") && /^Sent · blk [0-9,]+ — waiting to see it on chain$/.test(pg.$(".mm-srow .mm-stat").textContent)), "in Sent, honestly not yet confirmed");
  pg.dom.window.close();
});

test("a received photo is drawn from its data, whole", async () => {
  const chain = FakeNode.chain();
  const node = FakeNode.node({ chain, seed: V.seeds.me }), db = MiniSQL.create();
  const svc = host({ node, db });
  await p(svc.engine.boot);
  svc.store.metaSet("mail-address-notice", "declined");
  const v = V.sealed.find((s) => s.name === "phoneimage");
  chain.mail.push({ coinid: "0x77", address: "0x434841494E4D41494C", amount: "0.000000001", tokenid: "0x00", created: String(chain.tip), state: [{ port: 99, data: "0x" + v.blob }] });
  chain.tip++;
  assert.equal(await done(svc.engine.tick), 1);
  const pg = page(node, db);
  pg.fire({ event: "inited" });
  assert.ok(await until(() => pg.$(".mm-row")));
  pg.$(".mm-row").click();
  assert.ok(await until(() => pg.$("img.mm-img")));
  assert.equal(pg.$("img.mm-img").getAttribute("src"), "data:image/jpeg;base64," + JSON.parse(v.wire).image);
  pg.$("#mmBack").click();
  assert.ok(await until(() => pg.$(".mm-row .mm-snip") && pg.$(".mm-row .mm-snip").textContent === "Photo"), "the inbox row says Photo");
  pg.dom.window.close();
});

test("W4 in the page: Add contact by beacon words shows the whole key and saves only on Yes", async () => {
  const chain = FakeNode.chain();
  const peerSvc = host({ node: FakeNode.node({ chain, seed: V.seeds.peer }), db: MiniSQL.create() });
  await p(peerSvc.engine.boot);
  await p(peerSvc.engine.answerPublishNotice, true);
  await done(peerSvc.engine.renewAddresses);
  const node = FakeNode.node({ chain, seed: V.seeds.me }), pg = page(node, MiniSQL.create());
  pg.fire({ event: "inited" });
  assert.ok(await until(() => pg.$(".mm-dlg .mm-dcancel"))); pg.$(".mm-dlg .mm-dcancel").click();
  const added = pg.w.MMShell.api.mailAddContact(V.peer.phrase, "Peer").then(() => "saved", (e) => "refused: " + e.message);
  assert.ok(await until(() => pg.$("#confirmOv")), "the confirmation dialog");
  assert.ok(pg.$("#confirmOv").textContent.includes(V.peer.publicId), "with the WHOLE key");
  pg.$("#cfCancel").click();
  assert.match(await added, /^refused/);
  const again = pg.w.MMShell.api.mailAddContact(V.peer.phrase, "Peer").then(() => "saved");
  assert.ok(await until(() => pg.$("#cfOk"))); pg.$("#cfOk").click();
  assert.equal(await again, "saved");
  pg.dom.window.close();
});

test("I10: with ?MDS_LOGGING, logging is already off at the first SQL statement and at the vault read", async () => {
  const node = FakeNode.node({ chain: FakeNode.chain(), seed: V.seeds.me }), pg = page(node, MiniSQL.create());
  pg.fire({ event: "inited" });
  assert.ok(await until(() => pg.$(".mailapp .mm-title")));
  const at = pg.w.MDS.loggingAt;
  assert.ok(at.some((x) => x.startsWith("vault:")) && at.some((x) => x.startsWith("sql:")));
  assert.deepEqual(at.filter((x) => /:true$/.test(x)), [], "no request went out with logging on");
  pg.dom.window.close();
});
test("hostile field values (markup in name, subject, message, image; a future date) are shown as text, never as markup", async () => {
  const chain = FakeNode.chain(), node = FakeNode.node({ chain, seed: V.seeds.me }), db = MiniSQL.create();
  const svc = host({ node, db });
  await p(svc.engine.boot);
  svc.store.metaSet("mail-address-notice:" + V.me.publicId, "declined");
  const peerId = svc.AX.identity.fromSeed(V.seeds.peer, "minima-comms");
  const evil = { name: '<img src=x onerror="window.PWNED=1">', subject: '</span><script>window.PWNED=2</script>',
    message: '"><svg onload="window.PWNED=3"></svg><iframe src="data:text/html,x"></iframe>', image: '"><img src=x onerror="window.PWNED=4">' };
  for (const [i, type] of [[1, "text"], [2, "image"]]) {
    const wire = JSON.stringify({ from: V.peer.publicId, fromname: evil.name, to: V.me.publicId, subject: evil.subject, message: evil.message,
      randomid: String(i).repeat(64), date: 9e14, type, payaddr: "", image: type === "image" ? evil.image : undefined });
    chain.mail.push({ coinid: "0x" + i, address: "0x434841494E4D41494C", amount: "0.000000001", tokenid: "0x00", created: String(chain.tip),
      state: [{ port: 99, data: "0x" + svc.AX.identity.seal(peerId, V.me.publicId, svc.AX.hex.utf8(wire)) }] });
  }
  chain.tip++;
  assert.equal(await done(svc.engine.tick), 2);
  const pg = page(node, db);
  pg.fire({ event: "inited" });
  assert.ok(await until(() => pg.$(".mm-row")));
  const scan = () => {
    assert.equal(pg.w.PWNED, undefined);
    assert.equal(pg.$$("script, iframe, img[onerror], [onload]").length, 0, "no element made from a sender's text");
    assert.equal(pg.$$("svg:not(.mm-ic)").length, 0);
  };
  scan();
  assert.ok(pg.doc.body.textContent.includes(evil.name), "the name is shown literally");
  pg.$(".mm-row").click();
  assert.ok(await until(() => pg.$$(".mm-bub").length >= 2));
  scan();
  assert.ok(pg.doc.body.textContent.includes(evil.message), "the message is shown literally");
  const img = pg.$("img.mm-img");
  assert.ok(img && img.getAttribute("src").startsWith("data:image/jpeg;base64,") && !img.getAttribute("onerror"), "the image stays a data URL");
  pg.dom.window.close();
});

test("Send funds from the verbatim panel: auto-filled address, Review, confirm, one payment, then the receipt", async () => {
  const chain = FakeNode.chain();
  const node = FakeNode.node({ chain, seed: V.seeds.me }), db = MiniSQL.create();
  const svc = host({ node, db });
  await p(svc.engine.boot);
  svc.store.metaSet("mail-address-notice:" + V.me.publicId, "declined");
  svc.store.metaSet("pa:" + V.peer.publicId, "0x" + "cf".repeat(32));     // learned from the peer's signed mail
  svc.store.addContact(V.peer.publicId, "Peer");
  const pg = page(node, db);
  pg.fire({ event: "inited" });
  assert.ok(await until(() => pg.$(".mailapp .mm-title")));
  pg.w.MailPanel._open("funds", V.peer.publicId, "");
  assert.ok(await until(() => pg.$("#mmAmt") && pg.$("#mmPayAddr").value === "0x" + "cf".repeat(32)), "the address is auto-filled");
  assert.ok(pg.doc.body.textContent.includes("MxUSD"), "Minima and MxUSD offered");
  pg.$("#mmAmt").value = "0.5";
  pg.$(".mm-dlg .mm-dok").click();                                        // Review
  assert.ok(await until(() => pg.$(".mm-dlg .mm-dtitle") && /^Send 0\.5 Minima\?$/.test(pg.$(".mm-dlg .mm-dtitle").textContent)));
  pg.$(".mm-dlg .mm-dok").click();                                        // Send
  assert.ok(await until(() => pg.$(".mm-dlg .mm-dtitle") && pg.$(".mm-dlg .mm-dtitle").textContent === "Payment sent"), "Payment sent");
  assert.equal(chain.payments.length, 1);
  assert.ok(pg.$(".mm-dlg").textContent.includes(chain.payments[0].txpowid), "the WHOLE tx id is shown");
  assert.equal(chain.mail.length, 1, "and the receipt");
  pg.dom.window.close();
});
