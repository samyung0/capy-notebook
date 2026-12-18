"""Inside index-stack.sh only. Use actual parser, chunker, index, publication and search."""

import asyncio
import hashlib
import json
import multiprocessing
import os
import random
import secrets
import sys
import tempfile
import time
import zipfile
from concurrent.futures import ProcessPoolExecutor, ThreadPoolExecutor, as_completed
from pathlib import Path

import psycopg

from pipeline import obs, registry
from pipeline.config import cfg
from pipeline.parse import parser_client as parser
from pipeline.retrieval import chunking, indexing, store


def vector(text):
    # A new seed simulates unseen vectors for the same parsed passages.
    return random.Random(os.environ.get("BENCH_VECTOR_SEED", "") + text).choices(
        VALUES, k=cfg.embedding_dim
    )


VALUES = [(n - 128) / 4096 for n in range(256)]


async def embed(texts, *, spec):
    return [vector(t) for t in texts]


async def complete(*args, **kwargs):
    return "Benchmark descriptor from a local model stub."


def parse(path):
    obs.start_usage()
    t = time.time()
    uid = secrets.token_hex(10)
    key = "sources/" + uid
    src = Path(cfg.parse_shared_dir, key)
    try:
        src.write_bytes(path.read_bytes())
        if path.suffix == ".pptx":
            with zipfile.ZipFile(src, "a") as z:
                z.comment = uid.encode()
        else:
            with src.open("ab") as f:
                f.write(b"\n%" + uid.encode() + b"\n")
        desc = parser.source_descriptor(
            source_key=key,
            source_sha256=hashlib.sha256(src.read_bytes()).hexdigest(),
            route=parser.ROUTE_FAST,
        )
        start = time.time()
        artifact = parser.ensure_artifact(desc, path.name, "job_" + uid)
        published = time.time()
        parser.validate_artifact(
            artifact, route=parser.ROUTE_FAST, office=path.suffix == ".pptx"
        )
        usage = obs.take_parse_usage()
        return (
            uid,
            path,
            artifact,
            {
                "server_pages": usage.pages,
                "ocr_pages": usage.ocr_pages,
                "queue_ms": usage.queue_milliseconds,
                "file": path.name,
                "started": t,
                "stage_s": start - t,
                "parse_s": published - start,
                "validation_s": time.time() - published,
                "ready": time.time(),
            },
        )
    finally:
        src.unlink(missing_ok=True)


def init_worker():
    registry.registry.refresh()
    indexing.models.embed = embed
    indexing.models.complete_text = complete


def post(args):
    uid, path, artifact, stats = args
    started = time.time()
    with tempfile.TemporaryDirectory() as folder:
        blocks = parser.extract_artifact(
            artifact,
            Path(folder),
            route=parser.ROUTE_FAST,
            office=path.suffix == ".pptx",
        )
        extracted = time.time()
        chunks = chunking.chunk_content_list(blocks)
        chunked = time.time()
        if not chunks:
            raise ValueError("No text in " + path.name)
        stats.update(
            blocks=len(blocks),
            chunks=len(chunks),
            pages=max(int(x.get("page_idx") or 0) for x in blocks) + 1,
            wait_s=started - stats["ready"],
            extract_s=extracted - started,
            chunk_s=chunked - extracted,
        )
        asyncio.run(index(uid, path, chunks, stats))
    parser.discard_artifact(artifact)
    stats.update(elapsed_s=time.time() - stats["started"], finished=time.time())
    return stats


async def index(uid, path, chunks, stats):
    started = time.time()
    ws = "ws_" + uid
    file = "f_" + uid
    claim = "job_" + uid
    with psycopg.connect(cfg.dsn) as db:
        row = db.execute(
            """INSERT INTO workspaces(id,user_id,name) VALUES (%s,'u_bench','Bench')
        RETURNING embedding_provider_slug,embedding_model_slug,embedding_model_version""",
            (ws,),
        ).fetchone()
        db.execute(
            """INSERT INTO files (id,workspace_id,user_id,name,kind,size_bytes,status,blob_path)
            VALUES (%s,%s,'u_bench',%s,%s,%s,'ready',%s)""",
            (
                file,
                ws,
                path.name,
                path.suffix[1:],
                path.stat().st_size,
                "sources/" + uid,
            ),
        )
    registry.set_job_pins(
        registry.JobPins(
            ingest=registry.registry.default(registry.Slot.INGEST),
            embedding=registry.resolve_pinned(*row, registry.Slot.RETRIEVAL),
            captioning=registry.registry.default(registry.Slot.CAPTIONING),
        )
    )
    try:
        info = await store.attach_file_content(
            workspace_id=ws,
            file_id=file,
            content_hash=indexing.content_hash(chunks),
            claim_job_id=claim,
        )
        cid = info["content_id"]
        attached = time.time()
        result = await indexing.index_file(
            workspace_id=ws,
            file_id=file,
            content_id=cid,
            file_name=path.name,
            chunks=chunks,
            claim_job_id=claim,
        )
        if result["summary_error"]:
            raise result["summary_error"]
        indexed = time.time()
        await store.publish_file_content(
            workspace_id=ws, file_id=file, content_id=cid, claim_job_id=claim
        )
        published = time.time()
        query = chunks[len(chunks) // 2].indexed_text()
        hits = await store.hybrid_search(
            workspace_id=ws,
            vector=vector(query),
            terms=chunking.search_query_terms(query[:80]),
            file_ids=None,
            candidates=10,
        )
        searched = time.time()
        if not hits:
            raise ValueError("No hits")
        with psycopg.connect(cfg.dsn) as db:
            count = db.execute(
                """SELECT count(*) FROM rag_chunks c JOIN rag_chunk_vectors_2560 v ON v.chunk_id=c.id WHERE c.content_id=%s""",
                (cid,),
            ).fetchone()[0]
        if count != len(chunks):
            raise ValueError(f"{count} vectors for {len(chunks)} chunks")
        stats.update(
            setup_s=attached - started,
            index_s=indexed - attached,
            publish_s=published - indexed,
            search_s=searched - published,
            hits=len(hits),
            vectors=count,
        )
    finally:
        await store.close_pool()
        registry.set_job_pins(None)


def run():
    if cfg.dsn == "postgres://capy:capy@127.0.0.1:16432/capy?sslmode=disable":
        with psycopg.connect(cfg.dsn, connect_timeout=5) as probe:
            if not probe.execute(
                "SELECT to_regclass('public.bench_paths_1218') IS NOT NULL"
            ).fetchone()[0]:
                raise SystemExit("Missing shared benchmark sentinel")
    elif cfg.dsn != "postgres://capy:bench@127.0.0.1:5432/capy?sslmode=disable":
        raise SystemExit("Use only index-stack.sh")
    with psycopg.connect(cfg.dsn) as db:
        db.execute(
            "INSERT INTO users(id,name,email) VALUES ('u_bench','Benchmark','bench@capynotebook.test') ON CONFLICT (id) DO NOTHING"
        )
    docs = {
        "paper": "2604.03051v1.pdf",
        "deck": "lecture_deck.pdf",
        "book": "Biology_for_the_IB_Diploma.pdf",
        "ppt": "jp_llm2.pptx",
    }
    files = [Path("/docs", docs[key]) for key in sys.argv[2:]] * int(sys.argv[1])
    print(json.dumps({"started": time.time(), "requests": len(files)}), flush=True)
    with (
        ProcessPoolExecutor(
            4, initializer=init_worker, mp_context=multiprocessing.get_context("spawn")
        ) as workers,
        ThreadPoolExecutor(8) as clients,
    ):
        pending = []
        for f in as_completed([clients.submit(parse, path) for path in files]):
            pending.append(workers.submit(post, f.result()))
        for f in as_completed(pending):
            print(json.dumps(f.result()), flush=True)
    print(json.dumps({"ended": time.time()}), flush=True)


if __name__ == "__main__":
    run()
