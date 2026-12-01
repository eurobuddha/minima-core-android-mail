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

function page(node, db, lang) {
  const html = read("index.html").replace(/<script[^>]*><\/script>/g, "");
  const dom = new JSDOM(html, { runScripts: "outside-only", pretendToBeVisual: true, url: "https://127.0.0.1:9003/0x00/index.html" });
  const w = dom.window, sent = [];
  if (lang) Object.defineProperty(w.navigator, "language", { value: lang });
  if (!w.crypto || !w.crypto.subtle) Object.defineProperty(w, "crypto", { value: require("node:crypto").webcrypto });   // the WebView has WebCrypto
  if (!w.TextEncoder) { w.TextEncoder = TextEncoder; w.TextDecoder = TextDecoder; }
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

test("backup interop with the desktop's own mailbackup.js, both ways; the restored identity is kept sealed and survives a reload", async (t) => {
  const os = require("node:os"), fs = require("node:fs");
  const DONOR = process.env.DESKTOP_DONOR || path.join(os.homedir(), "Projects/minima/_worktrees/pd-atomix-0.20.06");
  if (!fs.existsSync(path.join(DONOR, "node_modules/libsodium-wrappers"))) return t.skip("donor not on disk");
  require(path.join(DONOR, "renderer/i18n.js"));
  const deskBackup = require(path.join(DONOR, "main/mailbackup.js")), mc = require(path.join(DONOR, "main/mailcrypto.js"));
  const chain = FakeNode.chain(), node = FakeNode.node({ chain, seed: V.seeds.me }), db = MiniSQL.create();
  const svc = host({ node, db });
  await p(svc.engine.boot);
  svc.store.metaSet("mail-address-notice:" + V.me.publicId, "declined");
  const sealedSubject = V.sealed.find((x) => x.name === "subject");
  chain.mail.push({ coinid: "0x5", address: "0x434841494E4D41494C", amount: "0.000000001", tokenid: "0x00", created: String(chain.tip), state: [{ port: 99, data: "0x" + sealedSubject.blob }] });
  chain.tip++; await done(svc.engine.tick);
  const pg = page(node, db);
  let captured = null;
  pg.w.Blob = function (parts) { captured = parts.join(""); };
  pg.w.URL.createObjectURL = () => "blob:x"; pg.w.URL.revokeObjectURL = () => {};
  pg.fire({ event: "inited" });
  assert.ok(await until(() => pg.$(".mailapp .mm-title")));
  // 1. MiniDapp -> desktop
  const said = await pg.w.MMShell.api.mailExportBackup("correct horse battery");
  assert.match(said, /^minimamail-backup\.json/);
  assert.ok(await until(() => pg.$("#cfCancel") && /Backup ready/.test(pg.$("#confirmOv").textContent))); pg.$("#cfCancel").click();
  const root = JSON.parse(deskBackup.decrypt("correct horse battery", captured).toString("utf8"));
  const meDesk = await mc.deriveIdentity(V.seeds.me);
  assert.equal("0x" + root.identity.boxPk + root.identity.signPk, V.me.publicId);
  assert.equal(root.identity.boxSk, Buffer.from(meDesk.boxSk).toString("hex"), "the desktop reads the same private keys");
  assert.equal(root.messages.find((m) => m.message === "Thursday?").subject, "Lunch", "subjects included, as the phone writes them");
  await assert.rejects(pg.w.MMShell.api.mailExportBackup("pässword"), /ASCII/);
  // 2. desktop -> MiniDapp: a DIFFERENT identity
  const other = await mc.deriveIdentity("0x" + "33".repeat(32));
  const hexk = (u) => Buffer.from(u).toString("hex");
  const h = svc.MM.engine.threadKey(other.publicId, V.peer.publicId, "Plans");
  const deskRoot = { identity: { boxPk: hexk(other.boxPk), boxSk: hexk(other.boxSk), signPk: hexk(other.signPk), signSk: hexk(other.signSk) }, name: "Restored",
    contacts: [{ name: "Peer", key: V.peer.publicId, payaddr: "0x" + "cf".repeat(32) }],
    messages: [{ hashref: h, fromname: "", from: V.peer.publicId, to: other.publicId, subject: "Plans", message: "from the backup", randomid: "d4".repeat(32),
      incoming: true, read: false, date: 1767225600000, status: "received", type: "text" }] };
  const container = deskBackup.encrypt("another passphrase", Buffer.from(JSON.stringify(deskRoot)));
  await assert.rejects(pg.w.MMShell.api.mailImportBackup("wrong passphrase", container), /Wrong passphrase/);
  const bad = JSON.parse(JSON.stringify(deskRoot)); bad.identity.signPk = hexk(meDesk.signPk);
  await assert.rejects(pg.w.MMShell.api.mailImportBackup("another passphrase", deskBackup.encrypt("another passphrase", Buffer.from(JSON.stringify(bad)))), /inconsistent/);
  const importing = pg.w.MMShell.api.mailImportBackup("another passphrase", container);
  assert.ok(await until(() => pg.$("#cfOk"))); pg.$("#cfOk").click();                     // two confirmations: mail exists here
  assert.ok(await until(() => pg.$("#cfOk") && /cannot be undone/.test(pg.$("#confirmOv").textContent))); pg.$("#cfOk").click();
  const id = await importing;
  assert.equal(id.publicId, other.publicId); assert.equal(id.name, "Restored");
  assert.ok(pg.sent.some((m) => m.mm === "reboot"), "service.js is told to take the restored identity up");
  const th = await pg.w.MMShell.api.mailThreads();
  assert.equal(th.length, 1); assert.equal(th[0].subject, "Plans");
  assert.equal((await pg.w.MMShell.api.mailContacts())[0].publicId, V.peer.publicId);
  assert.ok(!db.log.join("\n").toLowerCase().includes(hexk(other.boxSk)) && !db.log.join("\n").toLowerCase().includes(hexk(other.signSk).slice(0, 64)), "no private key in clear in the database");
  // 3. a reload, and the service, come back to the restored identity from the sealed keystore
  pg.dom.window.close();
  svc.engine.dropKeys("restore");
  await p(svc.engine.boot);
  assert.equal(svc.engine.myIdentity().publicId, other.publicId);
  const pg2 = page(node, db);
  pg2.fire({ event: "inited" });
  assert.ok(await until(() => pg2.$(".mm-self") && pg2.$(".mm-self").textContent.includes(svc.MM.addr.phrase(other.publicId))));
  pg2.dom.window.close();
});

test("zh / ru / uk: the panel speaks the phone's language from the donor's catalogs; re-worded sentences stay in honest English", async () => {
  for (const [lang, inbox] of [["zh-CN", "收件箱"], ["ru-RU", null], ["uk-UA", null]]) {
    const chain = FakeNode.chain(), node = FakeNode.node({ chain, seed: V.seeds.me }), db = MiniSQL.create();
    const pg = page(node, db, lang);
    pg.fire({ event: "inited" });
    assert.ok(await until(() => pg.$(".mailapp .mm-title")));
    const code = lang.slice(0, 2), cat = pg.w.I18N.catalog(code);
    assert.ok(cat && Object.keys(cat).length > 200, code + " catalog loaded");
    assert.equal(pg.$(".mailapp .mm-title").textContent, cat["Inbox"], code + " title");
    if (inbox) assert.equal(cat["Inbox"], inbox);
    assert.equal(pg.w.I18N.t("On-chain"), "Sent", "a re-worded sentence is not shown in the desktop's translation of the old wording");
    pg.dom.window.close();
  }
});

test("re-audit: a page left open after the wallet is locked drops its keys at the next block and will not export them", async () => {
  const chain = FakeNode.chain(), node = FakeNode.node({ chain, seed: V.seeds.me }), db = MiniSQL.create();
  const pg = page(node, db);
  pg.w.Blob = function () {}; pg.w.URL.createObjectURL = () => "blob:x"; pg.w.URL.revokeObjectURL = () => {};
  pg.fire({ event: "inited" });
  assert.ok(await until(() => pg.$(".mailapp .mm-title")));
  node.locked = true;
  pg.fire({ event: "NEWBLOCK", data: {} });
  await wait(100);
  await assert.rejects(pg.w.MMShell.api.mailExportBackup("correct horse battery"), (e) => /Unlock/.test(e.message));
  pg.dom.window.close();
});

test("P3 in the page: Send funds says where a link-sourced address came from", async () => {
  const chain = FakeNode.chain(), node = FakeNode.node({ chain, seed: V.seeds.me }), db = MiniSQL.create();
  const svc = host({ node, db });
  await p(svc.engine.boot);
  svc.store.metaSet("mail-address-notice:" + V.me.publicId, "declined");
  await p(svc.engine.addContact, V.peer.publicId + "|0x" + "cf".repeat(32), "Peer");
  const pg = page(node, db);
  pg.fire({ event: "inited" });
  assert.ok(await until(() => pg.$(".mailapp .mm-title")));
  pg.w.MailPanel._open("funds", V.peer.publicId, "");
  assert.ok(await until(() => pg.$("#mmPayHint") && /contact link you pasted/.test(pg.$("#mmPayHint").textContent)), pg.$("#mmPayHint") && pg.$("#mmPayHint").textContent);
  pg.dom.window.close();
});

test("P1 in the page: Send funds warns about an unresolved payment to that peer, shows it whole, and records the owner's check", async () => {
  const chain = FakeNode.chain(), node = FakeNode.node({ chain, seed: V.seeds.me }), db = MiniSQL.create();
  const svc = host({ node, db });
  await p(svc.engine.boot);
  svc.store.metaSet("mail-address-notice:" + V.me.publicId, "declined");
  svc.store.addContact(V.peer.publicId, "Peer");
  await p(svc.store.addMessage, { hashref: svc.MM.engine.threadKey(V.me.publicId, V.peer.publicId, ""), randomid: "88".repeat(32), frompublickey: V.me.publicId,
    topublickey: V.peer.publicId, incoming: false, read: true, date: Date.now(), status: "posting", sentblock: 0, type: "payment", amount: "5", tokenid: "0x00",
    tokenname: "Minima", paidto: "0x" + "cf".repeat(32), ps: "unknown", postingSince: Date.now(), message: "" });
  const pg = page(node, db);
  pg.fire({ event: "inited" });
  assert.ok(await until(() => pg.$(".mailapp .mm-title")));
  pg.w.MailPanel._open("funds", V.peer.publicId, "");
  assert.ok(await until(() => pg.$("#sheetOv")), "warned first");
  assert.ok(pg.$("#sheetOv").textContent.includes("0x" + "cf".repeat(32)) && pg.$("#sheetOv").textContent.includes("5 Minima"), "the whole address, amount and token");
  pg.$$("#sheetOv button[data-i]")[1].click();                    // "I have checked: it was NOT paid"
  assert.ok(await until(() => pg.$("#mmAmt")), "then the payment form opens");
  pg.dom.window.close();
});

test("restore UX: two confirmations before current mail is deleted; the way back to the seed identity; export never claims a download", async (t) => {
  const os = require("node:os"), fs = require("node:fs");
  const DONOR = process.env.DESKTOP_DONOR || path.join(os.homedir(), "Projects/minima/_worktrees/pd-atomix-0.20.06");
  if (!fs.existsSync(path.join(DONOR, "node_modules/libsodium-wrappers"))) return t.skip("donor not on disk");
  require(path.join(DONOR, "renderer/i18n.js"));
  const deskBackup = require(path.join(DONOR, "main/mailbackup.js")), mc = require(path.join(DONOR, "main/mailcrypto.js"));
  const chain = FakeNode.chain(), node = FakeNode.node({ chain, seed: V.seeds.me }), db = MiniSQL.create();
  const svc = host({ node, db });
  await p(svc.engine.boot);
  svc.store.metaSet("mail-address-notice:" + V.me.publicId, "declined");
  svc.store.addContact(V.peer.publicId, "Peer");
  svc.store.metaSet("pa:" + V.peer.publicId, "0x" + "cf".repeat(32)); svc.store.metaSet("recipient-ok:" + V.peer.publicId, true);
  const pg = page(node, db);
  let copied = null;
  Object.defineProperty(pg.w.navigator, "clipboard", { value: { writeText: (s) => { copied = s; return Promise.resolve(); } } });
  pg.w.Blob = function () {}; pg.w.URL.createObjectURL = () => "blob:x"; pg.w.URL.revokeObjectURL = () => {};
  pg.fire({ event: "inited" });
  assert.ok(await until(() => pg.$(".mailapp .mm-title")));
  // export: the label never claims a download; the copy path is offered
  const said = await pg.w.MMShell.api.mailExportBackup("correct horse battery");
  assert.match(said, /if no file appeared, use Copy/);
  assert.ok(await until(() => pg.$("#cfOk") && /If no file appeared/.test(pg.$("#confirmOv").textContent)));
  pg.$("#cfOk").click();
  assert.ok(await until(() => copied && JSON.parse(copied).v === 1), "the backup text is on the clipboard");
  // restore a different identity: two confirmations; cancelling the second changes nothing
  const other = await mc.deriveIdentity("0x" + "33".repeat(32)), hexk = (u8) => Buffer.from(u8).toString("hex");
  const container = deskBackup.encrypt("another passphrase", Buffer.from(JSON.stringify({ identity: { boxPk: hexk(other.boxPk), boxSk: hexk(other.boxSk), signPk: hexk(other.signPk), signSk: hexk(other.signSk) }, name: "R", contacts: [], messages: [] })));
  const first = pg.w.MMShell.api.mailImportBackup("another passphrase", container).then(() => "restored", (e) => "refused: " + e.message);
  assert.ok(await until(() => pg.$("#cfOk") && /DELETES the mail/.test(pg.$("#confirmOv").textContent))); pg.$("#cfOk").click();
  assert.ok(await until(() => pg.$("#cfCancel") && /cannot be undone/.test(pg.$("#confirmOv").textContent))); pg.$("#cfCancel").click();
  assert.match(await first, /^refused/);
  assert.equal((await pg.w.MMShell.api.mailInit()).publicId, V.me.publicId, "nothing changed");
  const second = pg.w.MMShell.api.mailImportBackup("another passphrase", container);
  assert.ok(await until(() => pg.$("#cfOk"))); pg.$("#cfOk").click();
  assert.ok(await until(() => pg.$("#cfOk") && /cannot be undone/.test(pg.$("#confirmOv").textContent))); pg.$("#cfOk").click();
  assert.equal((await second).publicId, other.publicId);
  const gone = (k) => db.sql("SELECT `k` FROM `mm_meta`").rows.every((r) => r.K !== k);
  assert.ok(await until(() => gone("pa:" + V.peer.publicId) && gone("recipient-ok:" + V.peer.publicId)), "the previous identity's learned pay addresses are cleared");
  await done(svc.store.refresh);
  assert.equal(svc.store.metaGet("recipient-ok:" + V.peer.publicId), undefined, "and its whole-key confirmations");
  // the way back: offered in the Restore prompt while a restored identity is active
  pg.w.MailPanel._open("key");
  assert.ok(await until(() => pg.$("#mmRestore")));
  pg.$("#mmRestore").click();
  assert.ok(await until(() => pg.$("#promptSeed")), "the way back is offered");
  pg.$("#promptSeed").click();
  assert.ok(await until(() => pg.$("#cfOk"))); pg.$("#cfOk").click();
  assert.ok(await until(() => pg.$("#cfOk") && /cannot be undone/.test(pg.$("#confirmOv").textContent))); pg.$("#cfOk").click();
  assert.ok(await until(() => pg.$(".mm-self") && pg.$(".mm-self").textContent.includes(V.me.phrase)), "back to the seed identity");
  assert.ok(await until(() => gone("mm-keystore")), "the keystore is removed");
  pg.dom.window.close();
});
