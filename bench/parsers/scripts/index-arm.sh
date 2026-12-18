#!/usr/bin/env bash
# One trial against a fresh copy of benchseed on the disposable app cluster.
set -euo pipefail
: "${BENCH_NAME:?set disposable index-stack prefix}"
[[ $1 =~ ^[0124]$ ]]
[[ $2 =~ ^[0-9]+$ ]]
arm="arm-$1"
args=()
if [[ -n ${3:-} ]]; then
  [[ $3 == with || $3 == without ]]
  [[ ${4:-} =~ ^[a-z0-9-]*$ ]]
  arm+="-$3${4:+-$4}"
  args=(-e "BENCH_VECTOR_INDEX=$3")
fi
mkdir "$arm"
export BENCH_SHARED_DB=1
python3 index-sample.py >"$arm/samples.jsonl" &
monitor=$!
trap 'kill "$monitor"' EXIT
docker exec "${args[@]}" "$BENCH_NAME-worker" python /tmp/index-concurrency.py mixed "$1" "$2" >"$arm/results.jsonl"
wc -l "$arm/results.jsonl"
