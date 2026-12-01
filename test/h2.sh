#!/bin/bash
# The store's real statements against REAL H2, both versions the nodes ship (jars already in this workspace / gradle
# cache; never downloaded). H2_JARS overrides the list.
set -e
cd "$(dirname "$0")/.."
RHINO="${RHINO_JAR:-$HOME/Projects/minima/_worktrees/minima-core-mds-keets/lib/rhino-1.7.14.jar}"
JARS="${H2_JARS:-$HOME/Projects/minima/core/Minima/lib/h2-2.1.214.jar $HOME/Projects/minima/_worktrees/minima-core-mds-keets/lib/h2-2.4.240.jar}"
for J in $JARS; do
  [ -f "$J" ] || { echo "H2 jar not found: $J"; exit 2; }
  echo "== $(basename "$J")"
  java -cp "$RHINO:$J" org.mozilla.javascript.tools.shell.Main -version 200 -opt -1 test/h2_driver.js
done
