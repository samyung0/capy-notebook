"""Summarize pgx traces from overview-overlay.py. Pass the results directory."""

import json
import math
import sys
from collections import Counter
from pathlib import Path


def percentiles(values):
    values = sorted(values)
    return {f"p{p}": values[math.ceil(len(values) * p / 100) - 1] for p in [50, 95, 99]}


def summary(rows):
    total = sum(r["elapsed_us"] for r in rows)
    calls = Counter()
    times = Counter()
    for row in rows:
        for name, method in row["methods"].items():
            calls[name] += method["calls"]
            times[name] += method["us"]
    return {
        "count": len(rows),
        "queries": dict(sorted(Counter(r["queries"] for r in rows).items())),
        "acquisitions": percentiles(r["acquisitions"] for r in rows),
        **{
            name + "_ms": percentiles(r[name + "_us"] / 1000 for r in rows)
            for name in ["elapsed", "acquire", "query"]
        },
        "acquire_pct": round(100 * sum(r["acquire_us"] for r in rows) / total, 2),
        "query_pct": round(100 * sum(times.values()) / total, 2),
        "methods": {
            name: {"calls": calls[name], "ms": round(us / 1000, 2)}
            for name, us in times.most_common()
        },
    }


def traces(path):
    return [
        json.loads(line)
        for line in path.read_text().splitlines()
        if line.startswith("{")
    ]


def fixture(path):
    groups = {}
    for line in path.read_text().splitlines():
        if line.startswith("fixture "):
            _, practised, size = line.split()
            group = groups[f"practised={practised} workspaces={size}"] = []
        if line.startswith("overview-trace "):
            group.append(json.loads(line.split(" ", 1)[1]))
    if len(groups) != 8 or any(len(rows) != 13 for rows in groups.values()):
        raise ValueError("Incomplete fixture run")
    results = {}
    for name, rows in groups.items():
        result = summary(rows[3:])
        results[name] = {
            key: result[key] for key in ("queries", "acquisitions", "elapsed_ms")
        }
    return results


def intervals(rows, start, end):
    windows = []
    for t in range(start, end, 10000):
        group = [r for r in rows if t <= r["end_ms"] < t + 10000]
        if not group:
            continue
        result = summary(group)
        windows.append(
            {
                "start_s": (t - start) // 1000,
                "duration_s": min(end - t, 10000) // 1000,
                "count": len(group),
                "acquire_pct": result["acquire_pct"],
                "store_p95_ms": result["elapsed_ms"]["p95"],
            }
        )
    return windows


root = Path(sys.argv[1])
report = {}
if (root / "fixture.log").exists():
    report["local"] = fixture(root / "fixture.log")
for name in ["busy", "idle"]:
    if (root / f"{name}.jsonl").exists():
        report[name] = summary(traces(root / f"{name}.jsonl"))
if (root / "trace.json").exists():
    run = json.loads((root / "trace.json").read_text())
    report["window"] = {key: run[key] for key in ("from", "to", "users", "streams")}
    report["client"] = run["overall"]
    if (root / "trace.pg").exists():
        db = json.loads((root / "trace.pg").read_text())
        db.pop("top_sql_including_ramp")
        report["database"] = db
    if (root / "trace.stream").exists():
        report["gateway"] = json.loads((root / "trace.stream").read_text())
    report["overview"] = next(
        row for row in run["labels"] if row["label"] == "GET /api/learning/overview"
    )
    rows = traces(root / "overview.jsonl")
    start, end = run["from"] * 1000, run["to"] * 1000
    if (root / "samples.jsonl").exists():
        samples = [
            s
            for s in traces(root / "samples.jsonl")
            if start <= s["t"] * 1000 < end and "error" not in s
        ]
        first, last = samples[0], samples[-1]
        ticks = last["cpu"][0] - first["cpu"][0]
        idle = last["cpu"][1] - first["cpu"][1]
        report["host"] = {
            "samples": len(samples),
            "busy_pct": round(100 * (1 - idle / ticks), 2),
            "available_min_mib": min(s["available"] for s in samples) // 1024,
            "gateway_cores": round(
                (last["server"][0] - first["server"][0])
                / 1e6
                / (last["t"] - first["t"]),
                3,
            ),
        }
    ramp = [r for r in rows if r["end_ms"] < start]
    if ramp:
        report["ramp"] = summary(ramp)
    timed = [r for r in rows if start <= r["end_ms"] < end]
    timed.sort(key=lambda r: r["elapsed_us"], reverse=True)
    report["timed"] = summary(timed)
    report["intervals"] = intervals(timed, start, end)
    slowest = timed[: math.ceil(len(timed) / 20)]
    report["slowest_5_pct"] = summary(slowest)
    report["last_slowest_completion_s"] = (
        max(r["end_ms"] for r in slowest) - start
    ) / 1000
if not report:
    raise ValueError("No trace or fixture found")
print(json.dumps(report, indent=2))
