#!/bin/bash
# Runs inside node:22-bookworm with /w = /opt/capy-app-load-build-20261206.
# phase=install (network on) or phase=build (network none).
set -euo pipefail
cd /w
export HUSKY=0 CI= npm_config_store_dir=/w/store
corepack enable >/dev/null 2>&1
if [ "$1" = install ]; then
  rm -rf before after envdir
  mkdir before && tar xzf before.tgz -C before
  mkdir -p before/vendor/betteroffice && tar xzf betteroffice.tgz -C before/vendor/betteroffice
  tar xzf latemerge.tgz -C before/src/features/collaboration/lateMerge
  cp -a before after
  (cd after && git apply --whitespace=nowarn ../after.patch)
  mkdir envdir && cp env.production envdir/.env.production
  for t in before after; do
    (cd $t && COREPACK_ENABLE_DOWNLOAD_PROMPT=0 pnpm install --frozen-lockfile --reporter=append-only 2>&1 | tail -3)
  done
  exit 0
fi
mkdir -p out
for t in before after; do
  for sha in 1111111111111111111111111111111111111111 2222222222222222222222222222222222222222; do
    name=$t-${sha:0:1}
    start=$(date +%s)
    (cd $t && CAPY_ENV_DIR=/w/envdir VITE_RELEASE_SHA=$sha STATS_OUT=/w/out/$name.json \
      node --max-old-space-size=6144 node_modules/vite/bin/vite.js build \
      --config bench/app-load/scripts/vite.stats.config.ts --outDir /w/out/$name --emptyOutDir \
      > /w/out/$name.log 2>&1) || { echo "$name failed"; tail -30 /w/out/$name.log; exit 1; }
    echo "$name built in $(( $(date +%s) - start )) s"
  done
done
