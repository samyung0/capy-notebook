# Reconnecting 264 material rooms under swap pressure

**All 272 clients reconnected in each completed run.** During the
immediate burst, 245 clients heard "Server busy" at least once.
Spreading only the 256 idle clients over 20 seconds left all 16
writers free of busy refusals in that run. Their median time to a
persisted checkpoint fell from 19.6 to 8.5 seconds. The last client
still took 39 seconds.

Keep the current memory limits. The next experiment I'd run is to
pace reloads on the server when many rooms are opening, with a short
bounded wait before a busy refusal. Measure time to the first persisted
edit for writers, wait time for readers and peak swap. Keep the existing
memory check and avoid delaying an ordinary single reconnect.

## Results

| Run | Return pattern | Clients refused at least once | Busy responses | Socket closes | Sync p50 / p95 (s) | Last sync (s) | Writer save p50 / max (s) |
| ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 2 | Immediate | 245 | 884 | 215 | 18.08 / 41.65 | 43.87 | 19.60 / 23.86 |
| 3 | After 30 s idle | 136 | 371 | 77 | 9.99 / 19.59 | 22.56 | 12.87 / 18.86 |
| 4 | Immediate writers, idle clients spread over 20 s | 149 | 384 | 46 | 14.37 / 31.32 | 39.24 | 8.47 / 10.28 |

Times start when clients may return. **Add 30 seconds for run 3**
to measure from disconnect. Its last client synced after 52.56 seconds
in total. This pause tests the effect of letting unload finish.
Percentiles use the nearest rank. Each pattern ran once, with random
jitter, so these numbers describe this workload and have no confidence
interval. No production reconnect behavior changed.

All 16 writers saw at least one busy response in run 2, 11 in run 3,
and none in run 4. The server closed sockets that still had no joined
room at its deadline. Those closures affected 125, 74 and 34 distinct
clients respectively. Some clients lost more than one socket. In run 4
idle notes still accounted for 42 of the 46 closes.

| Run | CPU (s) | Major faults | Peak container swap (MiB) | Slow saves logged |
| ---: | ---: | ---: | ---: | ---: |
| 2 | 29.22 | 40,853 | 792 | 2 |
| 3 | 24.91 | 35,418 | 822 | 3 |
| 4 | 26.33 | 47,717 | 988 | 0 |

CPU and major faults use the samples nearest the first room unload and
the last completed reload (43.795, 52.480 and 39.110 seconds later).
Peak swap covers the **whole** run, including the initial ramp and
final disconnect. Run 4 had the most page faults and highest peak swap.
These results give no basis to increase capacity. No run had an
out-of-memory kill. All 264 rooms opened on the ramp without refusal,
all 16 writers received their checkpoint, and a new server verified
the eight edited rooms after ten waves, including the offline wave.

The first attempt used 288 rooms. One was refused on the ramp and the
driver stopped at a pre-join socket close. Run 1 is excluded. Runs 2–4
use the same 264 rooms and handle that close as the client does.

## Why a burst hits the limit

Before any tests, the 132 notes had 197,189,136 stored bytes and the
132 boards had 296,418,304. The server [checks each load](../../../collaboration-rs/crates/server/src/room.rs)
using the base and log size. The [reservation](../../../collaboration-rs/crates/server/src/memory.rs)
averaged 37.54 MiB per seeded note and 4.78 MiB per board. A note
reserves half a MiB plus 26 times stored bytes, using the high end of
the measured material sizes. A board reserves half a MiB plus twice
the stored bytes. The exact sizes change when writers edit.

If all 264 loads were in flight at once, the estimates would total
5,587 MiB. The server has 1,478 MiB for rooms after the reserve.
It charges each estimate until the load completes, then relies on
process RSS and swap. This explains how a population that fits at rest
can see many busy responses when it returns together. The estimates
are admission charges, not a measurement of 5,587 MiB allocated.

[Server samples](2026-12-13-uat/reconnect-server.csv) use the same
[process counters and polling loop](2026-12-13-background-release.md#what-ran)
as the unload benchmark. They span two seconds before the first unload
through two seconds after the final reload. The active room gauge can
include rooms still loading. In the delayed run, RSS plus swap was
already down to roughly 36 MiB at 15 seconds and still there by 30
seconds. The immediate run still used about 897 MiB at the first
completed reload. Even the delayed run saw 136 clients refused at
least once. Releasing old trees is only part of the wait.

## How to reproduce

Use the [mixed pressure setup](2026-12-12-mixed-room-pressure.md#reproduce)
and [background release server](2026-12-13-background-release.md)
at `ce9d7ab05`. Use the same Linux release test profile with the new
[pressure driver](../scripts/room-capacity/pressure.rs). The collaboration
server shares UAT's two CPUs with the disposable API, Postgres and Redis.
Keep the 614 MiB RAM and 2,816 MiB combined limit, 2,560 MiB logical
share and 1,082 MiB reserve. The load generator runs on the ingest host
with four CPUs and 8 GiB RAM to retain the client documents.

1. Seed 296 alternating boards and notes once with `pressure_seed`.
   Use a fresh database clone, Redis database, API and server for each
   trial. Use the first 264 entries of the same roster for traffic.
2. On the load host set `CAPY_BENCH_HOST`, `CAPY_BENCH_PORT` and
   `CAPY_BENCH_ROSTER`. Run the following from the repository root,
   setting the reconnect delay to 0 or 30000 milliseconds.

   ```sh
   CAPY_BENCH_STEP=32 CAPY_BENCH_RECONNECT_MS=0 \
     bench/collaboration/scripts/room-capacity/run.sh pressure_reconnect --release
   ```

   For run 4 keep the pause at zero and set
   `CAPY_BENCH_IDLE_SPREAD_MS=20000` on that command. Leave it unset
   for the ordinary one-second spread in runs 2 and 3.

3. After the driver exits, wait for the eight edited documents to reach
   zero log rows and equal stored and projected versions. Stop the server
   and run `pressure_check` with `CAPY_BENCH_WAVES` set to the **final**
   wave count including the offline edits. The cold reader checks note
   paragraph and per-writer character counts, board stroke counts, image
   source IDs and the stored and published image lists.

## What the driver measures

The first eight rooms each have two writers. The remaining rooms each
have one idle client. All sockets disconnect together after the normal
pressure ramp. Each writer holds one extra wave locally, 16 characters
or 65 strokes, that only the Yrs handshake can deliver. Reconnects use
a fresh WebSocket and the original document and client ID. Test tokens
are signed locally. This excludes browser rendering, IndexedDB, and the
time to fetch a new token from the gateway.

[Per-client samples](2026-12-13-uat/reconnect.csv) use a common clock
starting after the configured pause. This includes the initial random
delay (up to one second except for idle clients in run 4) and any
further waits after `collaboration-busy`.
The driver mirrors [the client's full jitter](../../../src/features/collaboration/reconnectDelay.ts)
with a fresh backoff for room refusals, doubling to a 30-second ceiling.
If a socket reaches the server's ten-second deadline without joining
a room, the driver opens a new socket after another random delay of up
to a second. Each client stays connected on success. A 90-second cutoff counts
pending clients separately. Other protocol errors fail the run.

- `join_ms` ends at the accepted room join.
- `sync_ms` requires the server's sync reply and acknowledgment of the
  client's diff. A client already has its own offline changes locally.
- `save_ms` ends at the writer's matching persisted checkpoint receipt.
- `busy` counts explicit busy refusals for the client.
- `closes` counts socket closures with code 1008 and reason `no room joined`.

A value of -1 in a time column means the event was not observed or did not apply.
