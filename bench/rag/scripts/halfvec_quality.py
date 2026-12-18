"""Read-only check of ingest's text and binary halfvec encodings on frozen Qwen data."""

import argparse
import hashlib
import json
import math
import runpy
import sqlite3
import struct
import time
from array import array
from collections import Counter
from contextlib import closing
from pathlib import Path

import psycopg

DIM = 2560
pack = struct.Struct(f"!HH{DIM}e").pack
PROMPTS = Path(__file__).resolve().parents[3] / "pipeline/pipeline/prompts/retrieval.py"
HASHES = {
    "prepared.json": "34f3b67f83601d33e4a3938efea87d59f2b919a73aa464c6b80540a45408c96a",
    "vectors.sqlite3": "93ff0eb37b45201b01eb74d3515427bd37a97abb9f8139cfbd875e5fae8d3a20",
    "dev.jsonl": "313ff544b59b81ac988cf88bebefd5ce9728e68221f965224835b4d5590ad2af",
    "heldout.jsonl": "1a6e534a7b1e0c15826654e9a6c8031bbfba5b48bdfd1e4f236ca60ee5bb8e4b",
}


def inputs(root):
    # Only the frozen public MIRACL + fictional multilingual benchmark.
    for name, digest in HASHES.items():
        with (root / name).open("rb") as f:
            if hashlib.file_digest(f, "sha256").hexdigest() != digest:
                raise ValueError(f"Unexpected fixture: {name}")
    data = json.loads((root / "prepared.json").read_bytes())
    uri = (root / "vectors.sqlite3").resolve().as_uri() + "?mode=ro&immutable=1"
    with closing(sqlite3.connect(uri, uri=True)) as cache:
        vectors = dict(cache.execute("SELECT key,value FROM vectors"))

    def vector(text):
        return list(
            struct.unpack(
                f"<{DIM}f", vectors[hashlib.sha256(text.encode()).hexdigest()]
            )
        )

    docs = sorted(data["chunks"], key=lambda c: c["id"])
    questions = data["queries"]
    qwen = runpy.run_path(str(PROMPTS))["qwen3_query"]
    for d in docs:
        d["vector"] = vector(d["text"])
    for q in questions:
        q["vector"] = vector(qwen(q["q"]))
    lexical = {}
    for split in ("dev", "heldout"):
        with (root / f"{split}.jsonl").open() as src:
            for row in map(json.loads, src):
                if row["method"] == "baseline":
                    lexical[row["id"]] = [
                        c["lexical"] for c in row["candidates"] if c["lexical"]
                    ]
    return docs, questions, lexical


# Match bench/parsers/scripts/index-replay.py's binary parameter and
# pipeline/pipeline/retrieval/store.py's vector_literal.
class Half(bytes):
    pass


class HalfDumper(psycopg.adapt.Dumper):
    format = psycopg.pq.Format.BINARY

    def dump(self, value):
        return value


def text(values):
    return "[" + ",".join(f"{v:.6g}" for v in values) + "]"


def direct(values):
    return Half(pack(DIM, 0, *values))


def rounded(values):
    # Match pgvector's float32 intermediate before conversion to float16.
    return direct(array("f", (float(f"{v:.6g}") for v in values)))


def guarded(values):
    # For ordinary halfs, rounding to six significant digits moves a value by at
    # most 5e-6 relative, or <84 binary32 steps. Include the binary32 roundings
    # and a margin. Every normal half spans 8192 binary32 steps. Revisit the
    # midpoint (4096 ± 96) and magnitudes below the smallest normal half (2^-14).
    data = array("f", values)
    for i, bits in enumerate(memoryview(data).cast("B").cast("I")):
        if (bits & 0x7FFFFFFF) < 0x38800000 or 4000 <= (bits & 8191) <= 4192:
            data[i] = float(f"{values[i]:.6g}")
    return direct(data)


def boundary_cases():
    # Every adjacent pair of positive halfs from zero through one. Exercise
    # both signs, the midpoint, either side, and the guard's edges.
    def half(i):
        return struct.unpack("!e", i.to_bytes(2, "big"))[0]

    values = []
    for i in range(0x3C00):
        middle = (half(i) + half(i + 1)) / 2
        step = 2.0 ** (math.frexp(middle)[1] - 24)
        offsets = (0, 0.25, 1, 84, 85, 96, 97, 128)
        for offset in (*offsets, *(-n for n in offsets[1:])):
            x = middle + step * offset
            values.extend((x, -x))
    return [{"vector": values[i : i + DIM]} for i in range(0, len(values), DIM)]


def encode(cur, rows):
    encoders = [text, direct, rounded, guarded]
    timings = {fn.__name__: [] for fn in encoders}
    for offset in range(3):
        for fn in encoders[offset:] + encoders[:offset]:
            start = time.process_time()
            for row in rows:
                row[fn] = fn(row["vector"])
            timings[fn.__name__].append(round(time.process_time() - start, 4))
    changed = unequal = sign_changes = 0
    for start in range(0, len(rows), 64):
        batch = rows[start : start + 64]
        sql = (
            "SELECT i, halfvec_send(t), halfvec_send(b), binary_quantize(t) <> binary_quantize(b) FROM (VALUES "
            + ",".join(f"({i},%s::halfvec,%b::halfvec)" for i in range(len(batch)))
            + ") AS x(i,t,b)"
        )
        params = [r[fn] for r in batch for fn in (text, direct)]
        result = cur.execute(sql, params, binary=True).fetchall()
        if len(result) != len(batch):
            raise ValueError("Missing round trips")
        for i, baseline, raw, signs in result:
            sign_changes += signs
            if (
                baseline != batch[i][rounded]
                or baseline != batch[i][guarded]
                or raw != batch[i][direct]
            ):
                raise ValueError(
                    "Binary round trip or decimal replica disagrees with pgvector"
                )
            if baseline != raw:
                unequal += 1
                changed += sum(
                    a != b
                    for a, b in zip(
                        array("H", baseline[4:]), array("H", raw[4:]), strict=True
                    )
                )
    return {
        "vectors": len(rows),
        "components": len(rows) * DIM,
        "changed_vectors": unequal,
        "changed_sign_codes": sign_changes,
        "changed_components": changed,
        "text_bytes": sum(len(r[text]) for r in rows),
        "binary_bytes": sum(len(r[direct]) for r in rows),
        "encode_cpu_s": timings,
    }


ARMS = {
    "baseline": "t <=> q.t",
    "ingest": "b <=> q.t",
    "queries": "t <=> q.b",
    "both": "b <=> q.b",
    "mixed": "(CASE WHEN mod(i, 2) = 0 THEN t ELSE b END) <=> q.t",
}


def ranks(cur, docs, questions):
    # Use positions in chunk ID order for the final tie-break. All vector
    # parameters travel through the actual halfvec text / binary receivers.
    def values(rows):
        return ",".join(
            f"({i},%s::text,%s::halfvec,%b::halfvec)" for i in range(len(rows))
        )

    params = [v for r in docs + questions for v in (r["locale"], r[text], r[direct])]
    scores = ", ".join(f"{expr} AS s{i}" for i, expr in enumerate(ARMS.values()))
    rankings = ", ".join(
        f"""
        (array_agg(i ORDER BY s{i},i) FILTER (WHERE scoped))[1:40],
        (array_agg(i ORDER BY s{i},i))[1:40], max(abs(s{i}-s0))"""
        for i in range(len(ARMS))
    )
    sql = f"""
        WITH docs(i,lang,t,b) AS MATERIALIZED (VALUES {values(docs)}),
             queries(i,lang,t,b) AS (VALUES {values(questions)})
        SELECT q.i, a.* FROM queries q CROSS JOIN LATERAL (
          WITH scores AS MATERIALIZED (
              SELECT i, lang=q.lang AS scoped, {scores} FROM docs
          )
          SELECT {rankings} FROM scores
        ) a
    """
    return cur.execute(sql, params, binary=True).fetchall()


def fused(ids, lexical):
    scores = Counter({cid: 1 / (60 + i) for i, cid in enumerate(ids, 1)})
    for row in lexical:
        scores[row["id"]] += (1 if row["exact"] else 0.5) / (60 + row["rank"])
    return sorted(scores, key=lambda k: (-scores[k], k))[:40]


def compare(stats, old, new, files, qrels):
    if len(old) != 40 or len(new) != 40:
        raise ValueError("Incomplete top 40")
    for k in (1, 5, 10, 20, 40):
        stats[f"order_{k}"] += old[:k] != new[:k]
        stats[f"set_{k}"] += set(old[:k]) != set(new[:k])

    for rank, (a, b) in enumerate(zip(old, new, strict=True), 1):
        if a != b:
            stats[f"changed_at_{rank}"] += 1

    def grades(ids):
        seen = set()
        result = []
        for cid in ids[:5]:
            file = files[cid]
            result.append(0 if file in seen else qrels.get(file, 0))
            seen.add(file)
        return result

    before, after = grades(old), grades(new)
    stats["grades_5"] += before != after
    stats["hits_before"] += max(before) > 0
    stats["hits_after"] += max(after) > 0


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "root", type=Path, help="2026-09-13-multilingual-language-handling"
    )
    parser.add_argument(
        "--port", type=int, required=True, help="local disposable pgvector"
    )
    args = parser.parse_args()
    docs, questions, lexical = inputs(args.root)
    with (
        psycopg.connect(
            host="127.0.0.1",
            port=args.port,
            user="postgres",
            dbname="postgres",
            options="-c default_transaction_read_only=on",
            connect_timeout=5,
        ) as db,
        db.cursor() as cur,
    ):
        HalfDumper.oid, version = cur.execute(
            "SELECT 'halfvec'::regtype::oid,extversion FROM pg_extension WHERE extname='vector'"
        ).fetchone()
        cur.adapters.register_dumper(Half, HalfDumper)
        results = {
            "pgvector": version,
            "passages": encode(cur, docs),
            "queries": encode(cur, questions),
            "midpoints": encode(cur, boundary_cases()),
        }
        rows = ranks(cur, docs, questions)
    if len(rows) != len(questions):
        raise ValueError("Incomplete ranking")
    files = {d["id"]: d["file_id"] for d in docs}
    results["locale_sizes"] = Counter(d["locale"] for d in docs)
    results["distinct_passage_texts"] = len({d["text"] for d in docs})
    results["ranking"] = {}
    for arm, name in enumerate(ARMS):
        if arm == 0:
            continue
        same, all_docs, hybrid = Counter(), Counter(), Counter()
        for i, *scores in rows:
            q = questions[i]
            t, m, _ = scores[:3]
            b, n, _ = scores[3 * arm : 3 * arm + 3]
            old, new, pooled, other = (
                [docs[j]["id"] for j in ids] for ids in (t, b, m, n)
            )
            compare(same, old, new, files, q["qrels"])
            compare(all_docs, pooled, other, files, q["qrels"])
            lex = lexical[q["id"]]
            compare(hybrid, fused(old, lex), fused(new, lex), files, q["qrels"])
        results["ranking"][name] = {
            "max_distance_delta": max(r[3 * arm + 3] for r in rows),
            "by_locale": same,
            "pooled": all_docs,
            "frozen_fusion": hybrid,
        }
    print(json.dumps(results, indent=2))


if __name__ == "__main__":
    main()
