# Two versus four concurrent book indexers

**Four writers completed the batch 38% sooner and used nearly all the database host’s CPU.** Two writers finished the first book about 5 s sooner and kept search latency lower while writes were active. With a backlog and spare CPU, four writers made good use of the machine. Two writers look more suitable when the application needs CPU on the same host. The [mixed test](2026-12-18-index-mixed.md) follows up with binary writes and concurrent app traffic.

## Results

All 16 books were published and verified, including 24,640 new chunk–vector pairs. All 7,200 measured searches and 800 warm-up searches returned results. Every trial began on its own clone of the same database. Query percentiles below use scheduled arrivals during writes and over the fixed 90 s window, respectively.

| Trial | Writers | Batch interval UTC | All four books | Vectors/s | Active p95 / p99 | Fixed p95 / p99 |
|---|---:|---|---:|---:|---:|---:|
| 1 | 2 | 05:56:39.63–05:57:22.16 | 42.53 s | 145 | 69 / 76 ms | 90 / 110 ms |
| 2 | 4 | 05:58:22.58–05:58:49.15 | 26.57 s | 232 | 117 / 131 ms | 108 / 129 ms |
| 3 | 4 | 06:00:05.13–06:00:32.12 | 26.99 s | 228 | 123 / 135 ms | 114 / 133 ms |
| 4 | 2 | 06:01:47.75–06:02:32.24 | 44.48 s | 138 | 77 / 105 ms | 95 / 115 ms |

The two-writer batches averaged 43.51 s, the four-writer batches 26.78 s. The throughput increase was 62%. In exchange, average indexing time per book rose from 21.45 to 25.87 s. First completion took 20.67–21.37 s with two writers and 25.39–25.92 s with four. PostgreSQL spent an average of 68.80 and 84.21 summed execution seconds on vector INSERTs, respectively.

The highest measured search latency was 228 ms. The [previous mixed run](2026-12-18-batched-index.md) had 290 ms p95 and a 992 ms maximum. This isolated comparison changed several factors, including removal of app traffic, a smaller starting index and unique vectors. It cannot attribute that earlier spike to writer concurrency alone. Query dispatch p95 stayed below 2 ms here. Five-second windows also show latency changing after the last publication. The two window lengths help distinguish this effect from contention during the writes.

| Trial | Writers | PG cores, mean | DB host CPU | PG peak MiB | Ingest worker peak MiB |
|---|---:|---:|---:|---:|---:|
| 1 | 2 | 2.37 | 61.3% | 598 | 360 |
| 2 | 4 | 3.44 | 88.0% | 649 | 615 |
| 3 | 4 | 3.50 | 89.3% | 650 | 644 |
| 4 | 2 | 2.35 | 85.2% | 622 | 373 |

These samples cover the active batch intervals. The worker includes the query client. There were no test OOM kills or observed swap use by the test containers. The database host was substantially busier in trial 4 than trial 1, despite nearly identical PostgreSQL CPU use. No application traffic was deliberately generated in either. Unrelated host activity may have contributed to trial 4.

## Method and limits

The 18 December 2026 test paired a disposable PostgreSQL 16 + pgvector cluster on the app machine with an isolated worker on the ingest machine. A temporary loopback SSH tunnel carried only benchmark traffic. The application was idle on this cluster. Both host and database counters include other work on their respective hosts where applicable. Times are UTC.

- One 610-page biology PDF parse was cached in the worker. The seed workspace contained 1,540 vectors. Each arm used a fresh PostgreSQL database cloned from that same seeded database. Four new workspaces received one copy of the same 1,540 chunks each. A distinct deterministic seed per document generated four different sets of synthetic 2,560-dimensional vectors, identical across arms.
- The [driver](../scripts/index-concurrency.py) omitted the parser and chunking from the timed interval. The timer started at submission of all four books and ended after the final publication, nonempty hybrid query and exact vector-count check. Each process ran the production indexer, pipelined text inserts, publication and search. Embeddings and descriptors were stubbed locally. There was no provider, object storage or app workload.
- Two writers ran the four documents in two waves. Four writers submitted all four concurrently. The 2, 4, 4, 2 order balanced run order. Results include two trials per setting. Host caching, index graph construction, worker scheduling and background work may still vary.
- Each trial independently replayed the same randomized sequence of 140 real hybrid queries from the seeded workspace at 20 scheduled requests/s. A 10 s query-only warm-up preceded 90 s of measured traffic. The client used one async pool with up to eight connections. Latency includes delayed dispatch and pool queueing. The active window counts arrivals before the four-book batch finished. The fixed window also covers queries after publication. Each writer's validation query was additional.
- Server INSERT execution totals come from per-database `pg_stat_statements` deltas, summed across writers. They include waits observed inside statement execution and may exceed wall time. Container peaks include filesystem cache. These short synthetic runs do not establish limits for inference, extraction, the production work queue, real vector distributions or a large existing index.

## Reproduction

1. For the original text path use the code and runner at `b2159861b`. Prepare the [shared runner and database](2026-12-18-batched-index.md#reproduction). Use a completely disposable cluster with `pg_stat_statements`, no other connections to `capy` and permission to create databases via the `postgres` maintenance database. Check that `public.bench_paths_1218` exists before starting. Keep the fixture and scripts in the shared scratch layout. The driver checks the expected test DSN, the sentinel and the starting vector count. It creates uniquely named temporary databases and drops only those clones.
2. With the parser ready and `worker="$BENCH_NAME-worker"`, run the following from the scratch directory. Sample the app database host separately during the reported batch intervals.

```sh
docker cp index-replay.py "$worker":/tmp/index-replay.py
docker cp index-concurrency.py "$worker":/tmp/index-concurrency.py
docker exec "$worker" python /tmp/index-replay.py prepare
BENCH_SHARED_DB=1 python3 index-sample.py >samples.jsonl &
monitor=$!
docker exec "$worker" python /tmp/index-replay.py seed 1 >seed.json
docker exec "$worker" python /tmp/index-concurrency.py >results.jsonl
kill "$monitor"
bash index-stack.sh down-shared
```

3. Remove the private forward, disposable cluster and scratch files. [Trial data](2026-12-18-index-concurrency.json) includes timings, SQL and ingestion worker metrics. The raw 5 s percentiles are per window, so they should not be averaged to estimate an overall percentile.
