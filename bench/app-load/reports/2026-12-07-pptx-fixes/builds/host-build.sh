#!/bin/bash
# Runs inside node:22-bookworm with /w = /opt/capy-pptx-open-build-20261207.
# install <tree> (network on) or build <tree> <name> (network none).
set -euo pipefail
cd /w
export HUSKY=0 CI= npm_config_store_dir=/w/store
corepack enable >/dev/null 2>&1
t=$2
if [ "$1" = install ]; then
  rm -rf $t && mkdir $t && tar xzf $t.tgz -C $t
  mkdir -p $t/vendor/betteroffice && tar xzf betteroffice.tgz -C $t/vendor/betteroffice
  mkdir -p $t/src/features/collaboration/lateMerge && tar xzf latemerge.tgz -C $t/src/features/collaboration/lateMerge
  mkdir -p envdir && cp env.production envdir/.env.production
  (cd $t && COREPACK_ENABLE_DOWNLOAD_PROMPT=0 pnpm install --frozen-lockfile --reporter=append-only 2>&1 | tail -3)
  exit 0
fi
name=$3
mkdir -p out
start=$(date +%s)
(cd $t && CAPY_ENV_DIR=/w/envdir RELEASE_SHA=1111111111111111111111111111111111111111 STATS_OUT=/w/out/$name.json \
  node --max-old-space-size=6144 node_modules/vite/bin/vite.js build \
  --config bench/app-load/scripts/vite.stats.config.ts --outDir /w/out/$name --emptyOutDir \
  > /w/out/$name.log 2>&1) || { echo "$name failed"; tail -30 /w/out/$name.log; exit 1; }
echo "$name built in $(( $(date +%s) - start )) s"
