# Agent-only edit logs and erased canvas blocks

## How much the next edit reads

The previous server appended one row per closed-room edit until someone
opened and closed the material. The new server reuses the replay it already
needs. When the prior log reaches 1,000 rows or the larger of 256 KiB and the
base size, it writes the prior state as a base, then appends the edit. This
keeps the room's ordinary collection path available and leaves Undo holds,
client IDs and the room schema alone. The latest edit can take the log past
threshold until the next write. Long-lived Yrs history still costs memory.

Local Apple silicon, release Rust server, migrated disposable Postgres 16 and
Redis in Docker, local Go API. Each run used a new server and fresh notes.
The comparison below ran the candidate then `e52d22164`, sequentially with
compilation stopped. It measures the fold and projection changes before the
last tweaks to release query buffers and skip duplicate quiz background work.
The driver timed HTTP requests through the response, checked the stored
projection and reopened the note. Each size alternated two fixed strings.
The table uses the last batch of 200 or 20 writes respectively, before
reopening. The driver reports the upper median and sample at zero-based
index `floor(0.95 × n)`, which for a batch of 20 is its maximum. Base and log lengths are encoded bytes, excluding SQL overhead.

| Work | Server | Rows | Base + log | Median | p95 | Process RSS at batch end |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| 1,200 × 6 B | Previous | 1,200 | 80 + 47,784 | 15.7 ms | 22.8 ms | 19,680 KiB |
| 1,200 × 6 B | Candidate | 200 | 31,893 + 7,946 | 16.5 ms | 31.2 ms | 20,240 KiB |
| 120 × 16,000 B | Previous | 120 | 16,075 + 1,924,413 | 27.2 ms | 36.3 ms | 25,872 KiB |
| 120 × 16,000 B | Candidate | 1 | 20,222 + 16,037 | 15.9 ms | 28.3 ms | 21,600 KiB |

The 16 KB case saw seven folds. The final sample happened just after one,
so it represents the low end of the cycle. At 100 edits the candidate still
held 15 rows (240,546 bytes). Across all six batches the requests took 2.00 s
versus 2.72 s previously. Sampled server CPU rose by about 0.29 s versus
0.54 s over this phase, including the small note's close and next note's
setup. RSS is a point sample of a whole process with allocator reuse. It
cannot be multiplied by a room count.

The tiny case saw one fold. Edit 1,001 took 38.7 ms versus 17.0 ms, and
the last batch was slower. Most bytes there are history. Keep the existing
thresholds until there is a measured reason to change them.

A separate `agent_edits` smoke run on the large 900-paragraph note took
112 ms median per closed edit before and 93 ms after, with 21 samples.
Live admission took 20 ms and 21 ms respectively. Both runs reached the
correct projection and reopened successfully. This is a short local sample.

## Canvas history after erasing blocks

The room harness sent eight batches of 256 distinct note blocks. Each batch
had a persisted add and a persisted removal. After batches one and eight it
closed the room, waited for the fold, measured the database row and reopened
to verify the two seed blocks remained. This used the server test build with
debug assertions. These are encoded bytes, independent of timing.

| Text per block | Erased | State | State vector, delete set and remaining indexes |
| --- | ---: | ---: | ---: |
| Both seeds | 0 | 237 | 143 |
| 8 B | 256 | 5,506 | 2,251 |
| 512 B | 256 | 5,508 | 2,255 |
| 8 B | 2,048 | 41,497 | 16,650 |
| 512 B | 2,048 | 41,499 | 16,654 |

The two runs differed by over a megabyte of inserted text and just six
bytes of final state plus indexes. Deleted payloads fell away. The distinct
keys and history still cost about 28 bytes per erased block here. Those
figures exclude Postgres storage overhead, room allocations and tab Undo.
Real pen strokes and nested blocks have a different shape. See the
[board growth measurements](2026-11-18-board-live-growth.md) for more
realistic browser workloads.

I would keep the board history policy and measure state and index growth
against visible block counts on long-lived boards before considering an
epoch reset. Such a reset would need a recovery path for unsynced drafts.
For closed notes the next experiment is to send related agent commands in
one existing edit request. That saves a replay and projection per additional
command and groups Undo and failure handling for that request.

## Checks

24 focused unit and store tests and 24 integration tests passed, plus the
canvas measurement. These used release dependencies with server optimization
off and debug assertions enabled for the integration timing hooks. Tests
covered a saved offline draft across an agent fold, a stored client grant,
Undo and duplicate receipts, a quiz's separate logs, projection fields,
background versions, Trash, room admission and canvas image corrections.

## Reproduction

Use the [room harness](../scripts/room-capacity/run.sh) on a disposable
stack with `CAPY_IT_DATABASE_URL`, `CAPY_IT_REDIS_URL` and `CAPY_IT_API_URL`.
Run it with `agent_log --release`, `agent_edits --release` or
`erased_canvas --release`. Set `CAPY_BENCH_SERVER` to an absolute binary
path to compare revisions with the same driver. Run one at a time.
