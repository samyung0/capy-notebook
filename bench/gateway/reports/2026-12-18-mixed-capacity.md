# Gateway and live rooms on the production host, 18 December 2026

**1,000 signed-in tabs worked with small materials and short typing bursts.**
The 90-second window reached 748 simultaneous rooms and 847 WebSockets,
with 20 ms HTTP p95, 76 ms initial sync p95 and 50 ms p95 for an edit to
appear on a second client. One quiz check was rate-limited. All 5,034
acknowledged edits were accounted for across 839 saved paragraphs.

This is a measured operating point for this mix. The single SSH process on
the app host approached a full CPU core. Stop the ladder here until the load
link has more headroom. There is no evidence here for raising the room
memory allowance or relaxing rate limits.

## What ran

- Idle production machine, four vCPUs, 7,746 MiB RAM and 12 GiB swap.
  Disposable Compose project, database, Redis, bucket stub, signing keys
  and identity service. The gateway was built with the loadtest tag at
  `9bac9c81a`. The Rust executable and picture fonts came from the UAT image
  at the same revision, mounted in a test image on the production host.
  All containers shared all cores. Collaboration had the production 2 GiB
  RAM cap, 6 GiB admission share, 1,432 MiB reserve and 6,758 MiB combined
  RAM and swap cap. The full deployment includes other services.
- The separate eight-core ingest host ran the Go sessions and Node/Yjs
  companion. Its WireGuard configuration only routed to UAT. A temporary
  SSH connection carried HTTP, streams and WebSockets directly between the
  hosts. No public ingress or Cloudflare. The application limiter remained
  enabled. The single source address had the standard 500-socket ceiling
  for calibration, then 4,096 for the four-connection-pool runs. Real
  classrooms sharing an address still have the deployed limit.
- Two workspaces per account, each seeded with three small notes (eight
  paragraphs plus heading), one quiz, one set and an empty canvas, in
  addition to starter content. Seeded random choices per account, timed
  pauses, dashboard and workspace fan-out, SSE reconnects, quiz answers,
  ratings, study history, notifications, creating and renaming notes.
  43% of action choices opened a note or canvas (one in four of those a
  canvas), 13% a quiz and 13% a flashcard set. Durations change the mix
  of simultaneous users. Live visits last 20–65 seconds, clipped at drain.
- Three quarters of note visits write. A third of writers also obtain a
  read token for a second connection under the same account. Both peers
  perform the native initial sync. Writers add a uniquely marked paragraph
  and type at 200 ms intervals, stopping at six updates in the light case.
  Sustained writers keep typing throughout the visit. After the run, compare
  each acknowledged prefix and dot count with the projected PostgreSQL
  material content, requiring exactly one copy on the right material.
  Quiz, flashcard and canvas peers read live state. Quiz checks and ratings
  use the gateway. No Office, pen strokes, heavy boards, awareness cursors,
  offline conflicts, AI calls, file parsing or indexing workers.
- HTTP and resource numbers cover the measured window after ramp.
  Peer numbers include ramp and drain. Join starts at WebSocket creation
  after token issuance. ACK and visibility are timed from sending an edit,
  with visibility measured in the observer's Yjs text. Sampling is at 1 Hz.
  The gateway's `open_at_end` is sampled during cancellation. Use the room
  and connection peaks for concurrency. The combined checks require
  HTTP p95 below 500 ms, p99 below 1 s and errors below 0.1%, join p95
  below 2 s, visibility p95 below 250 ms and matching saves.

## Measurements

| Tabs and typing | Ramp + measured (s) | HTTP/s | p95 / p99 (ms) | 429s | Peak rooms / sockets | Host CPU | Collab RSS peak (MiB) |
|---|---:|---:|---:|---:|---:|---:|---:|
| 500 burst | 30 + 64 | 114.4 | 16 / 25 | 0 | 392 / 454 | 26.9% | 59.0 |
| 1,000 burst | 50 + 90 | 174.5 | 20 / 29 | 1 | 748 / 847 | 45.4% | 96.9 |
| 1,000 sustained (flagged) | 55 + 90 | 171.4 | 20 / 32 | 1 | 759 / 845 | 56.6% | 98.9 |
| 1,000 sustained repeat | 45 + 75 | 186.5 | 20 / 30 | 1 | 760 / 851 | 57.0% | 100.6 |

| Tabs and typing | Joins | Join / ACK / peer p95 (ms) | Edits acknowledged | Edits watched | Saved once / expected |
|---|---:|---:|---:|---:|---:|
| 500 burst | 872 | 66 / 71 / 47 | 1,734 | 654 | 289 / 289 |
| 1,000 burst | 2,395 | 76 / 51 / 50 | 5,034 | 1,680 | 839 / 839 |
| 1,000 sustained (flagged) | 2,431 | 73 / 43 / 43 | 154,376 | 51,882 | 849 / 849 |
| 1,000 sustained repeat | 2,077 | 72 / 43 / 43 | 126,966 | 43,352 | 735 / 735 |

Mean cores per process or service. Host CPU includes the tunnel.

| Tabs and typing | Gateway | Postgres | Redis | Collab | SSH | Min available RAM (MiB) |
|---|---:|---:|---:|---:|---:|---:|
| 500 burst | 0.243 | 0.275 | 0.027 | 0.055 | unmeasured | 6420 |
| 1,000 burst | 0.345 | 0.457 | 0.031 | 0.102 | unmeasured | 6200 |
| 1,000 sustained (flagged) | 0.334 | 0.438 | 0.03 | 0.336 | 0.959 | 6166 |
| 1,000 sustained repeat | 0.345 | 0.458 | 0.031 | 0.34 | 0.957 | 6179 |

The sustained repeat recorded 13,989 completed HTTP calls, one 429 and no
other client-visible errors. The 735 marked paragraphs matched exactly.
After the HTTP window closed, the 1 Hz samples showed zero sockets at
roughly three seconds, zero rooms at five seconds and collaboration RSS
back at 49.5 MiB at six seconds. The peak RSS during drain was 102 MiB.
No measured step swapped pages in or out, triggered an OOM kill, or
reported a collaboration memory refusal or store failure.

The gateway logs also recorded a stream 503 during the repeat's ramp and
two quiz-check 500s six to eight seconds **after** the reporting window
ended. Those checks started just before cancellation. Their cause is
unconfirmed. The cleanly drained room state and passing client checks
do not rule out request-cancellation issues. Correlate server traces and
request cancellation in a follow-up. Avoid inferring that every request
succeeded from the aggregate latency.

## Calibration and exceptions

- The old generator read `type` from rows carrying `kind` and sent requests
  to retired dashboard and study routes. The initial calibration missed most
  visits. After correction a 50-user pilot produced 44 joins, 60 edits and
  36 observed edits. All ten saved markers matched. Host sampling started
  partway through that pilot.
- The old gateway benchmark uses a pool of eight. The first 200 and 500
  user steps retained it. Their HTTP p95/p99 were 81/229 and 70/703 ms.
  Clipped peer visits returned one second early and users immediately
  started new pages together. The last two one-second bins of the 500-user
  step contained 552 requests and the highest latency.
  All 372 marked saves matched. Later runs let clipped rooms finish just
  after the HTTP window and used production's four connections. Both
  variables changed, so this comparison cannot isolate pool size.
- The first sustained step recorded three failed visit starts in the Go
  driver, zero peer errors and 849 of 849 matching saves. Four gateway
  500 log entries coincided with cancellation in the last second. They
  were absent from the completed HTTP responses. The generator could
  still request tickets after cancellation. The repeat stopped new visits
  half a second early and counted live ticket failures while the context
  was valid. The table retains that failed run.
- A fast quiz taker repeatedly reached the shared AI allowance, even though
  these true/false answers needed no inference. One completed check took
  8.14 s and another was refused with 429 on the same account. The
  [answer-check limiter](../../../server/internal/ratelimit/middleware.go)
  can wait [up to ten seconds](../../../server/internal/ratelimit/wait.go).
  Setup and successive runs reused the accounts and their buckets. Check
  with fresh accounts and real pacing before changing quiz admission.
  Internal note indexing may also return 409 while a small change is
  [below its indexing threshold](../../../server/internal/store/note_index.go).
  The isolated stack queued work without consuming it.

## Next measurement

Restore a direct private route, then repeat with fresh quiz accounts,
larger notes, image-heavy canvases, actual pen edits, shared classrooms
and staggered disconnects. Measure ramp, steady state and drain separately.
Add an extended hold before making a memory or swap sizing decision.
The generator shared the ingest host with its usual services. The disposable
stack, synthetic data, tunnel, credentials and test image were removed.

[Run instructions](../../README.md#combined-gateway-and-collaboration) ·
[Step summaries](2026-12-18-mixed-capacity.json)
