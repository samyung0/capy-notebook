#!/bin/sh
set -eu
cd "$(dirname "$0")/../../../.."
overlay=$(mktemp)
trap 'rm "$overlay"' EXIT
printf '{"Replace":{"%s/server/internal/assetcache/bench_test.go":"%s/bench/collaboration/scripts/picture-assets/cache_test.go"}}\n' "$PWD" "$PWD" > "$overlay"
cd server
go test -overlay="$overlay" -run='^$' -bench=BenchmarkBoardFiles -benchmem -benchtime=5x ./internal/assetcache
