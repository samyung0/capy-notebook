"""Read the gateway's JSON logs from stdin, retaining only aggregate counters."""

import collections
import datetime
import json
import sys
from pathlib import Path

step = Path(sys.argv[1])
run = json.loads(step.with_suffix(".json").read_text())
start, end = run["from"], run["to"]
counts = collections.defaultdict(collections.Counter)

with step.with_suffix(".pool").open("w") as pool:
    for line in sys.stdin:
        if not line.startswith("{"):
            continue
        event = json.loads(line)
        if event.get("msg") not in ("db pool waits", "http request"):
            continue
        t = datetime.datetime.fromisoformat(event["time"]).timestamp()
        if event["msg"] == "db pool waits":
            sample = {k: event[k] for k in ("waits", "wait_ms", "acquired")}
            print(json.dumps({"t": t, **sample}), file=pool)
            continue
        phase = "ramp" if t < start else "timed" if t < end else "drain"
        path = event["path"]
        if path == "/api/stream":
            group = "stream"
        elif path.startswith("/api/"):
            group = "api"
        else:
            group = "other"
        status = str(event["status"])
        if event.get("client_aborted"):
            status += " canceled"
        counts[phase + " " + group][status] += 1
print(json.dumps(counts, indent=2))
