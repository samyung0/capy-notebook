# Scheduling material room loads on UAT

**With two or four slots and a 20-second queue, the reconnect burst
finished in 28–37 seconds, compared with 44 seconds in both baseline
runs.** A five-second wait helped less. The server can reduce simultaneous
reservations substantially while keeping the existing admission check.
This experiment changes the benchmark server only.

## Recovery after a mass disconnect

Each run opened the same 264 rooms without refusals, disconnected all
272 clients together, then let them return over one second. The first
eight rooms each had two writers. Their unsent edits reached the server
through the sync handshake. Times are in seconds from the start of
recovery, including jitter and retries. Busy clients are distinct peers.
The next column counts all busy replies, including repeated attempts.
Closes are socket closures at the no-room deadline.

| Run | Slots | Wait limit | Busy clients | Busy replies | Closes | Sync p95 | Last sync | Writer save p50 | Last save |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | — | — | 232 | 830 | 149 | 37.37 | 43.85 | 17.57 | 32.88 |
| 2 | 4 | 5 | 227 | 477 | 73 | 27.94 | 33.85 | 10.92 | 26.12 |
| 3 | 16 | 5 | 208 | 512 | 44 | 31.47 | 42.67 | 14.21 | 27.21 |
| 4 | 2 | 5 | 237 | 553 | 91 | 32.29 | 33.43 | 12.74 | 16.58 |
| 5 | 8 | 5 | 217 | 570 | 98 | 32.88 | 43.84 | 11.35 | 27.08 |
| 6 | — | — | 235 | 743 | 172 | 33.46 | 44.36 | 14.03 | 21.11 |
| 7 | 4 | 20 | 46 | 66 | 0 | 26.40 | 29.01 | 9.06 | 26.28 |
| 8 | 2 | 20 | 62 | 68 | 0 | 27.33 | 28.27 | 13.71 | 23.26 |
| 9 | 4 | 20 | 53 | 133 | 11 | 29.59 | 36.90 | 11.46 | 25.01 |

Every client synced in every run. All 16 writers in each run received
their persisted checkpoint. A fresh server reopened all eight edited
rooms after each run and verified live edits and the final
offline wave. No container was killed for exceeding its memory limit.

## What the queue changed

| Run | Slots | Wait (s) | Wait expired | Queue full | Peak in flight (MiB) | Peak swap (MiB) | CPU (s) | Major faults |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | — | — | 0 | 0 | 704.2 | 840 | 28.34 | 42290 |
| 2 | 4 | 5 | 459 | 9 | 150.3 | 856 | 26.21 | 43784 |
| 3 | 16 | 5 | 328 | 0 | 455.6 | 978 | 30.28 | 52397 |
| 4 | 2 | 5 | 533 | 12 | 75.2 | 823 | 25.55 | 34931 |
| 5 | 8 | 5 | 365 | 0 | 300.6 | 982 | 30.33 | 52198 |
| 6 | — | — | 0 | 0 | 806.0 | 777 | 26.16 | 37952 |
| 7 | 4 | 20 | 41 | 7 | 150.3 | 1011 | 26.74 | 45415 |
| 8 | 2 | 20 | 56 | 12 | 75.3 | 797 | 25.92 | 34457 |
| 9 | 4 | 20 | 28 | 8 | 150.3 | 1021 | 29.63 | 54595 |

The in-flight column measures charges for outstanding loads and short
work at the busiest sample. Reservations disappear as loads complete.
The server then counts the memory in RSS and swap. A lower charge does
not imply the same saving in memory. All runs ultimately hold the same
rooms. The two-slot runs had the smallest peak charge, about 75 MiB,
and the fewest major faults. Peak swap varied across runs.

At two and four slots with a five-second wait, most busy responses came
when rooms ran out of time waiting for a slot. Neither run logged a
memory admission refusal. Giving those queued rooms longer to keep their
place avoided much of the retry traffic. This matters for a burst of
simultaneous disconnects on a two-CPU host. The tests do not establish
the best limit for production, ordinary traffic, clients that abandon a
join, or a server receiving drafts and agent work while users reconnect.
The wide variation in the last writer's checkpoint time also warrants
more trials. The same users may return in a different order every run.

**For UAT, two slots and a wait of up to 20 seconds are the most
promising settings to validate next.** This combination finished the
burst in 28.3 seconds and had no socket deadline closes. Only one run
used these settings. Four slots with the same wait had faster median
writer saves in both runs, but used about 1 GiB of peak swap and
took 29–37 seconds overall. A longer wait can hold an abandoned load
and other commands for that room. Before deploying, repeat the two-slot
run, test cancellation and ordinary open latency under mixed traffic,
and check how long a user waits for a busy response when memory stays
full. Keep the existing reservation formula for now.

## How much a room needs to open

[Linux process readings](2026-12-13-uat/load-peaks.csv) cover the same
4,000-paragraph notes and 4,000-stroke boards. The first 16 of each kind
held 23,901,229 and 35,865,073 bytes respectively, with empty logs. Their
[reservations](../../../collaboration-rs/crates/server/src/memory.rs)
averaged 37.54 MiB per note and 4.78 MiB per board. Here the ordinary
server runs without the scheduling patch. All figures are MiB of RSS
above that case's warm idle baseline.

| Kind | Rooms | Load peak, whole batch | Load peak / room | Full sync peak / room | Settled / room |
| --- | ---: | ---: | ---: | ---: | ---: |
| Note | 1 | 12.59 | 12.59 | 16.71 | 6.98 |
| Note | 2 | 24.75 | 12.37 | 13.06 | 6.91 |
| Note | 4 | 41.23 | 10.31 | 11.53 | 7.29 |
| Note | 8 | 76.02 | 9.50 | 11.33 | 7.21 |
| Note | 16 | 138.59 | 8.66 | 10.19 | 7.16 |
| Canvas | 1 | 5.09 | 5.09 | 8.65 | 2.59 |
| Canvas | 2 | 7.70 | 3.85 | 6.91 | 2.63 |
| Canvas | 4 | 15.28 | 3.82 | 7.03 | 2.66 |
| Canvas | 8 | 23.16 | 2.89 | 5.37 | 2.64 |
| Canvas | 16 | 46.66 | 2.92 | 5.81 | 2.64 |

The load peak includes connection and join overhead through the last
JOINED reply. The server then encodes each full document for an empty
client. Both peaks include whatever the server held above baseline in
that phase. Do not add them. A peak divided by the number of rooms is
a batch average. Individual loads can peak at different times. A
returning client with a local copy usually needs less data at sync.

The [heap breakdown](2026-12-13-load-shapes.md) explains why cutting
the note multiplier across the board would be risky. In the Linux
allocator test, the 4,000-paragraph note peaked at 11.07 MiB. The same
number of paragraphs with one character each still took 8.79 MiB,
above the 7.41 MiB charge, before accounting for database or connection
overhead. The single board's process peak also slightly exceeded its
charge. Both tests are reasons to include document structure in future
estimates. Neither sets a safe new multiplier.

## Reproduce the measurements

Use a disposable API, Redis and Postgres stack and the private load
host from the [reconnect benchmark](2026-12-13-reconnect-bursts.md#how-to-reproduce).
The ordinary server is `64b03d214`. Both variants use Rust 1.98 on
Linux x86_64, release tests with optimization level 2 and debug info
off. Use the current [driver](../scripts/room-capacity/pressure.rs).
One `pressure_seed` run made 264 rooms. Each timed run started a new
server and API on a fresh database clone and Redis database.

### Peak RSS

On Linux, with the integration URLs and roster path set, run on a
separate clone using the ordinary server:

```sh
bench/collaboration/scripts/room-capacity/run.sh pressure_load_peaks --release
```

This uses the test harness memory settings. Give the client and its
server child enough RAM together (1,200 MiB here). The driver checks
that the server reports zero swap at every reading. For each kind and
width it starts a new server, opens a different room of that kind,
disconnects it and waits for zero active rooms and seven seconds for
trimming. Then it reads the server's `VmRSS`, resets `VmHWM` via
`/proc/<pid>/clear_refs` and opens the batch concurrently. It reads
RSS and the high water mark at the join barrier, resets again, syncs
and checks the contents, reads the counters again and records RSS
after a further seven seconds with the rooms still open.
There is one batch per width and kind. Linux RSS counters have limited
precision and the process can reuse memory left over from warm-up.

### Reconnects

Build the ordinary binary first. To make the scheduled binary, use
a disposable checkout of the same source and apply the
[benchmark patch](../scripts/room-capacity/load-slots.patch):

```sh
git apply --check bench/collaboration/scripts/room-capacity/load-slots.patch
git apply bench/collaboration/scripts/room-capacity/load-slots.patch
```

Rebuild with the same profile. Set `CAPY_BENCH_LOAD_SLOTS` on the
scheduled server process only. Use 2, 4, 8 or 16. The patch adds a FIFO
semaphore before a new material room reads its size. Up to 256 room
tasks wait up to five seconds. A full queue or expired wait uses the
existing busy response. Each slot is held through admission, loading
and validation. An admission refusal still returns immediately. No
database connection is held waiting for a slot. A join to a room
already loaded needs no slot. The patch excludes source rooms and
short child passes. For runs 7–9 only, change the patch's single
`Duration::from_secs(5)` to `Duration::from_secs(20)` and rebuild.
The same driver and other server settings apply. Twenty seconds bounds only
the slot wait. Loading and sync can take additional time.

Keep the UAT server at 614 MiB RAM, 2,816 MiB including swap, with
a 2,560 MiB logical share and 1,082 MiB reserve. It shares two CPUs
with the other test services. The load generator has four CPUs and
8 GiB RAM on the ingest host. Use the same command for every trial,
with `CAPY_BENCH_IDLE_SPREAD_MS` unset:

```sh
CAPY_BENCH_STEP=32 CAPY_BENCH_RECONNECT_MS=0 \
  bench/collaboration/scripts/room-capacity/run.sh pressure_reconnect --release
```

All peers keep their documents. Each of the 16 writers has unsent
edits. Times include the initial random delay up to one second, busy
backoff and socket reconnects. The client uses locally signed test
tokens. No browser rendering or gateway token fetch is timed. After
the last disconnect, wait for the edited rooms' folds and projections
to catch up, stop the server and use the ordinary server for
`pressure_check` with `CAPY_BENCH_WAVES=10`.

[Peer timings](2026-12-13-uat/load-slots.csv) follow the reconnect
benchmark. The first 16 peers are paired writers. Each of the remaining
256 is alone in its room. The harness confirms every writer's checkpoint
receipt. The cold check compares both writers' character counts, note
block counts, stroke counts, image references and board projections.
It does not compare every pixel or individual stroke coordinate.
The sync p95 uses nearest rank. Medians here are the lower of the
two middle observations, consistent with the pressure driver.

For the [server samples](2026-12-13-uat/load-slots-server.csv), follow
the [background release sampler](2026-12-13-background-release.md#what-ran),
also recording `capy_collaboration_memory_in_flight_bytes`. Time zero
is the server's first `room_unload`. Samples span two seconds before
it through two seconds after the last `room_load`. CPU and faults use
the samples nearest those two log entries. The peak charge is the
maximum in-flight reading from the first unload through the sample
nearest the last reload. It includes short-lived charges and can
miss peaks between reads. Peak swap is the container's
`memory.swap.peak` from startup through the final disconnect.

The [run summary](2026-12-13-uat/load-slot-summary.csv) counts
`load queue timeout` and `load queue full` log entries. The busy and
close columns come from clients. One refused room can affect several
clients. The number of queue events cannot be subtracted directly
from the number of client refusals to count memory refusals.
