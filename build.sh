#!/bin/bash
# Package Minima Mail into dist/minimamail-<version>.mds.zip (version read from dapp.conf). Ships only what the page and
# service.js load: no tests, scripts or donor tooling. The node serves its own mds.js, so none is shipped.
set -e
cd "$(dirname "$0")"
VER=$(grep -o '"version"[^,]*' dapp.conf | head -1 | sed 's/.*: *"//;s/"//')
node scripts/parity.cjs
mkdir -p dist
OUT="dist/minimamail-${VER}.mds.zip"
rm -f "$OUT"
zip -q -X -r "$OUT" dapp.conf icon.svg index.html service.js lib vendor -x '*/.*'
echo "built $OUT ($(du -h "$OUT" | cut -f1)) sha256 $(shasum -a 256 "$OUT" | cut -d' ' -f1)"
