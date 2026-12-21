"""Record test cgroups, host CPU and memory while the batch runs."""

import json
import os
import subprocess
import time
from pathlib import Path


def fields(f):
    return {
        k: int(v)
        for k, v, *_ in (line.split() for line in Path(f).read_text().splitlines())
    }


prefix = os.environ["BENCH_NAME"]
groups = {}
for suffix in (
    ["worker", "parser"]
    if os.environ.get("BENCH_SHARED_DB") == "1"
    else ["db", "worker", "parser"]
):
    cid = subprocess.check_output(
        ["docker", "inspect", "-f", "{{.Id}}", prefix + "-" + suffix], text=True
    ).strip()
    groups[suffix] = Path("/sys/fs/cgroup/system.slice/docker-" + cid + ".scope")


def sample():
    host = fields("/proc/vmstat")
    snapshot = {
        "t": time.time(),
        "available": fields("/proc/meminfo")["MemAvailable:"],
        "swap": [host["pswpin"], host["pswpout"]],
    }
    cpu = list(map(int, Path("/proc/stat").read_text().splitlines()[0].split()[1:9]))
    snapshot["cpu"] = [sum(cpu), cpu[3] + cpu[4]]
    for k, d in groups.items():
        snapshot[k] = [
            fields(d / "cpu.stat")["usage_usec"],
            int((d / "memory.current").read_text()),
            fields(d / "memory.stat")["anon"],
            int((d / "memory.swap.current").read_text()),
            fields(d / "memory.events")["oom_kill"],
        ]
    return snapshot


while True:
    print(json.dumps(sample()), flush=True)
    time.sleep(0.5)
