# Database, browsing and ingest load, 18 December 2026

> Follow-up. The [controlled comparison](2026-12-18-query-comparison.md) tests the implemented SQL changes. The earlier indexing load below used a stale Python package in the test worker. See the [corrected ingest report](../../parsers/reports/2026-12-18-batched-index.md) for current pipeline timings.

**1,500 active tabs stayed within the latency budget during uploads and during shared-database indexing.** At 3,000 browsing tabs the gateway struggled with the arrival burst. The slowest route was Learning Overview. Prioritize reducing SQL work per account before allocating more memory or raising the connection limit.

## Application measurements

| Workload | Ramp + timed window | Timed HTTP calls | Calls/s | p95 / p99 (ms) | Host busy | DB cores | Mean pool wait (ms) |
|---|---:|---:|---:|---:|---:|---:|---:|
| 1,500 browsing | 75 + 80 s | 33,439 | 418 | 30 / 64 | 45% | 0.74 | 0.92 |
| 1,500 mixed with uploads | 70 + 90 s | 29,368 | 326 | 37 / 65 | 66% | 1.00 | 1.11 |
| 3,000 browsing | 134 + 94 s | 79,355 | 844 | 1,790 / 2,685 | 79% | 1.27 | 126.94 |
| 1,500 mixed with indexing and search | 65 + 180 s | 46,213 | 257 | 47 / 97 | 64% | 1.35 | 1.47 |

HTTP includes stream opens and excludes setup, side traffic and WebSocket messages. Each tab runs a sequence with random choices, pauses and a local cache. Slower requests delay later actions. These are short, closed-loop runs. They measure the selected mixes, with a different number of completed calls per second in each. Pool means cover only acquisitions that found no idle connection in complete ten-second log windows.

The clients recorded zero timed HTTP failures. At 3,000, retained gateway logs from 04:39:12–04:40:15 UTC showed 40 responses with status 503 and 12 with status 500 on `/api/stream`. The other 46,324 requests in that sample had no HTTP errors. Stream cancellation during navigation is a possible explanation for the discrepancy. Log rotation limited coverage. Trace cancellations and reconnects before treating streams as reliable at that load.

### Arrival burst

At 3,000, Learning Overview p95 reached 6.14 s and opening file metadata reached 4.38 s. The first four full pool windows averaged 285, 291, 230 and 77 ms waiting per blocked acquisition. The following five averaged 2.5–13 ms. Beginning 45 seconds into the timed window, the remaining 38,454 completions had a median **one-second p95** of 48 ms and a maximum one-second p95 of 398 ms. These interval percentiles show recovery. The whole run still missed both budgets of 500 ms p95 and 1 s p99.

PostgreSQL served 99.90% of block accesses from shared buffers in the 3,000-tab timed window. No sampled lock waits, temporary writes or deadlocks occurred in that window. Minimum available RAM across all four runs was 4,996 MiB. No swap writes were observed. With concurrent indexing the DB container peaked at 1,193 MiB including cache and 36 connections across all clients. That run wrote 5.46 MiB of temporary data. No step had a deadlock.

## Query experiments

Across ramp and hold at 3,000, the [Learning scope query](../../../server/internal/store/learning_overview.go) accounted for 66.5 s over 1,816 calls. The [member file list](../../../server/internal/store/listing.go) accounted for 51.5 s over 3,000 calls, 53% in planning. Together they consumed 43% of the 277.5 s of recorded planning plus execution time. This measures cumulative SQL time, including concurrent work. The file list is a different call from the slow file metadata endpoint.

After the app stopped, read-only EXPLAIN ANALYZE probes used the final database with 6,037 workspaces and 6,475 files. Each query and alternative used one warm-up and ten measured accounts per plan mode. Values are median milliseconds. The checks compared full ordered results for all eleven accounts, including accounts with no files. All 22 comparisons matched.

| Query | Custom planning | Custom execution | Generic execution |
|---|---:|---:|---:|
| Learning scope | 0.75 | 27.80 | 29.72 |
| First select this user's workspace IDs | 0.99 | 0.23 | 0.24 |
| Member files, first page | 7.76 | 18.78 | 17.89 |
| Select page before computing per-row details | 6.73 | 1.14 | 1.25 |

- Learning scanned every workspace. The probe replaced the ownership, membership and practice OR with an ID membership test over three user-filtered queries combined with UNION ALL. It retained the owner-state checks, role join, selected fields and ordering.
- The files probe used the dashboard query with a 40-row page and one lookahead. It separated scoped and standalone rows with UNION ALL, applied visibility and filters inside both branches, ordered by added time and ID, then materialized the limited page before calculating detailed fields. A representative original plan discarded 6,469 file rows to return six.
- Neither change was applied to the application. These are narrow fixtures. Check shared membership, revoked and suspended owners, practice-only visitors, trash, standalone files, equal sort keys and later pages. Re-run the same arrival pattern and a longer staggered one before testing a larger gateway pool.

## What ran

The [previous mixed test](2026-12-18-mixed-capacity.md) describes the four-core production machine, app revision `9bac9c81a` and isolated services. This run added PostgreSQL statement planning statistics and kept the gateway pool at four. The UAT machine ran the generator over a private multiplexed HTTP/2 link inside SSH. The app-side relay and SSH together averaged 0.44 cores at 3,000. The disposable stack allowed 4,096 sockets from a single address. Per-user limits remained active. The run excluded Cloudflare, real identity, object storage and external monitoring. All temporary stacks, test data and forwards were removed.

- Setup provisioned 3,000 synthetic accounts, 6,000 workspaces and 45,000 materials including 6,000 empty canvases. The initial library had 4,518 uploads, including the 18-file pilot. Browsing exercised dashboard, workspace changes, lists, metadata, opens, annotations, links, study records, Learning, notifications and streams without entering rooms.
- Before the mixed runs, 500 accounts received two additional 256-paragraph notes each, about 108 KB per note. Tabs could visit those or other notes. Mixed visits included study, quizzes, review ratings, notes and canvases. Each participating writer sent six note updates or six native 41-point strokes. The counts below include ramp and drain. A second connection observed a sample of note writes. Verification compared saved note markers and replayed the stored Yjs bases and updates to check brush IDs and exact point bytes.
- In the upload run 320 accounts added 1,920 files over 66 seconds alongside live tabs. This separate app-host generator made 6,720 calls including 640 Office thumbnail uploads, with no recorded errors. The bucket was a stub and these uploads requested no parsing.
- During the 3,000 ramp, nine documents were processed against the same database. They finished 14 seconds before the timed window. The later shared run had no parallel upload generator. Instead it overlapped the [28-document ingest and search test](../../parsers/reports/2026-12-18-index-shared.md) on the same database, with separate workspaces. That driver bypassed job leasing and used synthetic model outputs. The two paths do not establish end-to-end user upload latency.

| Mixed step | Peak rooms / sockets | Sync p95 | Note / ink ACK p95 | Peer p95 | Verified note updates / paragraphs | Verified strokes |
|---|---:|---:|---:|---:|---:|---:|
| Uploads | 1,031 / 1,151 | 83 ms | 71 / 50 ms | 55 ms | 6,606 / 1,101 | 2,598 |
| Shared DB | 1,002 / 1,110 | 71 ms | 71 / 71 ms | 54 ms | 9,996 / 1,666 | 3,990 |

## Next measurements

1. Measure the two scoped queries under the same ramp, with access tests and stream tracing.
2. Repeat identical long-document indexing over the same database link with and without app traffic. Record round trips, batch sizes and per-stage SQL cost. Use a larger distinct corpus before extrapolating search capacity.
3. Run a sustained shared-classroom test with image-heavy boards, more writers per room, staggered departures and real job pickup. Include model service times separately.

[Bench instructions](../../README.md#browsing-ink-and-postgresql) · [Measurements](2026-12-18-database-load.json) · [Isolated ingest comparison](../../parsers/reports/2026-12-18-index.md)
