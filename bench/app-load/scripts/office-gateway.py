"""Match only this office-paths run's link timings on the UAT app host."""

import datetime as dt
import json
import os
import re
import shlex
import subprocess
import sys
from pathlib import Path

# Hash on the host. Raw log lines and trace IDs never leave it.
FILTER = """
import hashlib, json, sys
for line in sys.stdin:
    try:
        row = json.loads(line)
    except ValueError:
        continue
    if row.get("msg") != "http request" or not row.get("path", "").endswith("/links"):
        continue
    key = hashlib.sha256(row.get("trace_id", "").encode()).hexdigest()[:16]
    if key in keys:
        print(json.dumps(dict(key=key, ms=row["duration_ms"], status=row["status"])))
"""


def collect(path: Path) -> None:
    rows = [json.loads(line) for line in path.read_text().splitlines()]
    keys = {req["key"] for row in rows for req in row.get("requests", [])}
    if not keys or not all(re.fullmatch("[a-f0-9]{16}", k or "") for k in keys):
        raise ValueError("No valid trace digests")
    start = dt.datetime.fromisoformat(rows[0]["at"])
    since = int(start.timestamp()) - 30
    query = "keys=" + repr(keys) + "\n" + FILTER
    cmd = (
        f"docker logs --since {since} --until {since + 3600} capy-server-1 2>&1 "
        f"| python3 -c {shlex.quote(query)}"
    )
    result = subprocess.check_output(
        [
            "ssh",
            "-o",
            "BatchMode=yes",
            "-o",
            "IdentitiesOnly=yes",
            "-o",
            "StrictHostKeyChecking=yes",
            "-i",
            str(Path.home() / ".ssh/id_ed25519_capy_uat"),
            os.environ.get("UAT_APP_HOST", "root@159.195.250.206"),
            cmd,
        ],
        text=True,
    )
    matches = [json.loads(line)["key"] for line in result.splitlines()]
    if set(matches) != keys or len(matches) != len(keys):
        raise ValueError(
            f"Expected {len(keys)} distinct link requests, got {len(matches)}"
        )
    sys.stdout.write(result)


if __name__ == "__main__":
    collect(Path(sys.argv[1]))
