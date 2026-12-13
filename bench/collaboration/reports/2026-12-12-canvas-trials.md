# Canvas trials and concurrent ink rooms

## One disposable document per trial

The server replays the saved board and recent writes for a flagged edit.
Previously the work counter encoded this replica, decoded the whole board
into a second Yrs document and tried the edit there. For most edits the
server then applied the edit again on the first replica to measure it.
The candidate reads the containers before changing the disposable replica,
runs the counted trial there and uses the result for size and depth. A
refusal discards the document. The small-edit shortcut, work permit, limits,
fold rule and on-disk format are unchanged.

## Editor replay on Apple silicon

The [previous pen workload](2026-12-12-batches-folds-and-ink.md) sends
6,000 strokes in 120 groups through a real room. The client uses the
editor's point encoder, writes an initial point and replaces the points
and box twice per stroke. It reads one ACK per group and checkpoints every
1,000 strokes. The initial sync can also produce an ACK, so this replay
measures total CPU through the final fold and omits per-edit latency. All four runs folded to an empty log and recovered the
6,000 elements in the original process and in a new one.

| Run in order | Server CPU, open to folded | Peak draw and close RSS | Bytes sent |
| --- | ---: | ---: | ---: |
| Previous | 4.96 s | 159.3 MiB | 5,704,853 |
| Candidate | 2.90 s | 139.1 MiB | 5,783,093 |
| Candidate | 2.95 s | 125.7 MiB | 5,783,093 |
| Previous | 5.03 s | 151.6 MiB | 5,783,093 |

The two-run means fell by 41% for CPU and 15% for sampled peak RSS.
The writer ID can vary in encoded length. The last three runs each
produced a 3,978,474-byte base. RSS includes the allocator and a sample
can miss a short peak. This measures bursts on a growing board. Ordinary
small strokes still take the existing fast path.

## Concurrent rooms on Linux

Each room starts with a folded board of 1,000 completed synthetic strokes,
each with 41 binary points. A fresh server opens all rooms with one writer
per board. Equal groups then stay idle, draw one stroke per round, or
resume a saved writer session on the same socket in the first round and
send 50 strokes per round. The last group persists one stroke before
leaving to establish its session. Leaving the only writer can unload that
room. Each of the 15 rounds waits for all ACKs and every third also waits
for persisted checkpoints. After a one-second pause the driver simultaneously
joins a new tab on each busy board, waits for all 1,751 elements and closes
the clients. It checks that every log folded before stopping the server
and verifies 1,000, 1,015 or 1,751 elements in each room on a fresh server.

Each row below is one complete run. CPU covers the measured server from
open through the final persisted checkpoint. High water is process VmHWM
through that checkpoint, including initial loads. Latency runs from sending
an edit through its ACK, including join time for the first burst. The driver
drains the initial sync ACK and counts both acknowledgments on a reconnect,
including coalesced ACKs. It omits earlier pilots from the comparison.
The p95 values cover 120 samples per cohort at 24 rooms and 240 at 48.
A fresh join includes the time the simulated client takes to apply the board.

### 24 rooms with 700 MiB for server and clients

| Build | Server CPU | High water | Live p95 | Burst p95 | Slowest reconnect | Slowest fresh join | Mean log per busy board |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Previous | 8.95 s | 169.4 MiB | 175 ms | 968 ms | 1,048 ms | 259 ms | 92.1 KiB |
| Candidate | 5.57 s | 133.8 MiB | 161 ms | 671 ms | 807 ms | 306 ms | 81.8 KiB |
| Candidate, 1 MiB ceiling | 5.17 s | 123.1 MiB | 166 ms | 600 ms | 747 ms | 265 ms | 408.9 KiB |

The candidate used 38% less CPU and reached a 21% lower peak than the
previous build. The slowest fresh join took 47 ms longer. The three
container peaks were 319, 251 and 247 MiB respectively, with no swap.
This is a burst test on a shared CPU. Treat small differences cautiously.

Keep the 256 KiB ceiling for now. The higher ceiling saved another 0.40 s
of CPU in this run and left five times the log to replay on busy boards.
The [single-stroke comparison](2026-12-12-batches-folds-and-ink.md)
also showed higher peak memory at a 2 MiB ceiling. An adaptive rule would
need to distinguish image use from ordinary ink and preserve timely
release of the uploader's storage after erasing an image. The saved asset
list can be unknown or stale between projections. No image rule was changed
or exercised by the ink benchmark.

### 48 rooms with different memory allowances

All three runs used the candidate with the normal 256 KiB ceiling. The
RAM limit and peak swap columns cover the server and all simulated clients.
The server column is its own RSS plus swapped memory at persistence, split
out to show how much of the swap belongs to the server. Elapsed time covers
the whole test, including seeding, joins, saves, unloading and cold checks.

| RAM limit | Peak swap | Server RSS + swap | Server CPU | Live p95 | Burst p95 | Slowest fresh join | Elapsed |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 700 MiB | 0 | 171.0 + 0 MiB | 12.30 s | 766 ms | 1,065 ms | 707 ms | 55.29 s |
| 384 MiB | 61.9 MiB | 157.5 + 2.3 MiB | 11.36 s | 656 ms | 1,140 ms | 622 ms | 56.05 s |
| 192 MiB | 364.3 MiB | 85.3 + 51.8 MiB | 15.89 s | 2,190 ms | 2,182 ms | 656 ms | 101.06 s |

All saved counts survived. At 700 MiB the container peaked at 426.1 MiB
and the server at 174.5 MiB through persistence. At 384 MiB some pages
moved to swap with similar elapsed time. At 192 MiB, elapsed time rose by
83% and single-stroke p95 nearly tripled. These measurements include the
simulated clients competing for the same CPU and memory. They show the
cost of heavy swapping in this test and cannot establish a per-host room
limit. Even with no swap, increasing the number of simultaneous catch-ups
from eight to sixteen coincided with much higher latency in live rooms.

The next experiment should isolate the clients on a separate host and
compare the existing byte-based work queue with a limit on simultaneous
CPU-heavy trials. Measure live strokes, catch-up latency and throughput
together. Keeping a core available for live traffic could lengthen the
queue for returning editors.

## Reproduction

Use the [room driver](../scripts/room-capacity/run.sh) on an isolated,
migrated Postgres 16 database, Redis 7 and matching e2e Go API. Set
`CAPY_IT_DATABASE_URL`, `CAPY_IT_REDIS_URL` and `CAPY_IT_API_URL`.
Generate fonts with `pnpm run fonts:picture`. Set `CAPY_BENCH_SERVER` to
an absolute release executable to compare revisions against one driver.

```sh
bench/collaboration/scripts/room-capacity/run.sh pen_burst --release
# Linux, with room counts divisible by three
export MALLOC_ARENA_MAX=2 MALLOC_MMAP_THRESHOLD_=131072 MALLOC_TRIM_THRESHOLD_=131072
export CAPY_BENCH_SHARE_BYTES=2684354560
CAPY_BENCH_ROOMS=24 bench/collaboration/scripts/room-capacity/run.sh ink_mix --release
```

The Linux runs used two x86_64 CPUs on UAT, Rust 1.98 release with
`CARGO_PROFILE_RELEASE_OPT_LEVEL=2` and `CARGO_PROFILE_RELEASE_DEBUG=0`.
The driver and collaboration server shared a Docker cgroup with 1.2 CPUs
and 1,600 MiB combined RAM and swap. The Go API, Postgres and Redis had
their own containers. The server used the harness's 256 MiB reserve.
The 2.5 GiB logical share keeps admission separate from the cgroup test.
The driver logs process CPU ticks (100/s), RSS, high water and swap
from Linux procfs. The container also records `memory.peak` and
`memory.swap.peak` after the run. These peaks include all simulated
clients and seeding and may occur at different times. The close check
covers persisted Yjs state. It does not wait for all Go projections.

The previous build was `c81a0d6da`. The alternate build changed only
`BOARD_TAIL` to 1 MiB in a temporary build directory. The usual base-size
and row triggers still apply. Only ink boards were used in that comparison.
