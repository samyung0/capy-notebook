# Batching Learning Overview reads

**The median store call made 13 queries instead of 19 for the two-workspace accounts.** The client saw a large reduction in the slowest responses in this pair of runs. The query reduction is reproducible. The size of the timing gain depends heavily on how much queueing occurs just after the ramp.

| 3,000 browsing tabs | Original | Batched |
|---|---:|---:|
| Timed requests | 81,064 | 81,539 |
| Requests/s | 862 | 867 |
| Overall p95 / p99 | 353 / 673 ms | 159 / 319 ms |
| Overview client requests | 890 | 893 |
| Overview client median | 79 ms | 61 ms |
| Overview client p95 / p99 | 1,732 / 1,921 ms | 571 / 764 ms |
| Overview store p95 | 1,621 ms | 512 ms |
| Acquisition per store call p95 | 1,594 ms | 492 ms |
| Query time per store call p95 | 33.5 ms | 28.8 ms |
| Mean wait when blocked, all routes | 28.2 ms | 10.7 ms |
| Gateway / PostgreSQL mean cores | 0.88 / 0.95 | 0.87 / 0.93 |
| Host busy | 73.5% | 71.9% |
| Minimum available | 5,127 MiB | 5,265 MiB |

The original ran first at 07:09:53 UTC on December 18, then the batched build at 07:14:15. Each used 134 seconds of ramp-up followed by 94 seconds at full load. Both ran without a textbook replay. There were no deadlocks or sampled lock waits. The timed client request counters recorded zero errors. Full-session stream counters recorded five failed opens before and three after, with no refusals. Every logged HTTP 500 or 503 for a stream in the timed windows had a canceled request context. The generator can also count a failed open if the connection closes before the first line. The captures do not identify which side canceled first or map the counters to specific responses.

The greatest pressure came in the first 30 seconds. Acquisition accounted for 98.4% and 96.1% of combined store time for the respective slowest 5%. In a [separate run of the original implementation](2026-12-18-overview.md), client Overview p95 was 591 ms. Cache warmth, prior activity and the relay can affect timing. Treat the 67% drop in this single pair as an observation, not a forecast. The local fixture and the reduction in round trips are stronger evidence for keeping this change.

## What changed

The [earlier trace](2026-12-18-overview.md) found repeated connection acquisition on the slowest Overview requests. The gateway now fetches item counts, rated items, standings and rating history for multiple workspaces together. The same four-connection pool serves every step. Each workspace keeps its own membership checks, private practice materials, scoring and display order.

The [batch selector](../../../server/internal/store/learning_overview.go) uses up to ten workspaces and 32 MiB of stored quiz and flashcard JSON per batch. It counts top-level materials including trashed quizzes, since their answers can still contribute to standings. A single larger workspace runs alone. This is a scheduling estimate based on the parsed item cache's budget. Objects in memory, concurrent edits and answer history can raise the actual cost.

### Store fixture

Each workspace contains a quiz and a flashcard set. The practised case checks the quiz and rates one card. Ten consecutive measurements after three warm-ups produced the same statement count for each cell.

| Workspaces | Visited before | Visited after | Practised before | Practised after |
|---|---:|---:|---:|---:|
| 1 | 10 | 10 | 12 | 12 |
| 2 | 14 | 10 | 17 | 12 |
| 5 | 26 | 10 | 32 | 12 |
| 10 | 46 | 10 | 57 | 12 |

Cold material lookups can add statements. The store regression tests cover the byte boundary, an oversized workspace and eleven shared workspaces where quizzes share question IDs but only some have answers. At the gateway switch, all 64 accounts sampled every 47th ID from zero returned identical decoded Overview JSON (128 workspaces). The requests ran outside the timed windows against the same data.

## Method

Use the [Overview overlay](../../README.md#learning-overview-traces) with the gateway at `b2159861b` and then with the batching change. Reuse one disposable database and Redis instance and restart the gateway between builds. Run `run -library -users 3000 -ramp 134s -duration 94s` from UAT through a private HTTP/2 relay on a loopback SSH tunnel to the four-core app machine. Per-account rate limits stay active. Synthetic sessions have deterministic choices, but the timing of responses affects subsequent actions.

The seed produced 3,000 accounts, 6,000 workspaces, 46,000 materials (6,000 canvases and 1,000 longer notes) and 6,438 files, with 117,033 successful setup requests. This test exercises authenticated browsing, study history, streams and dashboard data. It excludes live editing, public edge traffic, provider calls and external storage. The idle collaboration image on this host requires positive child counts, so it used one save and one background process. Host sampling used cgroup counters only. There were no collaboration room measurements in this run.

Client figures count completions in the 94-second measurement. The store traces use server completion timestamps and whole-second bounds, so their sample counts can differ. Acquisition includes queueing and connection setup. Query time includes the round trip, result scans and scheduling. The slowest 5% are ranked by store elapsed time. Gateway pool counters use complete ten-second log intervals. Stream opens are also tracked over the full session including ramp-up.

[Machine-readable results](2026-12-18-overview-batches.json)
