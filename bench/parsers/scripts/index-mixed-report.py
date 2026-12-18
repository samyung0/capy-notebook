"""Join benchmark-only app samples and anonymous API completions to writer windows."""

import json
import math
import sys
from pathlib import Path


def read(path):
    with path.open() as f:
        return [json.loads(line) for line in f]


def usage(samples, start, end, names, sample_rate):
    rows = [s for s in samples if start <= s["t"] < end and "error" not in s]
    if len(rows) < (end - start) * sample_rate * 0.9:
        raise ValueError("Insufficient host samples")
    first, last = rows[0], rows[-1]
    duration = last["t"] - first["t"]
    total = last["cpu"][0] - first["cpu"][0]
    idle = last["cpu"][1] - first["cpu"][1]
    result = {
        "samples": len(rows),
        "busy_pct": round(100 * (1 - idle / total), 2),
        "available_min_mib": min(r["available"] for r in rows) // 1024,
        "swap_pages": [last["swap"][i] - first["swap"][i] for i in range(2)],
    }
    for name in names:
        result[name] = {
            "cores": round((last[name][0] - first[name][0]) / duration / 1e6, 3),
            "peak_mib": round(max(r[name][1] for r in rows) / 2**20, 1),
            "oom_kills": last[name][-1] - first[name][-1],
        }
    return result


def distribution(rows):
    values = sorted(r[1] for r in rows)
    if not values:
        raise ValueError("Missing gateway completions")
    return {
        "count": len(values),
        "errors": sum(row[2] >= 400 for row in rows),
        **{
            f"p{p}_ms": values[math.ceil(p * len(values) / 100) - 1]
            for p in (50, 95, 99)
        },
        "max_ms": values[-1],
    }


def window(start, end):
    if not run["from"] - 2 <= start < end <= run["to"]:
        raise ValueError("Writer window outside the intended gateway phase")
    rows = [r for r in traffic if start <= r[0] < end]
    return {
        "api": distribution(rows),
        "api_per_second": round(len(rows) / (end - start), 1),
        "overview": distribution([r for r in rows if r[3]]),
        "app_host": usage(app, start, end, ["server", "db"], 1),
        "ingest_host": usage(ingest, start, end, ["worker", "parser"], 2),
    }


directory = Path(sys.argv[1])
run = json.loads((directory / "run.json").read_text())
trials = read(directory / "results.jsonl")
traffic = read(directory / "traffic.jsonl")
app = read(directory / "app.jsonl")
ingest = read(directory / "samples.jsonl")
for trial in trials:
    start = trial["started"]
    trial["offset_from_browser_measurement_s"] = start - run["from"]
    if trial["writers"]:
        trial["active"] = window(start, start + trial["batch_s"])
        trial["first_book_s"] = min(d["finished"] for d in trial["documents"]) - start
    trial["first_20s"] = window(start, start + 20)
    trial["fixed_window"] = window(start, start + trial["fixed"]["count"] / 20)
    if trial["writers"] == 1:
        trial["first_90s_window"] = window(start, start + 90)
    # Generator timestamps only identify the second of completion.
    buckets = [x for x in run["timeline"] if int(start) <= x["t"] < int(start) + 90]
    if len(buckets) != 90:
        raise ValueError("Incomplete first 90 s of client records")
    trial["first_90s_client"] = {
        "requests": sum(x["requests"] for x in buckets),
        "errors": sum(x["errors"] for x in buckets),
    }
    if any(
        d["vectors"] != 1540
        or not d["hits"]
        or d["batches"]["rag_chunk_vectors_2560"]["embedding_bytes"] != 1540 * 5124
        for d in trial["documents"]
    ):
        raise ValueError("Incomplete binary vector publication")
print(
    json.dumps(
        {
            "browser": {
                **{k: run[k] for k in ["users", "from", "to", "overall", "streams"]},
                "routes": [
                    r
                    for r in run["labels"]
                    if r["label"]
                    in ("GET /api/learning/overview", "GET /api/files/{id}")
                    or r.get("errors")
                ],
            },
            "trials": trials,
        },
        indent=2,
    )
)
