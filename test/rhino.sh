#!/bin/bash
# The Rhino gate: service.js and everything it loads, under the node's own Rhino 1.7.14 with ServiceJSRunner's settings
# (-version 200, -opt -1, a 1024-frame interpreter limit, callbacks re-entered synchronously from Java) on a thread with
# a small Java stack. FLOOD=N sets the flood case's size (default 60; test/flood.sh runs it at 1000).
# RHINO_JAR overrides the jar; the default is a copy already in this workspace (never downloaded here).
set -e
cd "$(dirname "$0")/.."
RHINO="${RHINO_JAR:-$HOME/Projects/minima/_worktrees/minima-core-mds-keets/lib/rhino-1.7.14.jar}"
if [ ! -f "$RHINO" ]; then echo "rhino jar not found at $RHINO (set RHINO_JAR)"; exit 2; fi
FL="$(mktemp -t mmflood).json"
trap 'rm -f "$FL"' EXIT
node test/gen_flood.cjs "${FLOOD:-60}" "$FL"
java -cp "$RHINO" org.mozilla.javascript.tools.shell.Main -version 200 -opt -1 test/rhino_driver.js "$FL"
