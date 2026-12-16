#!/bin/sh
# Build only. This overlay changes the admission rules in the test binary only.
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
files = root / "server/internal/boardpictures/boardpictures.go"
test = root / "server/internal/mcpserver/trial_test.go"
data = files.read_text()
start, end = data.index("func (p *Pictures) Files("), data.index("// DrawMissing")
trial = data[start:end].replace("boardcatalog.PicturesMax", "16")
def change(old, new):
    global trial
    assert trial.count(old) == 1
    trial = trial.replace(old, new)
change("sources := make", "var total int64\n sources := make")
change("sources = append", """total += asset.SizeBytes
 if total > 10<<20 {return nil, &Refusal{Picture:asset.ID,Reason:"trial bytes"}}
 sources = append""")
change("for _, file := range sources {", """slots := make(chan struct{},10)
 for _, file := range sources {
 slots <- struct{}{}""")
change("go func() {", "go func() {defer func(){<-slots}()")
change("return files, nil", """total = 0
 for id,data := range files {
 total += int64(len(data))
 if total > 10<<20 {return nil, &Refusal{Picture:id,Reason:"trial bytes"}}
 }
 return files,nil""")
(tmp/"files.go").write_text(data[:start]+trial+data[end:])
(tmp/"overlay.json").write_text(json.dumps({"Replace":{
    str(files):str(tmp/"files.go"),
    str(test):str(root/"bench/collaboration/scripts/picture-assets/trial_test.go"),
}}))
PY
cd server
GOOS=linux GOARCH=amd64 CGO_ENABLED=0 go test -overlay="$tmp/overlay.json" -c -ldflags='-s -w' -o "$out" ./internal/mcpserver
