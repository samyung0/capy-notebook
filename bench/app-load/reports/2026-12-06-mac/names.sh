#!/bin/bash
# For each tree: files of the two builds (release 111… and 222…) whose names
# match, and files holding the release string. Runs in /opt/capy-app-load-build-20261206/out.
cd "$(dirname "$0")/out"
for t in before after; do
  a=$(cd $t-1/assets && ls | grep -v '\.map$' | sort); b=$(cd $t-2/assets && ls | grep -v '\.map$' | sort)
  total=$(echo "$a" | wc -l); same=$(comm -12 <(echo "$a") <(echo "$b") | wc -l)
  js=$(echo "$a" | grep -c '\.js$'); samejs=$(comm -12 <(echo "$a") <(echo "$b") | grep -c '\.js$')
  holding=$(grep -l 1111111111111111111111111111111111111111 $t-1/assets/*.js | wc -l)
  bytes=$(cd $t-1/assets && comm -23 <(echo "$a") <(echo "$b") | xargs -r stat -c %s | awk '{s+=$1} END {print s+0}')
  echo "$t: $total files ($js js); same name in both builds: $same ($samejs js); js holding the release: $holding; renamed bytes (raw): $bytes"
done
