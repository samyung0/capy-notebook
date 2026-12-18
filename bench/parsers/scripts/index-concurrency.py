"""ABBA comparison on fresh clones of the same disposable, seeded index."""

import asyncio
import json
import math
import multiprocessing
import os
import random
import runpy
import secrets
import subprocess
import sys
import time
from concurrent.futures import ProcessPoolExecutor
from contextlib import nullcontext
from pathlib import Path

import psycopg
from psycopg import sql

from pipeline.config import cfg
from pipeline.retrieval import chunking, store

probe = runpy.run_path("/tmp/index-replay.py")
source = "postgres://capy:capy@127.0.0.1:16432/capy?sslmode=disable"
rate = 20
warmup = 10
documents = 4
seed_rows = 1540


def check(db, expected=seed_rows):
    if not db.execute(
        "SELECT to_regclass('public.bench_paths_1218') IS NOT NULL"
    ).fetchone()[0]:
        raise SystemExit("Missing test sentinel")
    if (
        db.execute("SELECT count(*) FROM rag_chunk_vectors_2560").fetchone()[0]
        != expected
    ):
        raise SystemExit("Unexpected number of seed vectors")


def seed():
    if cfg.dsn != source.replace("/capy?", "/benchseed?"):
        raise SystemExit("Only the dedicated benchseed template is supported")
    with psycopg.connect(cfg.dsn, autocommit=True) as db:
        check(db, 0)
        db.execute(
            "INSERT INTO users(id,name,email) VALUES ('u_bench','Benchmark','bench@capynotebook.test')"
        )
        setup()
        uid = secrets.token_hex(10)
        stats = {"started": time.time(), "batches": {}}
        asyncio.run(probe["replay"](stats, chunks, uid))
        stats["finished"] = time.time()
        check(db)
        print(json.dumps(stats))


def compare(writers=(2, 4, 4, 2), ramp=None):
    if cfg.dsn != source:
        raise SystemExit("Only the dedicated shared benchmark cluster is supported")
    template = "capy" if ramp is None else "benchseed"
    with psycopg.connect(source.replace("/capy?", f"/{template}?")) as db:
        check(db)
    script = Path(__file__).resolve()
    for trial, workers in enumerate(writers, 1):
        name = "bench_idx_" + secrets.token_hex(8)
        target = source.replace("/capy?", f"/{name}?")
        with psycopg.connect(
            source.replace("/capy?", "/postgres?"), autocommit=True
        ) as admin:
            # No FORCE or IF EXISTS. Only remove a database that we created ourselves.
            admin.execute(
                sql.SQL("CREATE DATABASE {} TEMPLATE {}").format(
                    sql.Identifier(name), sql.Identifier(template)
                )
            )
            try:
                with psycopg.connect(target) as db:
                    check(db)
                subprocess.run(
                    [
                        sys.executable,
                        str(script),
                        str(trial),
                        str(workers),
                        str(ramp or 0),
                    ],
                    env={**os.environ, "DATABASE_URL": target},
                    check=True,
                )
            finally:
                admin.execute(sql.SQL("DROP DATABASE {}").format(sql.Identifier(name)))


def setup():
    global chunks
    chunks = chunking.chunk_content_list(json.loads(probe["cache"].read_text()))
    probe["load"]["init_worker"]()


def write_book(number):
    # Same four vector sets across arms, different between books.
    os.environ["BENCH_VECTOR_SEED"] = f"writer-{number}:"
    stats = {"document": number, "batches": {}, "started": time.time()}
    asyncio.run(probe["replay"](stats, chunks, secrets.token_hex(10)))
    stats["finished"] = time.time()
    return stats


def search_pool(db):
    rows = db.execute("""
        SELECT rc.workspace_id,c.indexed_text,v.embedding::text
        FROM rag_chunks c JOIN rag_contents rc ON rc.id=c.content_id
        JOIN rag_chunk_vectors_2560 v ON v.chunk_id=c.id
        JOIN workspaces w ON w.id=rc.workspace_id
        WHERE w.user_id='u_bench' AND rc.status='ready' AND c.chunk_idx % 11=0
        ORDER BY rc.workspace_id,c.chunk_idx""").fetchall()
    if len(rows) != 140:
        raise ValueError("Expected 140 seed queries")
    return [
        (ws, json.loads(v), chunking.search_query_terms(t[:80])) for ws, t, v in rows
    ]


def metrics(values):
    data = sorted(values)

    def q(p):
        return round(data[math.ceil(p * len(data)) - 1], 2)

    return {
        "count": len(data),
        "p50_ms": q(0.5),
        "p95_ms": q(0.95),
        "p99_ms": q(0.99),
        "max_ms": q(1),
        "over_500ms": sum(x > 500 for x in data),
    }


async def arm(trial, workers, ramp):
    duration = 130 if workers == 1 else 90
    name = cfg.dsn.split("/")[-1].split("?")[0]
    if not name.startswith("bench_idx_") or cfg.dsn != source.replace(
        "/capy?", f"/{name}?"
    ):
        raise SystemExit("Only a benchmark clone is supported")
    ctx = multiprocessing.get_context("spawn")
    with (
        psycopg.connect(cfg.dsn, autocommit=True) as db,
        (
            ProcessPoolExecutor(workers, initializer=setup, mp_context=ctx)
            if workers
            else nullcontext()
        ) as pool,
    ):
        check(db)
        queries = search_pool(db)
        before = probe["snapshot"](db)
        # Start all child processes before the first scheduled write.
        if pool:
            list(pool.map(abs, range(workers)))
        rng = random.Random(42)
        latencies = []
        dispatch = []

        async def search(at, query):
            ws, v, terms = query
            dispatch.append(1000 * (time.monotonic() - at))
            hits = await store.hybrid_search(
                workspace_id=ws, vector=v, terms=terms, file_ids=None, candidates=10
            )
            if not hits:
                raise ValueError("Query returned no results")
            return 1000 * (time.monotonic() - at)

        # Align search warm-up with the last ten seconds of the gateway ramp.
        if ramp:
            delay = ramp + 134 - warmup - time.time()
            if delay <= 0 or delay > 150:
                raise ValueError("Expected a current gateway ramp start time")
            await asyncio.sleep(delay)
        t0 = time.monotonic()
        wall = time.time()
        async with asyncio.TaskGroup() as group:
            for i in range((warmup + duration) * rate):
                at = t0 + i / rate
                await asyncio.sleep(max(0, at - time.monotonic()))
                if i == warmup * rate:
                    started = time.time()
                    pending = (
                        [pool.submit(write_book, n) for n in range(documents)]
                        if pool
                        else []
                    )
                    print(
                        f"trial {trial}, {workers} writers started {started}",
                        file=sys.stderr,
                        flush=True,
                    )
                latencies.append(group.create_task(search(at, rng.choice(queries))))
        finished = time.time()
        await store.close_pool()
        docs = [task.result() for task in pending]
        elapsed = max(d["finished"] for d in docs) - started if docs else 0
        if elapsed > duration:
            raise ValueError("Increase duration to cover every writer")
        sql_stats = probe["deltas"](before, probe["snapshot"](db))
        if len(sql_stats) != (2 if workers else 0) or any(
            x["rows"] != documents * seed_rows for x in sql_stats.values()
        ):
            raise ValueError("Wrong number of indexed rows")
        values = [task.result() for task in latencies]
        replay = values[warmup * rate :]
        print(
            json.dumps(
                {
                    "trial": trial,
                    "writers": workers,
                    "search_started": wall,
                    "started": started,
                    "finished": finished,
                    "batch_s": elapsed,
                    "vectors_per_s": documents * seed_rows / elapsed if docs else None,
                    "warmup": metrics(values[: warmup * rate]),
                    "fixed": metrics(replay),
                    "first_90s": metrics(replay[: 90 * rate]),
                    "during_batch": metrics(replay[: math.ceil(elapsed * rate)])
                    if docs
                    else None,
                    "dispatch": metrics(dispatch),
                    "windows_5s": [
                        metrics(replay[i : i + rate * 5])
                        for i in range(0, len(replay), rate * 5)
                    ],
                    "documents": docs,
                    "sql": sql_stats,
                }
            ),
            flush=True,
        )


if __name__ == "__main__":
    if len(sys.argv) == 1:
        compare()
    elif sys.argv[1:] == ["seed"]:
        seed()
    elif sys.argv[1] == "mixed" and sys.argv[2] in ("0", "1", "2", "4"):
        compare([int(sys.argv[2])], int(sys.argv[3]))
    else:
        asyncio.run(arm(int(sys.argv[1]), int(sys.argv[2]), int(sys.argv[3])))
