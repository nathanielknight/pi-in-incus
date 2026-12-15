#!/bin/sh
# Run pi-env's conformance suite over the Incus transports, inside a pi checkout whose daemon is built
# (cd packages/env/daemon && cargo build --release).   PI_MONO=/path/to/pi ./test/run-pienv.sh
set -eu
here=$(cd "$(dirname "$0")/.." && pwd)
: "${PI_MONO:?set PI_MONO to a pi checkout}"
t="$PI_MONO/packages/env/test/zz-pi-incus-conformance.test.ts"
cp "$here/test/pienv-conformance.test.ts" "$t"
trap 'rm -f "$t"' EXIT
cd "$PI_MONO/packages/env"
PI_ENV_DAEMON="${PI_ENV_DAEMON:-$PI_MONO/packages/env/daemon/target/release/pi-env}" \
PI_INCUS_TOOLS_DIR="$here" npx vitest --run test/zz-pi-incus-conformance.test.ts "$@"
