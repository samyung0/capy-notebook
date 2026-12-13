# UAT room capacity with bounded loads and streaming note validation

**Keep two load slots and the current estimates for now.** All 272
clients returned in 22–28 seconds. Reducing the note charge for this
specific workload brought peak in-flight charges down another 35 MiB
but made little difference to the number of rooms that fit.

## Where new opens were refused

These two runs grew the population until a batch had at least one
refusal. All 264 rooms opened before that batch. Only eight rooms had
active writers. Both runs had zero queue timeouts or full-queue events.
All refusals during the ramp came from memory admission.

| Trial | Note charge | Peak in flight | Rooms open | Refused notes / boards | Peak swap | Final stroke p95 | Final note p95 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 3, current server | ~37.5 MiB | 75.1 MiB | 289 | 7 / 0 | 1,047 MiB | 46 ms | 469 ms |
| 4, fixture only | 20 MiB | 40.0 MiB | 291 | 4 / 1 | 1,056 MiB | 54 ms | 286 ms |

The fixture-only charge rounds up the 19.85 MiB from the
[structure comparison](2026-12-13-reservations.md). It changes the
admission decision only. Both trials held the same 1,082 MiB reserve
for other work, leaving 1,478 MiB for room admission. After admission,
edits, sync and allocator retention can push process RSS plus swap
above that threshold. Sampled process peaks were 1,599 and 1,635 MiB.
Both trials saved and reopened all eight edited rooms after ten waves.
No run recorded a store failure or an out-of-memory kill.

One trial per setting cannot establish a two-room improvement. Earlier
[mixed pressure runs](2026-12-12-mixed-room-pressure.md) admitted 293
with the ordinary charge on an earlier server. With two slots, only two
charges can overlap. The hundreds of open rooms dominate memory.
At 264 rooms in run 4 a second client joining a previously idle note
took 3.86 seconds, and single-stroke p95 reached 148 ms. Keep the
earlier 168–200 planning range for this mix until there is more data
on wake-up latency and simultaneous writers. The refusal point is a
stress result.

## Reconnects

All 272 clients synced after simultaneous disconnects in runs 1 and 2.
All 16 writers saved their offline edits. A new server verified all
eight changed rooms after shutdown. Both runs used the application code
at `159b9a3c3` with the original memory estimates. The earlier runs used
the same workload with a different seed and timing.

| Build | Last sync (s) | Sync p95 (s) | Last writer saved (s) | Busy responses | Socket deadline closes | Peak in flight (MiB) | Peak swap (MiB) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Earlier, unbounded (runs 1 and 6) | 43.85–44.36 | 33.46–37.37 | 21.11–32.88 | 743–830 | 149–172 | 704–806 | 777–840 |
| Earlier, two slots (run 8) | 28.27 | 27.33 | 23.26 | 68 | 0 | 75.3 | 797 |
| Combined, run 1 | 28.08 | 23.94 | 19.98 | 50 | 0 | 75.2 | 955 |
| Combined, run 2 | 22.28 | 21.53 | 18.24 | 12 | 0 | 75.2 | 995 |

The largest improvement over [unbounded loading](2026-12-13-load-scheduling.md)
already appeared with the two-slot patch. The current build reproduced it.
The results do not isolate a timing benefit from validation alone.
Peak swap was higher on both new runs. In-flight charges are estimates
that expire when the work finishes. A drop of over 600 MiB in that
counter does not free 600 MiB of physical memory.

In both runs the queue reached 256 rooms. In run 1, 13 rooms encountered
a full queue, 23 waits expired and memory admission refused 15 joins.
In run 2 the queue filled on 12 attempts and no wait expired or join
failed memory admission. Queue counters count room attempts and the
driver counts replies received by clients. Multiple clients can wait for
one load. The 95th percentile wait of successful reloads was 18.9–19.0 s
against the 20 s timeout. No client abandoned a queued room in this
workload. The database-backed room test exercises that path separately.

Between first unload and last reload, the two processes used 24.23 and
20.67 CPU seconds and incurred 45,835 and 46,235 major faults. The
previous two-slot run used 25.92 CPU seconds and incurred 34,457 major
faults. The extra page traffic matters when planning for more active
writers.

## Process memory during cold opens

The [Linux high water marks](2026-12-13-uat/combined-peaks.csv) below
are MiB per room above each batch's warm idle baseline. The server
reported zero swap on every reading. Each row represents one batch.
Joining stops before any client asks for full state. The next phase
begins by resetting the high water mark and syncing every empty client.

| Material | Width | Load peak | Full sync peak | RSS after 7 seconds |
| --- | ---: | ---: | ---: | ---: |
| Note | 1 | 7.54 | 10.09 | 4.46 |
| Note | 2 | 7.34 | 10.52 | 7.65 |
| Note | 4 | 7.66 | 9.97 | 7.85 |
| Note | 8 | 7.66 | 10.41 | 7.63 |
| Note | 16 | 7.50 | 9.92 | 7.74 |
| Canvas | 1 | 5.44 | 11.87 | 9.07 |
| Canvas | 2 | 4.17 | 8.15 | 4.76 |
| Canvas | 4 | 2.58 | 7.69 | 6.43 |
| Canvas | 8 | 3.30 | 7.47 | 4.03 |
| Canvas | 16 | 2.96 | 7.24 | 5.33 |

A single large note formerly peaked at 12.59 MiB during load. The new
7.54 MiB agrees with the direction of the [isolated heap test](2026-12-13-reservations.md).
The server still reserves about 37.5 MiB for that shape. The 20 MiB
experiment leaves room above this observation. It cannot establish
safety on other notes. The single canvas peaked at 5.44 MiB against
a roughly 4.8 MiB charge. Leave canvas out of reductions.

The batch averages include allocator reuse, connections and worker
buffers. Even a seven-second reading can include previous sync work.
For example the 16-board batch still held 5.33 MiB per room, compared
with 2.64 MiB in the earlier run. A room's retained Rust heap and the
whole process's change in RSS are different measurements.

## Reproduction

Use the [mixed pressure setup](2026-12-12-mixed-room-pressure.md)
and the [reconnect driver](2026-12-13-reconnect-bursts.md).
The server used UAT's two shared vCPUs, 614 MiB RAM and 2,816 MiB
including swap. Admission kept the 2,560 MiB share and 1,082 MiB
reserve. The client container ran on the ingest host with four CPUs
and 8 GiB. The hosts communicated over their private network.
Both ran the x86_64 Linux release build with Rust 1.98, optimization
level 2 and debug info off. Each trial started a fresh server and Go
API on an isolated Postgres clone and a separate Redis database.

1. Run `pressure_seed` once with 264 rooms. Each note has 4,000
   paragraphs of 300 characters and each board has 4,000 strokes and
   four image references. Alternate boards and notes. Copy the roster
   to the client host.
2. Run `pressure_reconnect` twice with `CAPY_BENCH_STEP=32` and
   `CAPY_BENCH_RECONNECT_MS=0`, leaving the extra spread unset. The
   first eight rooms have two writers each. Other rooms have one idle
   client. The reconnect timer includes jitter, busy backoff and sync.
   The unsent wave is delivered by sync alone.
3. For each trial, let projections and folds catch up, check memory
   events, stop the server and run `pressure_check` with the printed
   wave count on a fresh, unmodified server. This checks both writers'
   character counts, paragraph and stroke counts, asset references and
   board projections. It does not compare individual stroke coordinates.
4. For the capacity trials, clone the untouched seed, add 64 more
   rooms with a second seed call, and concatenate the two rosters.
   Verify the 328 room names are distinct. Run `pressure_traffic` on
   a fresh clone for each build, with the same step of 32. Stop after
   the first batch containing refusals and the subsequent edit wave.
5. For the charge experiment only, apply
   [fixture-charge.patch](../scripts/room-capacity/fixture-charge.patch)
   in a disposable checkout and rebuild the server. This replaces the
   charge for the fixture's 1,478,825–1,494,827 byte notes with 20 MiB.
   Keep the original driver and use the original server for the cold
   verification. This shortcut depends on the known fixture structure.
   Never select a production charge from this byte range.
6. Run `pressure_load_peaks` against a separate clone of the original
   264 rooms, with the unmodified server. Follow the [peak RSS
   protocol](2026-12-13-load-scheduling.md#peak-rss) and allow the
   harness and server 1,250 MiB together. Each sample checks zero swap.

[Per-client timings](2026-12-13-uat/combined-peers.csv) use nearest-rank
percentiles. The [ramp](2026-12-13-uat/combined-ramp.csv) records edit
latencies at each room count and the next batch of successful opens.
The [summary](2026-12-13-uat/combined-summary.csv) gives full-run
container peaks and queue counters. Only reconnects have burst statistics.
The [burst samples](2026-12-13-uat/combined-server.csv) cover two seconds
on either side of first unload through last reload. Read Linux process
counters and the server's metrics, then sleep 250 ms. CPU and faults
use the closest samples to those two log events, with 100 ticks per second.
The in-flight peak is the largest sample from first unload through the
sample nearest the last reload. Shorter peaks can be missed. No database
poll ran during the timed bursts. Container swap peaks include startup
through final disconnect.
