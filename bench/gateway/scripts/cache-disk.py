"""Small Linux disk comparison on fresh private files, with synchronous writes."""

import math
import mmap
import os
import random
import sys
import tempfile
import time
from pathlib import Path


def timings(samples):
    ordered = sorted(samples)
    return [
        round(ordered[math.ceil(len(ordered) * p) - 1] * 1000, 3)
        for p in (0.5, 0.95, 0.99)
    ]


def probe(folder):
    with tempfile.TemporaryDirectory(dir=folder) as scratch:
        path = Path(scratch) / "check"
        writes, reads = [], []
        with path.open("xb", buffering=0) as f:
            block = os.urandom(1024 * 1024)
            start = time.perf_counter()
            for _ in range(64):
                if f.write(block) != len(block):
                    raise OSError("Incomplete sequential write")
            os.fdatasync(f.fileno())
            rate = 64 / (time.perf_counter() - start)
            for _ in range(500):
                block = os.urandom(8192)
                start = time.perf_counter()
                if f.write(block) != len(block):
                    raise OSError("Incomplete append")
                os.fdatasync(f.fileno())
                writes.append(time.perf_counter() - start)
        fd = os.open(path, os.O_DIRECT | os.O_RDONLY)
        try:
            with mmap.mmap(-1, 8192) as buffer:
                for i in random.Random(7).sample(range(8192), 500):
                    start = time.perf_counter()
                    if os.preadv(fd, [buffer], i * 8192) != 8192:
                        raise OSError("Incomplete direct read")
                    reads.append(time.perf_counter() - start)
        finally:
            os.close(fd)
        print(
            folder,
            "MiB/s",
            round(rate, 2),
            "sync ms",
            timings(writes),
            "read ms",
            timings(reads),
        )


if __name__ == "__main__":
    first, second = map(Path, sys.argv[1:])
    if first.stat().st_dev == second.stat().st_dev:
        raise SystemExit("Expected paths on different filesystems")
    for directory in (first, second, second, first):
        probe(directory)
