#!/bin/bash
# The long flood regression (not part of npm test: ~1000 Rhino decrypts take many minutes): 1000 valid messages in ONE
# block must all be stored over successive ticks, with no error, under the node's real Rhino settings.
cd "$(dirname "$0")/.." && FLOOD="${1:-1000}" bash test/rhino.sh
