"""Keep only timing fields for completed non-stream API requests."""

import datetime
import json
import sys

for line in sys.stdin:
    if not line.startswith("{"):
        continue
    event = json.loads(line)
    if event.get("msg") != "http request":
        continue
    path = event["path"]
    if path.startswith("/api/") and path != "/api/stream":
        print(
            json.dumps(
                [
                    datetime.datetime.fromisoformat(event["time"]).timestamp(),
                    event["duration_ms"],
                    event["status"],
                    path == "/api/learning/overview",
                ]
            )
        )
