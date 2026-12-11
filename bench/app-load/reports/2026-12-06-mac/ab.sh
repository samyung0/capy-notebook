#!/bin/bash
# Interleaved A/B of the local before/after builds under the app's address:
#   ab.sh <clock offset ms> <rounds> [after name]
# before: brotli 5 (about what Cloudflare serves) on :8443; the after build on
# :8444, at brotli 11 for local-after-* (2026-12-06) and brotli 5 for
# local-after5-* (2026-12-07, brotli 11 dropped; stored in rerun-1207/).
set -uo pipefail
S=/private/tmp/claude-501/s/345668448989/scratchpad
W=/Users/sam/web/capy-notebook/.claude/worktrees/zen-lichterman-3f3fd8
OFF=$1; ROUNDS=$2; AFTER=${3:-after}
cd $W
for r in $(seq 1 $ROUNDS); do
  for cfg in before:8443 $AFTER:8444; do
    name=${cfg%%:*}; port=${cfg##*:}
    node bench/app-load/scripts/probe.cjs --offset=$OFF --resolve 127.0.0.1:$port --throttle 150,8000 \
      --runs 1 --pages canvas,todo --out $S/runs/local-$name-$r.json 2>&1 | grep -E "^(canvas|todo|trashed)" | cut -c1-140
  done
done
