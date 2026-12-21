# Indexing and searching while 3,000 tabs browse

**Four concurrent indexers were too many for this four-core app host under load.** The simulated browser hit its ten-second timeout 4,172 times in the four-writer run. Two writers reduced timeouts to 797. Even one heavy writer left the first 90 seconds of server API calls at 3.69 seconds p95.

A control with 20 hybrid searches/s and no writers recorded zero HTTP timeouts and 460 ms server API p95. These results support deferring large index writes at peak load or testing a paced single writer. A blanket cap of two would still miss the browsing latency budget. The trial gives no reason to halve the parser or general worker count.

CPU was the main constraint. While indexing, the app host was 96–99% busy and had at least 4,679 MiB available. The isolated worker on the ingest host peaked at 445 MiB including cache. Neither host moved pages through swap during those batches. The 12 book copies produced 18,480 verified chunk and vector pairs. Every publication check and all 8,800 scheduled searches including 800 warm-ups returned hits.

## Indexing and search

Four writers finished all four books 11 seconds sooner than two. The first book took 24 seconds longer and active search p95 rose by 101 ms. In the [isolated comparison](2026-12-18-index-concurrency.md), increasing concurrency cut 38% off batch time. Here it cut 15%. These experiments also differed in transfer format, so use within-test comparisons.

| Writers | Start UTC | First book | All four | Active search p95 | Search p95 over first 90 s | Mean PostgreSQL cores during writes | App host busy |
|---|---|---:|---:|---:|---:|---:|---:|
| 0 | 07:34:27 | — | — | — | 103 ms | — | — |
| 1 | 07:29:16 | 27.39 s | 118.82 s | 151 ms | 144 ms | 2.21 | 96.5% |
| 2 | 07:20:44 | 35.83 s | 73.18 s | 207 ms | 214 ms | 2.51 | 98.9% |
| 4 | 07:25:00 | 59.70 s | 62.20 s | 308 ms | 290 ms | 2.66 | 99.1% |

PostgreSQL spent 103.1 summed seconds executing vector INSERTs with one writer, 128.5 with two and 216.3 with four. These sums include time spent waiting within execution, so they can exceed the elapsed batch time. The worker sent 7,890,960 vector parameter bytes per book. The previous text replay sent about 42 MB per book. The binary format reduces transport and encoding work. PostgreSQL still updates its HNSW index for each vector.

## Browsing response

A ten-second client timeout censors slow requests. The p95 of the four-writer run reached that ceiling, so its actual tail is unknown. With two writers, every timeout occurred on Learning Overview (442 of 700 calls) or individual file metadata (355 of 586). With four, workspace details alone accounted for 2,077 timeouts. The two- and four-writer runs each recorded one failed event stream and the control recorded two. Stream failures are separate from client HTTP timeouts. One writer avoided timeouts, though Learning Overview and individual file metadata still had client p95s of 6.80 and 6.69 seconds over the 150-second hold.

| Writers | Full hold | Full hold client p95 | Client timeouts in first 90 s | API requests/s in first 90 s | API p50 / p95 in first 90 s | API errors in first 90 s |
|---|---:|---:|---:|---:|---:|---:|
| 0 | 94 s | 0.44 s | 0 / 77,037 | 729 | 0.03 / 0.46 s | 0 / 65,583 |
| 1 | 150 s | 3.18 s | 0 / 65,730 | 624 | 1.14 / 3.69 s | 0 / 56,172 |
| 2 | 94 s | 8.17 s | 797 / 54,793 (1.45%) | 522 | 2.73 / 8.44 s | 797 / 46,953 |
| 4 | 94 s | ≥10 s | 4,172 / 55,633 (7.50%) | 530 | 2.93 / ≈10 s | 4,170 / 47,733 |

The shorter batches leave more recovery time in the 90-second window. The first 20 seconds capture active writes in every indexing run. Server API p95 was 0.82 seconds in the control, 3.58 seconds with one writer, 5.47 seconds with two and 7.46 seconds with four. The respective API rates were 892/s, 667/s, 494/s and 408/s. The app host averaged 85.7% busy over the 90-second control.

## What ran

- A disposable PostgreSQL 16 cluster on the idle four-core app machine ran both the browsing database and one private index database at a time. The databases shared PostgreSQL CPU, memory, disk and WAL. The app did not read the test index. Each arm used a fresh clone of the same seeded index. All writes and searches came from a temporary worker on the ingest host over a loopback SSH tunnel. The browsing generator ran on UAT.
- The worker parsed the 610-page biology book once and seeded the template with 1,540 vectors. Each write run replayed the same four books across separate test workspaces. The search-only control kept the initial 1,540 vectors. Deterministic vectors varied by book and matched across arms. The worker used the production binary passage path, pipelined inserts, publication, verification query and stored vector count check. Two writers ran in two waves. Four writers ran concurrently. Timing excludes parsing, chunking and template setup. Descriptors and embeddings used local stubs. Provider inference, external auth, cloud storage and real queueing were outside the test.
- Each arm replayed the same random sequence of 140 queries drawn from the template book at 20/s. A ten-second search warm-up preceded the writes, followed by 90 seconds of scheduled arrivals for two and four writers and the search-only control. The one-writer arm allowed 130 seconds of scheduled searches to cover four sequential books. Hybrid latency includes scheduling delays, pool waits and the trip across machines. The active group spans arrivals between submitting all four books and the final verification. The fixed group includes arrivals after the writes finished.
- Gateway timings cover non-stream requests under `/api/` by completion timestamp. They measure server processing in whole milliseconds. API errors count HTTP status 400 and above. The client measurement includes stream opens and network time. Matched client counts use the 90 whole-second completion buckets starting at the second writes began. Exact server windows start at writer submission. This can shift the client boundary by up to a second. CPU and memory came from cgroups every second on the app host and every half second on the ingest host. Memory peaks include file cache.
- The order was two, four, one and zero writers with one trial per setting. Browser requests depend on previous completion times. Cache state and app history evolve across runs. This measures a small HNSW index with synthetic embeddings during a specific arrival pattern. It cannot establish a general concurrency cap.

## Reproduction

1. Follow the [gateway and database instructions](../../README.md#browsing-ink-and-postgresql) for `run -library -users 3000 -ramp 134s -duration 94s` with four gateway connections. Prepare the private forwarding link and [shared index stack](2026-12-18-index-shared.md#reproduction). Use only a disposable cluster. After migrations and before opening app connections, create `pg_stat_statements`, the sentinel `public.bench_paths_1218` and a `CREATE DATABASE benchseed TEMPLATE capy` clone. Keep `benchseed` separate from app traffic.
2. Start the shared parser and worker with the tested pipeline sources. This run used images at `9bac9c81a` and copied the branch's `store.py` and `indexing.py` into `/app/pipeline/pipeline/retrieval/` in the isolated test worker. Run from the ingest scratch directory. The app and binary passage code came from `785de1df0`. The previous [isolated comparison](2026-12-18-index-concurrency.md) used text at `b2159861b`.

```sh
worker="$BENCH_NAME-worker"
docker cp index-concurrency.py "$worker":/tmp/index-concurrency.py
docker cp index-replay.py "$worker":/tmp/index-replay.py
docker exec "$worker" python /tmp/index-replay.py prepare >prepare.json
docker exec -e DATABASE_URL='postgres://capy:capy@127.0.0.1:16432/benchseed?sslmode=disable' \
  "$worker" python /tmp/index-concurrency.py seed >seed.json
```

3. Start the 134-second browser ramp and use its start time in Unix seconds to run `bash index-arm.sh 2 "$ramp"` on ingest during the first 100 seconds of that ramp. Repeat with 4, 1 and 0, each with its own run timestamp. Use a 150-second hold in place of 94 seconds for the single-writer run. The [driver](../scripts/index-concurrency.py) checks the sentinel, creates a new random clone for each arm and drops only its own clone afterwards.
4. For each run filter gateway logs including stderr through [index-traffic.py](../scripts/index-traffic.py). Save its output under `arm-N/traffic.jsonl`, the generator summary under `arm-N/run.json` and the app host sampler output under `arm-N/app.jsonl` alongside `results.jsonl` and `samples.jsonl` from ingest. Run `python3 index-mixed-report.py arm-N` locally. Keep raw files private.
5. Tear down the disposable workers, tunnel, scratch files and test cluster including the template. [Aggregate measurements](2026-12-18-index-mixed.json) include the seed, query windows and host counters.
