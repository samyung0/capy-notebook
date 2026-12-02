#!/usr/bin/env bash
# Runs the room-load replay bench in release: one line per case, the median
# of each phase over its repeats, in milliseconds. Run from the repository
# root; CARGO_TARGET_DIR defaults to collaboration-rs/target.
#
#   bench/collaboration/scripts/room-load-replay/run.sh
set -euo pipefail
here=$(dirname "$0")
export CARGO_TARGET_DIR=${CARGO_TARGET_DIR:-collaboration-rs/target}
cargo run --release --manifest-path "$here/Cargo.toml" -j 2
