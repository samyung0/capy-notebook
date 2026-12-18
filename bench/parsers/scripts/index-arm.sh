#!/usr/bin/env bash
# One trial against a fresh copy of benchseed on the disposable app cluster.
set -euo pipefail
: "${BENCH_NAME:?set disposable index-stack prefix}"
[[ $1 =~ ^[0124]$ ]]
[[ $2 =~ ^[0-9]+$ ]]
mkdir "arm-$1"
export BENCH_SHARED_DB=1
python3 index-sample.py >"arm-$1/samples.jsonl" &
monitor=$!
trap 'kill "$monitor"' EXIT
docker exec "$BENCH_NAME-worker" python /tmp/index-concurrency.py mixed "$1" "$2" >"arm-$1/results.jsonl"
wc -l "arm-$1/results.jsonl"
