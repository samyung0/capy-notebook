# Scoped SQL under browsing and shared study load

**The new queries met the aggregate browsing budgets at 3,000 simulated tabs.**
Keep the existing four-connection gateway pool for now. Learning Overview
still exceeded one second at p95. This is a short test of a specific arrival
pattern, with separate evidence below for simultaneous editing.

## Same browsing workload before and after

| Timed metric | Original | Scoped queries |
|---|---:|---:|
| Completions | 79,833 | 80,808 |
| Calls/s | 849 | 860 |
| HTTP p50 | 47 ms | 20 ms |
| HTTP p95 | 1,125 ms | 161 ms |
| HTTP p99 | 1,944 ms | 395 ms |
| Learning Overview p95 | 4,639 ms | 1,139 ms |
| File metadata p95 | 3,200 ms | 501 ms |
| Gateway pool waits | 235,939 | 169,944 |
| Mean wait when blocked | 89.7 ms | 11.4 ms |
| Host CPU busy | 77.1% | 69.4% |
| PostgreSQL mean cores | 1.29 | 0.97 |
| Gateway mean cores | 0.86 | 0.86 |
| Minimum available | 5,123 MiB | 5,297 MiB |
| Deadlocks / lock samples | 0 / 0 | 0 / 0 |

The material change was how much work PostgreSQL did per request.
The [Learning scope](../../../server/internal/store/learning_overview.go)
first narrows workspace IDs by ownership, membership and practice.
The [member file list](../../../server/internal/store/listing.go)
separates visible workspace files from standalone uploads. It pages
eligible rows together before computing the displayed rights. The first
query retains the access check for former members. The second retains
the displayed workspace name for sorting and cursor comparisons.

| SQL including ramp | Original calls | New calls | Original mean | New mean |
|---|---:|---:|---:|---:|
| Learning scope | 1,833 | 1,859 | 34.37 ms | 0.22 ms |
| Dashboard member files | 3,000 | 3,000 | 15.82 ms | 0.56 ms |

Times include planning and execution. The dashboard list differs from
the individual metadata route above. Total recorded SQL time including
the ramp went from 251 s to 141 s. A call can involve multiple statements
and more than one wait. Trace the remaining Learning Overview calls
before raising the connection count.

### Streams

Across the timed windows the gateway recorded 60 stream errors before
(50 HTTP 503 and 10 HTTP 500) and 40 after (30 HTTP 503 and 10 HTTP 500).
Including ramp and drain, all 74 before and all 46 after had a canceled
request context by the time the gateway logged the response. The load
generator intentionally cancels the old stream on navigation. Neither
client run counted a failed or refused stream. This supports cancellation
as an explanation. It cannot establish which side canceled first in each
case, or prove anything about the earlier run's rotated logs. Keep tracking
uncanceled failures separately. All other public app API responses in
the two timed windows were successful. Internal background indexing
returned some 409s in the original run.

### Controls and limitations

- Same idle production host, same disposable DB and Redis, same generator
  on UAT, same private HTTP/2 relay across SSH and same application
  configuration as the [previous measurement](2026-12-18-database-load.md).
  Builds used `9bac9c81a` and that revision with the two query changes.
  The gateway restarted between runs. The original ran first, the database
  stayed warm and the same accounts accumulated activity. This was one
  pair of runs. The earlier original run reached 1.79 s p95.
- 3,000 accounts with two workspaces apiece, 46,000 materials including
  1,000 long notes and 6,000 canvases, and 6,438 uploaded files. Each
  generator used the same per-account seed. Wall time and responses affect
  later actions. Both runs used `run -library -users 3000 -ramp 134s
  -duration 94s` with active user rate limits. Aggregate budgets were
  500 ms p95 and one second p99. Each summary counts requests completing
  in the window. Pool means cover complete ten-second log intervals
  (nine before, eight after).
- The first run started at 05:35:10 UTC, the second at 05:40:15 UTC.
  Each included a textbook index replay about 145 seconds after start.
  The [ingest comparison](../../parsers/reports/2026-12-18-batched-index.md)
  uses the corrected pipeline module path and controlled model outputs.
  Application CPU includes background work. This excludes external
  authentication, Cloudflare and real object storage.

## Shared rooms with concurrent indexing and search

At 05:46 UTC, the modified build served 1,500 tabs in 50 groups of 30,
each group using one shared note, canvas, quiz and flashcard set.
The group used one owner and 29 editors in a personal workspace.
This exercises collaborative study. Student assignment roles have
different access rules. The 65-second ramp preceded a 210-second timed
window, followed by staggered disconnects. The ingest machine started
28 documents and 20 searches per second at 05:47:16 UTC.

| Measure | Result |
|---|---:|
| Timed requests and throughput | 48,917 at 233/s |
| HTTP p95 / p99 | 43 / 98 ms |
| Active rooms / connections at peak | 200 / 1,150 |
| Initial sync / note ACK / ink ACK p95 | 55 / 70 / 70 ms |
| Second client seeing a note edit, p95 | 63 ms |
| Collaboration peak RSS | 106 MiB |
| Host busy / minimum available | 62% / 5,205 MiB |
| Mean blocked gateway acquisition | 1.87 ms |

Every one of the 200 rooms had overlapping primary peers. Maximum
simultaneous participation in a single room was 18 for notes, 9 for
canvas and 10 each for quizzes and flashcards. Counts exclude observation
sockets. Including ramp and drain, all 12,552 acknowledged note updates
were accounted for in 2,092 unique paragraphs. Replaying Yjs storage
recovered all 5,250 strokes from 875 canvas visits and 400 distinct
image references on 50 boards. The eight image placements per board
used separate uploads of one small PNG fixture. This measures saved state
and editing traffic. It does not exercise a browser downloading or
rendering large photographs.

No client HTTP errors, missing acknowledgments, peer failures, refused
streams or storage failures were recorded. All four timed stream 5xx
log events were flagged canceled. The worst note ACK took 724 ms and
the worst initial sync 807 ms.

### Interference during book indexing

All 2,800 hybrid queries returned hits. During the last textbook inserts,
search p95 climbed to 521 ms in a 20-second interval. The gateway saw
a smaller slowdown. The table uses medians and maxima of per-second app
p95 values, distinct from percentiles calculated over the full window.

| UTC window | PostgreSQL cores | Gateway cores | Median / max one-second app p95 |
|---|---:|---:|---:|
| 05:48:16–36 | 0.99 | 0.40 | 26 / 42 ms |
| 05:48:36–56 | 1.97 | 0.38 | 46 / 169 ms |
| 05:48:56–05:49:16 | 2.79 | 0.37 | 78 / 288 ms |
| 05:49:36–56, after search stopped | 0.46 | 0.43 | 24 / 28 ms |

No sample showed a PostgreSQL lock wait. CPU use rose during the burst
and the overlapping searches became more expensive. Repeated vectors
and a growing index complicate attribution. Compare two versus four
concurrent large publications on a fresh index with distinct documents,
keeping the search set and rate fixed. Measure search tails and total
publication time before introducing any scheduling change.

[Run instructions](../../README.md#browsing-ink-and-postgresql) · [Step measurements](2026-12-18-query-comparison.json) · [Ingest and vector transfer](../../parsers/reports/2026-12-18-batched-index.md)
