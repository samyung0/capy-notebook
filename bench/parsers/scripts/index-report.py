"""In the result directory, run index-report.py <batch log>..."""

import json
import math
import sys
from pathlib import Path


def quantile(values, q):
    return sorted(values)[math.ceil(q * len(values)) - 1]


def resources(samples, start, end):
    rows = [r for r in samples if start <= r["t"] <= end]
    if len(rows) < max(2, (end - start) * 1.8):
        raise ValueError("Insufficient sampler coverage")
    first, last = rows[0], rows[-1]
    secs = last["t"] - first["t"]
    result = {
        "samples": len(rows),
        "min_available_mib": min(r["available"] for r in rows) / 1024,
        "swap_delta_pages": [
            b - a for a, b in zip(first["swap"], last["swap"], strict=True)
        ],
    }
    if "cpu" in first:
        busy = 1 - (last["cpu"][1] - first["cpu"][1]) / (
            last["cpu"][0] - first["cpu"][0]
        )
        result["host_busy_pct"] = 100 * busy
    for key in ["parser", "worker", "db"]:
        if key == "db" and key not in first:
            continue
        result[key] = {
            "cores": (last[key][0] - first[key][0]) / 1e6 / secs,
            "max_mib": max(r[key][1] for r in rows) / 2**20,
            "max_anon_mib": max(r[key][2] for r in rows) / 2**20,
            "max_swap_mib": max(r[key][3] for r in rows) / 2**20,
            "oom_kills": last[key][4] - first[key][4],
        }
    return result


def report(name, samples):
    first, *docs, last = map(json.loads, Path(name).read_text().splitlines())
    if "searches" in last:
        if last["searches"] != first["rate"] * first["duration"]:
            raise ValueError("Incomplete query replay")
        return {
            **first,
            **last,
            "resources": resources(samples, first["started"], last["finished"]),
        }
    if len(docs) != first["requests"]:
        raise ValueError("Incomplete batch")
    start = first["started"]
    end = last["ended"]
    pages = sum(d["server_pages"] for d in docs)
    totals = {
        field: sum(d[field] for d in docs)
        for field in ["vectors", "chunks", "ocr_pages", "blocks"]
    }
    for d in docs:
        d["batch_to_search_s"] = d["finished"] - start
        if d["vectors"] != d["chunks"] or not d["hits"]:
            raise ValueError("Missing vectors or search results")
    metrics = {}
    for field in [
        "parse_s",
        "validation_s",
        "extract_s",
        "chunk_s",
        "index_s",
        "publish_s",
        "search_s",
        "elapsed_s",
        "batch_to_search_s",
        "queue_ms",
        "wait_s",
    ]:
        metrics[field] = {
            f"p{q}": quantile([d[field] for d in docs], q / 100) for q in [50, 95, 100]
        }
    return {
        **first,
        **last,
        **totals,
        "pages": pages,
        "seconds": end - start,
        "pages_per_min": pages * 60 / (end - start),
        "latency": metrics,
        "resources": resources(samples, start, end),
        "files": {
            file: {
                field: [round(d[field], 3) for d in docs if d["file"] == file]
                for field in ["parse_s", "index_s", "elapsed_s"]
            }
            for file in sorted({d["file"] for d in docs})
        },
    }


samples = [json.loads(l) for l in Path("samples.jsonl").read_text().splitlines()]
print(json.dumps({name: report(name, samples) for name in sys.argv[1:]}, indent=2))
