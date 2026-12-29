#!/bin/bash
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
cd "$1"
cp "$here/runtime.mjs" packages/tui/src/t3-mcode.mjs
cp "$here/history.mjs" packages/tui/src/t3-history.mjs
cp "$here/control.mjs" packages/tui/src/t3-control.mjs
cp "$here/features.mjs" packages/tui/src/t3-features.mjs
cp "$here/commands.mjs" packages/tui/src/t3-commands.mjs
cp "$here/living-ui.mjs" packages/tui/src/t3-living-ui.mjs
cp "$here/build-plugin.mjs" scripts/t3-plugin.mjs
sed -e '/^  entryPoints: {/a\
    "t3-mcode": "packages/tui/src/t3-mcode.mjs",
' -e 's/plugins: \[sourcePlugin\]/plugins: [t3Plugin, sourcePlugin]/' scripts/build.mjs > scripts/build-t3.mjs
echo 'import { t3Plugin } from "./t3-plugin.mjs";' >> scripts/build-t3.mjs
node scripts/build-t3.mjs
