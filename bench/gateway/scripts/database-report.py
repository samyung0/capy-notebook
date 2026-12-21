"""Summarize an isolated step from host samples, pool logs and SQL snapshots."""

import json
import sys
from pathlib import Path

step = Path(sys.argv[1])
root = step.parent


def records(p):
    with p.open() as f:
        for line in f:
            if line.startswith("{"):
                yield json.loads(line)


run = json.loads(step.with_suffix(".json").read_text())
start, end = run["from"], run["to"]


def window(name):
    return [
        x for x in records(root / name) if start <= x["t"] < end and "error" not in x
    ]


db = window("db.jsonl")
host = window("samples.jsonl")
if min(len(db), len(host)) < 0.95 * (end - start):
    raise ValueError("Incomplete samples for this measurement window")
seconds = db[-1]["t"] - db[0]["t"]


def delta(key):
    return db[-1][key] - db[0][key]


pool = [x for x in records(step.with_suffix(".pool")) if start + 10 <= x["t"] < end]
waits = sum(x["waits"] for x in pool)
wait_ms = sum(x["wait_ms"] for x in pool)
hits, reads = delta("hits"), delta("reads")
totals = {
    "tabs": run["users"],
    "req_s": round(run["overall"]["per_second"], 1),
    "p95_ms": round(run["overall"]["p95_ms"], 1),
    "p99_ms": round(run["overall"]["p99_ms"], 1),
    "errors": run["overall"].get("errors", {}),
    "commits_s": round(delta("commits") / seconds),
    "row_writes_s": round(delta("rows_written") / seconds),
    "read_blocks": reads,
    "buffer_hit_pct": round(100 * hits / (reads + hits), 4),
    "wal_mib_s": round(delta("wal_bytes") / seconds / 2**20, 3),
    "temp_bytes": delta("temp_bytes"),
    "deadlocks": delta("deadlocks"),
    "max_connections": max(x["connections"] for x in db),
    "max_active": max(x["active"] for x in db),
    "lock_samples": sum(x["locked"] > 0 for x in db),
    "pool_samples": len(pool),
    "pool_waits": waits,
    "mean_wait_ms": round(wait_ms / waits, 3) if waits else None,
    "max_db_mib": round(max(x["db"][1] for x in host) / 2**20),
    "mean_db_cores": round(
        (host[-1]["db"][0] - host[0]["db"][0]) / (host[-1]["t"] - host[0]["t"]) / 1e6, 3
    ),
}
before = {row["id"]: row for row in records(step.with_suffix(".start"))}
rank = []
for row in records(step.with_suffix(".end")):
    prev = before.get(row["id"], {})
    calls = row["calls"] - prev.get("calls", 0)
    if calls <= 0:
        continue
    plan = row["plan_ms"] - prev.get("plan_ms", 0)
    total = plan + row["exec_ms"] - prev.get("exec_ms", 0)
    if total <= 0:
        continue
    rank.append(
        {
            "total_ms": round(total),
            "plan_pct": round(100 * plan / total),
            "mean_ms": round(total / calls, 3),
            "calls": calls,
            "sql": row["query"],
        }
    )
totals["sql_ms_including_ramp"] = sum(x["total_ms"] for x in rank)
totals["top_sql_including_ramp"] = sorted(rank, key=lambda r: -r["total_ms"])[:12]
print(json.dumps(totals, indent=2))
