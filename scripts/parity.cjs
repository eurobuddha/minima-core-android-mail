#!/usr/bin/env node
/*
 * parity.cjs: proves every file under vendor/ is byte-identical to its donor at a PINNED commit, and that
 * lib/words.js (the only derived file) carries exactly the donor's 2048 address words.
 *
 *   node scripts/parity.cjs            verify against the committed manifest; when a donor repo is on disk, also
 *                                      against `git show <commit>:<path>` in that repo (never its working tree)
 *   node scripts/parity.cjs --update   rewrite the manifest from the donors at the pinned commits (after a deliberate
 *                                      re-vendor: change the commit below, copy the files, run this)
 *
 * Donors: AtomiX-MDS (Rhino-safe crypto + MDS wrappers) and Pandamonium (the Mail UI). A vendored file is never
 * edited here; anything Minima Mail needs different goes in lib/.
 */
const fs = require("node:fs"), path = require("node:path"), crypto = require("node:crypto"), os = require("node:os");
const { execFileSync } = require("node:child_process");

const ROOT = path.resolve(__dirname, "..");
const MANIFEST = path.join(ROOT, "scripts", "parity.manifest.json");
const HOME = os.homedir();
const DONORS = {
  atomix: {
    repo: process.env.ATOMIX_DONOR || path.join(HOME, "Projects/minima/mds/atomix-mds"),
    commit: "505d7ad5eb92a0749818a95d78be27967162ea46",
    files: {
      "vendor/atomix/rhino_shim.js": "lib/rhino_shim.js", "vendor/atomix/nacl.js": "vendor/nacl.js",
      "vendor/atomix/blake.js": "vendor/blake.js", "vendor/atomix/sha256.js": "vendor/sha256.js",
      "vendor/atomix/sha512.js": "vendor/sha512.js", "vendor/atomix/hex.js": "lib/hex.js",
      "vendor/atomix/flow.js": "lib/flow.js", "vendor/atomix/ax_sodium.js": "crypto/ax_sodium.js",
      "vendor/atomix/identity.js": "lib/identity.js", "vendor/atomix/prng.js": "lib/prng.js",
      "vendor/atomix/mdsw.js": "lib/mdsw.js", "vendor/atomix/signgate.js": "lib/signgate.js"
    }
  },
  desktop: {
    repo: process.env.DESKTOP_DONOR || path.join(HOME, "Projects/minima/_worktrees/pd-atomix-0.20.06"),
    commit: "11f658f91c82e72c3020628ddc931625084d5437",
    files: {
      "vendor/desktop/mail.js": "renderer/mail.js", "vendor/desktop/mail.css": "renderer/mail.css",
      "vendor/desktop/i18n.js": "renderer/i18n.js", "vendor/desktop/mailicons.js": "renderer/mailicons.js",
      "vendor/desktop/paylabel.js": "renderer/paylabel.js", "vendor/desktop/qrcode.js": "renderer/qrcode.js",
      "vendor/desktop/tokenicons.js": "renderer/tokenicons.js",
      "vendor/desktop/mail-address-words.txt": "main/mail-address-words.txt"
    }
  }
};

const sha = (buf) => crypto.createHash("sha256").update(buf).digest("hex");
const errors = [];
const fail = (m) => errors.push(m);

function donorBytes(d, src) {
  if (!fs.existsSync(path.join(d.repo, ".git"))) return null;   // donor not on this machine (CI): manifest only
  try { return execFileSync("git", ["-C", d.repo, "show", d.commit + ":" + src], { maxBuffer: 64 * 1024 * 1024 }); }
  catch (e) { fail("donor " + d.repo + " has no " + src + " at " + d.commit); return undefined; }
}

function wordsFromJs() {
  const src = fs.readFileSync(path.join(ROOT, "lib/words.js"), "utf8");
  const m = /MM\.WORDS\s*=\s*(\[[^\]]*\])/.exec(src);
  if (!m) throw new Error("lib/words.js does not define MM.WORDS");
  return JSON.parse(m[1]);
}

function build() {
  const files = {};
  for (const [name, d] of Object.entries(DONORS)) {
    for (const [local, src] of Object.entries(d.files)) {
      const bytes = donorBytes(d, src);
      if (!bytes) { fail("--update needs the donor " + name + " at " + d.repo); continue; }
      files[local] = { donor: name, src, sha256: sha(bytes) };
    }
  }
  return { donors: Object.fromEntries(Object.entries(DONORS).map(([n, d]) => [n, { commit: d.commit }])), files };
}

function verify(manifest) {
  let donorChecked = 0;
  for (const [name, d] of Object.entries(DONORS)) {
    if (!manifest.donors[name] || manifest.donors[name].commit !== d.commit) fail("manifest commit for " + name + " differs from the pinned " + d.commit);
  }
  for (const [local, rec] of Object.entries(manifest.files)) {
    const p = path.join(ROOT, local);
    if (!fs.existsSync(p)) { fail("missing " + local); continue; }
    const mine = fs.readFileSync(p);
    if (sha(mine) !== rec.sha256) fail("changed " + local + " (sha256 " + sha(mine) + ", manifest " + rec.sha256 + ")");
    const theirs = donorBytes(DONORS[rec.donor], rec.src);
    if (theirs) { donorChecked++; if (!theirs.equals(mine)) fail("differs from donor " + rec.donor + ":" + rec.src + " at " + DONORS[rec.donor].commit + ": " + local); }
  }
  // no stray file beside the vendored ones (a file the page or the service could load without a donor)
  for (const dir of ["vendor/atomix", "vendor/desktop"]) {
    for (const f of fs.readdirSync(path.join(ROOT, dir))) if (!manifest.files[dir + "/" + f]) fail("stray file " + dir + "/" + f);
  }
  // the one derived file: the words the service loads as JS must be the donor's word list, in order
  const txt = fs.readFileSync(path.join(ROOT, "vendor/desktop/mail-address-words.txt"), "utf8").trim().split(/\r?\n/);
  const js = wordsFromJs();
  if (js.length !== 2048 || JSON.stringify(js) !== JSON.stringify(txt)) fail("lib/words.js does not match vendor/desktop/mail-address-words.txt");
  return donorChecked;
}

if (process.argv.includes("--update")) {
  const m = build();
  if (errors.length) { for (const e of errors) console.error("PARITY: " + e); process.exit(1); }
  fs.writeFileSync(MANIFEST, JSON.stringify(m, null, 2) + "\n");
  console.log("parity manifest written: " + Object.keys(m.files).length + " files");
} else {
  const manifest = JSON.parse(fs.readFileSync(MANIFEST, "utf8"));
  const n = verify(manifest);
  if (errors.length) { for (const e of errors) console.error("PARITY FAIL: " + e); process.exit(1); }
  console.log("parity ok: " + Object.keys(manifest.files).length + " vendored files match the manifest"
    + (n ? ", " + n + " byte-compared with their donors at the pinned commits" : " (donors not on disk: manifest only)")
    + "; lib/words.js = the donor's 2048 words");
}
