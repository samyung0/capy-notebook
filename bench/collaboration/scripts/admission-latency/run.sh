#!/usr/bin/env bash
# Runs the admission bench in release. With no argument: one line per case,
# the median of each check's wall time over its repeats. With `capacity`:
# which large honest edits each room kind admits today and which the
# canvas board's budget would refuse, Office files included. Run from the
# repository root; CARGO_TARGET_DIR defaults to collaboration-rs/target.
#
#   bench/collaboration/scripts/admission-latency/run.sh [capacity]
set -euo pipefail
here=$(dirname "$0")
export CARGO_TARGET_DIR=${CARGO_TARGET_DIR:-collaboration-rs/target}
if [ "${1:-}" = capacity ]; then
  cargo run --release --manifest-path "$here/Cargo.toml" -j 2 --features office -- capacity
else
  cargo run --release --manifest-path "$here/Cargo.toml" -j 2
fi
