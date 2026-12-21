"""Separate early and settled browsing using server completion timestamps."""

import json
import math
import sys
from pathlib import Path


def rows(path):
    with path.open() as f:
        return [json.loads(line) for line in f if line.startswith(("{", "["))]


def percentile(values, pct=95):
    return sorted(values)[math.ceil(len(values) * pct / 100) - 1]


def compare(directory):
    run = json.loads((directory / "trace.json").read_text())
    if run["users"] != 3000 or run["to"] - run["from"] < 90:
        raise ValueError("Expected 3,000 users and at least 90 seconds")
    api = rows(directory / "traffic.jsonl")
    traces = rows(directory / "overview.jsonl")
    (pool_path,) = directory.glob("*.pool")
    pool = rows(pool_path)
    hosts = rows(directory / "samples.jsonl")

    def phase(first, last):
        start, end = run["from"] + first, run["from"] + last
        traffic = [x for x in api if start <= x[0] < end]
        calls = [x for x in traces if start <= x["end_ms"] / 1000 < end]
        samples = [x for x in hosts if start <= x["t"] < end and "error" not in x]
        # Pool counters summarize the ten seconds ending at the log timestamp.
        waits = [x for x in pool if start + 10 <= x["t"] < end]
        if len(samples) < 0.95 * (last - first) or not traffic or not calls:
            raise ValueError("Incomplete measurement")
        a, b = samples[0], samples[-1]
        ticks, idle = [j - i for i, j in zip(a["cpu"], b["cpu"], strict=True)]
        count = sum(x["waits"] for x in waits)
        latencies = [r[1] for r in traffic]
        return {
            "duration_s": last - first,
            "api_count": len(traffic),
            "api_errors": sum(r[2] >= 400 for r in traffic),
            "api_rps": round(len(traffic) / (last - first), 1),
            "api_p95_ms": percentile(latencies),
            "api_p99_ms": percentile(latencies, 99),
            "overview_count": len(calls),
            "overview_store_p95_ms": round(
                percentile([x["elapsed_us"] for x in calls]) / 1000, 2
            ),
            "overview_acquire_pct": round(
                100
                * sum(x["acquire_us"] for x in calls)
                / sum(x["elapsed_us"] for x in calls),
                2,
            ),
            "overview_query_p95_ms": round(
                percentile([x["query_us"] for x in calls]) / 1000, 2
            ),
            "wait_windows": len(waits),
            "mean_wait_if_busy_ms": round(sum(x["wait_ms"] for x in waits) / count, 3)
            if count
            else None,
            "cpu_busy_pct": round(100 * (1 - idle / ticks), 1),
            "db_cores": round((b["db"][0] - a["db"][0]) / (b["t"] - a["t"]) / 1e6, 2),
            "gateway_cores": round(
                (b["server"][0] - a["server"][0]) / (b["t"] - a["t"]) / 1e6, 2
            ),
        }

    summary = {
        "client_hold_s": run["to"] - run["from"],
        "client": run["overall"],
        "streams": run["streams"],
        "from": run["from"],
        "first_40s": phase(0, 40),
        "seconds_50_90": phase(50, 90),
        "first_90s": phase(0, 90),
    }
    if run["to"] - run["from"] >= 150:
        summary["seconds_90_150"] = phase(90, 150)
    trial = directory / "trial" / "results.json"
    raw = trial.with_suffix(".jsonl")
    if trial.exists() or raw.exists():
        # A raw search trace also works when the two clocks' 90-second
        # windows do not align. Browser phases stay on the browser clock.
        (run,) = rows(raw) if raw.exists() else json.loads(trial.read_text())["trials"]
        summary["search_offset_s"] = round(run["started"] - summary["from"], 3)
        if run["writers"] or run["fixed"]["count"] != 1800:
            raise ValueError("Expected search-only traffic at 20/s")
        summary["search"] = run["fixed"]
        if "verification" in run:
            verification = run["verification"]
            if (
                run["warmup"]["count"] != 200
                or verification["scheduled_distinct_queries"] != 140
                or verification["final_latency"]["count"] != 140
                or verification["scheduled_replays_differing_from_final"]
                or verification["scheduled_short_results"]
                or verification["final_short_results"]
            ):
                raise ValueError("Incomplete or inconsistent search replay")
            summary["verification"] = verification
    return summary


if __name__ == "__main__":
    print(json.dumps({p.name: compare(p) for p in map(Path, sys.argv[1:])}, indent=2))
