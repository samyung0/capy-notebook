# Canvas validation during a wave of reconnects

## Choice

Run at most **two full trials per process** on the current two-vCPU
allocation. At 48, 72 and 96 rooms this cut both live stroke latency and
peak server memory. One trial gave the lowest live p95 in the first
comparison, but at 96 rooms it saved only 5.5 ms over two while the last
returning writer took almost six seconds longer to save.

| Rooms | Concurrent trials | Live p95 / p99 (ms) | Catch-up p50 / p95 (ms) | Last save (s) | CPU (s) | Peak RSS (MiB) |
| ---: | :--- | ---: | ---: | ---: | ---: | ---: |
| 48 | Memory only | 227.0 / 316.1 | 367.6 / 1242.5 | 10.05 | 15.92 | 183.2 |
| 48 | One | 55.8 / 64.8 | 648.7 / 1165.5 | 10.92 | 13.56 | 140.5 |
| 48 | Two | 76.9 / 187.1 | 526.7 / 1215.8 | 9.91 | 14.79 | 147.7 |
| 72 | Memory only | 255.0 / 358.7 | 421.4 / 2002.6 | 15.10 | 23.48 | 227.6 |
| 72 | One | 60.4 / 81.0 | 1000.7 / 1745.5 | 17.47 | 21.76 | 163.5 |
| 72 | Two | 74.0 / 100.7 | 817.4 / 1551.0 | 14.17 | 22.00 | 173.4 |
| 96 | Memory only | 371.5 / 591.1 | 473.3 / 2341.6 | 18.90 | 30.17 | 255.6 |
| 96 | One | 69.9 / 103.6 | 1417.8 / 2564.8 | 25.50 | 31.47 | 193.1 |
| 96 | Two | 75.4 / 90.4 | 1081.9 / 2375.6 | 19.52 | 29.66 | 190.4 |
| 96 | Memory only, repeat | 313.6 / 431.4 | 592.7 / 2547.6 | 22.96 | 35.67 | 262.7 |
| 96 | Two, repeat | 78.8 / 92.6 | 1132.2 / 2309.8 | 19.92 | 30.25 | 200.0 |

The last two rows repeat the baseline and the selected limit in reverse
order at 96 rooms. Every other point has one run. Live latency and RSS
improved in both comparisons. CPU and completion times varied enough
that these runs give little evidence of a change in total throughput.

Returning writers pay for the shorter live queue. In the first 96-room
comparison their median ACK grew from 473 ms to 1,082 ms. The slowest
first ACK on rejoin took 3.54 s before and 3.31 s with two slots. A live
edit behind a trial in its own room still waits for that trial.

All 11 runs finished with no server errors, five-second work queue
warnings or container swap use. After each shutdown a fresh process
found an empty update log and the expected 1,000, 1,050 or 1,751 elements
in every board.

These synthetic ink rooms had no images, thumbnails, simultaneous writers
in one room or agent edits. A cold read checks element counts and the
folded log. It does not compare point values or verify Go projections.
96 rooms was the largest workload tested. Estimating a room ceiling needs
other board sizes and mixes, including memory pressure.

## What the timings cover

The baseline is `c13ca1daf`, which already reuses a replica within a
trial. The other builds limit how many full canvas trials can run at once
per collaboration process. A trial waits for a slot before it joins the
existing 500 MiB FIFO memory pool. All three builds run the same checks.

Each run started with a fresh server and a clone of the same database.
Each board had 1,000 folded ink strokes of 41 points. One client per room
joined, six joins at a time. After setup, equal numbers of clients did
three things independently.

- Idle clients kept the board open.
- Live writers drew 50 single strokes each, pausing 100 ms after each ACK,
  then requested a persisted checkpoint.
- Returning writers had already saved one stroke during setup. They left
  the room, made the first batch locally and rejoined over the same socket.
  They sent 15 batches of 50 strokes, waiting for each ACK and a persisted
  checkpoint every third batch.

This is a sustained burst test. Only the first batch is offline.
The [browser provider](../../../src/features/collaboration/roomProvider.ts)
normally answers the server's state vector with a single diff, splitting
large updates into pieces. The 15 batches here deliberately keep sending
more edits after the initial sync. The last save therefore measures the
whole burst, separate from rejoin latency.

ACK times include the network and client scheduling. The first returning
sample starts before rejoining and waits for both the sync and update ACKs.
Percentiles pool individual updates within a group. The last save measures
time from the shared start after setup until the last returning writer's
persisted checkpoint. The next update waits for the previous ACK, so this
measures fixed work with feedback from the server. The earlier
[ink run](2026-12-12-canvas-trials.md) synchronized writers between rounds
and shared CPU with the driver.

## How to repeat

Use a disposable migrated Postgres 16 database, isolated Redis 7 and the
matching e2e Go API. Run `pnpm run fonts:picture` before building. We used
Rust 1.98 release with `CARGO_PROFILE_RELEASE_OPT_LEVEL=2` and
`CARGO_PROFILE_RELEASE_DEBUG=0` on x86_64 Linux.

1. Set `CAPY_IT_DATABASE_URL`, `CAPY_IT_REDIS_URL` and `CAPY_IT_API_URL`
   on the server host. Set `CAPY_BENCH_ROSTER` to an absolute output file
   and `CAPY_BENCH_ROOMS=96`. Run
   `bench/collaboration/scripts/room-capacity/run.sh ink_seed --release`.
2. Clone the seeded database for each run. Point the API and a standalone
   collaboration server at that clone, using the test settings in
   [rooms.rs](../../../collaboration-rs/crates/server/tests/rooms.rs).
   Keep the test service on a private network. Use the baseline or set
   `TRIALS` in [work.rs](../../../collaboration-rs/crates/server/src/work.rs)
   to one or two and rebuild.
3. Copy the roster to the load host. Set `CAPY_BENCH_ROSTER` there,
   `CAPY_BENCH_HOST` and `CAPY_BENCH_PORT` for the WebSocket endpoint and
   `CAPY_BENCH_ROOMS` to a multiple of three up to the seeded count.
   Run `bench/collaboration/scripts/room-capacity/run.sh ink_traffic --release`.
   This phase needs no database access.
4. Sample process CPU and memory, then stop the server gracefully. With
   the same room count, roster and cloned database, run
   `bench/collaboration/scripts/room-capacity/run.sh ink_check --release`
   on the server host. The seed and check phases can select a server
   executable by absolute path with `CAPY_BENCH_SERVER`.

The UAT host shared two vCPUs between the server and its supporting
services. The collaboration container had 614 MiB RAM, 2,816 MiB including
swap, a logical share of 2.5 GiB and a 1,082 MiB reserve. It used
`MALLOC_ARENA_MAX=2`, `MALLOC_MMAP_THRESHOLD_=131072` and
`MALLOC_TRIM_THRESHOLD_=131072`. The load generator ran separately on the
ingest host with 2.5 CPUs and 1,800 MiB, connected over WireGuard.

CPU is the collaboration process's user and system ticks at 100 Hz.
Peak RSS is its Linux `VmHWM`. Both were read about four seconds after
traffic, before shutdown. They include joins and exclude the cold reader.
The first 48-room baseline also includes about a minute of idle startup
while connecting the driver. The ACK and save timers exclude that delay.
