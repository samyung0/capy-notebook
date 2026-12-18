"""Run on the isolated Linux app host. Print one JSON sample per second."""

import argparse
import json
import os
import subprocess
import time
import urllib.request
from pathlib import Path

parser = argparse.ArgumentParser()
parser.add_argument(
    "--gateway-only", action="store_true", help="No rooms or collaboration service"
)
args = parser.parse_args()
project = os.environ["COMPOSE_PROJECT_NAME"]
services = ["server", "redis", "db"]
if not args.gateway_only:
    services.append("collaboration")
groups = {}
for name in services:
    pid = int(
        subprocess.check_output(
            ["docker", "inspect", "-f", "{{.State.Pid}}", f"{project}-{name}-1"]
        )
    )
    groups[name] = Path(
        "/sys/fs/cgroup"
        + Path(f"/proc/{pid}/cgroup").read_text().strip().split("::")[1]
    )

if not args.gateway_only:
    key = os.environ["TEST_METRICS_KEY"]
    url = "http://" + os.environ["BENCH_IP"] + ":11234/metrics"
    req = urllib.request.Request(url, headers={"x-collaboration-secret": key})
    client = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def fields(path):
    return {
        k: int(v)
        for k, v, *_ in (line.split() for line in Path(path).read_text().splitlines())
    }


def sample():
    out = {"t": time.time()}
    for service, group in groups.items():
        out[service] = [
            fields(group / "cpu.stat")["usage_usec"],
            int((group / "memory.current").read_text()),
            int((group / "memory.swap.current").read_text()),
            fields(group / "memory.events")["oom_kill"],
        ]
    ticks = list(map(int, Path("/proc/stat").read_text().splitlines()[0].split()[1:9]))
    out["cpu"] = [sum(ticks), ticks[3] + ticks[4]]
    out["available"] = fields("/proc/meminfo")["MemAvailable:"]
    vm = fields("/proc/vmstat")
    out["swap"] = [vm["pswpin"], vm["pswpout"]]
    out["pressure"] = int(
        Path("/proc/pressure/memory").read_text().splitlines()[-1].split("=")[-1]
    )
    if args.gateway_only:
        return out
    with client.open(req, timeout=2) as response:
        for line in response.read().decode().splitlines():
            if line.startswith("capy_collaboration_") and "{" not in line:
                k, v = line.split()
                out[k.removeprefix("capy_collaboration_")] = float(v)
    return out


while True:
    started = time.monotonic()
    try:
        print(json.dumps(sample()), flush=True)
    except OSError as error:
        print(json.dumps({"t": time.time(), "error": str(error)}), flush=True)
    time.sleep(max(0, started + 1 - time.monotonic()))
