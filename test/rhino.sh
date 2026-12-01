#!/bin/bash
# The Rhino gate: service.js and everything it loads, under the node's own Rhino 1.7.14 with ServiceJSRunner's flags.
# RHINO_JAR overrides the jar; the default is a copy already in this workspace (never downloaded here).
set -e
cd "$(dirname "$0")/.."
RHINO="${RHINO_JAR:-$HOME/Projects/minima/_worktrees/minima-core-mds-keets/lib/rhino-1.7.14.jar}"
if [ ! -f "$RHINO" ]; then echo "rhino jar not found at $RHINO (set RHINO_JAR)"; exit 2; fi
java -cp "$RHINO" org.mozilla.javascript.tools.shell.Main -version 200 -opt -1 test/rhino_driver.js
