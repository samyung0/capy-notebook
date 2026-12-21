"""Combine generator, sampler and post-drain PostgreSQL evidence for one step."""

import collections
import json
import sys
from pathlib import Path

prefix = Path(sys.argv[1])
root = prefix.parent
run = json.loads(prefix.with_suffix(".json").read_text())
peer = json.loads(prefix.with_suffix(".stats").read_text())
markers = json.loads(prefix.with_suffix(".markers").read_text())
saved = collections.Counter((root / "saved").read_text().splitlines())
expected = [
    row["document"] + "|{" + row["seed"] + "," + "." * (row["acked"] - 1) + "}"
    for row in markers
    if row["acked"]
]
samples = [
    row
    for row in map(json.loads, (root / "samples.jsonl").read_text().splitlines())
    if run["from"] <= row["t"] < run["to"] and "error" not in row
]
out = {
    "users": run["users"],
    "from": run["from"],
    "to": run["to"],
    "http": run["overall"],
    "streams": run["streams"],
    "failed_visits": run.get("failed_visits", 0),
    "route_errors": {x["label"]: x["errors"] for x in run["labels"] if x.get("errors")},
    "peer": peer,
    "saved_once": sum(saved[line] == 1 for line in expected),
    "markers": len(markers),
    "samples": len(samples),
}
if len(samples) >= 2:
    first, last = samples[0], samples[-1]
    elapsed = last["t"] - first["t"]

    def delta(field, index):
        return last[field][index] - first[field][index]

    def peak(field):
        return max(row[field] for row in samples)

    out["host"] = {
        "busy_pct": round(100 * (1 - delta("cpu", 1) / delta("cpu", 0)), 2),
        "available_min_mib": min(row["available"] for row in samples) // 1024,
        "swap_in_out_pages": [delta("swap", i) for i in range(2)],
        "memory_full_stall_us": last["pressure"] - first["pressure"],
        "rooms_peak": peak("active_rooms"),
        "connections_peak": peak("connections"),
        "collab_rss_peak_mib": round(peak("process_rss_bytes") / 2**20, 1),
        "refusals_24h": peak("memory_refusals_24h"),
        "store_failures_total": peak("store_failures_total"),
    }
    for name in ["server", "collaboration", "db", "redis"]:
        out[name] = {
            "mean_cores": round(delta(name, 0) / elapsed / 1e6, 3),
            "peak_cgroup_mib": round(max(row[name][1] for row in samples) / 2**20, 1),
            "peak_swap_mib": round(max(row[name][2] for row in samples) / 2**20, 1),
            "oom_kills": delta(name, 3),
        }
ink = peer.get("ink", {})
if ink.get("writeAttempts"):
    verified = json.loads(prefix.with_suffix(".inkcheck").read_text())
    out["ink_verified"] = (
        verified["visits"] == ink["writeAttempts"] == ink["completedWrites"]
        and verified["saved"] == ink["edits"] == ink["acked"]
        and verified["saved"] > 0
    )
print(json.dumps(out, indent=2))
if (
    not run["overall"]["count"]
    or run["overall"]["p95_ms"] >= 500
    or run["overall"]["p99_ms"] >= 1000
    or run["overall"]["error_rate"] >= 0.001
    or out["failed_visits"]
    or run["streams"]["refused"]
    or run["streams"]["failed"]
    or out.get("ink_verified") is False
    or peer["active"]
    or peer["errors"]
    or peer["joins"] != peer["completed"] + peer["observerAttempts"]
    or not all(
        peer["joinedByKind"].get(kind)
        for kind in ["note", "canvas", "quiz", "flashcards"]
    )
    or peer["joinMs"]["p95"] >= 2000
    or not peer["observed"]
    or peer["peerMs"]["p95"] >= 250
    or not peer["edits"]
    or peer["edits"] != peer["acked"]
    or len(markers) != peer["writeAttempts"]
    or out["saved_once"] != len(markers)
    or len(samples) < max(2, run["measured_seconds"] * 0.95)
    or out["host"]["refusals_24h"]
    or out["host"]["store_failures_total"]
    or any(
        out[name]["oom_kills"] for name in ["server", "collaboration", "db", "redis"]
    )
):
    sys.exit(1)
