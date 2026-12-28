#!/bin/bash
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
cd "$1"
cp "$here/runtime.mjs" packages/tui/src/t3-mcode.mjs
sed '/^  entryPoints: {/a\
    "t3-mcode": "packages/tui/src/t3-mcode.mjs",
' scripts/build.mjs > scripts/build-t3.mjs
node scripts/build-t3.mjs
