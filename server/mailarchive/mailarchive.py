#!/usr/bin/env python3
"""
Minima Mail history archive - READ-ONLY.

Mail coins live at one unspendable address (0x434841494E4D41494C, "CHAINMAIL"). A phone node only holds the last
~1,024 blocks, so it cannot list older mail. This host runs an UNPRUNED MegaMMR (-megammr, no -megaprune), which keeps
every mail coin ever sent. This script lists them and writes static, content-addressed pages that the Mail apps
download from https://eurobuddha.com/mailarchive/ and trial-decrypt locally. Every app downloads the same pages, so
the server never learns whose mail is whose; the sender's signature inside each sealed blob proves authorship.

Output (written atomically):
  index.json      {"v":1,"address","tip","generated","coins","pages":[{"file","from","to","count","bytes","sha256"}]}
  p-<16 hex>.json {"v":1,"coins":[{"coinid","created","state99"}]}   oldest first; the name is the page's sha256 prefix
Pages fill oldest-first up to PAGE_BYTES, so new mail only changes the last page and old pages stay cacheable.
Never sends, never signs: only `block` and `coins`. Env: MA_RPC, MA_OUT, MA_PAGE_BYTES.
"""
import hashlib, json, os, re, sys, time, urllib.parse, urllib.request

RPC = os.environ.get("MA_RPC", "http://127.0.0.1:9005/")
OUT = os.environ.get("MA_OUT", "/var/www/mailarchive")
PAGE_BYTES = int(os.environ.get("MA_PAGE_BYTES", str(256 * 1024)))
ADDRESS = "0x434841494E4D41494C"
MAX_BLOB_HEX = 2 + 2 * 49000          # the largest sealed blob any Mail client can send (MiniDapp MAX_SEALED_BYTES)
KEEP_OLD_SECS = 24 * 3600             # a page dropped from the index stays this long for clients mid-download
HEX = re.compile(r"^0x[0-9a-fA-F]+$")


def rpc(cmd):
    with urllib.request.urlopen(RPC + urllib.parse.quote(cmd), timeout=600) as r:
        j = json.load(r)
    if j.get("status") is not True:
        raise RuntimeError("%s: %s" % (cmd.split()[0], j.get("error")))
    return j["response"]


def state99(coin):
    st = coin.get("state")
    if isinstance(st, list):
        for p in st:
            if str(p.get("port")) == "99":
                return str(p.get("data") or "")
    elif isinstance(st, dict):
        return str(st.get("99") or "")
    return ""


def write_atomic(path, data):
    tmp = path + ".tmp"
    with open(tmp, "wb") as f:
        f.write(data)
    os.replace(tmp, path)


def dumps(obj):
    return json.dumps(obj, separators=(",", ":")).encode()


def main():
    tip = int(rpc("block")["block"])
    rows = []
    for c in rpc("coins address:%s megammr:true" % ADDRESS):
        blob = state99(c)
        if not HEX.match(blob) or len(blob) > MAX_BLOB_HEX or len(blob) % 2:
            continue                                      # not a sealed blob any Mail client could have sent
        rows.append({"coinid": c["coinid"], "created": int(c["created"]), "state99": blob})
    rows.sort(key=lambda r: (r["created"], r["coinid"]))

    pages, cur, size = [], [], 0
    for r in rows:
        n = len(dumps(r)) + 1
        if cur and size + n > PAGE_BYTES:
            pages.append(cur); cur, size = [], 0
        cur.append(r); size += n
    if cur:
        pages.append(cur)

    os.makedirs(OUT, exist_ok=True)
    index = {"v": 1, "address": ADDRESS, "tip": tip, "generated": int(time.time()), "coins": len(rows), "pages": []}
    keep = {"index.json"}
    for p in pages:
        data = dumps({"v": 1, "coins": p})
        sha = hashlib.sha256(data).hexdigest()
        name = "p-%s.json" % sha[:16]
        path = os.path.join(OUT, name)
        if not os.path.exists(path):
            write_atomic(path, data)
        keep.add(name)
        index["pages"].append({"file": name, "from": p[0]["created"], "to": p[-1]["created"],
                               "count": len(p), "bytes": len(data), "sha256": sha})
    write_atomic(os.path.join(OUT, "index.json"), dumps(index))

    now = time.time()
    for f in os.listdir(OUT):
        if f.startswith("p-") and f not in keep and now - os.path.getmtime(os.path.join(OUT, f)) > KEEP_OLD_SECS:
            os.remove(os.path.join(OUT, f))
    print("mailarchive: %d coins in %d pages, tip %d" % (len(rows), len(pages), tip))


if __name__ == "__main__":
    try:
        main()
    except Exception as e:
        print("mailarchive: FAILED %s" % e, file=sys.stderr)
        sys.exit(1)
