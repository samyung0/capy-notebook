#!/bin/bash
# Runs inside node:22-bookworm with /w = /opt/capy-canvas-slate-build-20261207.
# install (network on): unpack the branch tree and install; build (network
# none): build the branch, apply main.patch (main's presence files), build main.
set -euo pipefail
cd /w
export HUSKY=0 CI= npm_config_store_dir=/w/store
corepack enable >/dev/null 2>&1
if [ "$1" = install ]; then
  rm -rf tree envdir && mkdir tree envdir
  tar xzf src.tgz -C tree
  mkdir -p tree/vendor/betteroffice && tar xzf betteroffice.tgz -C tree/vendor/betteroffice
  for t in latemerge extra benchscripts; do tar xzf $t.tgz -C tree; done
  (cd tree && COREPACK_ENABLE_DOWNLOAD_PROMPT=0 pnpm install --frozen-lockfile --reporter=append-only 2>&1 | tail -3)
  exit 0
fi
mkdir -p out
build() {
  local name=$1 start=$(date +%s)
  (cd tree && CAPY_ENV_DIR=/w/envdir STATS_OUT=/w/out/stats-$name.json \
    node --max-old-space-size=6144 node_modules/vite/bin/vite.js build \
    --config bench/app-load/scripts/vite.stats.config.ts --outDir /w/out/dist-$name --emptyOutDir \
    > /w/out/$name.log 2>&1) || { echo "$name failed"; tail -30 /w/out/$name.log; exit 1; }
  echo "$name built in $(( $(date +%s) - start )) s"
}
build branch
(cd tree && git apply --whitespace=nowarn /w/main.patch)
build main
for n in branch main; do
  (cd tree && node bench/app-load/scripts/bundle-report.mjs /w/out/stats-$n.json /w/out/dist-$n \
    --route src/routes/Canvas.tsx > /w/out/report-$n.txt 2>&1) || echo "report $n failed"
done
