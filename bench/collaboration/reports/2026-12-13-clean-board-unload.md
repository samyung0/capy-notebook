# Closing clean canvas rooms under memory pressure

**The clean path avoids unnecessary reservations. The disconnect test
did not show a consistent reduction in elapsed time.** All four ramps
admitted the first 264 rooms and continued writing after the first
refusal. The last few admissions varied with memory use and timing.
These runs do not establish a capacity increase.

| Run | Server | Rooms at close | Swap at last wave (MiB) | Logs folded (s) | Projections current (s) | Disconnect CPU (s) | Major faults |
| ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | Previous | 292 | 904 | 20.24 | 61.61 | 11.54 | 51,617 |
| 2 | Updated | 294 | 915 | 24.01 | 63.41 | 9.92 | 44,668 |
| 3 | Updated | 294 | 895 | 17.95 | 17.95 | 9.85 | 47,037 |
| 4 | Previous | 295 | 897 | 23.18 | 64.89 | 11.33 | 49,650 |

The fresh reader verified all eight edited rooms after each run.
There were no out-of-memory kills. The updated build used less CPU
during disconnect in both comparisons, but two measurements per
build are too few to estimate a stable saving. All four runs still
incurred tens of thousands of major page faults.

In the first pair, the server reported failed requests to the Go API for
three note projections on the previous build and two on the updated build.
Their update logs folded earlier, but the projections stayed behind
until roughly a minute after disconnect, consistent with the pending
projection scan and the 60 s idle setting. Run 2 also logged a missed
instance heartbeat. In run 3 one captured error was counted without its
details. Both the log and projection checks completed before the next
idle scan in that run.

### Permit use on the repeat

| Run | Boards at close | Total trim requests during close | Requests above one per room | Highest observed queue | Waits over 5 s |
| --- | ---: | ---: | ---: | ---: | ---: |
| 3, updated | 147 | 298 | 4 | 0 | 0 |
| 4, previous | 148 | 443 | 148 | 140 | 66 |

The trim counters agree with a permit for each of the four edited
boards on the updated server and each of the 148 open boards on the
previous one. The longest recorded permit wait in run 4 was 22.32 s.
Both builds recorded zero five-second waits in the first pair. The
number of long waits varies even on the previous server.

The queue readings are sampled lower bounds. Seven reads failed in
run 3 and eight in run 4, with gaps up to 2.28 s between database
samples during disconnect. The wait warnings and cumulative trim
counts do not depend on catching a particular queue peak. Run 4
also reported a missed instance heartbeat and three failed note
projections. They caught up by the last sample.

### What to measure next

During run 3, seven consecutive attempts to read server metrics failed
while the number of major page faults climbed from 6,284 to 44,353.
All eight projections were still behind and all 184 log rows were
still pending through those samples. The last room began unloading
16 s after the first. The delay therefore included time before rooms
even reached their final database work.

A useful next test is to isolate the cost of releasing large idle note
documents under swap. Compare clean notes with clean boards, measuring
event-loop delay, page faults and the time spent dropping each document.
These runs do not identify which allocations faulted.

## What changed

Previously every closing board queued for a share of the 500 MiB board
work pool. A 2.1 MiB board requested about 53 MiB even when there was no
update to fold. Postgres already avoided returning the base of a clean
board. That check ran after the permit wait.

[The new check](../../../collaboration-rs/crates/server/src/note_store.rs)
takes the material's advisory lock and checks the current schema and
whether any update exists. The room's own count can be stale because
another room can open while the first one unloads. A clean board can
finish this check without reserving replay memory. An edit that arrives
later belongs to a subsequent store.

A dirty board pays for an additional short transaction. The check returns
the size of the stored base and log. The server releases the lock and the
database connection before waiting for memory, then the normal fold takes
the lock again, checks the schema and reads the current rows. More edits
can arrive in the meantime, so the memory charge remains an estimate.
[Room unload](../../../collaboration-rs/crates/server/src/room.rs) still
checks the durable projection in both cases.

## Method

Use the [mixed room pressure procedure](2026-12-12-mixed-room-pressure.md)
on a disposable database with `CAPY_BENCH_ROOMS=296` and
`CAPY_BENCH_STEP=32`. Seed with the previous server at `d82b12b44`. Take a
fresh clone and restart the API and server for each run. Keep the same
pressure driver and the two trial slots. Both binaries were built with
Rust 1.98 on Linux x86_64 using the same release test profile, optimization
level 2 and debug info off. The load generator ran on the ingest machine.
The server shared the two UAT vCPUs with the test API, Postgres and Redis.
It had 614 MiB RAM, 2,816 MiB including swap, a 2,560 MiB logical share and
a 1,082 MiB reserve.

The fixture alternates boards with 4,000 strokes and four image references
and notes with 4,000 paragraphs. Two sessions edit each of the first eight
rooms. Each completed wave checks both sessions' changes and persisted
receipts. The other rooms stay open with a single idle peer each. At the
end all sockets close together. This is a coordinated disconnect test.
It exercises neither gradual departures nor image decoding.

[Raw samples](2026-12-13-uat/disconnect.csv) cover the traffic and
disconnect periods. Empty metrics columns mean the endpoint was not
sampled or did not return a reading. For each run the first positive
log count is during the writer workload. The final transition back to
zero after disconnect is the one used here.

Time zero is the first server `room_unload` log timestamp. The approximate
Unix times in run order were 1797089776.505, 1797089954.978,
1797090134.301 and 1797090266.899 seconds. On the same host
poll the following statement on one separate Postgres connection, sleeping
250 ms between samples. Bind the eight edited material IDs from the roster.

```sql
SELECT extract(epoch FROM clock_timestamp()),
       sum(log_rows),
       count(*) FILTER (WHERE stored_version <> projected_version)
FROM material_yjs_documents
WHERE material_id = ANY($1::text[]);
```

The first sample with both counts zero marks the observed end of the
edited rooms' folds and projections. It cannot tell when all unrelated
background tasks finished. The independently logged `board work waited`
events for `unload_fold` count waits above the five-second warning
threshold. Once the database caught up, the server stopped gracefully and
`pressure_check` reopened the eight edited rooms with a fresh process.

Server CPU and major faults come from the collaboration process's Linux
`/proc/<pid>/stat`, fields 14 + 15 at 100 Hz and field 12 respectively.
They cover the sample nearest the first unload through the final sample
before server shutdown, including any wait for the pending projection
scan. They exclude the clients, database and API. Swap is the server
process's `VmSwap` reported at the end of the last wave.

Runs 3 and 4 also sampled the server's `/metrics` with a two-second
timeout in the same loop. Use the last valid sample before the first
unload and the final sample. Subtract the number of unloaded rooms
from the increase in `capy_collaboration_trim_requests_total` as a
cross-check on work permits. Each completed room unload requests a trim
and [each board work permit](../../../collaboration-rs/crates/server/src/work.rs)
requests one on release. Only this workload ran in the measured
process. This counts requests, including ones the allocator coalesces.
