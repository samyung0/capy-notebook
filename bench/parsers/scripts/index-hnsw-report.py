"""Verify matched browsing + hybrid search runs and summarize disk growth."""

import json
import math
import sys
from pathlib import Path


def api_tail(path, start):
    # Use completions in the same window as the 90 s summary to show recovery.
    buckets = [[] for _ in range(9)]
    with (path / "traffic.jsonl").open() as traffic:
        for line in traffic:
            when, latency, *_ = json.loads(line)
            if start <= when < start + 90:
                buckets[int((when - start) // 10)].append(latency)
    return [sorted(b)[math.ceil(0.95 * len(b)) - 1] for b in buckets]


def compare(directories):
    records = []
    reference = None
    for path in directories:
        data = json.loads((path / "results.json").read_text())
        (run,) = data["trials"]
        checks = run["verification"]
        signatures = [
            checks[key]
            for key in ("inputs_sha256", "scheduled_sha256", "final_top10_sha256")
        ]
        if reference is None:
            reference = signatures
        if (
            signatures != reference
            or checks["scheduled_replays_differing_from_final"]
            or checks["scheduled_short_results"]
            or checks["final_short_results"]
            or run["warmup"]["count"] != 200
            or checks["scheduled_distinct_queries"] != 140
            or checks["final_latency"]["count"] != 140
            or run["fixed"]["count"] != 1800
            or data["browser"]["users"] != 3000
        ):
            raise ValueError(f"Unmatched traffic or rankings in {path}")
        run["api_p95_ms_by_10s"] = api_tail(path, run["started"])
        sizes = run["final_bytes"]
        initial = run["initial_bytes"]
        vectors = sizes["rag_chunk_vectors_2560"]
        graph = vectors["by_index"].get("rag_chunk_vectors_2560_embedding_idx", 0)
        if bool(graph) != (run["hnsw"] == "with"):
            raise ValueError(f"Unexpected HNSW size in {path}")
        added = sum(d["vectors"] for d in run["documents"])
        if run["writers"]:
            if added != 6160 or run["writers"] != 4:
                raise ValueError(f"Unexpected writer load in {path}")
            delta = sum(sizes[k]["total"] - initial[k]["total"] for k in sizes)
            run["growth"] = {
                "chunks": added,
                "bytes": delta,
                "bytes_per_chunk": round(delta / added, 2),
                "gib_per_million": round(delta * 1_000_000 / added / 2**30, 3),
            }
        records.append(data)
    if {r["trials"][0]["hnsw"] for r in records if r["trials"][0]["writers"]} != {
        "with",
        "without",
    }:
        raise ValueError("Both HNSW settings are required")
    return records


if __name__ == "__main__":
    print(json.dumps(compare(map(Path, sys.argv[1:])), indent=2))
