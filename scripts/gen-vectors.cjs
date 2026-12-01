#!/usr/bin/env node
/*
 * gen-vectors.cjs: interop vectors produced by the DESKTOP's own code (Pandamonium main/mailcrypto.js on
 * libsodium-wrappers, main/mailaddress.js, main/mail.js pure helpers), so the MiniDapp is tested against the
 * implementation it must interoperate with, not against itself. Writes test/vectors.json.
 *
 * Seeds are fixed DUMMIES (0x11…11 and 0x22…22), never a real wallet's. Run only when the vectors must change:
 *   node scripts/gen-vectors.cjs            (needs the donor worktree and its node_modules)
 */
const fs = require("node:fs"), path = require("node:path"), os = require("node:os");
const ROOT = path.resolve(__dirname, "..");
const DONOR = process.env.DESKTOP_DONOR || path.join(os.homedir(), "Projects/minima/_worktrees/pd-atomix-0.20.06");
require(path.join(DONOR, "renderer/i18n.js"));
const mc = require(path.join(DONOR, "main/mailcrypto.js"));
const addr = require(path.join(DONOR, "main/mailaddress.js"));
const mail = require(path.join(DONOR, "main/mail.js"));

/** The desktop's wire object, in its field order (main/mail.js toWire, lines 124-130). */
function toWire(m) {
  const o = { from: m.from, fromname: m.fromname || "", to: m.to, subject: m.subject || "", message: m.message || "",
    randomid: m.randomid, date: m.date, type: m.type || "text", payaddr: m.payaddr || "" };
  if (m.type === "payment") { o.amount = m.amount; o.tokenid = m.tokenid; o.tokenname = m.tokenname; o.txpowid = m.txpowid; }
  if (m.type === "image") o.image = m.image || "";
  return JSON.stringify(o);
}

(async () => {
  const SEED_ME = "0x" + "11".repeat(32), SEED_PEER = "0x" + "22".repeat(32);
  const me = await mc.deriveIdentity(SEED_ME), peer = await mc.deriveIdentity(SEED_PEER);
  const who = (id) => ({ publicId: id.publicId, phrase: addr.phrase(id.publicId), link: addr.link(id.publicId) });
  // a deterministic picture-sized base64 string at the renderer's cap (renderer/mail.js IMG_B64_MAX 14000)
  let b64 = ""; const A = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  for (let i = 0; i < 14000; i++) b64 += A[(i * 7 + 3) % 64];
  const base = { fromname: "Peer", payaddr: "0x" + "ab".repeat(32), date: 1767225600000 };
  const wires = [
    { name: "text", from: peer, to: me, w: { ...base, subject: "", message: "hello from the desktop", randomid: "aa".repeat(32), type: "text" } },
    { name: "subject", from: peer, to: me, w: { ...base, subject: "Lunch", message: "Thursday?", randomid: "bb".repeat(32), type: "text" } },
    { name: "image", from: peer, to: me, w: { ...base, subject: "", message: "", randomid: "cc".repeat(32), type: "image", image: b64 } },
    { name: "notme", from: peer, to: peer, w: { ...base, subject: "", message: "not for you", randomid: "dd".repeat(32), type: "text" } },
    // a photo as big as the PHONE sends (its cap is 49 000 sealed bytes, MainActivity.java:2117), over the desktop's 32 000
    { name: "phoneimage", from: peer, to: me, phone: true, w: { ...base, subject: "", message: "", randomid: "ff".repeat(32), type: "image", image: b64.repeat(2).slice(0, 23800) } },
    { name: "payaddrreq", from: peer, to: me, w: { ...base, subject: "", message: "", randomid: "ee".repeat(32), type: "payaddr-req" } }
  ];
  const sealed = [];
  for (const v of wires) {
    const wire = toWire({ ...v.w, from: v.from.publicId, to: v.to.publicId });
    const blob = await mc.seal(v.from, v.to.publicId, Buffer.from(wire, "utf8"));
    if (v.phone ? blob.length / 2 > 49000 : mail._limits.sealedTooBig(blob)) throw new Error("vector " + v.name + " is over its sender's cap");
    sealed.push({ name: v.name, from: v.from === me ? "me" : "peer", to: v.to === me ? "me" : "peer", wire, blob });
  }
  // I4: the sender id is compared AS WRITTEN on the desktop (mailcrypto.open returns payload.f raw; mail.js compares it with
  // wire.from). Two hand-sealed cases, with the desktop's own verdict recorded: upper-case in both (desktop accepts) and
  // a lower-case signed id with an upper-case claimed from (desktop rejects).
  const sodium = await mc.ready();
  const caseVectors = [];
  for (const [name, f, from] of [["upper", peer.publicId.toUpperCase().replace("0X", "0x"), peer.publicId.toUpperCase().replace("0X", "0x")],
                                  ["mixedcase", peer.publicId, peer.publicId.toUpperCase().replace("0X", "0x")]]) {
    const wire = toWire({ ...base, from, to: me.publicId, subject: "", message: "case " + name, randomid: (name === "upper" ? "a1" : "b2").repeat(32), type: "text" });
    const pt = Buffer.from(wire, "utf8"), fb = Buffer.from(f.slice(2), "hex");
    const sig = sodium.crypto_sign_detached(Buffer.concat([fb, pt]), peer.signSk);
    const blob = sodium.to_hex(sodium.crypto_box_seal(sodium.from_string(JSON.stringify({ f, b: sodium.to_hex(pt), s: sodium.to_hex(sig) })), mc.boxPkOf(me.publicId)));
    const o = await mc.open(me, blob), m = JSON.parse(Buffer.from(o.plaintext).toString("utf8"));
    caseVectors.push({ name, blob, desktopAccepts: !!(o.valid && o.fromPublicId === m.from && m.to === me.publicId) });
  }
  const threadKeys = [["", me.publicId, peer.publicId], ["Lunch", me.publicId, peer.publicId], ["Lunch", peer.publicId, me.publicId]]
    .map(([subject, a, b]) => ({ a, b, subject, hashref: mail.threadKey(a, b, subject) }));
  const tips = [[1000, 0], [1000, 990], [1000, 1000], [5000, 1000], [2000, 1990], [100000, 1]];
  const out = {
    _note: "Generated by scripts/gen-vectors.cjs from Pandamonium@11f658f91c82e72c3020628ddc931625084d5437 (desktop libsodium). Dummy seeds only.",
    seeds: { me: SEED_ME, peer: SEED_PEER },
    me: who(me), peer: who(peer),
    cards: { me: addr.card(await mc.ready(), me), peer: addr.card(await mc.ready(), peer) },
    sealed, caseVectors, threadKeys,
    depthForGap: tips.map(([t, p]) => [t, p, mail._depthForGap(t, p)]),
    nextFloorTarget: [[10000, mail._nextFloorTarget(10000)], [300, mail._nextFloorTarget(300)]],
    learnPayaddr: [["", 0, 5, false], ["x", 10, 5, false], ["x", 10, 15, true], ["x", 0, 5, false], ["x", 0, 5, true], ["x", 7, 0, false]]
      .map(([cur, known, coin, hist]) => [cur, known, coin, hist, mail._learnPayaddr(cur, known, coin, hist)]),
    localOf: mail._localOf({ from: peer.publicId, to: me.publicId, subject: "S", message: "m", randomid: "r1", date: 1767225600000,
      type: "text", payaddr: "Mx" + "A".repeat(40), fromname: "N", amount: 5, nested: { x: 1 } }),
    limits: { POLL_DEPTH: mail._limits.POLL_DEPTH, WINDOW_DEPTH: mail._limits.WINDOW_DEPTH, MIN_DEPTH: mail._limits.MIN_DEPTH,
      BACKFILL_CHUNK: mail._limits.BACKFILL_CHUNK, GAP_MARGIN: mail._limits.GAP_MARGIN }
  };
  fs.writeFileSync(path.join(ROOT, "test/vectors.json"), JSON.stringify(out, null, 1) + "\n");
  console.log("test/vectors.json: " + sealed.length + " sealed blobs, me = " + out.me.phrase);
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
