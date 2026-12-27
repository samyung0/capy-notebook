#!/usr/bin/env bash

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/review/common.sh
source "$SCRIPT_DIR/common.sh"

mode="${1:-local}"
review_load_env

review_require_command git
review_require_command node

case "$mode" in
  local)
    review_require_command pnpm
    review_require_command go
    review_require_command uv
    ;;
  source)
    review_require_command codex
    review_require_command gh
    ;;
  uat)
    review_require_command curl
    review_require_authorized_uat
    ;;
  *)
    review_die "unknown mode '$mode'; use local, source, or uat"
    ;;
esac

printf 'review preflight passed for %s\n' "$mode"
