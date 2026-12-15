#!/bin/sh
# Run the end-to-end tests inside a pi checkout (https://github.com/earendil-works/pi;
# needs `npm ci && npm run build` there).
#   PI_MONO=/path/to/pi ./test/run-e2e.sh
set -eu
here=$(cd "$(dirname "$0")/.." && pwd)
: "${PI_MONO:?set PI_MONO to a pi checkout}"
t="$PI_MONO/packages/coding-agent/test"
cp "$here/test/e2e-session.test.ts" "$t/zz-pi-incus-e2e.test.ts"
cp "$here/test/e2e-codemode.test.ts" "$t/zz-pi-incus-codemode.test.ts"
trap 'rm -f "$t/zz-pi-incus-e2e.test.ts" "$t/zz-pi-incus-codemode.test.ts"' EXIT
cd "$PI_MONO/packages/coding-agent"
PI_INCUS_TOOLS_DIR="$here" npx vitest --run test/zz-pi-incus-e2e.test.ts test/zz-pi-incus-codemode.test.ts
