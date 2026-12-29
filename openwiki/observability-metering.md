# Observability & Metering

How a request is identified, what happens when it fails, what it cost, and who
is stopped from doing it too often.

Four services in three languages serve one user action. Without a shared
identifier, a chat turn that produces a wrong answer is four unrelated log
streams. Everything here hangs off one id.

Related: `backend-storage-quota.md` owns byte accounting;
`authorization-permissions-lifecycles.md` owns who may act at all. This document
owns the second budget for inference, document parsing, egress, and mail, plus the request identity
all three share.

---

## 1. The trace id

W3C `traceparent`, minted in the browser, forwarded on every hop:

```
browser  →  Go gateway  →  Python retrieval  →  provider
                        →  Node collaboration
         ingest worker (mints its own; no inbound request)
```

| Runtime | Reads / writes | Where |
| --- | --- | --- |
| Browser | mints per request | `src/lib/trace.ts`, attached in `src/api/auth.ts` |
| Go gateway | continues or mints | `server/internal/obs/trace.go` |
| Go → pipeline | injects | `obs.Inject` in `internal/pipeline/client.go` |
| Python | continues | `pipeline/pipeline/obs.py` middleware |
| Python → parser service | injects | `obs.outbound_headers()` in `parse/parser_client.py` |
| Ingest worker | mints per job | `ingest/worker.py` claim loop |
| Node collaboration | continues as the Sentry `trace_id` tag of internal HTTP requests | `withRequestTrace` in `collaboration/src/observability.ts` |

The gateway echoes it as `X-Request-Id`, so a user can quote the id from a
failed request.

**Unexpected errors answer the id, not the cause.** A gateway 5xx that is not
typed answers `{"title", "status", "detail": "Something went wrong",
"traceId"}`, never the error's own text; the cause stays in the logs and Sentry
under that id. A typed 5xx carries only codes from one short list in
`errors[]` (`typedServerCodes`: `provider_busy`, `ai_unavailable`,
`generate_empty`, `bank_unavailable`, `rate_limit_unavailable`,
`transcription_failed`, `voice_unavailable`, `canvas_picture_failed`,
`collaboration_busy`;
`src/lib/errors.ts` keeps the same list), so an error's text there, even one
word, still gets the generic answer. A typed 5xx keeps its own `detail`:
`canvas_picture_failed` (a publish whose lost canvas picture could not be
drawn again, Epo 2026-12-12) carries `store.CanvasPictureFailed`'s sentence,
built from fixed parts with no error text, for MCP agents
("`<tool>` failed: <detail>. Capy's logs hold the detail (trace <id>)"); the
app shows its toast with the generic server words and no id, and the Sentry
middleware captures it with its cause under the request's `trace_id` tag.
`collaboration_busy` (collab's memory share full, or a publish's picture
redraw finding no draw slot in 3 s) is no failure: "The server is busy;
nothing was changed. Try again in a minute." for people and agents, its cause
marked expected so nothing is reported (`reportHandlerError`). Every
4xx keeps its status and code. One rule covers every path
(`server/internal/httpapi/huma_register.go`, `server.go`):

- `publicError` at the end of `reportHandlerError`, for huma handlers;
- the `huma.NewErrorWithContext` override, for the errors huma builds itself
  (a body it could not read, `writeStatusErr`), which records their cause with
  `obs.RecordHTTPError` and lets a typed 5xx through;
- `writeUnexpected`, for raw handlers (the fallback of `fail`, the event and
  chat streams) and for a recovered panic (`recoverer`, which replaces chi's
  Recoverer; the Sentry middleware inside it captures the panic first, and a
  stream already under way is left as it is).

The status is kept: an untyped 503 stays 503. Internal service routes share
`fail`, so their unexpected failures answer the same body; the calling service
already holds the trace id it sent.

`office_editing_paused` (423) and `material_content_unreadable` (422) answer
fixed text whatever error caused them: the pause's own sentence, and for the
second only its code and a fixed `detail`, its decode error going to the log
(`material content unreadable`).

The browser keeps a failed request's id on `ApiError.traceId` (the body's
`traceId`, else `X-Request-Id`, else the id it sent, for an answer from a
proxy) and shows it, small and copyable, only where the error stays on
screen: boundary screens, a page or pane that failed with Retry, and form
errors (`FormAlert`), for an unexpected failure (`unexpectedErrorId` in
`src/lib/errors.ts`). Toasts and status banners show none (see
`frontend/error-handling.md`). A failed row in the workspace Indexing tab
shows the trace of its failed ingest attempt instead, stored with the failure
(`source_documents.refresh_trace_id`, `materials.index_trace_id`,
`files.failure_trace_id`, migration 0105).

**One id, not two.** Sentry's own distributed tracing is deliberately not
enabled to stitch services together. The W3C id is attached to Sentry events as
a `trace_id` **tag** instead, so a single string searches Sentry, greps the
logs, and joins `usage_events`. Two competing identifiers would mean every
investigation starts by translating between them.

A malformed inbound `traceparent` is treated as absent and a fresh id is minted.
Continuing a trace that does not exist upstream produces orphans that are harder
to debug than a new id.

### Detached work

Anything that must outlive its request — settling a charge, saving a partial
answer after a client disconnect, releasing a stream lease — uses
`obs.Detach(ctx, timeout)`. It keeps the trace and drops the cancellation.
Losing the trace here would mean the most interesting failures are exactly the
ones that cannot be traced to the request that caused them.

---

## 2. Structured logging

| Service | Setup |
| --- | --- |
| Go gateway | `obs.Init` — `log/slog`, and the stdlib `log` package is redirected into it so existing `log.Printf` call sites gain structure without being rewritten |
| Python | `obs.init_logging` — JSON formatter, uvicorn handlers removed so everything shares one shape |
| Rust collaboration | `collaboration-rs/crates/server/src/observe.rs` (the Office engine processes log to stderr through the same shape) |

Field names are shared across all three: `service`, `env`, `trace_id`,
`user_id`, `component`, `msg`. `LOG_FORMAT` is `json` outside development.

The gateway emits one access line per request from `obs.AccessLog`, including
`client_aborted` for disconnects. Streaming responses are logged when the stream
**closes**, so `duration_ms` is the life of the stream — the useful number for
finding streams that hang. Its `path` hashes bearer-token segments
(`obs.LogPath`: `/api/public/{kind}/{token}/…`, the workspace summary's
`/api/public/workspaces/{token}/summary` and `/api/workspace-invites/{token}/accept`
log `h_` plus 12 hex of the token's SHA-256), as does the rate limiter's 429
line. Go Sentry errors and performance transactions alike (`BeforeSend`,
`BeforeSendTransaction`, both `scrubEvent`) drop the query string and the
`Referer` and `Origin` headers (the calling page may be an invite or share
link) and hash the same segments in their URL, transaction name, span names
and descriptions, and error text (Sam 2026-10-19). The SPA does the same in
Sentry `beforeSend`/`beforeBreadcrumb`, a global event processor (replay
events' URL list, transactions), Replay's `beforeAddRecordingEvent` (which
@sentry/replay 10.70 calls for Custom recording events only: breadcrumbs and
navigation and fetch spans) and PostHog `sanitize_properties`
(`src/lib/urlTokens.ts`): a share link keeps its id without its signature, an
invite link becomes `/workspace-invites/:token`, and a KLIPY GIF search URL
loses its query string (the student's typed words and KLIPY customer id; Epo
2026-11-09). A replay's Meta events (the
page href at each full snapshot) and DOM frames never reach those hooks, so
the tokens leave the address bar before Sentry starts instead (Sam
2026-10-19, review C1): `src/lib/bootUrlTokens.ts`, imported right after Zod
jitless in `main.tsx`, moves the token of `/open/{token}`,
`/workspace-invites/{token}` and `?clone=<kind>:<token>` into this tab's
sessionStorage and replaces the address (`history.replaceState`, no reload)
with a `-` placeholder; the page reads the token from there, a refresh too,
and drops it once redeemed, accepted or refused (`urlTokenStash.ts`). A share
dialog's workspace preview link can still appear in a DOM frame (text is
masked, link targets are not). A drawing board's BlockSuite part
(`.capy-board > editor-host`: its canvas, cards and toolbars) is blocked, each
element inside named as well, so rrweb drops a moved card's change before
parsing its style (Epo 2026-12-08): recording each card moved by a pan or drag
took 300-500 ms a gesture at 4x CPU, and the drawing is a canvas, which a
replay never held. The board's menu, save status and card editors are recorded
as before. Cloudflare Workers Logs keep
the site Worker's request URLs (`/w/*`, `/share/*`, `/p/*`), accepted as a
trusted platform log (Sam 2026-10-19).

The gateway logs one `db pool waits` line (info, `component` `db_pool`,
`server/cmd/api/db_pool.go`) per 10 s window in which a request found no idle
Postgres connection in the pool: `waits` (those acquires), `wait_ms` (their
summed wait), `acquired` and `max` at the line. Opening a new connection
under `max` counts too, so a few after a start or a quiet spell are normal.
Lines every window with `acquired` at `max` mean requests queue for a
connection: slow statements holding the connections (the gateway's CPU then
sits idle), a busy gateway core delaying the goroutines that hold them, or
a pool too small for the load. A larger pool helps only the last (the
[2026-10-24 load test](../bench/gateway/reports/2026-10-24-gateway-capacity.md)).

The collaboration server logs one `collab_health` line per minute
(`collaboration-rs/crates/server/src/health.rs`, a background task; counting a message is an
atomic increment, nothing allocates):

| Field | Meaning |
| --- | --- |
| `lag_p99_ms`, `lag_max_ms` | Scheduling delay over the interval: how late a 20 ms timer task ran on the server's async runtime (reset each line) |
| `updates_per_s`, `awareness_per_s` | Inbound sync frames (document updates and sync steps) and awareness frames per second |
| `material_stores`, `source_stores` | Per kind of room: `count`, `failures`, `p95_ms`, `max_ms` of the saves in the interval |
| `connections`, `rooms` | Open connections and loaded rooms at the line |
| `log_bytes` | Bytes in the loaded rooms' update logs not yet folded |
| `office` | The Office engine processes per lane, `save` and `background`: `processes` running, `restarts`, `crashes`, `timeouts`, `calls` finished, `busy_ms` running, `queue`/`queue_max` calls waiting, `run_p95_ms`/`run_max_ms`, `wait_p95_ms`/`wait_max_ms`, `rss_mib`; and the XLSX room replicas the save processes keep ([office files](frontend/office-files.md)): `replicas`, `replica_mib` (estimated), `replica_hits`/`replica_misses`/`replica_evictions` in the interval |
| `board_work` | The board work pool (`work.rs`; Epo 2026-11-24, weighted by memory since 2026-12-11, todo-collab-memory.md decision 3 B: whole-board work takes a charge from a 500 MiB pool in arrival order, a canvas room's load twice its stored bytes, a board fold, the replay projection of a board base stored before its projection was (migration 0200; every other board projection takes none), the trial of a board update past a small edit or near the cap, the answer to a joiner holding part of a board's base, or an agent's read or edit of a board 25 times them; a question board's picture is drawn in a child charged its cap on the memory admission's `picture` path instead, `pictures.rs`): `held` permits, `held_kib` charged and `queue` (acquires waiting) at the line, and over the interval `calls` (permits given), `wait_max_ms` and `run_max_ms`. `/metrics` carries them as the gauges `capy_collaboration_board_work_held`, `capy_collaboration_board_work_held_bytes` and `capy_collaboration_board_work_queue`; a `queue` that stays above 0 or a `wait_max_ms` in seconds means boards are waiting for each other |
| `memory` | Admission by memory (`memory.rs`, todo-collab-memory.md): `rss_kib`, `swap_kib` and `used_kib` (their sum) against `share_kib` and `reserve_kib` (prod 6 GiB with a 1.4 GiB reserve, UAT 2.5 GiB with 1.06 GiB, each counting both picture draws at their 100 MiB cap), `in_flight_kib` (loads in flight and transients running), and `refusals` since the last line by path (`join`, `drafts`, `edit`, `picture`, `markdown`). `/metrics` carries `capy_collaboration_memory_used_bytes`, `capy_collaboration_swap_bytes`, `capy_collaboration_memory_share_bytes`, `capy_collaboration_memory_reserve_bytes`, `capy_collaboration_memory_in_flight_bytes`, `capy_collaboration_memory_refusals_total{path}` and `capy_collaboration_memory_refusals_24h`, which the ops Health page's Collaboration memory card reads with `COLLABORATION_METRICS_SECRET`, a secret that opens `/metrics` and nothing else (Epo 2026-12-11) |

Read it from the delay first. Every room shares the server's async runtime,
so a lag p99 near or above about 100 ms means something holds its threads:
every message, save and access check waits that long (a stall the 2026-10-08
comparison found and fixed is in
[its report](../bench/collaboration/reports/2026-10-08-rust-node-stress.md)).
Store duration that grows while the delay stays low points at Postgres or the
gateway instead; `failures` say which kind of room is failing to save.
An `office.save.busy_ms` near the whole interval means the save processes are
saturated: Office saves queue behind each other and their duration grows
while edits stay fast. `COLLAB_HEALTH_INTERVAL_MS` shortens the interval for
capacity runs ([2026-10-05 report](../bench/collaboration/reports/2026-10-05-prod-capacity.md)).

Beside it the collaboration server logs one line per event worth finding
again:

| `msg` | When | Fields |
| --- | --- | --- |
| `slow_save` (warn) | a material or source save took 2 s or more (`SLOW_SAVE_MS`, `health.ts`), failed ones included | `room`, `kind` (`material`, `source`), `ms`, `ok`, `bytes` (the saved state) |
| `slow_office_call` (warn) | an Office engine call ran 2 s or more (`SLOW_OFFICE_CALL_MS`, `officeRuntime.ts`), a timeout included | `method`, `ms` (running), `wait_ms` (queued before it), `bytes` (its byte arguments: the base or exported file) |
| `room_load` / `room_unload` (info) | a room loaded or unloaded on this instance | `room`, `bytes` (the room's stored bytes, its base and log rows, as the room knows them; no encode of the document), `ms` (load only; a board's includes its wait for the board work permit); a source room's load adds `stages` in ms: `session` (the gateway's source session), `base` (the base bytes, a bucket read unless this instance holds them), `stored` (state and rows), `seed` (seed(base), an Office engine call unless cached, the first after a start also warming the engine process) and `replay` |
| `board work still waiting` (warn) | a board work acquire (`work.rs`) has waited 5 s (`SLOW_WAIT`); it keeps its place and keeps waiting, with no timeout | `kind` (`load`, `fold`, `unload_fold`, `projection`: a replay of a base stored before its projection was, `trial`: an update past a small edit or near the cap tried on the board's replica, `rejoin`: a joiner's answer from a diff of the base), `room` (the room for a load or an admission, the material for a fold or a projection), `waited_ms` |
| `board work waited` (warn) | that acquire got its permit | the same, `waited_ms` the whole wait |

PostHog gets nothing from editing.

`obs.ClientIP` prefers `CF-Connecting-IP`. That header is only trustworthy while
the origin refuses non-Cloudflare traffic; see step 3 of the runbook. If the
origin is directly reachable, an attacker forges it and every IP-keyed rate
limit is bypassed.

### Editing incidents

Every editing incident where a user lost or could lose work is one row of
`edit_incidents` (migration 0066): `created_at`, `user_id` (whose work it
was; NULL when a room incident names no writer), `file_id` and `file_kind`
(`material` for a note, `source_file` for an Office or text source; no foreign
key, so rows outlive their file), `kind`, `reason` (a short token, never
text) and `size_bytes` (the bytes at risk). Rows are kept 90 days: the API's
minute sweep beside the upload sweep deletes older ones
(`PruneEditIncidents`, `server/cmd/api/main.go`), and an account purge
deletes its user's rows (`PurgeUser`). Nothing in the app reads them; the ops
read role `capy_ops` can (`SELECT`, granted by the migration where the role
exists and by `deploy/ops-roles.sql`, and part of its startup contract in
`server/internal/ops/privileges.go`).

The collaboration service writes its kinds straight into Postgres
(`collaboration-rs/crates/server/src/incidents.rs`): in the background, never retried, a
failed write reported to Sentry as `edit_incident_write`. A room discard writes
one row per writer whose unsaved update the room held (its pending contributor
markers), or one naming nobody, sized by the discarded state (exact where the
refused save held it, else the room's estimate); when the discard then moves
the file to its next epoch (a note to its next room schema), an `epoch_reset`
row follows, written only by the instance whose move landed. The discarding
instance puts its kind and reason in the eviction it publishes, so another
instance holding the room records its own writers under the same kind; the
copy sent to the room's clients leaves it out (it may name another account's
lock). A client that was away during the discard later reports its draft as
`other_epoch_draft`.

Counts can also fall short: a same-lineage tab offline when a save is refused
for lost access goes uncounted (see `discard_unsaved` below), and a recovery
group whose base never reads again is kept, reported once per page load, and
holds back later recovery groups of the same file (one shows per open).

The `users` a kind counts is an upper bound: a writer's sync leaves a
contributor marker even when it brings nothing new, so a writer who only
opened the file since the last save counts as one with unsaved work (the same
rule decides whether a discard moves the epoch).

| `kind` | Written by | When | `reason` | `size_bytes` |
| --- | --- | --- | --- | --- |
| `save_refused` | collaboration | a save refused for good discarded the room (an engine refusal, a 422, an ended epoch, an invalid note), an Office update broke the room's roots or a source update passed the room's work cap (`ydoc::ROOM_WORK`) and its writer went to recovery, or an update under a client id not assigned to its writer's user was refused ([client ids](frontend/plate-editor.md#client-ids)) | the error: `client_id`, `costly_update`, `engine_refused`, `epoch_changed`, `http_422`, `invalid_document`, `office_update` | room state, or the update |
| `slow_save_limit` | collaboration | five minutes of failed saves discarded a source room | the last failure: `engine_transient`, `pending`, `backoff`, `http_503` | room state |
| `over_limit` | collaboration | a note update or store past the document limits, a source update or save past its room's state cap | the limit code, `source_state_bytes` | room state, or the update |
| `discard_unsaved` | collaboration | a discard with unsaved state for any other cause: lost write access at a store (read-only for the storage limit or a frozen account, revoked, the file gone, a locked account) or an outbox eviction; and a writer's update refused for lost write access | `storage_quota_exceeded`, `account_over_quota`, `read_only`, `forbidden`, `not_found`, an account-lock code, the outbox event type | room state, or the update |
| `discard_unsaved` | browser | a connect or reconnect refused read-only discarded this session's unsaved edits; drafts deleted because the account lost the file (at open, on a refused reconnect, by the once-per-load sweep, or, after a save refused for lost access, the drafts of other lineages: this lineage's edits, another tab's included, are taken to have reached the room and be in the service's row, so a same-lineage tab that was offline at the refusal goes uncounted); a deleted item's unsent edits the person discarded, its toast's Discard (the rows it offered) or its deleted strip's Discard (the rows it showed) | `read_only`, `forbidden`, `not_found`, `item_deleted` | unsaved bytes, or the drafts deleted |
| `epoch_reset` | collaboration | that discard's epoch (or room schema) move landed | the discard's kind | NULL, user NULL |
| `step2_unplaced` | collaboration | the second unplaceable sync step 2 in a row closed a connection; once per user and room until that user's update in the room is placed, across room unloads (a stuck client reconnects about every 30 s, often into a reloaded room), per instance and process, at most 10,000 pairs held | NULL | the step 2 |
| `other_epoch_draft` | browser | a draft group of another epoch or room entered copy-only recovery (a note's merge view), once per group: found at open (`reopen`), or a live source session whose file moved on (`epoch_changed`) or paused (`paused`), which marks every row of its lineage, adopted ones included; or a note's or source's never-accepted rows of its own lineage that no draft send delivers opened copy-only or as pieces (`held`, Q360: only those rows, since the service recorded the refused rows beside them). The rows keep a `reported` mark until Discard deletes them; a group with an unmarked row (newer edits over rows a kept epoch left marked) is a new episode and is reported | as listed | the drafts |
| `draft_unrestorable` | browser | a stored group nothing could draw was dropped ("Some unsaved edits from your last session couldn't be restored."): its source base is not on this device; or restored rows the room's document could not place (their base gone) went at the first receipt, with the same notice. A base that failed to read keeps the group for the next open, unreported; or a group past the 7-day expiry shown once copy-only and deleted (`expired`; a note's become pieces instead, unreported) | `base_missing`, `expired`, `unreadable` (a note's saved copy or piece row that cannot be read, Q397) | the drafts |
| `draft_storage_failed` | browser | a draft write failed (the `offline-unstored` banner offline; a failure while offline is sent after the reconnect), or a recovery group's base failed to read (the group is kept for the next open; reported once per page load) | `quota`, `unavailable`, `write` | unsaved bytes, or the kept group |
| `merge_view` | browser | a note merge view choice that threw (Q261: only unexpected failures; pieces entering the view and what the user resolves are never reported) | the piece's source: `refused`, `changed`, `expired`, `conflict`, `hidden` | NULL |
| `unconfirmed_edit` | browser | the save-delay warning (25 s for notes, 45 s for sources), once until a receipt arrives | NULL | unsaved bytes |
| `offline_episode` | browser | an editor's offline episode ended, reported after the reconnect | `browser_offline`, `unreachable` | unsaved bytes at the reconnect |

The service's read-only refusals (`room-read-only` from a store or the writer
recheck) are its own rows; the browser reports only what it alone sees.

The browser reports through `POST /api/edit-incidents`
(`src/lib/editIncidents.ts`): authenticated, its own rate-limit class, a 4 KiB
body of the browser's kinds and reasons only (both enums) with a size of at
most 1 GiB, checked with the generated zod validator before it is sent and by
the API's schema again. A report is sent once and never retried (a failure is
only logged); the file is not access-checked, so drafts of a file the account
lost are reported too. The draft store (`src/lib/editDrafts.ts`) reports
storage failures, offline episodes, lost drafts and recovery groups; the note
and source editors report the rest. An item room (an embedded quiz or
flashcard set) reports its draft store's incidents under its material. A browser row's unsaved bytes are the
session's local updates no receipt covered plus the stored rows it adopted,
for notes and sources alike (a source counted its whole state before
2026-10-07). A tab closed while offline never reports
that episode; its drafts come back on the next open, except when storage
failed: a storage failure held offline is lost with the tab or the editor,
and so are the edits it could not store. Unsaved bytes are what the drafts
hold, adopted rows no receipt covered yet included: a note's update rows, a
source's last whole state.

Operator queries, as `capy_ops`:

```sql
-- The last week by kind and reason (users: an upper bound, see above)
SELECT kind, reason, count(*) AS incidents, count(DISTINCT user_id) AS users,
       pg_size_pretty(sum(size_bytes)) AS at_risk
FROM edit_incidents
WHERE created_at > now() - interval '7 days'
GROUP BY kind, reason ORDER BY incidents DESC;

-- One file's history (edit_incidents_file_idx)
SELECT created_at, user_id, kind, reason, size_bytes
FROM edit_incidents WHERE file_id = 'f_…' ORDER BY created_at;
```

---

## 3. Error reporting (Sentry)

The gateway and Ops response middleware capture handled 5xx errors. Huma's
registration wrapper and raw response helpers retain the original cause before
writing the public response. The gateway's chi recoverer surrounds Sentry so a
panic reaches the SDK before recovery writes the 500. `http.ErrAbortHandler`
and request cancellation are excluded, including panics after a stream starts.

Python retrieval owns unexpected exceptions, `GenerateEmpty`, and caught chat
and editor stream failures. Its HTTP exception handlers distinguish expected
provider-busy responses from failures. Starlette's automatic handled-status
capture is disabled; unhandled exception capture remains enabled. A captured
exception retains its event ID, so the SDK does not capture it again after the
500 handler re-raises it. Logging creates breadcrumbs, not error events.

Internal error responses carry `X-Sentry-Event-Id`; stream error frames carry
`sentryEventId`. Only authenticated internal response consumers trust these
identities, after checking the 32-character lowercase hexadecimal format.
Inbound client headers cannot suppress reporting. Automatic collaboration retries
use a separate `X-Sentry-Retry-Event-Id` header; the gateway accepts it only
after validating the collaboration service secret. It reuses the original
event while logging each failed retry. Go/Python/Node error wrappers
retain the identity through service relays. Grouping and trace IDs are not used
to suppress errors: an independent credit-settle, credit-release, finalization,
or failure-recording error still gets its own event.

Use `obs.CaptureErr` (Go), `obs.capture_error` (Python), or `captureError` (Node)
for caught failures that do not produce a 5xx. These return the event ID. A Go
caller that captures and returns an error must preserve it with
`obs.WithEventID`; reconciliation and ingest admission do this. Aggregated
errors are inspected individually so an already-reported child cannot hide an
unreported child. Node collaboration captures failed durable saves, caught
internal HTTP errors, and projections; a failed upstream projection reuses the
gateway's event. Automatic save/projection retries keep the first event until recovery. A later
failure after success reports again. This state lives in the running process;
a restart can report a still-failing operation again. Health/readiness probes
return status without creating error events.

React 19's root `onCaughtError` and `onUncaughtError` callbacks own render-crash
reporting, including custom error boundaries. Browser `ApiError` reports are
filtered because backend errors are owned by the server. Mutation toasts and
error-boundary rendering do not add another capture call.

Expected 4xx responses, interactive provider-busy responses, and client aborts
stay quiet. Ingest retryable failures still requeue without capture; terminal
ingest failures keep their explicit reporting, except `InputLimitError`: a user
file over a documented limit (page or scanned-page count, figures and table
rows, image pixels, audio duration, CSV/TSV columns per row or searchable text)
fails the job with the limit's attempt `error_code` (`page_limit`,
`scanned_page_limit`, `element_limit`, `image_pixel_limit`,
`audio_duration_limit`, `tabular_column_limit`, `tabular_text_limit`) and logs at
info, with no Sentry event. The file itself ends ready and unindexed with
`files.index_limit` (see Ingest limits in
[agentic-retrieval.md](agentic-retrieval.md)). A refused Office rebase is the same kind of
expected outcome: the ingest worker logs the refused publication
(`office_rebase_refused`) and collaboration logs a refused rebuild
(`office_rebuild_refused`), and neither captures it. So is an agent edit, its
Undo or a replace-block command refused because its room is being reset:
nothing applied, so the caller may retry. Collaboration answers 503
`unavailable_target` and logs `edit refused: room unavailable` without
capturing it (`DocumentError::Unavailable` in
`collaboration-rs/crates/server/src/edits.rs`). The gateway marks that answer
expected (`authorityFailure` in `server/internal/store/collaboration_documents.go`)
and answers its own caller as for any unavailable authority (503,
`outcome_unknown` to the pipeline), reporting nothing; any other 503 from the
authority is still reported. A JOIN refusal counted in
`capy_collaboration_authentication_failures_total` is logged at warn as
`authentication rejected` with the error, the room (when the JOIN names a
valid one), the socket and, once its token verified, the user; never the
token. A JOIN or draft send refused for its client
protocol (`collaboration-outdated`, the version gate in
[plate-editor.md](frontend/plate-editor.md#client-protocol-and-the-release-nudge))
is expected after every bumping deploy: collaboration logs it at warn
(`authentication rejected` or `draft send refused`), never captures it, and
counts it in `capy_collaboration_outdated_refusals_total{family}` (material,
source) and, for a draft send, `capy_collaboration_draft_refusals_total{class="outdated"}`
on `/metrics`; the browser shows the outdated strip and reports nothing.
That counter is how many stale tabs remain after a deploy. A room load, a
no-room agent edit, an agent's read, a replace-block command, an Undo's
replay or an agent's board work refused for memory (collab's
share full, todo-collab-memory.md) is expected too: collaboration logs
`memory admission refused` at info, at most once a second per path, with
the room, its estimate or charge, used, the share and the reserve; counts it
by path in `capy_collaboration_memory_refusals_total`; and captures only a
warning, `collaboration memory share full`, at most every 10 minutes while
refusals happen. A markdown conversion that found no free child within
its wait is counted on the `markdown` path too. A children pass whose room
load is refused at the whole share is kept: it logs `children pass
deferred: memory full` at info with its room and wait, and is queued again
after 5 s, doubling to a minute (todo-collab-memory.md, final review I1).
Used past the share itself (growth outran the reserve) and
a used reading that failed are errors, each at most every 10 minutes. The
gateway reads the 503 `collaboration_busy` as a refusal with nothing
applied (`store.ErrCollaborationBusy`) and reports nothing. A source room load
refused because loaded rooms' files fill the disk store (its cap,
[office-files](frontend/office-files.md)) is expected the same way:
collaboration logs `source room refused: disk store full` at warn with the
held and capped bytes, never captures it, and counts it in
`capy_collaboration_source_disk_refusals_total` (not in
`capy_collaboration_authentication_failures_total`, and with no
`authentication rejected` line); Edit retries and shows collaboration
unavailable. A steady count means the cap is too small for the
rooms open at once. Next to it, the gauge
`capy_collaboration_source_disk_held_bytes` is the bytes of the files loaded
rooms hold, which is what a refusal compares with the cap (idle files go
first and are not in it). A user put in a timeout for going past their
update allowance or sending an update over 8 MiB or a stateless message over
4 KiB (the update allowance in
[plate-editor.md](frontend/plate-editor.md#connection-lifetime-and-refusals))
is logged at warn as `user timed out` with the room, the socket and the user
id (never content) when a socket's message starts it, counted once per
timeout in `capy_collaboration_timeouts_total`, and never captured; a draft
send that starts one is counted there too (one over 8 MiB answers
`too_large`, `class="too_large"`), and every draft send refused during one
answers `too_fast`, logged as `draft send refused` and counted in
`capy_collaboration_draft_refusals_total{class="too_fast"}`. Capy's tab
paces its own messages under the allowance and splits updates into 2 MiB
pieces, so a count that keeps growing means a runaway or hostile client (or
one user's several busy tabs), and the warn lines name it. A JOIN or token
refresh past its user's joins (240, then 4 a second) is refused and counted in
`capy_collaboration_join_refusals_total`, and not logged. A socket refused
for its client address's socket cap is logged at warn (`client address over
its socket cap`) and counted in
`capy_collaboration_seat_refusals_total{seat="address"}`; a channel closed as
its user's oldest when they joined one past their 22, or one past their 4 to
one document, is counted in
`capy_collaboration_oldest_closed_total`; a socket closed for joining no room
within 10 s is logged at warn as `socket closed before any join`, and one
that missed timeout announcements (too many at once) as `timeout
announcements missed`. Full-document answers slowed by a spent open budget
are not counted: they wait, nothing is refused. Sentry holds failures
only, so the UAT journeys, which cause these outcomes on purpose, must leave
no event: their cleanup fails on any Sentry event carrying a run trace, actor
or file id. Collaboration tags its events `service: collaboration`, an internal
request's events with the caller's `trace_id`, and a source rebuild's (which
runs outside any request, on a room unload or the sweep) with its `file_id`;
an in-place collection's refusal or withheld report (a fold, also outside any
request) carries its note's material id as `file_id`. Go, Python, and collaboration exclude request
bodies and internal authentication headers from Sentry because requests carry
note content, prompts, and service credentials. Python stack locals are also
excluded. The pipeline's `before_breadcrumb` (`obs._before_breadcrumb`) keeps
an outgoing HTTP request's breadcrumb (http.client, so requests, and httpx)
and httpx's own request log line without the URL's query or fragment, where a
signed link such as a transcript's result link carries its signature.

Chat and generate fail with `ai_unavailable` when retrieval is unreachable;
they do not invent a local answer. Ops fallbacks that keep the response
successful, such as a failed `touch_operator_seen`, still capture explicitly.

### Environment, projects, source maps

The Sentry environment tag comes from `SENTRY_ENVIRONMENT`, falling back to
`APP_ENV`. They are not the same question: UAT runs `APP_ENV=production` so it
exercises production safety checks, and would otherwise file its errors in
production's bucket. UAT sets `SENTRY_ENVIRONMENT=uat`; the shared nonproduction
ingest host sets it per service, since one host runs both `local` and `uat`
consumers.

Two projects, EU region. `capy-web` takes the browser SPA; `capy-backend` takes
the gateway, retrieval, worker, and collaboration, which separate by the
`service` tag each already sets. `capy-ops` joins when the Ops application is
deployed, so operator alerts stay off the product rules. The browser DSN is
public and belongs only to `capy-web`.

The SPA build generates hidden source maps, uploads them, and deletes them
before the bundle ships. `SENTRY_AUTH_TOKEN` being present is what turns this
on, so CI uploads and a local build does not. `SENTRY_URL` must be the EU
region host (`https://de.sentry.io/`); the US default uploads nothing an EU
organization can resolve. Without maps, every browser stack trace is minified.
The ops bundle is built inside its Docker image and uploads nothing.

The SPA names its release in `Sentry.init` from the page's `capy-release`
meta (`src/lib/release.ts`, which the build fills from `RELEASE_SHA`, not a
`VITE_` variable so that it stays out of `import.meta.env`),
and the plugin's release injection is off (`release.inject: false`): both a
compiled release and the plugin's per-chunk `SENTRY_RELEASE` changed every
chunk's bytes, and so its name, on each deploy, and returning visitors
downloaded the whole app again (bench/app-load, 2026-12-06). Error-only
Replay is not in the entry: `startReplay` adds it once the router has
resolved the first page and the browser is idle (40 KB brotli, 131 KB to
parse), so a replay on error holds only what happened after it loaded.

---

## 4. Product analytics (PostHog)

`src/lib/analytics.ts` loads PostHog lazily and lets it fail silently; it
does not import Sentry, which lives in `src/lib/observability.ts` with the
app's error reporting and `identifyUser` (both). Public pages (workspace
summaries and `/share/*`) use only `analytics.ts`, after the page loads: they
carry no Sentry, and React errors there go to the console.
PostHog is never the source of truth for anything a user is charged for. A
meaningful share of users block it. Billing lives in `usage_events`.

There is no local or UAT project. An unset `VITE_POSTHOG_KEY` leaves capture,
identify, pageviews, and flags inert, and nothing in the app depends on any of
them. The project is created at production launch, in the EU region, and
verified once beforehand with a throwaway key.

There is no server-side PostHog SDK. The backend already writes
`usage_events` (transactional, complete) and structured logs (unsampled). A
third, lossy copy would only create a fourth number that disagrees with the
other three.

`autocapture` stays off. PostHog session replay stays off. Sentry owns
error-only replay. See section 3.

The failure mode of product analytics is twelve spellings of the same event
across eighteen months, at which point no funnel can be built retroactively.
Events are a closed TypeScript union, named `object_verb_past_tense`, with
flat low-cardinality properties usable as breakdowns. Adding an event means
adding a variant to `AnalyticsEvent` and a `track` call site. Never put titles,
prompts, or note content in properties. Workspace and material ids are fine.

`src/lib/analytics.ts` also holds the pure helpers (buckets, path, ingest
once-per file, quota gate); PostHog is imported only on first use, so unit
tests load neither SDK.

### Identify and pageviews

`src/components/app/AnalyticsRoot.tsx` is the only owner of both.

Identify runs after Clerk `useAuth` and `useUser` are loaded, or after MSW
`useMe` succeeds. The SPA passes the user id and, when it already has it, the
email. It does not fetch email only for analytics. Logout and a failed `/me`
call `identifyUser(null)`.

`identifyUser` is idempotent on `(userId, email)`. PostHog `identify` gets
`{ email }` when email is present. Sentry `setUser` is id-only. There are no
person properties (`plan`, locale, or otherwise). `send_default_pii` stays
off on Sentry.

Pageviews fire once per parameterized TanStack route pattern
(`match.fullPath`), with search stripped. Raw UUID paths are not sent.

### Event catalog

| Event | When it fires |
| --- | --- |
| `workspace_created` | Sidebar create succeeds. `source` is always `sidebar`. |
| `source_uploaded` | `useUploadSource` succeeds. |
| `source_ingest_completed` | File reaches `ready`, including store-only (`indexed: false`). Once per file. |
| `source_ingest_failed` | File reaches `failed`. `reason` is a short code, never the SSE message. |
| `chat_turn_sent` and `chat_turn_completed` | `useChatStream.send`. `hasScope` is `false`. Completed fires once for ok, error, or abort. |
| `material_generated` / `material_generate_failed` | `useGenerate` success or error. |
| `quiz_attempt_finished` | The check of a quiz's last unchecked question succeeds (not a page that opens an already finished try). |
| `share_link_created` | Visibility becomes `link` or `public`. |
| `collaborator_invited` | Invite create succeeds. |
| `quota_blocked` | User-visible quota or credits block on mutation, clone, or upload. |
| `subscription_checkout_started` | Checkout returns a `url`, before redirect. |
| `note_created` | `useCreateNote` succeeds. |
| `flashcards_study_finished` | Session queue empties after `sessionTotal > 0`. Once per session. |
| `item_cloned` | Clone succeeds. `source` is `share` or `app` (`/quizzes`, `/flashcards`, and their child routes). Explore offers no Clone (Epo 2026-12-03), so workspace clones fire only from share call sites. |
| `invite_accepted` | `useAcceptWorkspaceInvite` succeeds. |

Buckets live in `src/lib/analytics.ts`. Size is bytes. Duration is
milliseconds. Score is 0 to 100 percent. Card count does not fire for an empty
session.

### Funnels

Activation is `workspace_created` → `source_uploaded` →
`source_ingest_completed` with `indexed` true → first of `chat_turn_sent`,
`note_created`, or `flashcards_study_finished`.

Retention is weekly first-time `$pageview`, returning on `$pageview`.

Paywall is `quota_blocked` → `subscription_checkout_started`. That chart is
not created in PostHog. Read it from the event stream when you need it.

PostHog feature flags stay unused (there is no flag helper). Compile-time
`src/lib/features.ts` remains the gate.

---

## 5. Metering

### Why not telemetry

Analytics is sampled, asynchronous, and blockable. None of that is acceptable
for something a user is charged for. Metering is a transactional ledger in
Postgres, written in the same transaction as the counter it feeds.

### Two budgets, two payers

| | Storage | Inference / parse / mail |
| --- | --- | --- |
| Paid by | workspace **owner** | the **actor** |
| Why | the bytes sit in their account | the cost is the request itself, and it is gone whether or not anything was kept |
| Enforced by | `gateStorageTx` | `BeginProviderSession` / `beginIngestSpendTx` |
| Error | `storage_quota_exceeded` | `llm_credits_exhausted` |

An editor generating into someone else's workspace spends **their own** credits
and the **owner's** disk. The two errors are deliberately distinct: only one of
them is actionable by the person reading it.

Ingest follows the same split: the uploader (the actor on the job payload) pays
for parse/caption/embed and, since uploader pays (Sam 2026-10-18), for the
stored bytes too.
Every inference path is actor-billed.

### Model registry and pinning

`model_configs` rows are immutable and versioned. Their catalog identity is
`provider_slug` + `model_slug` from the closed EliteLLM list
(`elitellm_providers.json`). Ops rejects leading or trailing whitespace on
either slug before it constructs or persists that identity. Most rows call the
named provider directly. These exact routing exceptions are allowed:

- `deepinfra/Qwen/Qwen3-Embedding-4B` uses the same identity on DeepInfra's
  OpenAI-compatible embedding endpoint (`DEEPINFRA_API_KEY`). The database
  check `model_configs_deepinfra_check` keeps it the only DeepInfra row, in the
  `retrieval` slot.
- `alibaba/qwen3-rerank` posts to the rerank route beside the Singapore
  workspace's OpenAI-compatible base (`ALIBABA_MODELSTUDIO_URL` with
  `/compatible-mode/v1` replaced by `/compatible-api/v1/reranks`) with
  `ALIBABA_MODELSTUDIO_KEY`; the `alibaba` provider allows only that model.
- `zai/glm-5.3-flash` (no catalog or capacity row since migration `0222`, Epo
  2026-12-15; its provider entry, route and certificate stay, unused) kept its
  `zai` catalog identity, credit rates and capacity row but was served through OpenRouter (decision 2026-10-21): the
  request names OpenRouter's `z-ai/glm-5.3-flash`, routed to DigitalOcean, then
  Z.AI, with the platform key `OPENROUTER_API_KEY` (the `zai` provider's
  `platformEnv`). Earlier hops (DeepInfra, Tencent TokenHub, Relace from
  2026-09-26, Z.AI's own endpoint from 2026-10-20) are history in
  `human/agentic-retrieval.md`; no Z.AI key is read anywhere. Thinking cannot
  be disabled (OpenRouter answers 400 "Reasoning is mandatory"), and a request
  without an effort reasons as at `max`, so every GLM request sends
  `reasoning: {effort}` with `low`, `high` or `max`; `low` is the floor a
  reasoning-off call runs at and `high` the chat default.
- `deepseek/deepseek-flash` posts to DeepSeek's own chat API
  (`https://api.deepseek.com/chat/completions`, platform `DEEPSEEK_API_KEY`,
  which `search_web` also uses). It ran on OpenRouter's 1017 twice, on
  InferenceNet and then on Morph (2026-10-29), and came back each time: first
  because OpenRouter's routes were unreliable, then on 2026-10-30 (Epo, "go back
  to deepseek direct") after the loop trace found Morph dropping optional tool
  arguments and the key's Sensitive Info guardrail rewriting requests, neither
  of which DeepSeek's API does. Its catalog identity and name never changed.
  Thinking goes
  as `thinking: {type: enabled}` with `reasoning_effort` (`mid` sent as
  `medium`), and a reasoning-off call sends `thinking: {type: disabled}`. Its
  agentic-loop certification is recorded on DeepSeek's API (UAT host,
  2026-10-29); the `deepseek-v4-flash` and `deepseek-v4-flash-vision-exp`
  certifications stay retired.
- `openrouter` rows post their own slug to OpenRouter
  (`https://openrouter.ai/api/v1/chat/completions`, platform-only
  `OPENROUTER_API_KEY`) with `reasoning: {enabled: false}` at `instant` (every
  caption, page read, summary and ghost-text call) and otherwise at the call's
  effort (Make a quiz's page windows at `mid`, sent as `medium`),
  except the two pins that always reason, which send the chat pin's effort
  (`low`, `mid` as `medium`, `high`; `EFFORT_ONLY`) and refuse any other level.
  MiniMax 3.1 Flash (`minimax/minimax-m3.1-flash`, a chat choice from
  2026-10-24, Q224, migration `0112_chat_sources.sql`, until migration `0222`
  removed its catalog and capacity rows; its route stays, unused) ran at temperature 0.2
  and goes to Together, then DigitalOcean (Epo 2026-10-30; Wafer, its fallback
  from 2026-10-25, stopped serving the model). Muse Ember 1.1
  (`meta/muse-ember-1.1`, chat's default from migration
  `0221_chat_muse_ember.sql`, Epo 2026-12-15) goes to Meta alone: Google
  Vertex's endpoint for it dropped `add_questions`' options and answers in 3
  replays of 3. It ran on OpenRouter's free `meta/muse-ember-1.1:free` until
  OpenRouter withdrew it; migration `0223_chat_muse_ember_paid.sql` moved the
  row and its capacity to the paid slug (Epo 2026-12-16), at the same rates,
  which already followed Meta's list price. Meta sends
  Ember's thinking only as an encrypted `reasoning_details` item; the stream
  assembler keeps encrypted items on the assistant message, so they go back on
  the next tool round (about 50 input tokens a round), and readable items stay
  out because their text already goes back as `reasoning`. Every OpenRouter
  model, GLM included, takes its provider list from `OPENROUTER_ROUTING` in
  `pipeline/elitellm/client.py`: an
  ordered `order` with `allow_fallbacks: false`, so OpenRouter tries the listed
  providers in turn and never a host outside the list, and the call answers 429
  only when every listed provider is busy. `deepseek/deepseek-v4-flash-0731`,
  the ingest descriptor pin, goes to Reka, then DigitalOcean, then StreamLake
  (decision 2026-10-20, after Relace's endpoint answered 429 for every summary;
  each held 32 summary calls in flight without a 429 when probed that day;
  migration `0222` gives a database built from migrations UAT's row);
  `deepseek/deepseek-v4.1-flash-1017`, the captioning pin for page reads and
  image captions (decision 2026-10-19) and the editor slot's ghost-text pin
  (decision 2026-10-28; migration `0222` moves both defaults onto it, at
  instant, in a database built from migrations, where they sat on direct
  DeepSeek Flash and GLM), goes to Wafer's US endpoint, then InferenceNet, then
  Cloudflare (Epo 2026-11-04); `deepseek/deepseek-v4.1-flash-1214`, the
  extraction slot's pin from migration `0220` (Epo 2026-12-15), goes to
  InferenceNet, then Inferact vLLM (`inferact-vllm`), then Cloudflare. 1017
  served extraction from 2026-11-03 and keeps that slot, so Make a quiz moved
  back onto it takes the extraction slot's own route, InferenceNet, then
  Cloudflare, then `wafer/us`
  (`OPENROUTER_SLOT_ROUTING`, bound for the run with `bind_route_slot`; on
  Wafer two runs lost the open parts' model answers and one ran away). One
  model has two routes, so the catalog row, rates and pins stay one
  (InferenceNet and Cloudflare since decision 2026-10-21, when both
  read page text as well as DeepInfra did and InferenceNet described non-text
  visuals such as QR codes less often, which was accepted). `order` takes an
  endpoint tag as well as a provider name: `wafer/us` ($0.038 / $0.010 /
  $0.50 per million input / cached / output tokens) is named so OpenRouter
  never picks Wafer's `wafer/mxfp4` ($0.16 input); by name alone it took
  `wafer/us` in five calls of five, and a tag's case matters (`Wafer/us` finds
  no endpoint; 2026-11-04 probe). DeepInfra is on no chat or vision route
  (Epo 2026-11-04); it serves only the Qwen embedding pin, on its own API.
  Default routing is
  never used: providers behind one slug differ on images (one drops them
  silently, others take none), so a slug with no pin fails when its request is
  built, naming the slug. The allowlist in
  `elitellm_providers.json` lists the same slugs. OpenRouter bills the
  listed price of the provider that served the call (response `usage.cost`,
  the Logs page and the key's usage agreed on 2026-10-15); for 0731 Reka lists
  $0.021 / $0.0056 / $0.528 per million input / cached / output tokens, and the
  two fallbacks list more. Accounting still
  prices tokens from the catalog row. Its nested `cached_tokens` is inclusive
  of `prompt_tokens` (1,024 of 1,208 observed).

No exception opens a general router path. Other DeepInfra, ZAI and
OpenRouter slugs fail registry validation.
A **slot** is a named place the product calls a model. Every slot holds one
default pin, and no user chooses a model for any of them (chat's choice went
in migration `0222`, Epo 2026-12-15; editor's in `0128`). Generate
workflows run on the chat slot (migration `0044` merged the former `generate`
slot into it; usage `surface` still records `generate`).
The slots are `chat`, `editor`, `ingest`, `extraction` (Make a quiz's page
windows, outline and answer-file parse, migration `0141`: a vision text slot
on OpenRouter's DeepSeek V4.1 Flash, 1214 since migration `0220` and 1017
before, never direct DeepSeek, Epo 2026-11-03 and 2026-12-15), `retrieval`
(the workspace embedding model, used by ingest indexing and by chat/generate
query embedding), `captioning` (the vision model used for standalone image
uploads; embedded figure captioning was retired) and `rerank` (the
cross-encoder that reorders search candidates, migration `0030`). Retrieval,
captioning and rerank are separate slots because the row that fills them is a
different model from the text model. Rerank is the one slot that may have no
default: Ops lets an operator clear it, and search then keeps fused order.
Search reads its live default rather than a pin because reranks cost the actor
no credits.

A **capability** is what a row must be able to do to sit in a slot. Operators
set `capabilities` (`vision`, `pdf`, `embedding`, `rerank`) on the catalog row;
`agentic_loop` is derived from the checked-in certification file
(`agentic_loop_certs.json`) and can never be set by hand. The only place the
slot-to-capability policy lives is the map in
`server/internal/models/slot.go`: chat needs `agentic_loop` and `vision`,
retrieval needs `embedding`, captioning and extraction need `vision`, rerank
needs `rerank`, the other slots need nothing. Chat needs `vision` because its tools attach
images (`capture_page`, Office pictures from `inspect_office_document`,
pending Office images); the assignment check is the
only gate, with no runtime vision check, and both seeded chat rows
(`deepseek/deepseek-flash`, `zai/glm-5.3-flash`) carry it. Every
registry save runs that subset check for drafts and for existing rows alike,
so a stale row cannot keep a slot it no longer qualifies for; the ops error
codes are `capability_missing` and `agentic_loop_not_certified`. The
`elitellm_providers.json` list no longer carries per-provider modes.
Certification requires a current two-turn streaming replay for the exact
`(provider_slug, model_slug)` identity. `zai/glm-5.3-flash` holds one, so the
clean seed offers it for chat as well as captioning. Migration `0009` makes
GLM the chat default, and `0116` moves the chat default and new accounts'
chat pin to `deepseek/deepseek-flash` at its default high reasoning (Epo
2026-10-25), refusing to run without an enabled chat row at high; existing
accounts keep their pin. `0221` moves both to
`openrouter/meta/muse-ember-1.1` at its default mid reasoning (Epo
2026-12-15); DeepSeek Flash stays a chat choice. Ember's certification was
recorded on Meta's endpoint (2026-12-15); `reasoning_details` is a continuity
key for it. Migration `0010` replaces Flash Vision with
`deepseek/deepseek-flash` (V4.1 Flash, text and vision), preserving versioned
credit rates and other model choices. Existing Flash Vision preferences move
to Flash 4.1. Migration `0012` deletes the retained Flash Vision rows and the
OpenAI GPT-5.6 Sol/Terra/Luna catalog, capacity and reasoning preference rows,
since no production data depends on them. OpenAI provider code remains available.
Migration `0026` publishes a new `deepseek-flash` configuration with default
reasoning `high`. It keeps the current slot assignments and requires no
user-preference migration. Migration `0027` removes Instant from enabled
chat-capable configs and rejects adding it back at the database and ops boundaries.
Settings use the catalog's remaining levels directly. Chat preference writes and
pipeline requests reject Instant; chat compaction also uses the selected reasoning.
The editor's explicit `instant` call policy stays separate from selectable levels;
ops still requires its provider to support that mode.
Migration `0011` deletes DeepSeek V4 Pro's catalog, capacity and reasoning
preference rows. Pro had no shipped slot default; its optional chat/generate/quiz
entries, agentic-loop certification and UI choices are removed. There is no
compatibility remap for old Pro selections because no production data depends on it.
`pnpm test:pipeline:replay` only replays the checked-in certification tapes and
never records. `pnpm model:certify` makes the paid live calls needed to certify
a new exact model slug or replace an existing certification, then regenerates
the Go agentic-loop certificate embed. A rejected provider API key exits before
model selection. It does not write the model registry database.
Both the gateway (`server/internal/models`) and the pipeline
(`pipeline/pipeline/registry.py`) cache `(provider_slug, model_slug, version)` forever and
poll `model_registry_state` every 10 minutes for the current defaults. A
pinned pair that is not in cache is a point read of the table. A cache miss
**never** falls back to the current default — that would quietly reprice an
in-flight pin. Operators disable rows rather than deleting them for that
reason (ops dashboard registry grid). In-flight assistant pins keep resolving
via `Get` of the disabled row.

Users do not choose a chat model or its thinking (Epo 2026-12-15; a user who
wants another model uses their own agent over MCP, [mcp.md](mcp.md)).
Migration `0222` dropped `users.chat_model_provider_slug`, `chat_model_slug`
and `user_model_reasoning`, with `GET /api/models` and `PATCH /api/me/models`,
and with them the Ops remap of users off a removed chat model and its
`model_deprecated` notification. Conversations do not snapshot a model. Each
chat turn calls `ratesForSlot`, which resolves the chat slot's current default
at that row's default thinking (Muse Ember 1.1 at mid since `0221`). The
`{providerSlug, modelSlug, modelVersion, modelDisplayName}` tuple
is written onto the **assistant message**, so an Ops change of the default
applies from the next message in an existing thread. Generate resolves the
same default per request. Settings → Chat & editor holds the note AI switch
(`PATCH /api/me/note-ai`, `users.note_ai_enabled`, off by default). Note ghost text
(`/ai/copilot`) has no per-user model (Epo 2026-10-28): it always runs on the
editor slot's default pin, `deepseek/deepseek-v4.1-flash-1017`, with reasoning
off (`instant`). It is the highest-call-volume path per user, about 0.08
credits a suggestion and a few hundred suggestions an hour of steady writing
(`todo-ghost-text.md`).

Open quiz parts signed in are graded on the `grading` slot's pin, OpenRouter's
`deepseek/deepseek-v4.1-flash-1017` on its default route (migration `0153`; Epo
2026-11-04), through the pipeline's `POST /grade`
(`pipeline/pipeline/retrieval/grading.py`). The server loads the marking scheme
from the stored quiz, so no endpoint grades arbitrary text. Drawn parts go the
same way with their marking image, so the slot requires `vision` (M4, Epo
2026-11-07; `models.slotRequirements`). A question's images go with each of its
parts: the grading text numbers them `[Figure N: description]`
(`questions.GradingTextAndFigures`) and each follows the marking items as a JPEG
at most 1,568 px on its long side, labelled `Figure N:` (Epo 2026-11-23, bench
`bench/grading/reports/2026-11-23-online-batching-and-figures.md`). Drawn
canvases are figures by their pictures as set, but the canvas a canvas part
answers in, its own or the stem's or group's it shares (Epo 2026-11-23,
[question-bank.md](question-bank.md#canvas-parts)), so a part carries at most its
question's 4 images and 4 canvases (`_PART_FIGURES_MAX` in `service.py`, from the
generated `QUESTION_IMAGES_MAX` and `QUESTION_CANVASES_MAX`). They are read
from the quiz's or the assignment copy's own ready editor images, or from under the
bank's asset base for a copied bank question (`questionFigures`); one that can't be
read leaves its part Not marked (`error`). Graphs store no picture and stay text.
A check grades one call per answered open or drawn part. An assignment's marking
(a submission, Grade with AI, Regrade with AI) sends up to four parts a call through
`POST /grade-batch` under `SYSTEM_PROMPT` + `BATCH_SECTION` (Epo 2026-11-23, after
the same bench): parts with working apart from plain ones, each question's first
parts before any second, at most four parts and 24 images a call (`packBatches`,
Epo 2026-11-23: a part that would pass 24 starts the next call; Cloudflare's
route takes 32). An image a call's parts share, a question's figures or the
drawing of parts answering in one canvas, goes to the model once (Epo
2026-11-23, "sending the root canvas once per call"; bench
`bench/grading/reports/2026-11-23-canvas-levels.md`: same marks, about 920
prompt tokens less an image left out): Go still sends every part its images,
the same data URL each time, counts each once (`partImages` names a figure by
its asset or link, a drawing by the part it is stored under), and the pipeline
sends it with the first part that shows it (`grading.SentOnce`); a later part
keeps its own label and points at it, "Figure 1: the same image as Figure 2 in
part p1.", "Student's drawing: the same image as the student's drawing in part
p1." or "Sample answer: the same image as the sample answer in part p1." (a
drawing with no sample otherwise goes unlabelled, as before). `/grade-batch`
refuses more than 32 distinct images. Ten calls run at a time per
attempt, waiting in the model's line. Each is
**charged** to whoever started the job (Epo 2026-11-03): the learner for a check
of their own practice, for an assignment's submission the member attempting
(Epo 2026-11-08, superseding the workspace owner), and for Grade with AI, Read
papers again and Regrade with AI the staff member who pressed it (2026-11-23),
about 32 credits a 40-part paper (surface `quiz`). One payer's marking runs at
most four attempts or paper reads at once (`payerSlots`), each on one of their
five provider sessions. A part that fails, or every part when there is nothing to
pay with, stays "Not marked" and is not retried; closed parts still mark and a
submission never fails for it. On an assignment the part keeps why (`aiError`:
`credits` or `error`), which the owner's row shows as No credits or Grade Error.

An uploaded answer paper goes through the pipeline's `POST /paper`
(`pipeline/pipeline/retrieval/paper.py`, todo-file-submissions.md M and 5a) on
the same slot and spend session. Its files' pages run on in order (a PDF's pages,
an image as one page, a text or Office file as its indexed text on one page), at
most `PAPER_MAX_PAGES` (15, Epo's figure held; more is a 422 `too_many_pages`).
One read call (prompt R, reasoning off, every page at 1,024 px) gives each part's
pages and each closed part's answer; an answer on no pages is dropped. Open and
drawing parts with pages are then graded four to a call, concurrently, on the
union of their pages at 1,568 px under `SYSTEM_PROMPT` + `PAGE_DRAWN_SECTION` + P1
+ B (the drawn-answers first line as benched for pages, with no faded-marks rule:
pages have no faded layer), thinking when a part has working, each with its
question's images. Every canvas is one of them as set, the one the part
answers in too (`questions.PaperTextAndFigures`), and a canvas part's drawn
sample answer follows them inside its `<part>` after "Sample answer:" (Epo
2026-11-23). An image two of a batch's parts share goes once, a later part
pointing at it as online ("Figure 1: the same image as Figure 1 in part 1a."). A
batch takes at most 24 images, figures, samples and pages together, each counted
once (`CALL_IMAGES`, Epo 2026-11-23, under Cloudflare's 32 on the grading
route), so it closes early when the next part would pass it; one part alone
holds at most 23 (8 question images and canvases, 15 pages); one
unreadable figure leaves every part of the paper waiting with `error`. A failed read fails the request; a failed batch
leaves only its parts with `error` `credits` (the session's credits ran out) or
`error`. Given `pages`, there is no read and only those parts are graded. R, P1
and B are Epo's word for word (2026-11-08).

A shared page marks no open answer, so a visitor's check there calls no model and
costs nothing, signed in or out (Epo 2026-11-05, Q640 B;
[question-bank.md](question-bank.md)). Nothing calls typesafe.ai's Jev any
more: the editor's computation check, its last use, was removed with its
`JEV_TYPESAFE_API_KEY` (Epo 2026-11-15); older `usage_events` rows with
provider `typesafe` are that check's. Attempt points stay on the quiz snapshot
for the taker and are not a trusted score.

A signed-in user's open parts are capped at 2,000 per UTC day
(`grading_usage`, `store.SignedInGradingPartsPerDay`), shared by quiz
attempts, review checks and bank checks (one part each).
Parts are reserved before any model call and stay counted when grading fails;
past the cap the API answers 429 `grading_limit` and closed-only attempts are
still graded.

A shared page's check goes straight to `/api/public/.../grade`, so it
carries the visitor's own address and takes the anonymous class (60/minute
per address) rather than the AI class, whose 15/minute burst would stop a
classroom sharing one IP. The site Worker's own reads of `/api/public/`
carry no visitor address (a same-zone Worker subrequest reaches the origin
without one); they sign the visitor's address and count per visitor and
shared page (§6).

Ingest and captioning are pinned onto the job at enqueue (`ingestJobPayload`),
because their defaults are hot-reloadable and a queued job may outlive one.
Embedding is not on the job: it belongs to the workspace
(`workspaces.embedding_provider_slug`, `embedding_model_slug`, and version) for
that workspace's lifetime, and both
ingest and query read it from there. See
[agentic-retrieval.md](agentic-retrieval.md) for why that is not a normal
preference.

Nothing resolves a slot default on the way to a provider call. `resolve_pinned`
in the pipeline requires an exact `(key, version)` for every slot, and a pin
that cannot be loaded fails the request (`model_unavailable`) or
the job. There is no Flash fallback.

Per-model credit multipliers live on the config row as three rates: input,
cached-read input, and output. One credit is $0.0005 of provider cost, so a
rate is the provider's list USD per 1M tokens × 2,000 micros, rounded up to
whole micros, DeepSeek at its peak-hour price (decision 2026-10-15): GLM-5.3-Flash
300 / 60 / 1000 (Z.AI's list price, decision 2026-10-20, kept on OpenRouter,
where DigitalOcean lists less), DeepSeek Flash 600 / 12 / 2400 (DeepSeek's
peak price on its own API, $0.30 / $0.006 / $1.20 per million, Epo's rate
2026-10-30; UAT's row version 9, after version 6 at 300 / 60 / 1200 on
InferenceNet, version 7 at this rate on DeepSeek's API and version 8 at
300 / 8 / 1400 on the Morph-then-Cloudflare route), OpenRouter
DeepSeek V4 Flash 0731 42 / 12 / 1056 (Reka's list price, its first route,
decision 2026-10-20; migration 0222 seeds a fresh database's row at it), V4.1 Flash 1017 200 / 20 / 1200 for every use (Epo
2026-11-04: the highest of its providers' list prices in each column,
Cloudflare's $0.10 input and $0.60 output and Wafer's $0.010 cached input;
160 / 16 / 1000, InferenceNet's list price, from decision 2026-10-21; migration
0141 seeds a fresh database's row at it), V4.1 Flash 1214 300 / 18 / 1396
(migration 0220, Make a quiz alone: the highest of its route's list prices in
each column, Cloudflare's $0.15 input and InferenceNet's $0.009 cached input and
$0.698 output), MiniMax 3.1 Flash 300 / 30 /
1200 (Together's list price, which DigitalOcean matches, 2026-10-24), Muse Ember
1.1 140 / 14 / 700 (migration 0221: Meta's list price for 1.1, $0.07 input and
$0.35 output, and cached input at a tenth of input, Epo 2026-12-15; OpenRouter's
free slug costs us nothing for now), embedding 40,
reranker 200 (Alibaba qwen3-rerank's $0.10, migration 0134).
While there is no production data these values are set directly in the UAT
database, so a database built from migrations still seeds the older rates.
There is no USD estimate on `model_configs` or `usage_events`.
`RatesFromConfig` and `credits_for_tokens` compute
`(input-cached)*input + cached*cache + output*output`. A 0 stays 0. Missing or
unproven cache details charge all reported input at the input rate and do not
fail the request. Cache writes are ordinary input under the three-rate design.
DeepSeek, OpenAI and OpenRouter (GLM under its `zai` slug included) report a
cache split proven inclusive of their own reported input; Anthropic's disjoint
counters are folded into input separately. GLM's on OpenRouter was checked on
2026-10-21: every billed `usage.cost` equalled (prompt - cached) at the input
price plus cached at the cache price plus output (9,856 of 10,069 cached on a
repeated chat prompt), with reasoning under
`completion_tokens_details.reasoning_tokens`. A split larger
than reported input is still refused as
`cached_gt_input` and charged in full.
There is no BYOK (Q290): users cannot bring their own provider keys, every
model session is platform-paid, and a catalog row's only switch is `enabled`.
UAT's catalog (after migration `0222`) has Muse Ember 1.1, OpenRouter's
DeepSeek 0731, 1017 and 1214 rows, DeepSeek Flash (no slot's default), the
embedding and the reranker. Every row carries credit rates
(`model_configs_credit_rates_check`): chat/generate/editor/
ingest/vision rows need input, cached-read, and output all > 0. Embedding needs
input > 0; cached-read and output may be 0.

### Tables

| Table | Role |
| --- | --- |
| `usage_events` | append-only source of truth; includes the actual per-call thinking level; corrections are new rows |
| `user_credits` | the counter the gate locks; monthly period resets lazily on first read; also holds the signed purchased balance, auto-reload settings, the spending limit and the reload window |
| `credit_purchases` | one row per top-up or auto-reload, unique on its Stripe Checkout session, invoice and payment intent, so grants and reversals are idempotent |
| `provider_sessions` | request or ingest sessions; owns the concurrency lease, per-session credit reservation, and pinned provider configuration, swept on expiry |
| `provider_calls` | one row inserted before each provider attempt; records lifecycle, measured usage, numeric-only context composition, and optional ingest attempt/stage linkage |
| `ingest_job_attempts` | one durable row per actual parse/ingest queue claim, including stage timings, retry/error classification, page, text-less page (the OCR-named columns) and chunk counts (the slice and caption columns stay at their zero defaults since the OpenDataLoader parser), and no source name or content |
| `ingest_host_samples` / `ingest_host_sample_rollups` | shared parser-process, queue, spool, and physical-host samples; raw rows retain 30 days and one-minute rollups retain one year |
| `ingest_worker_samples` / `ingest_worker_sample_rollups` | per-container import/parse/ingest worker cgroup samples; raw rows retain 30 days and one-minute rollups retain one year |

Shape mirrors `backend-storage-quota.md` on purpose: hot-path ledger, counter
row for the gate to lock, reconcile pass for drift.

Monthly credit limits come from the immutable `plan_limits` startup snapshot
(200 free / 10,000 Pro; both values are set directly in UAT, the migration seed
still says 1,000 and 20,000), shared with the other upgradeable product limits.
Every account also starts with 800 purchased credits (below).
The Go gateway and Python ingest worker do not query that table while admitting
or claiming work. A stale monthly counter is rolled over inside the same row
lock used by reads, reservations, and direct usage recording. Once the latest
paid period ends and its 48-hour renewal tolerance passes, both runtimes apply
the Free credit and storage limits even if a delayed webhook has not yet
changed `users.plan_tier`.

The signed-in billing page reads this ledger directly. `GET /api/billing` now
includes the current credit counter (`creditsUsedMicros` / reserved / limit /
period start) next to storage. `GET /api/usage` groups this actor's current
month by `surface`, which the Usage tab draws as one credit bar coloured by area
(Chat, Quiz creation and grading, File processing for `ingest`, Editor,
everything else as Other) with reserved credits faint at the end. Quiz creation
and grading is two surfaces (`areaOf`, Epo 2026-11-13): `generate`, the two
quiz writers, Make my own practice (`POST /generate`) and Make a quiz's question
extraction from a paper (`POST /extractions`); and `quiz`, grading and paper
marking. Other is what is left, such as emails (`system`); a quiz or deck the
chat agent writes bills as Chat. `GET /api/usage/events` keyset-pages the actor's `usage_events`
rows newest first (`before` cursor from the previous page's `next`, 20 rows at
most) for the Detailed usage tab (hidden from the tab row since Epo
2026-11-13; `?tab=details` still opens it): kind (`llm`, `embedding`, `rerank`,
`audio`, `web_search`, `parse`, `email`, historical `caption`), surface, catalog provider/model slugs,
tokens and credits. It does not use a separate analytics table and does not show
USD. `GET /api/billing/invoices` reads the customer's latest 12 non-draft Stripe
invoices live for the Subscription tab (a user with no Stripe customer gets an
empty list; a Stripe failure is a 503 the tab shows with Retry). Checkout and the
billing portal return to `/billing?tab=subscription`. Each invoice carries a
`kind` (`plan`, `topup`, `reload`) for the tab's Type column and Stripe's
`nextAttemptAt`. Any open invoice with a next attempt shows "Retrying <date>"
with a Pay link (a failed reload or Pro renewal). Once Stripe stops
(uncollectible) the invoice shows Failed: a reload keeps its Pay link, a Pro
invoice shows View only, since its subscription is cancelled by then and paying
it would not restore Pro. The operator dashboard
also reads bounded
`usage_events` ranges directly; there is no periodic usage rollup while the
ledger is small enough for indexed live queries.

### Purchased credits, top-ups and auto-reload

Decisions: `human/observability-metering.md` (2026-10-15/16). Prices: $1 buys
1,000 credits (`store.CreditsMicrosForCents`).

**Balance.** `user_credits.purchased_micros` never expires and is signed: it
starts at zero, a negative value is credits owed. Two SQL functions in `0088_purchased_credits.sql` are the only
writers of spend, called by the gateway (`credits.go`) and the ingest worker
(`pipeline/pipeline/store/db.py`) with the actor's monthly limit:
`spend_user_credits` takes the monthly allowance first and the rest from the
purchased balance (it may go negative: overrun from already-admitted work stays
owed), and `roll_user_credits` rolls the period, taking owed credits off the new
allowance first and recording them in `carried_micros` (the Usage tab's "Owed
from <month>" row); what the allowance cannot cover stays owed.

**Starter grant.** The one-off 800 credits (`store.StarterGrantMicros`) come
with the first saved card, not with the account (Epo 2026-10-24).
`GrantStarterCredits` runs from the webhooks that save a card: the setup
Checkout (Add a card), a paid top-up and a Pro subscription Checkout (its
subscription's default payment method). It inserts into `starter_grants`
(migration 0109), keyed once per account and once per card key, and adds the
credits in the same transaction, so a replayed or concurrent event adds
nothing. The card key is Stripe's card fingerprint; no other card data is
stored there. Only a card earns the grant: a Link method has no fingerprint
and earns none, and nothing derived from its email is kept (Epo 2026-10-24). Rows are kept when an
account is purged, so a recreated account cannot claim the same card again.
`CreditSettings.starterAvailable` drives the offer on the Usage tab. The saved
auto-reload method keeps its card key (`user_credits.reload_pm_card_key`,
migration 0131), and `starterCardUsed` turns the offer into "Link a new card…
This card has been used before." when that card already earned another
account's grant. On UAT, `scripts/uat/clear-starter-grants.sh` empties
`starter_grants` so the shared test-card fingerprints earn the grant again.

**Gate.** Available is `max(limit − used, 0) + purchased − reserved`. At zero
or below new work is refused unless a started reload's 60-second window is open
(`credit_reload_pending`), or this request starts an armed reload
(`claim_credit_reload`: stamps `reload_started_at`, disarms, and the worker
charges it). Settlement does the same, so a turn crossing zero claims the reload
instead of ending. The pipeline's `actor_has_credits` applies the same rule. The
operator role cannot execute these functions, so `CreditBalance` (display, ops)
leaves `ReloadPending` unset and only the gate reads it.

**Top-up.** `POST /api/billing/top-up` (`amountCents` 800–10,000) refuses with
409 `spending_limit` (`limitCents`, `chargingCents`) when paid, charging and
retrying top-ups and reloads this UTC month plus the amount would pass the
limit, creates and binds a Stripe customer on first purchase, and returns a
hosted Checkout URL (payment mode, card and Link only, Adaptive Pricing off,
automatic tax with the address saved to the customer, `invoice_creation` with
`kind=topup` metadata, `setup_future_usage=off_session`, 30-minute expiry).
`checkout.session.completed` (or `checkout.session.async_payment_succeeded`)
grants the pre-tax amount once per session, arms auto-reload, saves the card as
the reload method when none is saved, and voids reload invoices Stripe is still
retrying (which cancels their retries).

**Auto-reload.** `PUT /api/billing/auto-reload` saves the switch, the amount
($8–$100, default $10) and the threshold in credits (default 0); turning it on
needs a saved instant method (409 `no_payment_method` /
`payment_method_not_instant`). `POST /api/billing/payment-method` opens hosted
Checkout in setup mode (card and Link, billing address required) and returns to
`?tab=subscription&reload=method`, which reopens the dialog; a new card voids a
reload invoice Stripe is still retrying on another card, never one on itself
(`ReloadInvoicesRetryingOnOtherCards`, Q785 A). The card is saved from the session's
`checkout.session.completed` or from `setup_intent.succeeded` of a SetupIntent
carrying the same `kind=reload_method` and `user_id` metadata, whose customer is
bound to that user (Q760 A; the CI credits journeys create such SetupIntents
through Stripe's API). Whichever arrives second finds that method already saved
(`SavePaymentMethod` reports it unchanged) and arms nothing more. Every
delivery, either event's and Stripe's redeliveries, voids the reloads Stripe is
still retrying, which is safe to repeat, so a void that failed after the save
is done by the next delivery (Q782 A); the `billing` event follows the save, or
such a later void. An event whose card setup (the SetupIntent's `created`)
predates the saving of the account's current card (`reload_pm_saved_at`), when
that card is another, is skipped: a late redelivery never brings back a
replaced card (Q783 A). Turning auto-reload off voids it too,
and so does `POST /api/billing/auto-reload/cancel-retry` (Cancel retry on the
notice and the invoice row), which leaves auto-reload on but disarmed. A
retrying plan invoice's Cancel opens `POST
/api/billing/portal/cancel-subscription`: the portal on the live subscription's
cancel screen. Stripe stops collecting a customer's open invoices once a
subscription is cancelled, so the retry ends only when the portal cancels
immediately (its cancellation setting in the Stripe Dashboard), not at period
end.

Auto-reload fires once per arming (`reload_armed`). An account starts armed;
a paid top-up, a new card, a paid reload that leaves credits above the
threshold, or a paid Pro invoice (`invoice.paid` with an amount above zero,
`ArmReload`) re-arms it; starting a reload disarms it. Turning auto-reload on
or saving its settings never arms it, so after Stripe gives up (or never
retries) no reload starts until one of those events. `PUT
/api/billing/auto-reload` answers `{armed}`, and turning it on while disarmed
shows a warning toast asking for a top-up first. The worker (`billing.RunDueReloads`, every 5 s when
Stripe is configured, open accounts only) handles each armed or
request-started reload under the counter lock (`StartReload`, effective plan):
an armed one starts when credits reach the threshold. Over the spending limit
it sets `reload_skipped_at` (still armed) and queues the
`credit-reload-skipped` email; otherwise it inserts a `charging` purchase with
the card it charges and creates, finalizes and pays a one-off
`charge_automatically` invoice (`kind=reload`, automatic tax), every step keyed
by the purchase id. Paid adds the credits (`MarkReloadPaid`, also reached by
`invoice.paid`); a payment Stripe is still processing stays `charging`, and
so does a decline until Stripe schedules its retry or gives up, moments after
the charge (the worker's own read comes first; `invoice.payment_failed` or the
stale-reload resume records it); a decline is `retrying` while Stripe has a
next attempt and `failed` once it stops, and the switch stays on. A reload
recorded `retrying` after auto-reload was turned off, or the saved card
changed, while it was charging is voided by that same step
(`ReloadRetryUnwanted`), as the switch and a new card void one already
retrying. A reload left
`charging` by a stopped worker is resumed after two minutes with the same keys
and card; after 23 hours it is reported to Sentry, its invoice voided and
marked `failed`. `GET /api/billing` returns
`creditsPurchasedMicros`, `creditsCarriedMicros` and `creditSettings` (switch,
amount, threshold, saved method, limit, this month's spend, latest reload).

**Live billing.** Whatever Stripe or the reload worker changes reaches open
tabs as a `{"type":"billing"}` event on the user's `notif:{userId}` stream
(`publishBillingChanged`, from the credit webhooks and after each reload the
worker processes or skips); the tab refetches billing, also on every stream
connect, so the return from a top-up Checkout needs no polling. Billing saves
(`useSetAutoReload`, `useSetSpendingLimit`) show at once, share the
`qk.billing` mutation key and refetch only when the last one settles; a
`billing` event during a pending save is left to that refetch.

**Spending limit.** `PUT /api/billing/spending-limit` (`limitCents`, 0 removes
it) counts paid and charging pre-tax dollars per UTC calendar month of payment
and clears a skip. The 409 carries `spentCents` so the toast can tell "wait for
the auto-reload" from "over the limit".

**Daily reconciliation.** The UTC-daily Stripe run (`reconcile.Runner`,
`reconcileCredits`) also settles credit purchases whose webhooks never
arrived: it re-reads every reload invoice still `retrying` or `failed`, or
`charging` for over an hour, from the last 90 days, and records it paid
(crediting it once), void, retrying or failed; and it credits paid top-up
Checkouts from the last 7 days through the idempotent `GrantTopUp`. After
those grants it re-applies refunds and disputes created in the last 7 days
(`billing.ListReversals`) through the same idempotent calls as the webhooks,
so a reversal whose webhook arrived before its purchase was recorded is taken
back a day later; an open or lost dispute holds, a won one releases. Each
repair writes a `stripe_credit_drift` report row and each failure a
`stripe_credit_error` row. Re-reading an old failed reload never ends a newer
reload's 60-second window: only the reload that was charging clears it.

**Reversals.** `charge.refunded` takes credits back in proportion to Stripe's
cumulative `amount_refunded`; `charge.dispute.created` holds what is left of the
purchase and `charge.dispute.closed` with `won` gives it back; an inquiry
(`warning_*`) withdraws no funds and takes nothing. A payment intent
with no purchase (a Pro charge) is ignored. The balance may go negative.

### Begin, settle each call, close

```
begin(session)  →  provider call  →  settle(call id, measured usage)
                                  →  provider call  →  settle(...)
                →  close session
                ↘  release()      (failed before spending)
                ↘  sweep          (crashed; LLM expires at 30 min)
```

A current session reserves 0 credits in `provider_sessions.reserved_micros`.
The column records the session's contribution when a future workflow takes an
estimated credit hold. Chat,
generate and editor share `ConcurrentLLMLeases` (5); a chat voice
clip's reserved session (`reserved_micros` above zero) neither takes nor
counts as one, since its hold bounds it. The gate is
`used + reserved >= limit` plus that cap, the same check as
`AssertCreditsAvailable`.

Every outbound attempt inserts its `provider_calls` row before the network
call. A successful response appends its `usage_events` row and marks the call
`applied` in the same transaction. Closing the parent session prevents another
call from starting, but it does not discard a receipt for a call already sent.
That exact call id remains settleable against a `settled` or `released` session
until its `receipt_deadline_at`. Python sets the deadline from the longest a
call can legitimately run, plus five minutes: the interactive stream backstop
(`CAPY_INTERACTIVE_STREAM_MAX_S`, 10 minutes) for every interactive call, the
ingest provider timeout (120 s) for ingest, and an hour for an audio
transcription task (`open_call(provider_timeout_s=…)`), renewed with its gate
lease by each claim that polls the task (`accounting.renew_call`), so it spans
the job's re-pends, and abandoned as `lifecycle`/`job_ended` with its lease
freed when the job ends unsettled (`jobs_end_filetrans_call`); direct SQL
callers get the
column's default 12-hour-five-minute window. The additional five minutes are
receipt-only settlement grace.

Interactive provider calls run over the streaming transport, generate, live
compaction and checkpoint included (assembled back into a completion in
`models.py`). A stream must send its first `data:` event within 15 seconds
(`CAPY_INTERACTIVE_PROVIDER_TIMEOUT_S`); after that it may stay silent for 120
seconds (`CAPY_INTERACTIVE_STREAM_IDLE_S`), restarting on every event, because
GLM-5.3-Flash on Relace sends a tool call's arguments in one piece when they
are complete and a large write streams nothing for 40 seconds or more. The
timeout's message names the bound that fired: no first event, silence after
the start, or the backstop. Comment-only keep-alives do not count as events,
so a request parked in a provider queue times out like a silent one. The
stream backstop bounds the whole stream. A query embedding gets 30 seconds as
a whole-call bound (`cfg.interactive_embedding_timeout_s`, code-only; Epo
2026-10-30, after DeepInfra's Qwen3-Embedding-4B took 12.5 s and timed out at
15 s on UAT); other non-streaming interactive calls, a search rerank
included, get the 15 seconds as a whole-call bound; the search itself waits at most 5 seconds for the scores (admission
and busy retry included) while the request runs on to its receipt. Ingest calls keep
their 120-second bound. Only the awaits on the provider are timed, so a slow
consumer between chunks never counts as provider silence. The transport keeps
one keep-alive `httpx` client per process (one per event loop) and parses
`Retry-After` onto the provider error. Settlement checks the stored deadline
under the call-row lock, and the usage worker also sweeps unanswered calls once
per minute. Both paths abandon expiry with `receipt_timeout`. A provider error
with a known failed response abandons the call immediately. An applied call without a
matching ledger event is therefore an invariant violation rather than an
expected timing window.

After each platform-paid LLM settlement, the gateway recomputes what is
available (monthly allowance left plus purchased balance minus reservations).
Reaching zero with no auto-reload pending stamps
`provider_sessions.credits_exhausted_at`. The agent loop reads that
result and permits at most one tool-free terminal call.

Immediately before an LLM request, the pipeline applies the provider-specific
request transformation and estimates the resulting variable-sized fields in
three categories: system-prompt content, tool definitions and response schemas,
and conversation content. This includes OpenAI Responses input items, Anthropic
tool and thinking blocks, DeepSeek and routed GLM `reasoning_content`, full tool
arguments, and
tool results. Rolling summaries and compactions count as conversation. Only
token counts, the context-window size, and the estimator method/version are
stored on `provider_calls`; prompt, schema, tool argument, and response content
are not stored. Provider-reported `input_tokens` remains authoritative, and Ops
shows the actual-minus-estimated delta. Operators can set a model catalog
`context_safety_margin_tokens` from that observed error. Chat admission uses
the smaller of the selected model's input budget and a 250,000-token effective
cap, minus the greater of that value and the 512-token protocol minimum. Keeping this
telemetry on the pre-call row means failed and retried attempts remain visible
too.

Ingest is a separate reservation (`surface='ingest'`), cap 20 per actor across
every workspace (`ConcurrentIngestLeases`; `paid_by='system'` sessions, below,
do not count). Provider sessions do not count
ingest rows. The ingest hold lasts until settle, fail, or release. It does not use the
30-minute LLM TTL. A 24-hour backstop releases an ingest reservation that has
no pending or running job pointing at `payload.reservationId`. A live pending
job is not expired. `GET /api/me/ingest-slots` returns this actor's free/used/
limit. The 21st enqueue fails with `too_many_ingest_leases`, distinct from
`too_many_streams` and `llm_credits_exhausted`. Store-only uploads take no
lease, and neither does a legacy Office file uploaded with parsing off, whose
conversion job runs on a system session
([Source refreshes and maintenance republishes](#source-refreshes-and-maintenance-republishes)).

Query embeddings are recorded at zero credits, so those calls cost the actor
nothing to start. Ingest embeddings still bill through the worker.

Every billed LLM path (chat, generate, editor, complete) opens a
provider session and binds it in Python. Before the provider HTTP call,
Python resolves the thinking level for that specific call (a reasoning-off call
such as the editor's records `instant`; routed GLM, which cannot turn thinking
off, records `low`), locks the open
session, and inserts an exact `provider_calls` authorization row (`open`) with
that level. Calls after exhaustion must be the one `terminal` LLM call; this
check and terminal-slot claim happen before provider spend. A failed open does
not call the provider. A definitive failed provider response marks the row
`abandoned` and releases a claimed terminal slot immediately. A streamed call
that fails at any point (no first event, silence, an in-stream error event,
transport loss, cancellation) closes at once too, since nothing can settle its
call id later: the usage the stream already sent settles and is billed, and a
stream that sent none is abandoned unbilled (`provider_<exception>`, or
`client`/`cancelled` for a cancellation). Its capacity lease is freed with it.
For a non-streamed call, cancellation, transport loss and timeouts are
uncertain after a request may have been sent, so the call stays open until an
exact receipt settles or the deadline expires. Measured usage is then posted to
the existing settle callback.

Settlement is atomic. One database transaction locks the reservation and
actor counter, writes `usage_events`, applies the measured credits, and changes
the provider call from `open` to `applied`. A failure rolls back all of those
writes and returns an error, so Python's same-call-id retry repeats the whole
operation. A committed retry observes the existing event and does not charge
twice. A receipt that can never settle (missing ids, an unknown kind or
thinking level, negative usage) is a 400, which Python does not retry; Python
retries only 5xx, 429 and transport errors. There is no durable `received` state, `unsettled_bill` gate, or credit
reconciliation repair job. `open` rows remain insight for calls that never
reported usage, and provider invoices remain deliberately outside user pricing.

Client disconnects keep usage that already reached the receipt. A late
receipt after the turn is closed still charges and never authorizes
another call. Each event copies the turn trace id from the reservation.
Python retries a failed callback with the same call id. Go requires a
terminal `done` event; an upstream EOF before it marks the assistant
response as an error rather than finalizing a partial stream as complete.

### Where tokens are captured

`pipeline/pipeline/retrieval/models.py` is the single boundary for token-reporting
LLM and embedding calls. Audio transcription is the non-token exception:
`pipeline/pipeline/ingest/source_text.py` opens its `audio` call under its own
12-task gate and settles measured seconds through `accounting.settle_units`
(ingest sessions only), which writes `units` / `unit` on the call and its
usage event. Chat voice input is the gateway's own provider call: Go opens
it (`OpenProviderCall`) and settles its seconds through `SettleProviderCall`
(below). Any new provider path must go through one of these boundaries or
open and settle its own metered call explicitly, or it is invisible and
silently free.

A contextvar accumulator (`obs.Usage`) still aggregates request telemetry.
Chat, generate and editor bind a `RequestAccounting` context when the
gateway sends `spendSessionId`. `models.py` opens the pending call, then
posts measured usage to the gateway before returning. The callback carries a
stable call id, call purpose, normalized cache fields, and measured tokens.
`usage_events` has one row per call, and
`(reservation_id, provider_call_id)` rejects duplicate settlement. An
OpenRouter call (GLM, the ingest summary and captioning models) also records
the provider OpenRouter routed it to, its response's `provider` field, as
`metadata.servedBy`, streamed or not, so cache and failure numbers split by
upstream provider.
A retry with identical usage returns the prior decision. Settlement requires
the exact pre-authorized session, kind, and purpose; it cannot create or
overwrite a stub. Reusing the call id with different usage returns a conflict
instead of silently accepting it.
Provider SDK automatic retries are disabled, so one call id represents one
outbound provider attempt; retrying only the settlement callback keeps the
original id. Every provider call runs under a retry policy in `models.py`: a
busy answer (429, 503, 529) waits for the provider's `Retry-After`, else a
jittered backoff, and every attempt is a new call id. A chat turn's model
(LLM) calls get two attempts inside the turn's 60 s wait (`CHAT_SLOT_WAIT_S`):
a first busy answer shows the waiting status, not the error, and gets a 60 s
window of its own (its `Retry-After`, then its model's line), so it always goes
back in line; a Stop ends that wait at once; a second busy answer shows the
error (Epo 2026-10-29 and its review). One chat call can so wait about 180 s
at worst: a call slot, the line, then the retry's line. Other interactive
calls (generate, the editor AI routes, ghost text, and embeddings and reranks
inside a chat's tools) wait in their model's line as long as a chat call (60
s; a rerank only its search's 5 s), but a busy provider answer gets two attempts
inside three seconds and then fails closed as
`provider_busy` (HTTP 503
carrying `retryAfterSeconds`, with a `Retry-After` header on the ghost-text
route; generate answers through Huma, which sets no header, so
the wait is in the body only; an SSE `error` event with `retryAfterSeconds` on
chat). A request cancelled while its admission is in flight
is undone by a detached task that abandons the never-sent call row and frees
its lease, without delaying the cancellation. A `Retry-After`
longer than what is left of the budget ends the call at once. Ingest embedding,
summary, standalone image caption and VLM page calls get three attempts inside two
minutes; past that the call raises `ProviderBusy` so the job re-pends without spending an attempt
(`jobs.provider_waits`, at most once, `not_before` from the provider's own
`Retry-After` else 30 s; the synthesized client hint never feeds the
job backoff), after which the file fails as `provider_busy` (a busy summary
instead leaves the descriptor a missing part; agentic-retrieval, "Parts").
Waiting in a capped model's line spends the same budget. Within those attempts
the summary, standalone image caption and VLM page calls also retry a
transient error (5xx, a connection reset) and an empty
or cut-off answer (settled, so its tokens are billed), and end at once on a
definitive client error (400, 401, 403, 404, 422; parts design Q7).
Chat planning retries any pre-byte failure but a timeout under that policy,
each failed attempt closed at once as above. **No interactive call retries a
timeout** (Epo 2026-11-04): for chat, generate, the editor AI routes, ghost
text and search's embeddings and reranks, a provider call that times out (no
first event, silence, the whole-call bound), a wait in a model's line or for a
call slot that runs out, and the gateway's 90 s pipeline timeout each end the
call, and neither Go nor the browser sends it again (`models.timed_out`,
`accounting.GateFull`). Ingest keeps its retries (AGENTS.md): its summary,
caption and page-read calls take a timeout, and a line wait that ran out, as
another attempt within their budget, and a failed job runs again within its
attempts. A failure after the first provider chunk —
even if the browser has not received SSE yet — is final for that response and
is not retried; its call settles the usage the stream sent, or is abandoned. Settlement retries retain the same call id and in-memory receipt
across transient database or gateway failures until it applies or its stored
deadline expires. A deterministic local identity/session rejection fails
immediately and leaves the immutable call for the normal deadline policy. Once
that settlement becomes a final `SettlementError`, provider retry loops and the
ingest queue must not start a fresh provider call; the exact-call retry window
has already been exhausted. A client disconnect cancels only the
server→browser SSE write; the in-flight provider call is not cancelled. When
that response returns usage it is settled and billed, and the agent loop does
not start another planning step.
Plate text commands use the same boundary: the response iterator stops
forwarding deltas after disconnect, while a retained background consumer drains
that one already-open provider stream through its exact receipt. It cannot
start a replacement call.
The response says whether the call exhausted credits and whether one terminal
call remains. The session authorizes that tools-disabled terminal call without
another begin gate, so it may overspend. Authorization claims the slot before
the provider request; after that call opens, the session rejects a second one.

Query embeddings use the same callback and are written at **zero credits**.
The product absorbs that cost. The usage row still carries the workspace
embedding pin so the event is labeled. Chat and generate call
`resolveEmbedding` before opening spend. `EmbeddingRates` fails
closed on a nil registry, empty workspace, query miss, empty pin, catalog miss,
or a row that is not embedding. There is no `DefaultEmbeddingRates`. A miss is
`model_unavailable`. Editor passes empty embed
rates and do not call `resolveEmbedding`. Ingest embeddings still bill the
actor at the workspace pin's rates.

A search rerank has its own usage kind, `rerank`, settled at zero credits on
the chat or generate session that ran the search. Its `provider_calls` and
`usage_events` rows carry the reranker's provider/model and the tokens Alibaba
reports (`usage.total_tokens`, passed on as `input_tokens`). The usage row's
catalog columns name the reranker row the pipeline called: the settle payload
sends its `modelVersion`, the gateway requires one on every `rerank` call and
refuses one on any other kind, and the row must serve the `rerank` slot. Billing
therefore shows "{surface} · Rerank · alibaba/qwen3-rerank" and a
separate Rerank bucket. Search takes the scores as
soon as they arrive and the settlement finishes in a background task
(`accounting.settle_in_background`), so a slow gateway never holds a search.
The lease is released when the provider answers; the call row stays open until
the background settlement applies it, and a failed one is logged and swept at
the receipt deadline like any other unsettled call. A background rerank reply
never overwrites the session's exhaustion flags. The search's 5-second wait
does not cut the request off: one answering later still settles its measured
usage, where a cut-off at 5 seconds left it open until `receipt_timeout`,
never metered. Only a
request past its own 15-second bound stays open for its receipt window like
any other uncertain call; any failure keeps fused order instead of failing the
search.

The agent's `search_web` (DeepSeek's web search) has its own usage kind,
`web_search`, on the chat session that ran it (decision 2026-10-24). The
pipeline opens its `provider_calls` row (`deepseek` / `search`) before the
request and settles it with `units`: 1 for a search that returned results, 0
for an empty one; a failed search abandons the row unbilled. The gateway
accepts units only on this kind, at most 1 and with no tokens, and prices a
unit at the active `web_search` resource rate (1,800,000 micros, 1.8 credits,
from DeepSeek's $0.75 per 1,000 searches), charged like LLM tokens; every
model session is platform-paid, so a search is always charged. The usage row's `unit` is `search` and its catalog
columns are empty. Once a session's credits run out, the pipeline's call open
refuses a search, as it refuses any call but the terminal one. The cap of 3
counted searches per message is the agent's (agentic-retrieval.md).

Streamed completions send `stream_options={"include_usage": True}`. **Without
it an OpenAI-compatible stream reports no usage at all**, which is how the
single highest-volume path in the product ends up costing an unknown amount.

Usage reaches the gateway as a `usage` envelope: on the SSE `done` event for
chat, and in the JSON body for `/generate`. Ghost text (`/plate-ai/copilot`)
answers only its text; its usage settles through the bound provider session.

### Ingest is billed to the actor

Inference is billed to whoever initiated it. The ingest completion path reads
`actorUserId` from the job payload (written at enqueue in `jobs.go`) and records
the ledger against that user, who also pays for the file's bytes (uploader
pays) via `gateStorageTx`.

Claim-time gating is two lookups, not one widened check:

| Subject                       | Checked for                        | On failure     |
| ----------------------------- | ---------------------------------- | -------------- |
| Owner (`files.user_id`)       | lifecycle state, storage           | refuse the job |
| Actor (payload `actorUserId`) | lifecycle state, available credits (first claim only) | refuse the job |

Credits are checked at a job's first claim only (`attempts == 1`, no
`provider_waits`, and no `parseJobId`; busy-provider and capacity re-pends hand
the attempt back but keep their admission). A job admitted there runs to completion: the parse-to-ingest
continuation and every later stage recheck lifecycle and storage but not
credits, so a parse that pushes the actor past the limit still gets indexed and
the next interactive request is what refuses. Long work is not allowed to rely
on the lifecycle snapshot: opening a provider call, persisting
parse/preview/caption/source metadata, handing off parse or repair work, and
final success all lock and recheck both the actor and storage owner in the same
transaction as the stage outcome. Job-claim and source-revision fences
also prevent a canceled or replaced job from reviving stale work. Ingest
provider admission requires its durable attempt id, locks the current file and
exact running job and attempt, and verifies the live lease, job attempt token,
spend session, source revision, and source ETag before inserting the
provider-call stub. Its lock order is workspace, ordered users, membership,
file, job, attempt, provider session. Claim transitions also lock job before
attempt. Lease reclamation therefore skips an admission transaction instead of
changing the job and then waiting on its attempt. Suspension or deletion stops
an in-flight actor before its next durable stage or external provider call.

Upload reservation (`createSourceUpload`, the only source upload path)
checks the same two budgets up front, with the same distinct errors, plus a
headroom gate: the browser sends `estimatedCreditMicros` from the upload policy
rates, and the reservation refuses as `llm_credits_exhausted` when the estimate
exceeds the available credits by more than 0.3× the monthly limit; provider import
reservations stay on the plain exhaustion check. The dialog
holds submit while any fast-parse analysis is running or failed, so every
reserved document carries an estimate; since 2026-09-28 analysis fails only for
real reasons (damaged file, over the policy's page or text-less page cap; a
PDF that needs a password to open is added without parsing instead), each with its own message (see
[frontend/office-files.md](frontend/office-files.md)). The reservation also
takes the analysed `pageCount` and refuses a fast parse above `maxPages`. The
browser reads the fast-parse
extension list from the upload policy; a format added to the server's
`parseExtensions` that the browser estimator cannot open shows as unsupported
in the dialog; the user can still add it store-only, and fast parsing for it
waits until the estimator learns the format. The estimate is trusted
because it only decides admission; the parser receipt bills measured pages, so
an under-estimate lets one job finish past the limit and nothing more.
A legacy Office file (`.doc`, `.xls`, `.ppt`) is the one fast-parse document
without an estimate: the browser cannot read it, so its reservation sends no
estimate and no page count and takes the plain exhaustion check alone. Uploaded
with parsing off it takes no credit check (`sourceupload.SpendsCredits` is
false).

Charging happens after the fact because nothing is waiting on an ingest job,
the file was already accepted, and refusing halfway leaves a half-indexed
document. LLM and embedding calls settle individually when each provider
response returns. The parse coordinator records each measured parse attempt
before it marks that stage for retry/failure or atomically enqueues the ingest
continuation. Either path can push a user past their limit;
the next interactive request is what refuses.

The parse event uses `kind='parse'`, `unit='pages'`, and one row per actual
fingerprint parse. The parser client runs in a worker thread, so its
measurement is added in place to the attempt's shared `ParseUsage` accumulator
(`obs.record_parse_usage`); rebinding the context variable from the thread
would only update the thread's copy and bill nothing. The parser embeds a creator-job-owned receipt inside the
atomically published local bundle. `parse-receipt:{fingerprint}:{job id}` is
the idempotency key for that work, so a lost HTTP response can be recovered from
the bundle without charging again, while a later job that really re-parses the
same bytes (after the bundle was deleted) is billed on its own row. Concurrent waiters receive the artifact but not
the creator's receipt. Legacy responses without a receipt retain
`parse:{job id}:{attempt}` as their compatibility key. Cache and donor hits do
not create parse events because they did not run the parser.

The charge is per page, not per container time. Every page gets at most one
of two active database rates. A page with a text layer is charged the digital
rate (`digital_parse_page`) on the parse event. A text-less page (fewer than
40 kept characters, which is also the browser estimator's rule) is left out of
the parse charge (`db.credits_for_parse_pages`) and charged the VLM rate
(`vlm_ingest_page`) when the ingest worker's VLM reads it. That read is an LLM
provider call (`purpose` `vlm_page`) that records its tokens but settles at the
page rate instead of token pricing, and at zero when the read fails; a page
served from the caption cache makes no call and costs nothing. The VLM rate
replaces the digital rate; it is not a surcharge added on top. A retried
page is charged when it is read again (decision 2026-10-15).

`GET /api/source-upload-policy` returns both page rates in microcredits
(`digitalParsePageCreditMicros`, `vlmIngestPageCreditMicros`). The browser
details dialog applies them to its serial worker's digital/text-less page
estimate so the user sees an expected cost before submit. It is not a
reservation or ledger write. PDF page count is exact but the text-less count
remains an estimate; OOXML counts can also be estimated. Only the parser
receipt and the VLM reads create `usage_events` and settle the actual charge.

`digital_parse_page` is 0.4 credits (version 3, set directly in UAT on
2026-10-15; migrations seed version 2 at 1.0 from `0008_parse_page_rates.sql`)
and `vlm_ingest_page` is 1.0 credit (version 1, `0084_vlm_ingest_page.sql`,
which deactivated `ocr_parse_page`, the rate of the parser's former RapidOCR
pages). The scanned rate sits above the read's ~0.6-credit token cost on
purpose, to deter large scans on the 20-call VLM gate. Earlier versions and
`figure_caption_call` are inactive (decisions 2026-09-12 and 2026-10-15,
`human/observability-metering.md`). Operators can create a new
active version without deploying. Enqueue snapshots the applicable versions and
microcredit amounts into the job, so an edit never reprices work already
waiting in the queue; the parse event's metadata carries both snapshots
(`digitalPageRate`, `vlmPageRate`). Standalone image captions bill their
tokens only.

Audio is priced per second. `audio_transcription_second` (uploads) and
`voice_input_second` (chat voice input) are both 16,667 microcredits a second,
one credit a minute (`0111_audio_transcription.sql`, Epo's proposal of
2026-10-23 at two to three times the standard markup because transcription
capacity is capped). Uploads are version 2, since 0001 seeded a version 1 at
another price that 0079 deleted; voice input is version 1. An upload's charge
is whole seconds (ceil) of the worker's measured duration (ffmpeg reading
every packet, not the container header) or the last sentence's end, whichever
is later, at the job's snapshotted rate. It is settled on the task's call
(opened by the claim that submitted it) by the claim that finds the task
succeeded, only when the transcript has sentences. A failed, refused or lost
task is free, and so is a transcript whose speech ends past two hours
(`audio_duration_limit`); a task that heard no speech settles as a successful
call at zero credits (`no_speech`). A job pays for its audio once: a claim
after a worker died between the settlement and the job's end settles the same
receipt, which applies once, and a later call on the same session (after a
lost cache) settles at zero. The user's Retry of a job that lost its cache and
then failed later is a new job and pays again, a rare case. `GET /api/source-upload-policy` also returns
`audioSecondCreditMicros` and `audioMaxDurationSeconds` (7,200); the upload
dialog shows the estimate from the length the browser reads, and the worker's
measured duration remains authoritative. A file whose length the browser
cannot read is refused before upload (no estimate is possible), and the upload
request requires `durationSeconds` for audio, so the credit-estimate gate
always has a number. The worker applies the same gate again before it
submits, on the measured length (`ceil(seconds) ×
audio_transcription_second` against `db.actor_has_credits`' headroom, the
pipeline's copy of `creditHeadroomNumerator` / `creditHeadroomDenominator`),
which is the only gate an imported recording meets; a refusal is the
`ingest_admission_refused` failure, uncharged and with no task.

Chat voice input (`server/internal/httpapi/voice.go`,
[agentic-retrieval.md](agentic-retrieval.md#chat-voice-input)) is charged by
the gateway. Before the call it opens a `chat` session with
`BeginReservedSession`, which admits like any interactive request and then
holds the two-minute maximum (`CreditsForAudioSeconds(120,
voice_input_second)`, 2 credits at version 1) in the session's and the
user's `reserved_micros`, so the hold counts against every other gate while
the call runs. It takes none of the five concurrent LLM leases: open chat
streams never refuse a clip, and a clip never refuses a stream. It opens one
`audio` provider call (`alibaba`,
`qwen-audio-3.1-asr-flash`, purpose `transcription`). On a transcript it
closes the session, which takes the hold back, and then settles
ceil(`end_time` / 1000) seconds, at most the 120 held, through
`SettleProviderCall` (a closed
session still takes the receipt of a call opened under it, and the spend's
own check sees the user's credits rather than the hold): kind `audio` with
`units` and `unit = 'seconds'`, priced at the `voice_input_second` rate
active when it settles, with the provider's token counts on the call. The
pipeline's receipt endpoint sends no units, so it cannot settle audio.
A provider 429 or failure, text with no `end_time` (no length to charge), a
span past 125 s, blank text or a browser that left abandons the call
uncharged (`AbandonProviderCall`, with the provider status and code, or the
request's own reason) and releases the session. A call is settled once by
its id; a settle that fails still answers the text and leaves the call to
end uncharged (a receipt past its window abandons it as `receipt_timeout`,
any other failure leaves it open until the sweep does), so a voice input is
under-charged, never charged twice. Alibaba also bills tokens; those stay
telemetry like every other provider price.

### Source refreshes and maintenance republishes

The page fee applies to a file's first parse only; parsing runs on the
fixed-cost ingest host. Go writes `parseFee` into every source-refresh job
payload, true only for a file that has never parsed successfully (such as a
store-only upload processed manually) and never for a system-paid job. A refresh
parse without the fee still records its pages: `credit_micros` 0 and
`metadata.parseFee=false` on the parse event. The owner then pays only the
refresh's provider calls (embeddings of changed chunks, and a descriptor when
the reuse gate regenerates it), and refresh admission keeps its credit check
for those. Uploads always pay the fee. Retry processing of a partial file with
unread pages sends `parseFee` the same way (`!ever_parsed_successfully`, parts
design Q6), and `_parse_fee` honours the payload for every job type; a full
retry carries none and pays like an upload.

`provider_sessions.paid_by` names who pays: `platform` (the actor is charged
credits; every model session and every ordinary ingest session) and `system`. A maintenance republish opens its ingest session with
`paid_by='system'` (`beginSystemIngestSessionTx`, reachable only through the
unexported `requestSourceRefresh`, `reprocessTx` and, for the legacy
conversion below, `beginFileJobSessionTx`) and its job payload carries
`paidBy: "system"`. So does the reprocess of an export-only file, a plain parse
job that also records its pages without the page fee. It gets no credit check
at admission or claim, no owner storage check at claim and no lease on the
actor's ingest slots, and `settle_ingest_provider_call` records every provider
call at zero credits with `metadata.paidBy="system"`. The file owner stays the
actor, because `usage_events` needs a real actor.

A legacy Office conversion
([agentic-retrieval.md](agentic-retrieval.md#legacy-office-conversion))
records no usage and costs nothing: the parser answers a conversion without a
receipt or measurements, so the coordinator writes no parse event for it, and
it calls no provider. Uploaded with `fast`, the conversion job holds the
upload's ordinary ingest reservation (credit check and one ingest lease), and
the gateway hands that reservation to the parse job of the converted file,
which pays the page fee like any upload's first parse. Uploaded with parsing
off, nothing follows the conversion, so its job opens a system session
instead (`beginFileJobSessionTx`, `ProcessingPlan.SystemPaid`): `paid_by`
`system`, `paidBy: "system"` on the payload, no credit check and no ingest
lease. The gateway closes that session when it swaps the file in. Retry
processing of a legacy file, failed or stored unconverted, opens its session
by the same rule from the file's stored parse mode, whatever mode the
request names.

The persistent parser returns wall time, queue time, shared-spool
source-read/bundle-write time, and current process/cgroup RSS/PSS and I/O. The
historical database column names still say parse download/upload, but those
values no longer measure B2 transfers. The receipt also carries per-phase
timings; the `vlm_render` phase is the time the parse child spent rendering
the text-less pages into JPEGs (the VLM read itself runs in the ingest worker,
under its `vlm_pages` stage), and `_queue_ms` is only the wait for a parse
child. `_ocr_page_count` (stored as `usage_events.parse_ocr_pages`) keeps its
old name but counts the text-less pages rendered for the VLM, and `_parse_lane`
is `vlm` or `digital`. With several parse children the process/cgroup RSS/PSS fields measure
the whole parser, including the other documents running then, not this
document alone; whole-host sampling captures CPU and memory. These fields are
operational telemetry only. Page counts determine the charge. `/healthz`
reports `executing_jobs` (documents in a parse child, 0 to `parse_workers`),
`queued_jobs`, `active_jobs` (both together) and `scanned_page_cap` (the
per-document text-less page cap); the parser has no OCR stage to report.

Host saturation is separate. `pipeline.ingest.host_sampler` reads host `/proc`,
polls parser admission counts, reads the durable parse/ingest queues and spool,
and writes compact typed rows every five seconds while any work is active or
queued and every sixty seconds while idle. The import worker, parse coordinator and ingest worker each
write their own cgroup CPU, memory, I/O, PID, and OOM counters at the same adaptive
cadence. Raw samples and minute rollups accept all three roles; the Ops chart
keeps each role separate. The recursive spool size/count is cached for sixty seconds so an active
parser does not rescan the volume every five seconds. Raw rows retain 30 days; each writer refreshes the current one-minute
rollup, retained for one year. The dashboard keeps parser-process memory and
whole-host CPU/memory separate from per-worker cgroups and page billing.

Every queue claim opens `ingest_job_attempts` in the same transaction as the
claim. Terminal success, retry, capacity wait, supersession, and failure close
that exact row; an audio job re-pending to poll its transcription task again
closes it as `transcription_poll`, with no error category, and counts as
queued (`jobs.queued_at`, the oldest-queued figures) only once its poll is
due. The lease reaper closes rows abandoned by a dead worker as
`lease_expired`. An exhausted parse or ingest lease also closes its credit
reservation and source-fenced file state in that transaction. Capacity waits
may decrement the visible
`jobs.attempts` value, so the generated attempt id—not `(job_id, attempt)`—is
the durable identity. Provider calls opened by ingest carry that id and the
current job stage, which lets Ops connect summaries, standalone image captions
and other LLM calls to a file operation without storing prompts, paths, file
names, or content.

Production, UAT, and local samples carry an explicit environment label. The
local/UAT samplers write queue and shared-parser activity to their separate
application databases but set `host_metrics_available=false`; reporting the
same physical host twice would imply false ownership. Ops always reads its
primary database and can add optional column-limited read DSNs for UAT/local.

### Pricing is policy

Token work is priced from the resolved `model_configs` row. Non-token policy
(digital and VLM pages, audio seconds, email, and web searches) is versioned in
`resource_credit_rates`; `figure_caption_call` rows remain for history but none
is active. The Ops usage page edits these
rates by inserting a new active version and recording an operator audit event.
There are no numeric non-token rate fallbacks in Go or Python.

LLM rates are deliberately not derived from provider invoices. Provider prices
move and are quoted in units the product does not copy, including supplier cache
prices and reasoning tokens. Cache-read tokens are billed from the catalog
rate, not the invoice. Jobs settle with their enqueue-time resource-rate
snapshot, while new work uses the active version.

### Background workers

`server/cmd/api/usage_workers.go`: auto-reload (5 s) and stale-reload resume
(1 min) when Stripe is configured, reservation sweep (1 min), Stripe
compensation polling (5 s), and reconciliation queue polling (5 s). The
compensation queue recovers and expires an unbound Checkout reservation,
expires raced Checkout sessions, cancels subscriptions, and refunds the paid
object on a raced checkout's latest/initial invoice with leased retries and
stable Stripe idempotency keys. Cancelling account deletion suppresses
deletion-only expiration/cancellation before it starts, while already-owed
refund work remains. A subscription-cancellation job records a durable
provider-started boundary before its first provider lookup or mutation;
restoration is blocked until a started job is reconciled locally, preventing an
uncertain remote success from restoring stale entitlement. Pending refunds
retain their Stripe id and are polled to a terminal status; a failed/canceled
refund advances to a new idempotency generation. Successful subscription
cancellation also writes a terminal local ordering row when no creation webhook
has arrived yet. The reconciliation poller idempotently enqueues one UTC-daily
storage run and, when Stripe is configured, one UTC-daily Stripe run. Manual ops
requests use the same queue.

Normal Checkout stores the user id on both the session and the subscription it
creates, so an early subscription event does not depend on local customer
binding. Normal binding terminally suppresses both pending recovery jobs and
claimed recovery jobs that have not acquired the lifecycle lock, clearing the
stale lease before returning the provider session. If bind fails after the
request creates a customer, successful synchronous session expiration records
that customer on both the user and reservation before it suppresses recovery.
Checkout completion requires the event, reservation, user customer mapping,
and metadata user attribution to agree. Failed-invoice webhooks stay
retryable when a known, non-purged Stripe customer is only waiting for its local
subscription mapping. A metadata-free checkout completion with no local customer
mapping, a subscription with neither a mapping nor valid application metadata,
and subscription or invoice events for purged tombstones are acknowledged as
terminal orphans, including invoices resolved through a retained subscription
row owned by the purged tombstone.

`reconcile_runs` is both queue and history. A runner claims one pending row with
`FOR UPDATE SKIP LOCKED` and a lease, then records status, timing, operator,
counts, and safe error metadata. `reconciliation_report` is sparse: storage and
Stripe jobs write only actual drift repairs or per-item failures worth operator
attention. A clean run has no report rows. Long runs heartbeat their lease;
every repair and report transaction checks the lease token and expiry, so a
reclaimed worker cannot keep writing alongside its replacement.

Stripe reconciliation reads the complete paginated set of active, trialing, and
past-due subscriptions. It compare-and-swaps against the database snapshot from
before the Stripe read and retries if a webhook committed in between. The
complete provider result then writes differing subscription fields
authoritatively, including when its timestamp second ties the stored webhook
second. It keeps the greatest webhook stamp, so an older delivery cannot undo
the provider result. A webhook committed during the remote read changes the
version and forces a retry; one committed after the transaction waits on the
same user lock and can supersede the result only through normal event ordering.
Deletion-pending and deleted customers are reconciled to no local entitlement;
any provider-side live subscription not already scheduled to cancel at period
end is queued into the same cancellation/refund compensation path. This makes
reconciliation the backstop when the checkout or subscription webhook race was
missed without refunding a previously legitimate period-end cancellation. The
compensation worker distinguishes a still-live period-end subscription, which
suppresses cleanup, from an already-canceled subscription whose period-end flag
remains set, which writes terminal local truth without a refund. A fresh
deletion window reopens matching cleanup suppressed by a prior support restore
when current Checkout/subscription evidence still requires it.

These loops run in-process on every replica. Queue claims are replica-safe; the
reservation sweep is idempotent but still duplicates scheduling work until it
gains a leader lock.

---

## 6. Rate limiting

Three layers, each doing what the ones below it cannot:

| Layer | Sees | Handles |
| --- | --- | --- |
| Cloudflare | IP, path | one rate limiting rule (Free plan): `/api/public/`, 100 requests in 10 s per address, then blocked for 10 s; the WAF blocks internal paths on the public hosts ([deployment-runbook.md](deployment-runbook.md#2-cloudflare--rules)) |
| Go middleware | Clerk identity, plan, route class | per-user semantic limits, and per address for signed-out callers |
| Credits ledger | measured cost | spend, in money rather than requests |

Everything but `/api/public/` reaches the gateway with no edge limit: chat,
uploads, the collaboration host and the webhooks are bounded in Go (or the
Rust collaboration server) or not at all. The site Worker's own reads of
`/api/public/` skip the zone's rate-limit phase (a same-zone subrequest goes
straight to the origin), so the edge counts each visitor once, by the
request they send.

The collaboration server limits its own writers apart: each user's SYNC,
awareness, query and stateless messages, over every socket and draft send, take from an
update allowance (a burst, then a rate, in messages and bytes; the step 1
and query answers the room encodes for them are charged by their bytes), a
user over it or sending an update over 8 MiB or a stateless message over
4 KiB is in a timeout instead of disconnected, an update that takes too much
memory decoded is let go or refused, and sockets per client address, joined channels per user and
awareness client ids per channel and room are capped
([plate-editor.md](frontend/plate-editor.md#connection-lifetime-and-refusals),
metrics above).

The edge cannot express "200 AI requests an hour for this Clerk user" because
it never sees the identity. `server/internal/ratelimit` uses Redis GCRA so
limits hold across replicas — the in-process counters it replaces only ever
worked with one.

**Base class** (`Authenticated` in `ratelimit.go`): every signed-in request
takes one bucket per user (`user:<id>`), shared by all their tabs and devices,
180 a minute with a burst of 180; a route class comes on top of it, not
instead (the share page class replaces it). Epo lowered it from 300 on
2026-12-01, once the browser's per-item fan-outs were cut to one request per
action (an upload wave's ingest polls, a note's image resolves, a selection's
list refetches, a saved mark's refetches) and external agents were to share
it: browsing peaks under 70 a minute
([browser request rates](../bench/gateway/reports/2026-12-01-browser-request-rates.md)).
Signed-out callers take the anonymous class, 60 a minute per address.

**Route classes** (`middleware.go`): request cost across this API varies by four
orders of magnitude. Listing workspaces touches one index. A chat turn gets
12 responses before its first write, 4 tool calls per response and 160 per
turn (`pipeline/pipeline/retrieval/limits.py`). Provider completion,
compaction, embedding, and cumulative input counts are telemetry. AI routes
(`/chat/stream`, `/generate`, Make a quiz's start (`/extractions`), question checks (`/check`: a
quiz's, a review session's, the bank's, one question each; Epo 2026-10-25
keeps them here, since a learner does not check 15 questions a minute)) are 200/hour with burst 15, plus
a 15/minute short-window guard so a scripted loop trips immediately. Ghost
text (`/ai/copilot`) has its own 120/minute
class so typing in the note does not consume the chat allowance. Upload
routes (a browser upload's create, which the upload itself needs, and the
import routes) carry a tighter budget on top of the general one, and so do the
browser's editing incident reports (`/api/edit-incidents`, 60/hour with burst
20; a working client sends a few an hour) and browser thumbnail captures
(`/api/files/{id}/thumbnail`, 60/hour per user, beside the handler's one per
file per 60 s; [thumbnails.md](thumbnails.md#browser-captures)). A create
takes the upload budget in its handler and, past it, answers 429
`upload_wait` with how long to wait (`waitMs`, `Retry-After`), which the
browser waits from its own clock and sends then (Q282, amended by Epo 2026-12-02: "wait until T";
backend-storage-quota § reservations and clones); an import past it answers
429. Chat voice
input (`/api/workspaces/{id}/voice-transcriptions`) has its own class, 60/hour
with burst 6 (`ai_rate_limited` when spent): a few recordings a minute from a
person talking, apart from the chat allowance the turns they send then use.
Starting a review session (`GET /api/workspaces/{id}/review`, which reads and
scores every quiz and set in scope) and its start dialog's question count
(`GET /api/workspaces/{id}/study/question-count`, the same reads) have their own
class, 60/hour with burst 10; continuing one is not counted.
Credits remain the money bound; these limits only stop abuse patterns.

The rate-limit audit (Epo 2026-10-24) added these classes:

| Class | Routes | Limit | Key |
| --- | --- | --- | --- |
| Integration | `/api/integrations*` and `PATCH /api/me` (each reads Clerk, whose Backend API limit the whole instance shares) | 30/minute | user |
| Stripe session | subscription Checkout, top-up, card setup, portal, portal cancel (`checkout_limit`) | 10/hour | user |
| Share page | every GET or HEAD under `/api/public/{kind}/{token}/`, direct or through the site Worker (instead of the base class) | 300/minute (Epo 2026-10-24, Q244) | visitor and share token |
| Bank comment | `POST /api/bank/questions/{id}/comments`, each a notice in the maintainers' 4-hourly digest ([question-bank.md](question-bank.md#comments)) | 120/hour, burst 20 (Epo 2026-10-24, Q314) | user |
| Assignment | `POST /api/workspaces/{id}/assignments` and `POST /api/assignments/{id}/publish`, each an update to every member's To do | 60/hour, burst 20 (Epo 2026-11-10) | user |

The Integration class counts by method and path; the limiter never reads a
body. Import routes take the upload and the integration budgets. Clerk's
OAuth tokens and connected providers are kept in process for 3 minutes per
user (a token never within a minute of its expiry, and not at all without
one); a disconnect and every Clerk `user.*` webhook drop the user's entries.
Stripe Checkout pages for the same top-up amount or card setup are handed out
again while they have 5 minutes left and Stripe still reports them open (one
status read; a completed or expired page is dropped and a new one made), and
invoice lists are cached for 60 s per customer, and any signed Stripe event
about the customer (an invoice created, finalized, paid, failed or voided, a
Checkout completed) drops its list, so a payment shows at once. The cache
lives in the one API process each environment runs. Every top-up or card click takes the
Stripe session bucket, the reused ones included.

**Share reads per visitor and page** (Epo 2026-10-24, Q244). A GET or HEAD
under `/api/public/{kind}/{token}/` takes one bucket keyed by visitor and share
token together, 300 a minute, in place of the base class (one charge per
read): a signed-in visitor by user id, a signed-out one by address (IPv6 by
its /56). A token that is not a share link signed with `SHARE_LINK_SECRET`
counts in the base class instead, so a made-up token gets no bucket of its
own (Q308). The site Worker's reads reach the origin without the visitor's
address, so the Worker signs it: `X-Capy-Share-Read: {unix}.{address}.
{base64url HMAC-SHA256(SHARE_LINK_SECRET,
"share-read:v2:{unix}:{address}:{path}")}`, the address being the visitor's
`CF-Connecting-IP` (`workers/site/shareRead.ts`). Go trusts the address only
when the header verifies for that path within a minute of its clock and the
address parses as an IP (`ratelimit.signedVisitor`); an unsigned, forged,
stale or other-path claim counts by the request's own address. A visitor's
direct read and the Worker's read for them share the bucket. A shared page's
checks keep the anonymous class. At the edge,
the shared pages (`/share/`, `/w/`) get a Managed Challenge past 600
requests a minute per address (Epo 2026-10-24, Q324;
[deployment-runbook.md](deployment-runbook.md) § rate limiting rules). Workers Cache entries are
unchanged (each query string keeps its own).

Signed-out callers are keyed by `CF-Connecting-IP`, an IPv6 address by its
/56 and IPv4 by the address (`obs.ClientAddress`; Epo 2026-10-24, Q246): the
anonymous limiter and signed-out share reads. `Retry-After` is rounded up, so a client that
waits exactly that long gets through.

**Waiting instead of an immediate 429** (Epo 2026-10-24, Q268;
`ratelimit.MaxWait`, `server/internal/ratelimit/wait.go`). A refused bucket
names its GCRA retry-after; two kinds of request wait for it when it ends
within 10 s:

- A chat send (`POST .../chat/stream`) whose AI or AI-burst bucket refuses
  opens its stream, sends `{"type":"phase","phase":"waiting_limit"}` after
  `start`, waits, takes the buckets and runs the turn
  (`ratelimit.PendingWait` in `chatStream`). Past 10 s it answers 429 before
  any stream; a wait that runs out (another request took the slot) ends the
  turn with an in-stream `ai_rate_limited` error. A stop ends the wait. The
  base bucket never waits.
- An answer check (a quiz attempt, the review and bank checks, a shared
  page's check) waits for every bucket it spends
  behind its normal spinner, then is graded or answers 429.

Every other limited route answers 429 at once, and nothing retries a 429
automatically (L12): an upload past its class is told when to send
(`upload_wait`, Q282), and only an import request keeps the browser's retry
(`sourceImport.ts`). The pipeline's wait for an
AI process slot is the other half of the contract: it sends
`{"type":"phase","phase":"waiting_capacity"}` while it waits (up to 60 s, Q293) and
ends the stream with the in-stream `provider_busy` error when the wait runs
out. The chat trace shows both phases as the same row, the thinking hourglass
with "Waiting" (Epo 2026-10-24, Q300: limit copy says what the
user sees and can do, not slots, limiters or vendors).

**Never limited:** `/webhooks/*`. Stripe and Clerk deliver subscription and
identity changes there, and a 429 becomes billing state that silently drifts.
They authenticate by signature and both providers apply their own delivery rate.
At the edge they skip the security rules only from the providers' published
addresses.

The secret-authenticated service routes `/api/internal/*` and
`/internal/collaboration/*` also bypass the user/IP limiter. Their callers
use the private network; on the public hosts the edge blocks both paths
([deployment-runbook.md](deployment-runbook.md#2-cloudflare--rules)). Collaboration
bootstrap, access checks, saves, publication and note projection share a service
IP and must not consume one anonymous caller's 60/minute allowance. Their
service-secret checks, per-file authorization and ingest admission gates still
apply. Public file session/token/process routes retain their normal user limits.

**Unlimited routes refuse before reading** (Epo 2026-10-19). Nothing limits
these routes, so a caller without credentials must not cost a body read or a
large answer:

- `internalSecretFirst` (`server.go`) checks `X-Collaboration-Secret` for
  `/internal/collaboration/*` and `X-Pipeline-Secret` for `/api/internal/*`
  before anything reads the body (Huma decodes and validates a body before the
  handler runs), and answers 401 otherwise. Callers with the secret get one
  150 MiB body cap, the largest any internal route takes; a route with a
  tighter bound keeps it (study progress 4 KiB; an agent's file, the largest
  plan file in base64).
- The errors Huma builds about a request (each names a `location`) carry no
  `value` and number at most 10 (`trimRequestErrors`); typed errors keep
  their value.
- `/webhooks/clerk` and `/webhooks/stripe` read at most 1 MiB before the
  signature check (413 past it); the unsubscribe form reads at most 4 KiB.
- Boot refuses a `CLERK_WEBHOOK_SECRET` that is not a Svix signing secret, so a
  typo does not fail every delivery after reading it.
- `POST /api/internal/source-changes/resolve` checks in Go that the actor can
  read the named workspace and the file is in it before it forwards to the
  collaboration authority.

**Concurrency, not just rate**, bounds chat abuse: one stream runs for minutes
and drives an agent loop the whole time, so a requests-per-hour budget alone
still allows arbitrary parallel spend. `BeginProviderSession` counts open
non-ingest leases in Postgres (cap 5). A replica that dies mid-stream leaves a row the
sweeper releases after 30 minutes. Ingest
concurrency is the separate cap of 20 above, not this one.

The retrieval process bounds itself behind those per-user caps (Epo
2026-10-24): at most 64 model calls in flight, each holding its slot for its
request, response and settlement only, so a turn running tools holds none; at
most 96 chat turns and generate requests in progress (48 on UAT), a ceiling
from a memory measurement (Q338, Q343). Past either, a chat waits up to 60 s
in arrival order (its stream sends the `waiting_capacity` phase on each wait
and the planning phase when the slot arrives, or the in-stream
`provider_busy` error if the wait runs out) and a generate or editor AI
request answers the existing 503 `provider_busy` with `Retry-After` at once,
the editor routes before starting a response (Q359). Model-call
admission holds the model-wide lock for one conditional insert, and a call's
lease goes with its settlement. Deck scripts, renders, captures and Office
picture decodes run on a pool of two threads of their own
([agentic-retrieval.md](agentic-retrieval.md#process-capacity)).

**Per-model outbound concurrency** bounds what reaches a provider.
`model_capacities` stores `concurrency_total` per provider/model,
independently of versioned `model_configs`. Ops exposes the required field in
the model form, including for existing embedding models; capacity-only edits
do not create a catalog version. A row's capacity is keyed on its catalog
identity, shared across its versions (GLM's `zai:`, `relace:` and `tencent:`
rows went with it in migration `0222`). Each environment's database holds its
own limits; no capacity values are seeded across environments except the ones
migrations name (0731 and Muse Ember), so set the rest in Ops before traffic.
An enabled platform model missing capacity or a provider credential has a
clickable warning icon in the registry. It opens a dialog listing the missing
configuration for that model.

**One line per model** (Epo 2026-11-04). The total is the model's whole
capacity, shared by every use with no reserve: when one use has more requests
it simply gets more. Require total > 0. Every admission attempt reads the
capacity row with `FOR SHARE` in the transaction that creates the pre-call
`provider_calls` row and takes its `provider_capacity_leases` lease. Capacity
updates wait for an admission transaction to finish; subsequent attempts see
the committed limits immediately, without a restart or the catalog's
ten-minute poll. Lowering a limit leaves existing calls running and blocks new
admissions until usage falls below the new limit. Missing capacity raises an
explicit configuration error before a call row or provider request is
created.

A call goes straight through, lease and row in one transaction, only when the
gate has room and nobody waits in the model's line. Otherwise it waits its turn
in that line, which every caller shares: chat, generate, the editor's AI and
ghost text, embeddings and reranks, and the ingest calls on the ingest host.
The line lives in Postgres (`provider_capacity_waiters`, migration `0144`), so
the app and ingest hosts share it as they share the leases. Each waiting call
has a row naming its requester, the user (`user:<id>`) or, for an ingest
session, the job (`job:<session>`); every lease names its requester too.
Turns go round-robin by requester: a call's turn is its requester's leases on
the gate plus its place among that requester's waiting calls, ties in arrival
order, and the free units go to the first calls (`db.admit_line`, under the
model-wide lock). So a 40-part grading run or a big ingest job holding the gate
cannot crowd out one ghost-text call: that call, its user's first, comes
before the job's next one, and two sessions of one user count as one
requester. Each call is one request, every chat turn after a tool call too.

In each process one pump per model (`limits.ModelLine`) asks for the turns of
all of that process's waiting calls at once: every 0.1-0.3 s, at once when a
call on the model ends there, and when a call leaves. A turn's lease is
granted under the call id in the same statement that removes its row, and the
call then opens its `provider_calls` row; a call that fails before that frees
the lease. The pump renews its rows every 2 s and a row lives 6 s, so the calls
of a process that died stop holding turns within seconds. A call waiting in
line gives back its process call slot (review M2) and takes one again, in the
slots' own order, when its turn comes. A chat call shows the waiting status
meanwhile and leaves the line on Stop or a dropped hop, starting nothing.

The wait is bounded as chat's always was: an interactive call waits up to
`CHAT_SLOT_WAIT_S` (60 s), past its three-second busy-retry budget; a rerank
only its search's 5 s, after which the search keeps fused order; an ingest
call its 120 s retry budget, after which the job re-pends as before. Past the
bound the call fails as `provider_busy` (`accounting.GateFull`); an
interactive call, chat included, is not tried again. Waiting in line is not a retry: the line
holds the call before anything is sent. The Go
gateway's pipeline client allows a synchronous call 90 s (`SyncTimeout`: the
line's 60 s plus the 30 s it had before), so a generate or ghost-text request
that waited out the line answers `provider_busy` instead of a timeout. A call
with no deadline (an audio transcription task) is busy at once when it cannot
go straight through.

Leases use the call id and receipt deadline and are released when the call
ends. The VLM read of text-less document pages has no gate of its own (Epo
2026-11-04, replacing the `vlm_page` gate and `CAPY_VLM_PAGE_CAPACITY`): it
leases the captioning model's row and waits in that model's line, round-robin
by job, with ghost text, captions and every other call on it. One job still
sends at most `CAPY_VLM_PAGES_PER_JOB` reads at once.

Before enabling traffic, configure the environment's limits in Ops. The opt-in
`deploy/model-capacities.sql` fills only missing rows: DeepSeek Flash 40 (on
DeepSeek's API, whose account allows 2500; Epo 2026-10-29; it defaults no slot
since migration `0222`, direct DeepSeek serving web search alone), OpenRouter DeepSeek V4
Flash 0731 32 (which migration `0222` also sets where none exists), V4.1 Flash 1214 84 (Make a quiz alone; migration `0220` copies
1017's row where one exists) and V4.1 Flash 1017 84 (Epo 2026-11-04, raised from 40 with 20
kept for interactive calls: Wafer took 100 grading calls at once with no error,
its latency doubling from about 60 in flight, and InferenceNet takes the
overflow past about 100; the shared OpenRouter account's 100 is split
production 84, UAT 16, local development not counted; page reads count in it),
Muse Ember 1.1 64 (chat's default;
set by migration `0221`, Epo 2026-12-15; the free Meta
endpoint took 32 to 256 grading calls at once without a refusal on 2026-12-15,
though from 64 some slowed to about 16 tokens a second), Qwen embedding 200, Alibaba
qwen3-rerank 64. Existing settings remain, so an environment that already has
rows changes them in Ops. DeepSeek and DeepInfra totals follow their published
account/model concurrency limits. GLM had 150 (decision 2026-10-21) until
migration `0222` removed it. A model's 429s appear under Health "Busy models". An
interactive 429 fails at once with the busy message when its `Retry-After` is
past the 3 s interactive retry budget; ingest calls wait and retry within
their 120 s budget. See the script for assumptions and official sources; split
capacities when environments share a provider account (the OpenRouter account
is shared, and sized for production).
Migration `0010` copies any configured Flash Vision capacity to its new identity.
Health shows attempts abandoned on a provider 429, 503 or 529
answer per provider and model over the last hour, and the usage explorer's
provider-attempts table shows every attempt (applied, abandoned, busy, open) by
provider and model for the selected range; the pre-call row carries
the provider and model so abandoned attempts are attributable. A gate
refusal writes no call row and is not counted.

**Redis failures fail open, except AI and uploads.** While the limiter's
Redis errors, the AI and upload classes (and the import routes, which take
the upload bucket) answer 503 `rate_limit_unavailable` with
`Retry-After: 5`: those are the classes whose requests spend money or GPU
after the answer. Every other class lets the request through, since a
limiter outage must not become an API outage; the edge covers only
`/api/public/`.

**Server timeouts.** The gateway's `http.Server` reads a request's headers and
body within 1 minute, writes an answer within 5 minutes and closes idle
connections after 2 minutes (`httpapi.NewServer`). A chat stream, an
AI command, the event stream and an allowed upload extend their own
deadlines once admitted (`extendDeadlines`). A cloud import's content
stream has an upload's body deadline for the plan's file cap (30 s plus the
cap at 100 KB/s, at most 5 minutes); its provider client bounds only the
dial, TLS and response headers, so a slow browser does not cut it. The chat
stream body is capped at 128 KiB before it is decoded (413 `query_too_long`).

**Request logs.** A 5xx whose client went away first is logged at WARN, not
ERROR, so aborted streams do not page.

Disabled under `APP_ENV=e2e`, where Playwright drives hundreds of requests per
second through a handful of fixed users.

---

## 7. Operator access

`operators` — membership is the entire authorization model, and there is
deliberately **no API that grants it**. Rows are inserted by hand against the
database. An escalation path reachable from the product would make every bug in
the product a path to everyone's data.

The standalone service at `ops.capynotebook.com` adds two identity gates before
that membership check. Cloudflare Access signs the edge assertion, which the
origin verifies against the team JWKS with issuer and audience checks. It
protects both static files and `/api/ops`. The static shell then starts Clerk.
Every Ops API request carries a Clerk bearer token, whose subject must match an
`operators` row and whose `azp`, when present, must be the Ops page's own origin
(`OPS_ORIGIN`, Epo 2026-10-21), so a token minted for the main app is refused.
Access and Clerk remain independent gates; their email addresses do not have to
match.

Each accepted API request calls `touch_operator_seen`. That write is
best-effort. A failure is logged and sent to Sentry with the request `trace_id`
and operator `user_id`, but the authenticated request continues. Activity
tracking must not turn a usable dashboard into an outage.

Operator membership does not override product account locks. Deleted,
suspended, and deletion-pending users are denied even while an `operators` row
remains. Over-quota grace and frozen states retain ops access because they are
storage restrictions, not identity revocations.

Routine reads and the last-seen function use `capy_ops`. That role has no access
to message bodies, file bodies, email payloads, job payloads, or usage
metadata, and it cannot update `operators` directly. The shared
`capy_ops_admin` pool opens lazily after a `write_registry` or
`execute_reconciliation_job` token check. It contains the restricted registry
grants and can execute `request_reconciliation`; that function checks
`ops_permissions` again before it inserts a pending storage or Stripe run.

The user detail page's recent usage table offers a tool-call disclosure once per
trace. `ops_assistant_turns.tool_calls` projects existing assistant activity into
ordered tool names, details capped at 240 characters, and outcomes. Narration,
raw arguments/results, errors, effects and private conversation evidence stay
outside this view. It adds no table or tool-history storage; incomplete turns
may have only the activity that the gateway managed to persist.
Older activity with only a `status` uses the same outcome mapping as chat history.
The usage query selects its 50 rows first, then fetches tool details for their
trace set once, rather than scanning assistant messages separately for each call.
Browser sessions never receive database credentials. Read endpoints require
`read_all`. Tokens are rows on `ops_permissions` keyed by `operators.role`;
the two database login roles stay deploy-time DSNs. Startup validates both role
contracts. Broad owner/gateway credentials, customer-content reads, direct
operator-table updates, direct reconciliation queue writes, column-level
`INSERT`/`UPDATE`/`REFERENCES` grants on the read role, and registry DELETE
privileges fail startup. The admin check enumerates every public relation and
rejects every table-level write or unexpected column-level write outside the
documented registry allowlist. Required column-level `SELECT` grants remain
allowed.

The Library section (`/api/ops/library`, `read_all`) is a third pool, opened
lazily from the optional `OPS_LIBRARY_DATABASE_URL` on the first library
request. It reaches the shared knowledge library on the ingest host, not an app
database, so it skips the app role contract: that schema belongs to the library
loader (`pipeline/pipeline/retrieval/library.py` owns `LIBRARY_SCHEMA`) and
ships its own `capy_library_reader` role. Because the library is on another
host, an unreachable one answers its own routes 503 `library_unavailable` and
leaves every other page working; startup never waits on it. Without the
variable every library route answers 404 `library_unconfigured`. The nav entry
is shown to every `read_all` operator either way, and the page itself reports
the unconfigured state. The section
is read-only by design — the live counts, books with their version history and
receipts, subjects (`/subjects`: the fixture's id, area and label with the
topics and tagged excerpts the library holds under each) and topics with their
`subjectId` and excerpt counts by role (the Topics tab shows the subject as a
column and filters by subject), a filtered excerpt browser paging
50 at a time, excerpt detail with chunk, figure and parser/chunker locators,
model runs, and a per-book JSON export of the current version whose sha256
travels in `X-Capy-Export-Sha256` so another reviewer can verify the bytes
they were handed. Older versions keep only their version rows and receipts
(a publish retires the previous version), so the Books tab lists them without
an export. Every query follows the book's current content; every query is
bounded; no route mutates.

`operator_audit_events` is the chronological record of accepted Ops mutations.
Registry saves and manual reconciliation requests append an actor-role snapshot,
target, outcome, request trace id, and safe summary in the same transaction as
the action. A missing audit insert therefore rolls back the mutation. Database
triggers reject row changes and truncation. The actor id is durable text rather
than a user foreign key, so account deletion does not remove attribution.
Reconciliation execution status and repair details remain authoritative in
`reconcile_runs` and `reconciliation_report`; the audit row links to the run
instead of copying its lifecycle. Application logs and Sentry retain debugging
details but are not the audit record.

Dashboard aggregates and charts read indexed, bounded `usage_events` ranges.
Overview is fixed to the current UTC month and cached in-process for 30 seconds;
the usage explorer allows current month, current quarter, current year, or a
custom range of at most 366 inclusive days. Month and quarter use daily buckets;
year and longer custom ranges use monthly buckets. Each response carries one
`dataAsOf` timestamp so live rows are not presented as a periodic snapshot.
Provider/model grouping uses the catalog provider, model slug, and version as
the primary billing identity; the provider/model the call reported is shown as
secondary diagnostic data. Every current route reports its catalog pair
(before 2026-10-20 GLM rows were observed as `relace/glm-5.3-flash`).

The header's refresh button refetches all active Ops GET queries. It never
calls an LLM provider, the parser, or Stripe and it never starts reconciliation.
Every mounted Ops query polls its database-backed endpoint every 30 seconds,
including overview, health, user lookup, user detail, usage reports, registry,
audit history, and reconciliation. Hidden routes do not keep polling. LLM usage
is event-driven: it appears after the provider response settles into
`usage_events`, not after a separate provider usage poll. The UI labels that
timing on usage views. Reconciliation has its own page because its job output is
periodic. That page separates controls, run history, and sparse repair or
failure reports from live system health.

The health screen joins assistant turn status, reservation status, provider
attempts, and ledger events. It separates active streaming turns, stale or
incomplete turns, failed/aborted terminal turns, and abandoned provider
attempts; the latter shows the eventual turn outcome so recovered retries are
not mislabeled as terminal failures. It also flags completed turns without an
applied LLM call, applied calls without their atomic usage event, and LLM or
embedding usage rows without the provider-call row that authorized them.
`messages_ops_assistant_idx`, `provider_sessions_trace_idx`,
`provider_calls_reservation_idx`, `provider_calls_context_idx`, and the usage
event indexes keep those live queries bounded. The Ops database role still has
a statement timeout as a final guardrail.

---

## 8. What is still not visible

Worth knowing before trusting a dashboard:

- **Exact shared-CPU attribution.** `parse_cpu_milliseconds` measures the child
  that owns one document, including Office-converter children. Shared layout
  helper work appears in host saturation, not in a guessed per-job split.
- **A parser failure before artifact publication.** A completed local artifact
  carries a recoverable receipt even if its HTTP response is lost. A process
  crash or hard timeout before publication can still consume CPU without a
  page receipt because no trustworthy completed page count exists.
- **Provider-side retries.** A provider that retries internally bills once and
  reports once; a client-side retry of a standalone image caption bills twice
  and reports twice, correctly.
- **Page captures in context telemetry.** `provider_calls.context_*` and the
  turn's `estimatedInputTokens` count an attached `capture_page` JPEG by its
  28-px patch estimate (about 2,240 for a 1568×1120 render), not by its base64
  text, taken from the capture's record instead of decoding the image again;
  the provider's reported input is the billed figure.
- **Cached input tokens.** Ops shows cached-read and cache-write tokens when the
  provider proves them. Missing or anomalous cache detail is charged as normal
  input, so the safe failure direction is an overcharge relative to cache cost.
- **B2 egress.** Presigned URLs are fetched by the browser directly; the gateway
  never sees the transfer. Only B2's own reporting has it.
- **Abandoned or post-byte failed calls.** The pre-call row and estimated
  context remain, but a provider failure may not expose final token usage. Real
  provider spend can therefore exceed the ledger; health shows these attempts.
- **Context composition accuracy.** Providers report total input, not the three
  local categories. The estimator counts each message's provider-shaped JSON
  (CJK characters one token each, other characters three to a token) once, when
  the message enters the loop's history, and keeps it on the message
  (`accounting.keep_tokens`; counted again if the message changes): a request
  sums those plus its tool schemas, so no model call walks the whole context
  on the event loop (Epo 2026-10-24, Q238; counting version 3). It is useful
  for trends and window pressure, but the actual-minus-estimated delta must
  remain visible and the categories must not be treated as invoice data.
- **The gateway's in-process event stream cap** (10,000 global / 7 per user)
  is still per-replica and unrelated to the Redis limiter. `GET /api/stream`
  is the one SSE stream a tab holds: streams do not hold a Redis connection
  each — one `PSUBSCRIBE ingest:*, notif:*` per process fans out in memory
  (`server/internal/httpapi/fanout.go`), and workspace tree changes reach the
  same fanout from one Postgres `LISTEN workspace_tree` connection per process
  (raised by the `files`/`materials` triggers in migration 0004 for every
  column the lists return, the `hidden` flag included since 0189, and for a
  canvas, which sits in no workspace, as a `materials` change of the workspace
  it names, its sharing included; while that
  LISTEN is detached, workspace streams are refused with 503 and `workspace
  tree listener stopped` is logged) — so the remaining ceiling is the
  container's open-file limit. Access is re-checked at the 25 s ping, not the
  generate and editor-AI streams' 5 s live context (chat turns run none). A refusal logs `event stream refused at
  capacity`; the browser shows the reconnecting banner and retries with
  backoff, with no polling fallback, so nothing else surfaces it.
- **Reindexing a workspace into a different embedding model.** Not implemented,
  deliberately: see [agentic-retrieval.md](agentic-retrieval.md).
- **Retrieval quality per language.** Visible only through `rag_search_events`
  (one row per `search_workspace` call, features and ids, no text; see the
  search telemetry section of [agentic-retrieval.md](agentic-retrieval.md)).
  It is not in `usage_events` and has no ops page yet; query it directly.
- **Ingest retries.** Each published parse fingerprint has one idempotent page
  charge, including work followed by later-stage failure. The creating job can
  recover the receipt from the local bundle; a concurrent job reusing that
  bundle before its ingest finishes is not billed for the parse. Caption-cache hits likewise avoid a second vision
  charge; a retry that re-embeds is still billed for that new provider call.
  A stream of lease-reclaimed jobs after a worker crash can still over-count
  if the original process was alive and writing. Heartbeat + a lease well
  above typical duration is the mitigation.

Ingest enqueue used to be listed here as two fail-open billing holes and now
fails closed instead, which is worth knowing because the failure is visible to
users. `ingestJobPayload` returns an error — and `CreateAgentFileOperation` /
`uploadSource` roll back their transaction — when there is no
`actorUserId`, no registry, or no resolvable ingest/vision default. The worker
does the same at claim time: `_account_allows_ingest` refuses a job with no
actor, and a job whose pins do not resolve is failed with
`stage=ingest_job_pins` rather than run. So an upload can now fail where it
previously succeeded, and the cause is registry state, not the file.

The reasoning: the alternative was the most expensive path in the product
(document parsing, captions, embeddings, three summarization passes) running against
whichever defaults the worker happened to hold, settling at those rates or at
nothing. An upload the user can retry is recoverable; unpriced work is not, and
the likelihood grew every time the registry was reconfigured.

---

## 9. Environment variables

| Variable | Services | Notes |
| --- | --- | --- |
| `SENTRY_DSN` | gateway, retrieval, worker, collaboration | empty disables |
| `VITE_SENTRY_DSN` | SPA | separate DSN, it is public |
| `SENTRY_TRACES_SAMPLE_RATE` | gateway, retrieval | default `0.1` |
| `RELEASE_SHA` / `VITE_RELEASE_SHA` (Ops) | all | ties errors to a deploy |
| `VITE_POSTHOG_KEY` / `VITE_POSTHOG_HOST` | SPA | empty disables |
| `LOG_FORMAT` | all | `json` \| `text` |
| `LOG_LEVEL` | all | default `info` |
| `CORS_ALLOWED_ORIGINS` | gateway | comma separated exact origins; never `*`: empty answers no cross-origin request, and outside development and e2e the gateway refuses to boot when it is empty or contains a `*` |
| `COLLABORATION_ALLOWED_ORIGINS` | gateway, collaboration | the gateway accepts a Clerk session token only when its `azp` is one of these; with Clerk on outside development and e2e it refuses to boot when the list is empty |
| `MCP_HOSTS` / `MCP_RESOURCE_URL` / `MCP_CLERK_ISSUER` / `MCP_LINK_SECRET` | gateway | the MCP endpoint's hosts, resource URL and Clerk issuer (`openwiki/mcp.md`): all three or none, else the gateway refuses to boot, and with them the download links' signing key (at least 32 characters); `/mcp` runs outside the global limiter |
| `RATE_LIMIT_DISABLED` | gateway | forced true under `APP_ENV=e2e` |
| `RATE_LIMIT_AI_PER_HOUR` | gateway | overrides the default 200; 15/min burst and editor 120/min are code-only |
| `CAPY_INTERACTIVE_PROVIDER_TIMEOUT_S` | retrieval | wait for an interactive stream's first event, whole-call bound for non-streaming interactive calls other than query embeddings (30 s, code-only); default 15 |
| `CAPY_INTERACTIVE_STREAM_IDLE_S` | retrieval | silence allowed once an interactive stream has started; default 120 |
| `CAPY_INTERACTIVE_STREAM_MAX_S` | retrieval | whole-stream backstop; the interactive receipt window is this plus five minutes; default 600 |
| `GATEWAY_URL` / `PIPELINE_SECRET` | import worker, parse coordinator | the gateway's private URL and shared secret: `/api/internal/import/*` for the import worker, `/api/internal/files/convert` (a converted legacy Office file's handoff) for the parse coordinator; the gateway's empty `PIPELINE_SECRET` disables Drive imports and refuses the handoff (401), which fails the legacy file |
| `CAPY_IMPORT_JOB_TIMEOUT` / `CAPY_IMPORT_DOWNLOAD_HOSTS` | import worker | per-attempt transfer budget (600 s) and the provider download host allowlist |
| `SENTRY_DSN_GATEWAY` / `_RETRIEVAL` / `_WORKER` / `_COLLABORATION` | compose | mapped onto each process's `SENTRY_DSN` |
| `SENTRY_DSN_OPS` / `VITE_SENTRY_DSN_OPS` | ops | separate operator-service project; empty disables |
| `OPS_DATABASE_URL` | ops | `capy_ops` read/auth role; routine reads plus execute-only last-seen update |
| `OPS_ADMIN_DATABASE_URL` | ops | lazy `capy_ops_admin` pool; restricted registry writes and reconciliation requests |
| `OPS_CF_ACCESS_ISSUER` / `_AUDIENCE` | ops | required Cloudflare Access verification values |
| `OPS_CF_ACCESS_JWKS_URL` | ops | optional; defaults to `<issuer>/cdn-cgi/access/certs` |
| `OPS_ORIGIN` | ops | the Ops page origin, the only `azp` accepted on a Clerk session token (one without `azp` passes); required with Clerk outside development, where it must be a lower-case `https` origin without a default port; deployments set it from `DEPLOYMENT_OPS_URL` |
| `OPS_ACCESS_DISABLED` / `OPS_AUTH_DISABLED` | ops | fail-closed defaults; bypass requires explicit unsafe development mode |
| `OPS_UNSAFE_DEVELOPMENT` | ops | allows owner DSNs/auth bypasses only when `APP_ENV=development`; false by default |
