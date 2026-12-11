#!/bin/bash
# Interleaved on UAT's one deploy: the page's classic Clerk tag, and the same
# tag made anonymous (--simulate anonymous, as UAT served it before
# b4afe6482). Results go to ab/ beside this script.
#   uat-ab.sh <clock offset ms> <rounds>
set -uo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
OFF=$1; ROUNDS=$2
cd "$HERE/../../../.."
mkdir -p "$HERE/ab"
for r in $(seq 1 $ROUNDS); do
  for cfg in classic: anonymous:anonymous; do
    name=${cfg%%:*}; sim=${cfg#*:}
    node bench/app-load/scripts/probe.cjs --offset=$OFF --runs 1 --pages canvas,todo \
      ${sim:+--simulate $sim} --out "$HERE/ab/uat-$name-$r.json" > /dev/null 2>&1
    # The deploy under test, to catch one rolling out mid-run.
    echo "round $r $name exit $? $(curl -s https://uat.capynotebook.com/ | grep -o 'content="[0-9a-f]*" name="capy-release"')"
  done
done
