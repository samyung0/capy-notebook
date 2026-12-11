#!/bin/bash
# Rebuild the after tree twice (RELEASE_SHA 111… and 222…), offline.
set -euo pipefail
cd /w
for sha in 1111111111111111111111111111111111111111 2222222222222222222222222222222222222222; do
  name=after-${sha:0:1}
  start=$(date +%s)
  (cd after && CAPY_ENV_DIR=/w/envdir RELEASE_SHA=$sha STATS_OUT=/w/out/$name.json \
    node --max-old-space-size=6144 node_modules/vite/bin/vite.js build \
    --config bench/app-load/scripts/vite.stats.config.ts --outDir /w/out/$name --emptyOutDir \
    > /w/out/$name.log 2>&1) || { echo "$name failed"; tail -30 /w/out/$name.log; exit 1; }
  echo "$name built in $(( $(date +%s) - start )) s"
done
