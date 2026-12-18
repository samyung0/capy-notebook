#!/usr/bin/env bash
# Linux generator, after setup. Use one fresh companion per run, since its
# counters include the ramp and it records one verification marker per writer.
set -euo pipefail
name=${1:?usage: mixed-step.sh <name> <users> <ramp> <duration> [first-user]}
: "${TARGET:?gateway URL}" "${MIXED_WS:?collaboration WebSocket URL}" "${ORIGIN:?test app origin}"
[[ $name =~ ^[a-zA-Z0-9_-]+$ ]] && [[ ! -e results/$name.json ]] || exit 1
test -s results/clerk-key.pem
node_image=node:22-bookworm-slim
peer=$(docker run -d --network host -v "$PWD/peer.bundle.mjs:/peer.mjs:ro" \
    -e COLLAB_ORIGIN="$ORIGIN" -e MIXED_TYPING -e MIXED_INK "$node_image" node /peer.mjs)
trap 'docker rm -f "$peer" >/dev/null' EXIT
for _ in {1..30}; do
    curl -sf http://127.0.0.1:9191/stats >/dev/null && break
    sleep 0.2
done
test "$(docker inspect -f '{{.State.Running}}' "$peer")" = true
curl -fsS http://127.0.0.1:9191/stats >/dev/null
docker run --rm --network host -v "$PWD/results:/results" -v "$PWD/mixed:/mixed:ro" \
    -e TARGET -e MIXED_CLASSROOMS -e MIXED_INK -e MIXED_WS -e ORIGIN "$node_image" /mixed run \
    -name "$name" -users "$2" -ramp "$3" -duration "$4" -from "${5:-0}" 2>&1 | tee "results/$name.log"
curl -fsS http://127.0.0.1:9191/stats | tee "results/$name.stats"
curl -fsS http://127.0.0.1:9191/markers >"results/$name.markers"
if [[ ${MIXED_INK:-} == 1 ]]; then
    curl -fsS http://127.0.0.1:9191/ink >"results/$name.ink"
fi
