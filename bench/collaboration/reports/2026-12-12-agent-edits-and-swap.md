# Agent edits, clean closes and canvas catch-up on UAT

12 December 2026. The comparison uses the handoff at `a9d0c9193` and the
single-replay changes on `codex/collab-capacity`. Keep the current room
limits. Agent edits benefit from avoiding the second document. A burst
of 128 reconnects worked, with seconds of catch-up latency. This does
not establish a limit for sustained traffic.

## Agent edits

Each trial used a new collaboration process and two fresh 900-paragraph
notes, each about 1.6 MiB encoded. A service edit alternated one word in
the first paragraph 21 times. The first note had no room open, and the
second had a writer watching each change. Each edit returned an Undo
receipt. The benchmark checked the final text and version in Postgres after
the Go projection, then reopened both notes and checked their folded logs.
All six runs passed these checks.

| Mode | Build | CPU seconds per 21 edits | Median request ms | p95 request ms | Process high water MiB |
| --- | --- | ---: | ---: | ---: | ---: |
| Closed | Handoff | 2.04 | 304 | 379 | 49.6 |
| Closed | Updated | 1.57 | 300 | 391 | 41.7 |
| Live | Handoff | 2.08 | 103 | 146 | 54.5 |
| Live | Updated | 1.37 | 65 | 80 | 44.7 |

Each cell is the median of three trial results per build. Run order was
updated, handoff, handoff, updated, handoff, updated. CPU is Linux user
plus system time for the collaboration process during each loop, at 100
ticks per second. Live time includes the room's background work and waiting
for the test client to see changes. High water is cumulative VmHWM through
that loop, so the live figure includes the earlier closed phase. Other
containers and clients are excluded.

Live edits used 34% less server CPU. Closed edits used 23% less CPU with
little change in median response time. Their p95 varied from 352 to 434 ms
on the updated build. A direct write still waits for the Go API to project
the document. Loading a room and direct projection have different costs.

Every closed batch left 21 rows in the update log before reopening. The
next room close folded them. This test shows a reason to measure a longer
run of agent-only replacements before deciding whether to schedule folds
without a room. The collector, Undo holds and reconnect window are unchanged.

On 14 clean large notes from this run, summing the old base field gave
23,582,818 bytes. The conditional query under the same no-log condition
returned zero base bytes. This measures the SQL result payload, excluding
metadata. The dirty path still reads its base and log. Both the clean and
dirty close tests cleared an unreadable agent hold.

## Simultaneous reconnects

The [room harness](../scripts/room-capacity/measure.rs) used two sessions
per canvas. One peer edited while the other was away. The latter rejoined
on the same socket with about 255 KiB of changes in 64 new blocks. The
burst included 20 note edits, a flashcard edit, quiz text and answer-key
edits and two empty question draws. Both peers had to see 68 blocks,
each writer had to receive its persisted checkpoint, and each board's log
had to fold on close. On-demand Go projections had to contain the new card
front, quiz option and correct answer. See the [earlier local run](2026-12-12-room-capacity.md)
for the original workload.

| Build and case | Canvas rooms | Rejoin p95 / p99 ms | Note p95 ms | Server after persistence MiB | Container memory peak MiB | Container swap peak MiB |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Handoff | 64 | 1,556 / 1,579 | 44 | 57.8 | 155.1 | 0 |
| Updated | 64 | 1,312 / 1,325 | 42 | 59.8 | 155.0 | 0 |
| Updated, tight | 64 | 1,482 / 1,540 | 42 | 58.1 | 104.0 | 56.2 |
| Updated, repeat | 64 | 1,312 / 1,328 | 54 | 59.0 | 151.2 | 0 |
| Updated | 96 | 2,198 / 2,229 | 38 | 69.4 | 225.2 | 0 |
| Updated | 128 | 2,136 / 2,156 | 47 | 78.8 | 294.0 | 0 |

These are individual runs. Rejoin latency starts with the burst and ends
at the writer's ACK. The server column is one RSS plus swap sample. The
cgroup v2 peaks include the simulated clients and picture children. Neither
is a per-room allocation. In the tight run, 4.1 MiB of the collaboration
process itself was swapped at the persistence sample. Peak memory and
peak swap can occur at different times. We sampled the cgroup's
`memory.peak` and `memory.swap.peak` at 250 ms intervals until exit.

Two initial 96-room attempts reported a missed peer edit. The test client
stopped waiting when the server's 30-second ping arrived during the long
setup. Handling ping and pong frames while retaining the five-second sync
deadline let both 96 and 128 pass with the same server. The 128-board mix
completed in 3.60 s, with the flashcard and quiz projections checked at
3.68 s. Setup and final unload are outside these times.

## Reproduction

The UAT machine has two x86_64 CPUs. All services used an isolated Docker
network and disposable data. The gateway, Postgres and Redis each had
their own containers. The driver and collaboration server shared a
1.2-CPU container with 700 MiB RAM (104 MiB in the tight run) and a
1,600 MiB combined limit. Both builds used Rust 1.98, release with opt-level
2 and no debug info. The server used two glibc arenas, 128 KiB mmap and
trim thresholds, the default socket and update allowances and a 2.5 GiB
logical share. The agent test used a 1,082 MiB reserve. The burst test
used the harness's 256 MiB reserve and two-row fold trigger for comparison
with its earlier measurements. It never approached the logical share.

From the repo root, use a disposable migrated Postgres database, Redis and
a matching e2e API with the rooms integration test secret. Set
`CAPY_IT_DATABASE_URL`, `CAPY_IT_REDIS_URL` and `CAPY_IT_API_URL`.
Generate the server fonts with `pnpm run fonts:picture`. Set
`CAPY_BENCH_SERVER` to an absolute binary path to compare builds against
the same driver. Without the API the driver omits the extra material edits
and the Go projection checks.

```sh
export CARGO_PROFILE_RELEASE_OPT_LEVEL=2 CARGO_PROFILE_RELEASE_DEBUG=0
bench/collaboration/scripts/room-capacity/run.sh agent_edits --release
CAPY_BENCH_ROOMS=64 CAPY_BENCH_SHARE_BYTES=2684354560 \
  bench/collaboration/scripts/room-capacity/run.sh capacity_mix --release
```

The older material-memory script now uses the current card and question
limits. Its revised large fixtures were checked for counts, field lengths
and serialized size separately. Its older full stress suite was not rerun.
