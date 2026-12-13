#!/usr/bin/env bash
# From the repo root, against a disposable migrated test stack. Reuse the
# server's actual integration protocol peers without adding a CI bench target.
set -euo pipefail
if [[ "${1:-}" != ink_traffic && "${1:-}" != pressure_traffic && "${1:-}" != pressure_resume && "${1:-}" != pressure_reconnect ]]; then
  : "${CAPY_IT_DATABASE_URL:?use a disposable integration database}"
  : "${CAPY_IT_REDIS_URL:?use an isolated integration Redis}"
fi
here="$(cd "$(dirname "$0")" && pwd)"
cd "$here/../../../../collaboration-rs"
suite="crates/server/tests"
test_name="room_capacity_bench"
test ! -e "$suite/$test_name.rs" || exit 1
trap 'rm -f "$suite/$test_name.rs"' EXIT
# The harness and the server can use separate profiles to time a release binary.
sed -e '/\.env("COLLABORATION_IT_HEARTBEAT_MS", "100")/d' -e 's/env!("CARGO_BIN_EXE_capy-collaboration")/std::env::var("CAPY_BENCH_SERVER").unwrap_or_else(|_| env!("CARGO_BIN_EXE_capy-collaboration").into())/' "$suite/rooms.rs" >"$suite/$test_name.rs"
cat "$here/measure.rs" "$here/pressure.rs" >>"$suite/$test_name.rs"
cargo test --locked -p server --test "$test_name" "${@:2}" -- "${1:-capacity_mix}" --exact --nocapture --test-threads=1
