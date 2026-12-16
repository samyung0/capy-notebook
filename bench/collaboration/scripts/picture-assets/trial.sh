#!/bin/sh
# Build only. Overlay the harness onto the product admission rules.
set -eu
cd "$(dirname "$0")/../../../.."
out=${1:?absolute path to output binary}
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
python3 - "$tmp" <<'PY'
import json, sys
from pathlib import Path
root = Path.cwd()
tmp = Path(sys.argv[1]).resolve()
test = root / "server/internal/mcpserver/trial_test.go"
(tmp/"overlay.json").write_text(json.dumps({"Replace":{
    str(test):str(root/"bench/collaboration/scripts/picture-assets/trial_test.go"),
}}))
PY
cd server
GOOS=linux GOARCH=amd64 CGO_ENABLED=0 go test -overlay="$tmp/overlay.json" -c -ldflags='-s -w' -o "$out" ./internal/mcpserver
