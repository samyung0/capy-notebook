# Agent batches, note collection and long pen sessions

## Eight corrections on one note

A local Rust collaboration server edited the first eight paragraphs of a
900-paragraph note, once as eight requests and once as a single command
list. Each paragraph after the first eight held 1,800 ASCII characters.
The note was already bootstrapped and closed. Each request included the
real database write and synchronous projection to the local Go API. The
driver checked the stored version and all eight projected paragraphs. For
the group, it reversed the whole set with one Undo and checked them again.

| Grouping | Request time across eight changes, three fresh notes | Median | Version advances |
| --- | --- | ---: | ---: |
| Eight calls | 783, 722, 724 ms | 724 ms | 8 |
| One call | 105, 109, 102 ms | 105 ms | 1 |

These measurements preceded the note collection change below. Repeating
on the final build gave medians of 721 ms for eight calls and 114 ms
for one call, again with all eight corrections undone together.

The existing commands array already accepts 20 commands. The editing skill
now asks the agent to use that array for related changes when it has every
target. One stale expectation refuses the whole group. Independent work and
edits needing an intermediate result keep separate calls. This experiment
measures the cost of the two request shapes. It doesn't measure the model's
choice of grouping or its response time.

## Dirty note folds

A 4,000-paragraph note with 300 characters per paragraph, collection enabled,
one writer. For the close case the writer saved one change then left cleanly.
For the open case the writer saved and acknowledged a prior fold to establish
a usable collection window, saved again, then typed one more character
after the fold. Both cases checked the window and the reopened note. Each
case ran in a fresh server, three times per build in alternating pairs.

| Case | Previous peak RSS | New peak RSS | Previous rise over open | New rise over open |
| --- | ---: | ---: | ---: | ---: |
| Last writer left | 56.6 MiB | 53.7 MiB | 12.8 MiB | 8.5 MiB |
| Writer connected | 63.3 MiB | 60.0 MiB | 12.8 MiB | 7.4 MiB |

Columns are independent medians. The rise uses each run's own open sample.
The guard now compares one pair of top-level Plate nodes at a time and the
collector frees traversal lists before encoding. It still builds two normalized
root deltas. A single huge subtree can take most of the original space.
CPU changes were too small to distinguish in these samples.

## Pen sessions

The generator used the editor's binary point encoder at 1.1 zoom, one granted
writer, 6,000 strokes of 41 points each, and the same three Yjs transactions
per stroke as [the binary point experiment](2026-11-24-binary-pen-points.md).
The driver waited for an ACK per update, requested a persisted checkpoint
every 1,000 strokes, then closed, waited for an empty log and verified 6,000
elements on reopen. This accelerated replay excludes user think time, other
rooms and thumbnail work.

The comparison build raised only the board log ceiling in `room.rs` from
256 KiB to 2 MiB. Both retained the ordinary fold rule based on the base size
and the configured row limit. A running fold or a large save can carry the
log past either ceiling. The test change was reverted before building the
candidate.

| Strokes per update | Ceiling | Server CPU from open through close | Sampled draw and close peak RSS | Log at last checkpoint |
| ---: | ---: | ---: | ---: | ---: |
| 1 | 256 KiB | 3.31 s | 79.7 MiB | 10,752 B |
| 1 | 2 MiB | 3.37 s | 96.5 MiB | 1,320,441 B |
| 50 | 256 KiB | 5.03–5.47 s | 137.9–141.8 MiB | 96,968–386,951 B |
| 50 | 2 MiB | 4.66–4.72 s | 115.4–120.0 MiB | 2,176,887–2,225,278 B |

The single-stroke runs overlapped in time, once per build with separate
servers and data. Waiting for every ACK stretched each run to about 208 s.
The burst rows cover two runs per setting in alternating order, one at
a time. A further burst run on the final build took 4.77 CPU seconds
and peaked at 143.7 MiB. These workloads differ in pacing as well as
update size. The CPU figures exclude the client, database and Go API.

Both single-stroke runs and the final burst run recovered all 6,000 strokes
on a warm reopen and again in a fresh server. At 256 KiB the single-stroke
run folded to 3,978,476 bytes plus 624,323 bytes of indexes. Fresh server
RSS went from 13,456 to 37,344 KiB on reopen. That 23.3 MiB rise includes
first-use allocations and cannot be multiplied by a room count.

Keep the 256 KiB ceiling. A higher ceiling helped bursts in this small
sample but left a longer replay log and peaked higher for individual strokes.
It could also delay pruning erased images and releasing their storage charge.
Before tuning it, profile how often burst validation copies a whole board
and test concurrent rooms on Linux with reconnects and image erasures.

## Method

Local Apple silicon, release server binaries, disposable Postgres 16 and
Redis in Docker and a local Go API. The Rust integration driver ran in a
separate process. `ps` sampled the collaboration process at checkpoints
and roughly every 15 ms plus sampling time during folds and drawing. RSS
includes allocator slack and shared pages. A sample can miss a brief peak.
The machine was using swap. These figures cannot determine how many rooms
fit on a Linux host.

From the root use `bench/collaboration/scripts/room-capacity/run.sh` with
`agent_batch --release`, `dirty_note --release`, `pen_room --release` or
`pen_burst --release`. Set `CAPY_IT_DATABASE_URL`, `CAPY_IT_REDIS_URL` and
`CAPY_IT_API_URL` to the disposable stack. Set `CAPY_BENCH_SERVER` to an
absolute executable path to compare builds using the same driver.
