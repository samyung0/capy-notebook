# Long-book indexing and document bursts with pipelined inserts

## What changed in the test

The [original ingest](2026-12-18-index.md) and [shared PostgreSQL](2026-12-18-index-shared.md) results substantially overstated the worker’s network sensitivity. The test runner overrode the image's Python path with `/app`. That selected an older copy of the pipeline in the virtual environment, with a separate await per chunk and per vector. For 1,540 chunks this meant 3,080 serial INSERTs. At 3.8 ms per round trip the serial waits alone could add about 12 seconds. One serial warm-up during fixture setup took 32.63 s, including 15.89 s in the two INSERT statements on the server. Its HNSW index was also new, so a comparison with later, repeated books cannot isolate the driver change.

The image at `9bac9c81a` normally uses `/app/pipeline`. SHA-256 checks of the imported chunker, indexer and store matched the checkout. Its [replacement transaction](../../../pipeline/pipeline/retrieval/store.py) uses **two pipelined psycopg batches**. PostgreSQL still executes one statement per row. The [runner](../scripts/index-stack.sh) now keeps the image's module path and checks all three imports at startup. The shared test worker already existed, so each corrected command there explicitly restored the image's path.

## Replay over the same database link

One 610-page biology textbook was parsed once. [The probe](../scripts/index-replay.py) fed the same cached blocks to the current chunker before each group, used a new workspace for each index, published the result, checked all 1,540 chunk–vector pairs and required a successful hybrid query. It used a loopback SSH forward from ingest to the disposable application PostgreSQL 16 database with pgvector and HNSW. No concurrent bulk ingest or separate search replay ran during these samples. Model outputs were local deterministic stubs. Index time includes generating and formatting the synthetic vectors, lexical processing, both batches and the descriptor. Publication and search follow it.

| Same textbook, UTC | Median RTT | Index | Replacement transaction | Chunk INSERTs in PG | Vector INSERTs in PG | First query |
|---|---:|---:|---:|---:|---:|---:|
| Idle 05:34:46 | 3.83 ms | 6.16 s | 3.06 s | 0.50 s | 2.03 s | 67 ms |
| Idle 05:34:53 | 3.53 ms | 6.17 s | 3.22 s | 0.60 s | 2.07 s | 78 ms |
| 3,000 tabs A 05:37:36 | 3.76 ms | 7.23 s | 4.21 s | 0.62 s | 2.90 s | 98 ms |
| 3,000 tabs B 05:42:42 | 3.85 ms | 7.31 s | 4.24 s | 0.81 s | 2.72 s | 81 ms |

The [browsing comparison](../../gateway/reports/2026-12-18-query-comparison.md) used the original gateway in A and scoped SQL in B. On these four runs the average index took 6.17 s idle and 7.27 s during browsing, about 18% longer. PostgreSQL's INSERT execution time accounted for 0.92 s of the observed 1.10 s difference. The median of 20 sequential `SELECT 1` requests stayed under 4 ms each time. These are individual observations on a growing HNSW index with repeated vectors, insufficient for a capacity guarantee or for distinguishing the A and B app versions.

The probe measures server execution as deltas in `pg_stat_statements` for the two INSERTs. Each reported exactly 1,540 calls and 1,540 rows. The client’s replacement transaction includes both batches and the claim check. The difference between client and server times includes encoding, communication, SQL bind and other work. It cannot be attributed entirely to network latency.

## Bursts through publication and hybrid search

Eight parsing clients submitted to seven parser children on the eight-core ingest host, with four postprocessors. Each seven-file group held three 19-page papers, two 40-page decks, one 84-slide Japanese PPTX converted by LibreOffice and one 610-page biology book. Changes to file comments forced new parse requests. The benchmark skips object storage, leasing, provider inference and the two model OCR pages in each book. It checks every file's vector count and first nonempty query.

The seven-file baseline produced 831 pages and 1,809 verified vectors on each database. It took 88.01 s isolated (05:35:00–05:36:28) and 77.52 s shared (05:44:16–05:45:33). The first book in the isolated database took 14.00 s to index. That book's vectors already existed in the shared database after six probes, and indexing took 5.99 s. The seven-file runs differ in index state.

Each 28-file burst produced 3,324 pages and 7,236 verified vectors. The isolated database shared CPU and RAM with the parser. The shared database ran on the app host during a 1,500-session workload. Both bursts ran alongside 20 scheduled hybrid queries per second, using 176 queries from the two smoke and seven baseline documents. The shared query selection excludes the earlier probe workspaces. Repeated passages and vectors make these measurements optimistic for a growing library.

| 28 files | Isolated PG 05:37:45–05:39:24 | Shared PG 05:47:16–05:49:13 |
|---|---:|---:|
| Wall / pages per minute | 98.75 s / 2,020 | 116.73 s / 1,709 |
| Parser p95 | 79.30 s | 78.79 s |
| Chunking p95 | 353 ms | 392 ms |
| Index p50 / p95 / max | 0.22 / 5.50 / 5.68 s | 0.35 / 8.12 / 23.82 s |
| Publish p95 | 6 ms | 21 ms |
| First query p95 | 32 ms | 242 ms |
| Batch submission to first query p95 | 91.45 s | 91.60 s |
| Ingest host CPU | 65.9% | 51.5% |
| Parser / worker peak MiB including cache | 4,042 / 589 | 4,313 / 697 |
| Minimum available MiB | 7,535 | 7,928 |

The isolated database peaked at 482 MiB, averaging 0.58 cores. The shared run’s host counters exclude the remote database. The sampler saw no swap traffic or test OOM kills during either burst. A short additional read-only vector format check ran on the isolated database during its burst.

In the shared burst the textbook took 8.12, 8.09, 7.59 and 23.82 s to index. The last was the eleventh copy in the shared database including the probes. A growing graph with many duplicate vectors and changing app load complicate attribution. The one long insert delayed batch completion while the p95 from batch submission remained close across hosts.

The shared search replay completed 2,800/2,800 queries, at p50 64 ms, p95 290 ms, p99 519 ms and max 992 ms. Consecutive 20-second p95s were 96, 81, 74, 72, 328, 521 and 210 ms. The slowest windows coincided with the books being indexed. The isolated replay completed all 2,800 at p95 39 ms, with p95 39 ms on the 700-query control.

After the app drained, 700/700 shared queries completed at p50 68 ms, p95 96 ms, p99 108 ms and max 118 ms. The same query pool thus saw about three times the p95 in the mixed window. That window included both application traffic and index writes.

## Vector transfer experiment

The benchmark replaced text formatting with a binary psycopg dumper for the vector INSERTs only. It used the same SQL, transaction, HNSW index and synthetic embedding generator. Each comparison ran text, binary, text, binary in order. Results below are two-run means for replays with the same seed. These counts cover the vector parameter payload before protocol framing.

| Per 1,540-vector book | Text | Binary |
|---|---:|---:|
| Shared PG vector bytes | 42,167,315 | 7,890,960 |
| Shared PG synthetic generation and formatting | 1.05 s | 0.31 s |
| Shared PG vector batch wall | 3.27 s | 2.71 s |
| Of which PostgreSQL vector INSERT execution | 2.83 s | 2.65 s |
| Shared PG full index | 6.98 s | 5.81 s |
| Isolated PG full index | 5.51 s | 4.48 s |

The remote comparison saved **81% of vector bytes and 17% of repeated indexing time**. Much of the observed saving came from Python formatting. Before the four shared comparisons the worker generated new synthetic vectors for the same book. That first text insertion took 11.04 s, including 6.97 s in PostgreSQL vector INSERTs. Repeated copies can substantially understate this cost. Binary encoding would still pay for maintaining the graph.

All stored vectors in the five shared runs had the same ordered database hash. The four isolated runs also matched each other. The benchmark values come from a small set of exactly representable binary fractions. On 32 additional synthetic vectors with higher precision, 138 of 81,920 components differed after storage and every vector contained at least one difference. The text path rounds to six significant digits before conversion to half precision. Direct binary conversion skips that rounding. Keep this as a benchmark experiment until representative provider outputs and search rankings have been compared. No application storage or encoding behavior changed.

## Reproduction

1. Use the [isolated setup and corpus](2026-12-18-index.md#scope-and-reproduction) and the [shared database procedure](2026-12-18-index-shared.md#reproduction). The shared benchmark also needs `pg_stat_statements` enabled. Keep any real data and credentials out of both environments. The test writes documents into fresh workspaces on a disposable database. It leaves teardown to the stack owner.
2. In the shared test worker run `docker exec -i "$worker" python - prepare <index-replay.py` to populate its temporary cache. Run one warm-up then `docker exec -i "$worker" python - idle 2 <index-replay.py`. Repeat with `app-A 1` and `app-B 1`, each 145 s into its app run. The rehearsal here reused an initial serial-path parse and warm-up before checking the deployed worker imports. The timed comparison always re-chunked and indexed on the normal pipeline path.
3. Save `since=$(date +%s)` before the two-file smoke and seven-file batch. For both shared query windows append `"$since"` after `"$cutoff"` to limit the query pool to those nine workspaces. Collect stack counters throughout and run `index-report.py` as in the isolated test.
4. For the binary check run `docker exec -i "$worker" python - verify <index-replay.py`. Use `compare 4` to alternate text, binary, text, binary. On the shared database first use `docker exec -i -e BENCH_VECTOR_SEED=fresh "$worker" python - fresh 1 <index-replay.py`, then repeat the same seed for `compare 4`. A seed changes the stub vectors for the same passages. Each run checks the stored count and hybrid query, and each comparison requires the same ordered hash of PostgreSQL’s binary vector representation.
5. Tear down the disposable workers, parser, databases and temporary forward. [Detailed results](2026-12-18-batched-index.json) contain timings, resource samples summarized by phase, server execution counts and verification hashes.
