#!/usr/bin/env bash
# Disposable parser + pgvector, private loopback namespace. Run in a fresh
# directory beside migrate, index-load.py.
set -euo pipefail
: "${BENCH_NAME:?unique container prefix}" "${SHA:?image revision}"
p="$BENCH_NAME"
test "${p#capy-bench-}" != "$p"
export IMG=capy-ingest-nonprod-parser:$SHA
export WORKERS=7 DEPTH=16
case "$1" in
  up|up-shared)
    test ! -e .index.env
    for c in "$p-parser" "$p-worker" "$p-db"; do
      if docker container inspect "$c" >/dev/null 2>&1; then echo "Already running: $c" >&2; exit 1; fi
    done
    for v in "$p-work" "$p-spool"; do
      if docker volume inspect "$v" >/dev/null 2>&1; then echo "Already exists: $v" >&2; exit 1; fi
    done
    umask 077
    db_url=postgres://capy:bench@127.0.0.1:5432/capy?sslmode=disable
    parser_port=8090
    parser_net=(--network "container:$p-db")
    worker_uid=10001
    worker_net=(--network "container:$p-db")
    if [[ "$1" == up-shared ]]; then
      # Only a temporary loopback forward to a disposable migrated cluster.
      db_url=postgres://capy:capy@127.0.0.1:16432/capy?sslmode=disable
      parser_port=18091
      parser_net=(--network bridge -p 127.0.0.1:18091:8090)
      worker_uid=$(id -u)
      test "$worker_uid" -ne 0
      worker_net=(--network host)
    fi
    token=$(openssl rand -hex 32)
    cat >.index.env <<ENV
DATABASE_URL=$db_url
CAPY_PARSE_SHARED_DIR=/var/lib/capy-parse
RELEASE_SHA=$SHA
PARSER_URL=http://127.0.0.1:$parser_port/file_parse
PARSER_TOKEN=$token
OPENBLAS_NUM_THREADS=1
OMP_NUM_THREADS=1
MALLOC_ARENA_MAX=2
ENV
    if [[ "$1" == up ]]; then
      docker run --name "$p-db" -d --network none \
        -e POSTGRES_PASSWORD=bench -e POSTGRES_USER=capy -e POSTGRES_DB=capy \
        --memory 2304m --memory-swap 3072m pgvector/pgvector:pg16
      for _ in {1..30}; do docker exec "$p-db" pg_isready -U capy -h 127.0.0.1 && break; sleep 1; done
      docker run --rm --network "container:$p-db" -v "$PWD/migrate:/migrate:ro" --env-file .index.env alpine:3.20 /migrate >migrate.log 2>&1
    fi
    NAME="$p-parser"; SPOOL="$p-spool"; WORK="$p-work"
    # Reuse the production shape from the capacity harness, keeping all traffic local.
    docker volume create "$SPOOL" >/dev/null
    docker volume create "$WORK" >/dev/null
    # parse-spool-init, as in the compose file.
    docker run --rm --network none -v "$SPOOL":/var/lib/capy-parse -v "$WORK":/run/capy-parser/work alpine:3.20 sh -c \
      "mkdir -p /var/lib/capy-parse/sources /var/lib/capy-parse/artifacts /var/lib/capy-parse/quarantine \
       && chown -R 10001:10001 /var/lib/capy-parse \
       && chmod 2770 /var/lib/capy-parse /var/lib/capy-parse/sources /var/lib/capy-parse/artifacts /var/lib/capy-parse/quarantine \
       && chown 10001:10001 /run/capy-parser/work && chmod 0700 /run/capy-parser/work"

    docker run -d --name "$NAME" "${parser_net[@]}" \
      --cap-drop ALL --security-opt no-new-privileges:true --read-only \
      --tmpfs /run/capy-parser/home:noexec,nosuid,nodev,size=64m,uid=10001,gid=10001,mode=0700 \
      -v "$SPOOL":/var/lib/capy-parse -v "$WORK":/run/capy-parser/work \
      --memory "${MEM:-14g}" --memory-swap "${SWAP:-18g}" --cpus "${CPUS:-8}" --pids-limit 512 \
      -e APP_ENV=production -e RELEASE_SHA="$SHA" -e PARSER_TOKEN="$token" \
      -e PARSER_BIND_ADDRESS=0.0.0.0 \
      -e CAPY_PARSE_WORKERS="$WORKERS" -e CAPY_PARSE_QUEUE_DEPTH="$DEPTH" \
      -e CAPY_PARSE_DOCUMENT_TIMEOUT=600 -e CAPY_PARSE_OCR_PAGE_CAP=500 -e CAPY_PARSE_MAX_PAGES=1400 \
      -e CAPY_PARSER_JVM_MAX_HEAP="${HEAP:-1g}" -e MALLOC_ARENA_MAX=2 \
      -e CAPY_PARSE_SHARED_DIR=/var/lib/capy-parse -e CAPY_OFFICE_CONVERT_TIMEOUT=180 \
      -e CAPY_OFFICE_PREVIEW_MAX_BYTES=134217728 -e CAPY_PARSE_ARTIFACT_MAX_BYTES=268435456 \
      -e CAPY_PARSE_ARTIFACT_MAX_ENTRY_BYTES=134217728 -e CAPY_PARSE_ARTIFACT_MAX_EXPANDED_BYTES=536870912 \
      -e CAPY_PARSE_CONTENT_MAX_BYTES=134217728 -e CAPY_PARSE_CONTENT_MAX_BLOCKS=250000 \
      "$IMG" uvicorn app:app --app-dir /app/parser --host 0.0.0.0 --port 8090 --workers 1 >/dev/null \
      || { echo "container did not start"; exit 1; }

    docker run -d "${worker_net[@]}" --name "$p-worker" --env-file .index.env \
      --memory 3072m --memory-swap 4096m --cap-drop ALL --security-opt no-new-privileges:true \
      -v "$PWD/bench/parsers/fixtures/docs:/docs:ro" -v "$PWD/index-load.py:/index-load.py:ro" \
      -v "$SPOOL":/var/lib/capy-parse --user "$worker_uid:10001" \
      capy-ingest-nonprod-pipeline:$SHA sleep 3600
    # Use Dockerfile's pipeline sources. A PYTHONPATH override can silently
    # load an older package cached in the image's site-packages.
    docker exec "$p-worker" python -c '
from pipeline.retrieval import chunking, indexing, store
for module in (chunking, indexing, store):
    if not module.__file__.startswith("/app/pipeline/pipeline/"):
        raise SystemExit(f"Unexpected import path: {module.__file__}")'
    ;;
  down|down-shared)
    docker rm -fv "$p-worker" "$p-parser"
    if [[ "$1" == down ]]; then docker rm -fv "$p-db"; fi
    docker volume rm "$p-work" "$p-spool"
    rm .index.env
    ;;
  *) exit 2 ;;
esac
