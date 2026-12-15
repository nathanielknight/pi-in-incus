#!/bin/sh
# Run the end-to-end test inside a pi-mono checkout (needs `npm ci && npm run build` there).
#   PI_MONO=/path/to/pi-mono ./test/run-e2e.sh
set -eu
here=$(cd "$(dirname "$0")/.." && pwd)
: "${PI_MONO:?set PI_MONO to a pi-mono checkout}"
cp "$here/test/e2e-session.test.ts" "$PI_MONO/packages/coding-agent/test/zz-pi-incus-e2e.test.ts"
trap 'rm -f "$PI_MONO/packages/coding-agent/test/zz-pi-incus-e2e.test.ts"' EXIT
cd "$PI_MONO/packages/coding-agent"
PI_INCUS_TOOLS_DIR="$here" npx vitest --run test/zz-pi-incus-e2e.test.ts
