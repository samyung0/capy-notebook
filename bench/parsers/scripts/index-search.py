"""Fixed arrival-rate replay of the same indexed workspace queries during ingestion."""

import asyncio
import json
import random
import sys
import time

import psycopg

from pipeline.config import cfg
from pipeline.retrieval import chunking, store


async def run():
    if cfg.dsn == "postgres://capy:capy@127.0.0.1:16432/capy?sslmode=disable":
        with psycopg.connect(cfg.dsn, connect_timeout=5) as probe:
            if not probe.execute(
                "SELECT to_regclass('public.bench_paths_1218') IS NOT NULL"
            ).fetchone()[0]:
                raise SystemExit("Missing shared benchmark sentinel")
    elif cfg.dsn != "postgres://capy:bench@127.0.0.1:5432/capy?sslmode=disable":
        raise SystemExit("Use only index-stack.sh")
    rate, duration = map(int, sys.argv[1:3])
    cutoff = float(sys.argv[3]) if len(sys.argv) >= 4 else time.time()
    # Exclude earlier single-book probes on a shared disposable DB.
    since = float(sys.argv[4]) if len(sys.argv) == 5 else 0
    with psycopg.connect(cfg.dsn) as db:
        rows = db.execute(
            """SELECT rc.workspace_id,c.indexed_text,v.embedding::text
        FROM rag_chunks c JOIN rag_contents rc ON rc.id=c.content_id
        JOIN rag_chunk_vectors_2560 v ON v.chunk_id=c.id
        JOIN workspaces w ON w.id=rc.workspace_id WHERE w.user_id='u_bench' AND rc.status='ready' AND c.chunk_idx %% 11=0 AND rc.updated_at < to_timestamp(%s)
        AND rc.updated_at >= to_timestamp(%s)
        ORDER BY rc.workspace_id,c.chunk_idx""",
            (cutoff, since),
        ).fetchall()
    queries = [
        (ws, json.loads(v), chunking.search_query_terms(t[:80])) for ws, t, v in rows
    ]
    if not queries:
        raise SystemExit("No matching workspaces")
    # Keep the arrival order so the index-write intervals remain visible.
    results = [None] * (rate * duration)
    rng = random.Random(42)

    async def one(i, at, query):
        ws, v, terms = query
        hits = await store.hybrid_search(
            workspace_id=ws, vector=v, terms=terms, file_ids=None, candidates=10
        )
        if not hits:
            raise ValueError("No results")
        results[i] = (time.monotonic() - at) * 1000

    t = time.time()
    start = time.monotonic()
    print(
        json.dumps(
            {"started": t, "rate": rate, "queries": len(queries), "duration": duration}
        ),
        flush=True,
    )
    async with asyncio.TaskGroup() as group:
        for i in range(rate * duration):
            at = start + i / rate
            await asyncio.sleep(max(0, at - time.monotonic()))
            group.create_task(one(i, at, rng.choice(queries)))
    p95_windows = []
    for offset in range(0, len(results), rate * 20):
        window = sorted(results[offset : offset + rate * 20])
        p95_windows.append(window[int(len(window) * 0.95)])
    results.sort()
    print(
        json.dumps(
            {
                "started": t,
                "finished": time.time(),
                "searches": len(results),
                "window_20s_p95_ms": p95_windows,
                "p50_ms": results[len(results) // 2],
                "p95_ms": results[int(len(results) * 0.95)],
                "p99_ms": results[int(len(results) * 0.99)],
                "max_ms": max(results),
            }
        ),
        flush=True,
    )
    await store.close_pool()


if __name__ == "__main__":
    asyncio.run(run())
