# Files, study history and To do under concurrent search

**Keep the query changes. The 3,000-tab arrival test passed once in two attempts on the updated gateway.** [The earlier local test](2026-12-19-query-plans.md) showed less database work. This comparison measured the effect on clients. Both updated runs spent less time on the three query families and had shorter pool waits. The largest remaining delays occurred during arrivals.

## Two paired comparisons

Columns are in execution order. The first pair ran the previous gateway followed by the updated one. The second pair reversed that order. Each client window lasted 94 seconds. Server timings use completed non-stream API requests. All latency and wait values are in milliseconds.

| Measure | Previous 1 | Updated 1 | Updated 2 | Previous 2 |
|---|---:|---:|---:|---:|
| Client requests | 73,444 | 74,301 | 73,980 | 73,852 |
| Requests/s | 781 | 790 | 787 | 786 |
| Client p50 | 129 | 89 | 101 | 131 |
| Client p95 | 983 | 485 | 609 | 879 |
| Client p99 | 1,815 | 852 | 1,131 | 1,630 |
| API p95, first 40 s | 1,241 | 637 | 739 | 1,191 |
| API p95, seconds 50–90 | 138 | 82 | 84 | 176 |
| Mean wait when pool was busy, first 40 s | 155.3 | 61.7 | 89.2 | 135.7 |
| Mean wait when pool was busy, seconds 50–90 | 13.6 | 7.5 | 6.1 | 15.4 |
| Learning Overview client p95 | 3,582 | 1,623 | 2,448 | 3,257 |
| Search p95 | 244.9 | 218.2 | 218.2 | 250.2 |
| Host CPU busy, first 90 s (%) | 96.7 | 96.6 | 96.3 | 97.7 |
| Gateway peak memory (MiB) | 480 | 447 | 452 | 477 |
| SSH forwarding on app host (cores) | 0.89 | 0.89 | 0.91 | 0.89 |

The generator requires client p95 below 500 ms, p99 below 1,000 ms and errors below 1%. The two updated runs had similar steady browsing times. Arrival latency varied enough to change the verdict. The clients finished actions at similar rates because every tab waits between actions. This is a test at one concurrency level.

Client p95 fell 51% in the first pair and 31% in the second. The generator reported zero request errors and zero failed or refused stream opens in every run. Every timed API 500 or 503 in the gateway log had a canceled context. The logs do not establish which side canceled first. No database deadlocks, container OOM kills or listener overflows were observed.

The search windows began within 0.11 seconds of the browser windows. All four search input, scheduled result and final top-ten digests matched. Two of 7,200 timed searches exceeded 500 ms, one in each build.

## Database work

Statement counters include the ramp and hold. Totals sum elapsed planning and execution across concurrent sessions and can include waiting. They cannot be interpreted as host CPU seconds. Plans count PostgreSQL planning events. A single call can trigger more than one event.

| Measure | Previous 1 | Updated 1 | Updated 2 | Previous 2 |
|---|---:|---:|---:|---:|
| Files calls | 7,152 | 7,244 | 7,232 | 7,176 |
| Files plans | 3,277 | 3,305 | 3,307 | 3,012 |
| Files ms/call | 9.819 | 6.417 | 6.280 | 9.006 |
| History calls | 8,334 | 8,383 | 8,378 | 8,359 |
| History plans | 8,478 | 6,038 | 6,001 | 8,491 |
| History ms/call | 4.338 | 3.297 | 3.307 | 4.215 |
| To do calls | 17,421 | 17,551 | 17,539 | 17,506 |
| To do plans | 17,734 | 2,061 | 2,002 | 17,783 |
| To do ms/call | 1.716 | 0.188 | 0.189 | 1.735 |
| Three families combined (s) | 136.3 | 77.4 | 76.4 | 130.2 |
| All app SQL (s) | 395.4 | 332.8 | 334.1 | 382.2 |

The three families together used 43% less SQL time in the first pair and 41% less in the second. Total application SQL time fell 16% and 13%. This includes more than the local benchmark's warmed calls.

- To do averaged about 89% less time per call. All tested class lookups took the single-ID path on the updated gateway. Empty assignment lists make planning particularly important here.
- Study history used the single-ID path on 38% of calls in both updated runs. The other 62% kept the batch query. Its overall time per call fell 22–24%.
- Files still needed roughly as many plans, but planning time fell from 62 to 41 seconds in the first pair and from 57 to 40 seconds in the second. The narrower projection reduced both planning and execution costs in this workload.

## What to test next

The updated gateway's Learning Overview endpoint still took 1.62 and 2.45 seconds at client p95. In both runs about 95% of timed Overview store calls acquired a connection 13 times. Acquiring connections accounted for 96.1% and 97.4% of combined store time in the slowest 5% of these calls. Test grouping short independent reads into fewer round trips, releasing the connection before scoring. Check the effect on other routes and retain the current access checks and batch limits.

## Controls and limitations

- The production machine ran only the disposable four-core test stack, with mock identity and storage, eight main gateway database connections, normal per-user limits and a fresh Redis database per run. The two Linux builds use the same Overview instrumentation. The control restores the four changed store files from `de5d31e7f`. The updated version uses `27996d799`.
- UAT ran 3,000 simulated tabs over four independent reverse SSH connections. The 134-second ramp, home and direct arrivals, phone mix, seeded action choices and think times follow the [workspace journeys](2026-12-18-journeys.md). Each run used its own database clone with 6,000 workspaces, 1,000 shared classes, 39,000 materials and 4,500 mock files. These accounts have no assignments to grade. The separate local experiment covered populated classes.
- Ingest used a dedicated clone with 1,540 chunks and no workspace vector graph. It ran 200 warm-up searches, then 1,800 searches at 20/s for 90 seconds and checked all 140 distinct inputs again after the hold. There were no concurrent index writes, provider calls, embedding inference, live editing rooms or browser rendering.
- The same hosts ran all four trials. OS and database caches can persist between trials. API windows count server completions, including cancellations. Client timings include stream setup. Client and server completion times can put calls in different windows. Stream failure counters cover the entire session.
- SSH used about 0.9 of the four cores on the app host. That limits how far these results generalize to traffic through the live proxy. The reverse-order repeat tests sensitivity to run order. It cannot establish a maximum number of users.

[Reproduction steps](../../README.md#comparing-workspace-journeys) · [Aggregate results](2026-12-20-query-replay.json)
