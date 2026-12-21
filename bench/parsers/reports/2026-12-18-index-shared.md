# Index publication and hybrid search during application load

> **Superseded.** The first benchmark overrode the image’s Python module path. Its worker loaded an older packaged copy of the pipeline that issued each chunk and vector insert separately. The normal image uses two pipelined batches. Use the [corrected runs](2026-12-18-batched-index.md) for capacity estimates. The original results below describe the load that actually ran. The stack script now verifies its imports and reproduces the corrected path.

The [isolated ingest test](2026-12-18-index.md) was repeated across the ingest and application machines on 18 December 2026. The PostgreSQL target was the same disposable database as the application load, reached via a temporary loopback SSH forward. The parser and pipeline processes ran on the ingest machine. Provider outputs remained deterministic stubs. The app benchmark and this driver had separate workspaces and users. They competed for the same database resources, with little direct contention on the same rows.

## Test windows in UTC

- 04:37:01–04:37:06. Two files were parsed, indexed and queried to check the link.
- 04:37:06–04:38:58. Seven more files completed with all 831 pages and 1,809 vectors verified in 111.04 s, concurrent with the gateway test. The 610-page textbook took 71.39 s parsing and 38.45 s indexing, compared with 67.56 s and 15.27 s on the earlier isolated database. The database host, link and foreground workload all changed.
- 04:42:11–04:44:06. All 28 files were published and yielded search results in 114.4 s. The 3,324 pages produced 7,236 verified chunk–vector pairs. The query replay ran from 04:42:11 to 04:44:31, including 26 s after the final document finished.
- 04:45:31–04:46:06. A second pass replayed the same queries with the app load stopped.

## Publication and search

| Same 28 files | Isolated database on ingest | Shared app database over SSH |
|---|---:|---:|
| Pages/min, wall time through first query | 1,961 | 1,743 |
| Completion from batch submission p50 / p95 | 16.20 / 94.12 s | 16.84 / 106.35 s |
| Completion from getting a driver thread p50 / p95 | 5.57 / 87.57 s | 5.69 / 102.47 s |
| Parser p95 | 79.13 s | 77.16 s |
| Chunking p95 | 359 ms | 349 ms |
| Indexing p50 / p95 | 0.32 / 7.37 s | 0.75 / 24.10 s |
| Publish alias p95 | 4.7 ms | 19.5 ms |
| First hybrid query p95 | 38.5 ms | 107.2 ms |

Indexing took longer while parser and chunker timings were similar. The four 610-page book copies took 23.27–24.26 s each for indexing and overlapped with the application database workload. This experiment changed the host, database workload and connection path together. It cannot attribute the difference to one cause.

| Hybrid search over SSH, 20/s | Nonempty responses / calls | p50 | p95 | p99 | Max |
|---|---:|---:|---:|---:|---:|
| Shared primary under app load, 140 s | 2,800 / 2,800 | 61.5 ms | 96.4 ms | 124.2 ms | 260.6 ms |
| Shared primary after load, 35 s | 700 / 700 | 59.4 ms | 81.0 ms | 91.8 ms | 98.0 ms |

The ingest host averaged 50.9% CPU over the 114.4 s. The parser averaged 3.68 cores and peaked at 4,433 MiB including cache. The driver, postprocessors and search client together averaged 0.31 cores and peaked at 886 MiB. At least 7,872 MiB remained available on the host. No host swap traffic or test OOM kills were observed. The database and gateway ran on the other machine, so their resource use is excluded from these figures.

Both query windows used the same 176 workspace queries. The database was small and warm, with repeated passages and synthetic embedding values. This measures the cost of filtered hybrid retrieval, not model response time or ranking quality.

## Reproduction

Use the [same images, scratch layout and commands](2026-12-18-index.md#scope-and-reproduction) as the isolated test with these changes.

1. Prepare a **disposable** migrated gateway database on the app machine with a sentinel table `public.bench_paths_1218`. Forward it over the private test link to `127.0.0.1:16432` on the ingest host. The Python drivers check the expected test DSN and sentinel before running.
2. Under an unprivileged Docker user on the ingest host, use `bash index-stack.sh up-shared` and export `BENCH_SHARED_DB=1` for the sampler. The parser is published only on `127.0.0.1:18091`. The worker uses the host network and the caller's user ID with the spool group. This mode never runs the migration binary. Resource samples here describe the ingest machine only.
3. Run smoke and then seven files during the first app run. During the next app run, capture the cutoff after all nine files are published, start the 28 files and 20/s query replay together and wait for both. Run the 35 s control after the app load ends. The same timestamp cutoff keeps both search windows on the original nine workspaces. Use a fresh database so prior index data does not enter the control.
4. Use `bash index-stack.sh down-shared`, remove the forward and tear down the disposable gateway stack separately. The ingest test does not remove shared database rows.

[Detailed timings](2026-12-18-index-shared.json)
