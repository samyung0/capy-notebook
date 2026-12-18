"""Replay one parsed textbook against index-stack.sh’s disposable PostgreSQL."""

import asyncio
import json
import os
import random
import runpy
import secrets
import statistics
import struct
import sys
import tempfile
import time
from pathlib import Path

import psycopg

from pipeline.config import cfg
from pipeline.parse import parser_client as parser
from pipeline.retrieval import chunking, indexing, store

load = runpy.run_path("/index-load.py")
book = Path("/docs/Biology_for_the_IB_Diploma.pdf")
cache = Path("/tmp/book-blocks.json")


def prepare():
    _, _, artifact, stats = load["parse"](book)
    try:
        with tempfile.TemporaryDirectory() as directory:
            blocks = parser.extract_artifact(
                artifact, Path(directory), route=parser.ROUTE_FAST, office=False
            )
            cache.write_text(json.dumps(blocks))
            print(
                json.dumps(
                    {**stats, "chunks": len(chunking.chunk_content_list(blocks))}
                )
            )
    finally:
        parser.discard_artifact(artifact)


def probe():
    if cfg.dsn == "postgres://capy:bench@127.0.0.1:5432/capy?sslmode=disable":
        return psycopg.connect(cfg.dsn, autocommit=True, connect_timeout=5)
    if cfg.dsn != "postgres://capy:capy@127.0.0.1:16432/capy?sslmode=disable":
        raise SystemExit("Use only index-stack.sh up-shared")
    db = psycopg.connect(cfg.dsn, autocommit=True, connect_timeout=5)
    if not db.execute(
        "SELECT to_regclass('public.bench_paths_1218') IS NOT NULL"
    ).fetchone()[0]:
        raise SystemExit("Missing shared benchmark sentinel")
    return db


def snapshot(db):
    if db.info.port == 5432:  # The isolated cluster doesn't load pg_stat_statements.
        return {}
    return {
        table: vals
        for table, *vals in db.execute("""
        SELECT split_part(lower(ltrim(query)), ' ', 3) AS tbl,
               sum(calls), sum(rows), sum(total_exec_time), sum(wal_bytes),
               sum(shared_blks_read), sum(shared_blks_hit)
        FROM pg_stat_statements
        WHERE dbid=(SELECT oid FROM pg_database WHERE datname=current_database())
        AND (ltrim(query) ILIKE 'insert into rag_chunks %'
             OR ltrim(query) ILIKE 'insert into rag_chunk_vectors_2560 %')
        GROUP BY 1""")
    }


def deltas(before, after):
    results = {}
    for table, row in after.items():
        old = before.get(table, [0] * len(row))
        calls, rows, ms, wal, reads, hits = [
            a - b for a, b in zip(row, old, strict=True)
        ]
        results[table] = {
            "calls": int(calls),
            "rows": int(rows),
            "exec_s": round(ms / 1000, 3),
            "wal_bytes": int(wal),
            "reads": int(reads),
            "hits": int(hits),
        }
    return results


class HalfVector(bytes):
    """Benchmark-only, checked against the stored text path byte for byte."""


class HalfVectorDumper(psycopg.adapt.Dumper):
    format = psycopg.pq.Format.BINARY

    def dump(self, value):
        return value


def verify_binary(db):
    # The benchmark's regular fixture has exactly representable binary values.
    # More precise inputs can disagree with the production six-digit text path.
    rng = random.Random(42)
    pack = struct.Struct(f"!HH{cfg.embedding_dim}e").pack
    results = {}
    with db.cursor() as cursor:
        HalfVectorDumper.oid = db.execute("SELECT 'halfvec'::regtype::oid").fetchone()[
            0
        ]
        cursor.adapters.register_dumper(HalfVector, HalfVectorDumper)
        for kind in ("fixture", "high-precision"):
            changed = 0
            unequal = 0
            for i in range(32):
                vector = (
                    load["vector"](str(i))
                    if kind == "fixture"
                    else [
                        rng.uniform(-0.03125, 0.03125) for _ in range(cfg.embedding_dim)
                    ]
                )
                payload = HalfVector(pack(cfg.embedding_dim, 0, *vector))
                text, binary = cursor.execute(
                    "SELECT halfvec_send(%s::halfvec),halfvec_send(%s::halfvec)",
                    (store.vector_literal(vector), payload),
                ).fetchone()
                if binary != payload:
                    raise ValueError("Binary halfvec round trip changed")
                unequal += int(text != binary)
                changed += sum(
                    text[j : j + 2] != binary[j : j + 2]
                    for j in range(4, len(binary), 2)
                )
            results[kind] = {
                "vectors": 32,
                "components": 32 * cfg.embedding_dim,
                "unequal_vectors": unequal,
                "changed_components": changed,
            }
    print(json.dumps(results))


async def binary_embeddings(texts, spec):
    pack = struct.Struct(f"!HH{cfg.embedding_dim}e").pack
    result = []
    for start in range(0, len(texts), cfg.embedding_batch):
        vectors = await load["embed"](
            texts[start : start + cfg.embedding_batch], spec=spec
        )
        result.extend(HalfVector(pack(cfg.embedding_dim, 0, *vec)) for vec in vectors)
    return result


def digest(db, uid):
    return db.execute(
        """
        SELECT md5(string_agg(md5(halfvec_send(v.embedding)), '' ORDER BY c.chunk_idx))
        FROM rag_chunks c JOIN rag_chunk_vectors_2560 v ON v.chunk_id = c.id
        JOIN rag_file_contents f ON f.content_id=c.content_id
        WHERE f.file_id=%s
    """,
        ("f_" + uid,),
    ).fetchone()[0]


async def replay(stats, chunks, uid, binary_oid):
    # Both formats use the same production transaction and SQL. Batch wall time
    # includes driver overhead, transfer and the server response.
    many = psycopg.AsyncCursor.executemany

    async def timed(cursor, sql, params, *args, **kwargs):
        table = sql.strip().split()[2]
        if table not in ("rag_chunk_vectors_2560", "rag_chunks"):
            return await many(cursor, sql, params, *args, **kwargs)
        if binary_oid and table == "rag_chunk_vectors_2560":
            cursor.adapters.register_dumper(HalfVector, HalfVectorDumper)
        start = time.perf_counter()
        cpu = time.process_time()
        batch = {"rows": 0, "embedding_bytes": 0}

        def counted():
            for row in params:
                batch["rows"] += 1
                if table == "rag_chunk_vectors_2560":
                    batch["embedding_bytes"] += len(row["embedding"])
                yield row

        result = await many(cursor, sql, counted(), *args, **kwargs)
        batch.update(
            wall_s=time.perf_counter() - start, cpu_s=time.process_time() - cpu
        )
        stats["batches"][table] = batch
        return result

    def trace(fn):
        async def wrapper(*args, **kwargs):
            start = time.perf_counter()
            result = await fn(*args, **kwargs)
            stats[fn.__name__ + "_s"] = time.perf_counter() - start
            return result

        return wrapper

    replace = store.replace_content_chunks
    embed = indexing._embed_literals
    try:
        if binary_oid:
            HalfVectorDumper.oid = binary_oid
            indexing._embed_literals = binary_embeddings
        indexing._embed_literals = trace(indexing._embed_literals)
        psycopg.AsyncCursor.executemany = timed
        store.replace_content_chunks = trace(replace)
        await load["index"](uid, book, chunks, stats)
    finally:
        indexing._embed_literals = embed
        psycopg.AsyncCursor.executemany = many
        store.replace_content_chunks = replace


def run(label, count):
    if Path(store.__file__) != Path("/app/pipeline/pipeline/retrieval/store.py"):
        raise SystemExit("Wrong pipeline import path")
    chunks = chunking.chunk_content_list(json.loads(cache.read_text()))
    if not chunks:
        raise SystemExit("Empty book")
    with probe() as db:
        db.execute(
            "INSERT INTO users(id,name,email) VALUES ('u_bench','Benchmark','bench@capynotebook.test') ON CONFLICT(id) DO NOTHING"
        )
        load["init_worker"]()
        binary_oid = db.execute("SELECT 'halfvec'::regtype::oid").fetchone()[0]
        expected = None
        for i in range(count):
            rtts = []
            for _ in range(20):
                begin = time.perf_counter()
                db.execute("SELECT 1")
                rtts.append((time.perf_counter() - begin) * 1000)
            stats = {
                "label": label,
                "vector_seed": os.environ.get("BENCH_VECTOR_SEED", ""),
                "i": i + 1,
                "batches": {},
                "rtt_p50_ms": statistics.median(rtts),
                "rtt_max_ms": max(rtts),
            }
            uid = secrets.token_hex(10)
            binary = label == "compare" and i % 2 == 1
            stats["format"] = "binary" if binary else "text"
            before = snapshot(db)
            stats["started"] = time.time()
            asyncio.run(replay(stats, chunks, uid, binary_oid if binary else None))
            stats["finished"] = time.time()
            stats["sql"] = deltas(before, snapshot(db))
            stats["hash"] = digest(db, uid)
            if expected is None:
                expected = stats["hash"]
            if not expected or stats["hash"] != expected:
                raise ValueError("Stored vector mismatch")
            print(json.dumps(stats), flush=True)


if __name__ == "__main__":
    if sys.argv[1] == "prepare":
        prepare()
    elif sys.argv[1] == "verify":
        with probe() as db:
            verify_binary(db)
    else:
        run(sys.argv[1], int(sys.argv[2]))
