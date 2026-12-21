# Gateway connection waits during the arrival burst

**Eight gateway connections performed best for browsing on this four-core host.** Under 20 hybrid searches/s even that setting missed the 500 ms client p95 target during the test. At eight, steady API p95 was 37 ms after the arrival burst. The production render now sets eight connections for the gateway’s main database only. Investigate the number of simultaneous dashboard and workspace reads per arrival before expanding the pool further.

[Aggregate results](2026-12-18-browsing-phases.json) use the run names `after`, `w0` and `w0-without` for the older controls, `four`, `eight`, `eight2` and `four2` for browsing, and `w0-without-<pool>` for the new mixed trials.

## Why the search-only control varied

Both earlier controls had 3,000 simulated tabs and 20 hybrid searches per second. Neither wrote new books. Reprocessing the gateway logs in two 40-second windows shows a short-lived queue. Times use server-side non-stream API completions relative to the start of the hold. The generator opens tabs over 134 seconds. Each new tab fetches the dashboard and opens a workspace before settling into a slower sequence of cached and uncached actions.

| Earlier run | API p95 first 40 s | API p95 seconds 50–90 | Early mean wait when pool busy | Early Overview time acquiring connections |
|---|---:|---:|---:|---:|
| [Browsing alone](2026-12-18-overview-batches.md) | 222 ms | 24 ms | 19.3 ms | 89.3% |
| [Browsing and search](../../parsers/reports/2026-12-18-index-mixed.md) | 685 ms | 64 ms | 58.6 ms | 96.4% |
| [Browsing and search without HNSW](../../parsers/reports/2026-12-18-index-hnsw.md) | 1,751 ms | 56 ms | 190.7 ms | 98.8% |

In the two search controls, Overview's p95 time on queries during the early period was 32 and 34 ms. Store p95 including acquisition was 1,544 and 3,279 ms. Host CPU was 91% busy in both early windows and 82% later. The later API rates were within one request per second of each other. The long tail tracked time waiting to borrow connections. These runs came from different test stacks and cache histories. They cannot attribute the initial difference to HNSW.

## Browsing alone

The first pair and the reverse-order repeat tell the same story. Increasing the gateway pool from four to eight cut the early wait while the first 90 seconds delivered 731–738 non-stream requests/s. The table follows run order.

| Pool | API p95 first 40 s | API p95 seconds 50–90 | API p95 / p99 first 90 s | Mean early pool wait when busy | Early host CPU |
|---|---:|---:|---:|---:|---:|
| 4 | 512 ms | 34 ms | 314 / 615 ms | 43.3 ms | 81.7% |
| 8 | 60 ms | 16 ms | 45 / 92 ms | 5.9 ms | 81.4% |
| 8 repeat | 80 ms | 20 ms | 57 / 115 ms | 6.4 ms | 82.8% |
| 4 repeat | 670 ms | 28 ms | 451 / 895 ms | 56.7 ms | 80.6% |

During the first 40 seconds, Overview spent 95–96% of store time acquiring connections with four and 47–57% with eight. Its p95 time on queries rose from 29 ms to 56–58 ms. PostgreSQL CPU use rose from 1.04 cores to 1.11–1.17. The shorter queue outweighed that cost, bringing Overview store p95 from 1,041–1,527 ms to 192–234 ms. In seconds 90–150 of the extended trials the server API p95 was 25 ms at four and 17 ms at eight.

All four client runs passed the latency and HTTP error budgets with no measured HTTP errors. Stream counters showed 9, 7, 1 and 3 failed opens in order and no refusals. The second four-connection run prepared an empty database for subsequent search tests during its ramp. Seeding took place after the measured hold.

## Browsing with 20 hybrid searches per second

All three pool settings ran against clones of one freshly seeded 610-page book. Each trial replayed the same 140 queries in the same order with 200 warm-ups and 1,800 scheduled searches over 90 seconds. We used the [HNSW comparison](../../parsers/reports/2026-12-18-index-hnsw.md#reproduction) with zero writers and the graph removed from every trial. The ingest host ran the search driver. Application and search databases shared the same PostgreSQL cluster. Host timing starts at the browser hold, within 1.1 seconds of the search measurement. The trial order was four, eight, six.

| Pool | API p95 first 40 s | API p95 seconds 50–90 | API p95 first 90 s | Early host CPU | Hybrid search p95 |
|---|---:|---:|---:|---:|---:|
| 4 | 2,273 ms | 64 ms | 1,872 ms | 91.2% | 106 ms |
| 8 | 1,395 ms | 37 ms | 998 ms | 95.8% | 133 ms |
| 6 | 1,640 ms | 41 ms | 1,253 ms | 94.2% | 127 ms |

Over the 94-second holds, client p95 was 1,665, 932 and 1,107 ms in run order. Each missed the 500 ms target. The gateway completed 718–735 non-stream API requests/s in the first 90 seconds. There were no measured HTTP errors. The three runs reported zero, four and two failed stream opens respectively. All 6,000 scheduled searches returned ten hits. The ranked chunk positions matched within the three cloned databases and their final verification sweeps. The seed was rebuilt for this comparison, so rankings across separately seeded experiments are outside this check.

The 8-connection trial used 95.8% of host CPU in the first 40 seconds. Allowing more statements to run concurrently shifted some cost onto search. Average waits on busy pool acquisitions fell from 257 to 137 ms, yet Overview still spent 96% of its early store time acquiring connections. There is little spare CPU at the peak. Each mixed setting had a single trial. Treat the gains as directional given the variation in the previous controls.

## Method

Use the [benchmark steps](../../README.md#gateway-connection-pool-and-disk-placement). New trials used `e908038c1` with the temporary Overview tracing overlay on the idle four-core production host. UAT generated browsing traffic through a private HTTP/2 relay over SSH. All PostgreSQL, Redis, fake bucket and application services were isolated. The caller retained per-user rate limits. No app changes or connection pool settings were deployed by the experiment.

The 3,000 accounts held 6,000 workspaces, 46,000 materials and 6,438 files. Provisioning ran once, adding two canvases per account in a separate pass, 500 accounts with two extra long notes each and 1,073 accounts starting at index four with six files each. The gateway restarted between trials. The database and Redis were reused, so caches and user activity evolved. User choices follow per-account seeds and later timing depends on earlier responses.

The first two browsing trials had 154-second holds for an additional late sample. Subsequent trials used 94 seconds. Each table compares the same portion of each run. We use the first 40 seconds to isolate early pressure and seconds 50–90 for settled activity based on the previous controls. The full first 90 seconds include the intervening ten seconds. CPU is the host busy fraction between one-second samples. Mean connection wait divides summed waits by the number of acquisitions finding an empty pool over complete ten-second log intervals. Opening a new connection can contribute. Overview acquisition share uses pgx traces within the store. Its query interval includes result processing, scheduling and network time.

The load generator's client numbers include network and stream opens. Its separate stream failure counter spans the ramp and hold. It also counts cases where the first line never arrived, including possible cancellations during navigation. A missing first line produces no timed HTTP failure. These aggregates cannot distinguish all causes. This workload excludes live editing, real authentication, public edge traffic, parsing and external providers.
