# Learning Overview under 3,000 browsing tabs and concurrent search

**Keep the batches. Overview client p95 fell 59% in the first pair and 44% in the reverse-order pair.** The main gain came from spending less time waiting for connections. Query time changed little. Overall client p95 fell 18% and 10% respectively. The host remained close to saturation.

## Paired results

Columns follow run order. Values are milliseconds unless labelled otherwise. The client window includes stream setup over 94 seconds. The API windows count completed non-stream requests on the server. Timings for SQL include scanning batch results. The separate percentiles need not add up.

| Measure | Previous 1 | Batched 1 | Batched 2 | Previous 2 |
|---|---:|---:|---:|---:|
| Overview client p50 | 314 | 220 | 209 | 249 |
| Overview client p95 | 2,486 | 1,018 | 672 | 1,208 |
| Overview store p95 | 2,260 | 831 | 561 | 1,070 |
| Time acquiring connections per Overview, p95 | 2,214 | 781 | 512 | 1,015 |
| Time running queries per Overview, p95 | 106 | 103 | 104 | 111 |
| Typical connection acquisitions per Overview | 13 | 7 | 7 | 13 |
| Pool acquisition share in slowest 5% of Overview calls | 97.1% | 94.4% | 91.7% | 94.8% |
| Client requests | 74,293 | 74,500 | 74,184 | 73,962 |
| Client p95 | 615 | 505 | 345 | 384 |
| Client p99 | 1,129 | 846 | 569 | 660 |
| API p95, first 40 s | 754 | 624 | 409 | 451 |
| API p95, seconds 50–90 | 65 | 90 | 92 | 92 |
| Pool wait when busy, first 40 s | 91.6 | 63.7 | 37.5 | 39.9 |
| Pool wait when busy, seconds 50–90 | 5.6 | 8.8 | 9.6 | 8.1 |
| Search p95 | 226.5 | 210.5 | 213.4 | 212.1 |
| Host CPU busy, first 90 s | 95.7% | 96.0% | 96.6% | 96.4% |
| Gateway peak memory (MiB) | 463 | 449 | 445 | 449 |
| SSH forwarding on app host (cores) | 0.93 | 0.91 | 0.90 | 0.88 |

The client budget requires p95 below 500 ms, p99 below 1,000 ms and errors below 1%. Each build passed once in two trials. The first batched trial narrowly missed p95 at 504.7 ms. The two controls differed by 231 ms at p95, so the overall improvement is less certain than the route-specific result.

- The first 40 seconds were faster with batching in both pairs. Steady API p95 rose from 65 to 90 ms in the first pair and was 92 ms on both builds in the second. Mean pool wait when busy rose slightly in both steady windows. There was no clear CPU, memory or search improvement.
- Clients reported zero errors and zero stream failures or refusals. Every timed API 500 or 503 carried a canceled context in the gateway log. The logs do not establish which side canceled first. The runs recorded no database deadlocks, listener overflows or container OOM kills.
- Search started within 0.11 seconds of each browser window. All 7,200 timed searches finished in under 500 ms. Input, scheduled ranking and final top-ten digests matched across all four runs.
- The generator and gateway count different events. The client records the full HTTP request and the tracer records completion in the store. Calls near measurement boundaries can fall in different windows. Acquisition share is the fraction of combined store time spent acquiring connections in the slowest 5% of timed store calls.

## Why the number of acquisitions fell

The [earlier comparison](2026-12-20-query-replay.md) found that most Overview requests acquired a database connection 13 times. The new [Overview](../../../server/internal/store/learning_overview.go) still checks workspace scope and visitor access first. It sends independent reads in three groups for a typical account.

1. The first group loads preferences, topics, material IDs and review states. Each later group of workspaces only needs the material IDs and ratings.
2. Once item counts and review pools are available, the next group loads quizzes, answers for standings and any needed rating history. The connection returns to the pool before fetching uncached materials and computing scores.
3. The final group loads the weekly shelf and unstarted practice suggestions. Continue keeps its separate history and material reads.

In the remote fixture, most calls ran 13 statements on either build. The batched build checked out a connection seven times in a typical request. It still used only one at a time. Each group of workspaces stays within the existing ten-workspace and 32 MiB stored-content limits, with an oversized workspace alone. Those limits do not cap decoded memory.

## Correctness and controls

- A local comparison ran both implementations against the same database at the same request timestamp. All 110 complete Go results matched, including the 11-workspace boundary. The permanent one-connection test covers editor and viewer visibility of a hidden quiz and its Start suggestion. The store suite and focused race tests passed.
- The local fixture uses one, two, five or ten workspaces. After three warm-up calls, connection acquisitions fell from ten to five without practice history and from twelve to six with practice history. The number of statements stayed at ten and twelve respectively. The local fixture has a different cache profile from the remote workload.
- The baseline uses `3adab6fbe`. Both builds include the same benchmark tracer. Each trial started a fresh gateway with eight main database connections, a fresh benchmark Redis database and its own clone of the same data. Host caches can persist. Each new run generated its own response-dependent sequence using the same per-tab seeds.
- The four-core production host used a disposable stack with mock identity and storage. UAT ramped up the tabs over 134 seconds. Ingest ran 200 warm-up searches and then 1,800 timed searches at 20/s on a separate clone with 1,540 chunks. The benchmark excludes live editing, provider calls, ingest writes and browser rendering. SSH forwarding consumes part of the CPU budget. These runs do not establish the maximum supported user count.

[Reproduction steps](../../README.md#learning-overview-traces) · [Aggregate measurements](2026-12-20-overview-round-trips.json)
