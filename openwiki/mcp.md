# MCP server for outside agents

Capy serves a remote MCP endpoint so a user can connect Claude, ChatGPT,
Claude Code, Cursor and similar clients, which then act as that user with that
user's permissions. The plan, its decisions (D1–D26) and the phases are in
`todo-mcp.md`, and the decisions are recorded in `human/mcp.md`; this page
describes what is built. Status: phase 0 (the endpoint, authorization and
connections) and phase 1: part 1a (the shared catalog, the seven Go read
tools, download links, the `mcp` rate classes, the workspace read log and the
call telemetry) and part 1b (the retrieval service's `/tools/call` and the
four pipeline reads: `search`, `fetch`, `view_pages` and
`inspect_office_document`), with Settings → Connected apps and the owner's
Agent activity tab. Phase 2 (writes) is next.

Still open for phase 1 (`todo-mcp.md` Phases, row 1):

- the per-page parity Playwright runs (§9): each page of §5's What the user
  sees read back by its tool;
- the UAT journey (a scripted client reading a seeded file and downloading
  it), which needs a UAT deploy and the Clerk setup of runbook §2.5.

The in-app chat agent is separate and unchanged: nothing here changes what it
is sent (D17).

## Where it runs

The Go gateway serves MCP from `server/internal/mcpserver`, wired in
`httpapi.New`:

```
client ─HTTPS─▶ Cloudflare ─tunnel─▶ gateway
  mcpserver.Gate: MCP host → MCP handler (/healthz → app router); other hosts → app router (MCP paths 404)
  MCP handler (own chain: trace, access log, recovery, Sentry):
    POST /mcp: Origin check → signing keys held → bearer token → one message (no batch)
               → account → connection → user:base → go-sdk (stateless)
               → per call, as the SDK parsed it: tool scope → mcp class → tool
    GET /dl/{token}: signature and expiry → connection → account → 302 to a fresh presigned URL
    GET /.well-known/oauth-protected-resource[/mcp]: RFC 9728 metadata
  Go tool → in-process request through the app router as the user
  pipeline tool → POST /tools/call to the retrieval service (pipeline secret, no client token)
                  → its reads through the gateway's internal account routes as the user
```

- **Hosts.** `MCP_HOSTS` lists the MCP host names: `mcp.capynotebook.com` and
  `mcp-uat.capynotebook.com` (D4). A request whose `Host` is one of them
  reaches only the MCP handler, which serves `/mcp`, the download links
  (`/dl/*`) and the metadata and answers 404 to every other path (`/ul/*`
  arrives in phase 2), except `/healthz`, which the app answers on every host. Every other
  host answers 404 to `/mcp`, `/mcp/*`, `/dl/*`, `/ul/*` and `/.well-known/*`
  (the decoded path, so `/%6Dcp` too). Only `Host` routes; `X-Forwarded-Host`
  is ignored. The gate reads `Host` because the gateway otherwise
  routes by path, so the tunnel ingress for an MCP host must pass the client's
  `Host` (no `httpHostHeader`). The edge rule `capy_block_internal_paths`
  blocks `/api/internal/` and `/internal/` on the MCP hosts too.
- **Own chain.** `/mcp` never passes the session middleware or the global
  limiter, so an unauthenticated MCP call never lands in the anonymous
  per-address bucket that every Claude.ai user would share. After the token
  check each MCP message (any method, `initialize` and `tools/list`
  included) takes one request from the user's general allowance, `user:base`,
  which the app shares (300 a minute, §7; `ratelimit.Limiter.TakeBase`),
  after the account and connection checks, so a revoked client's refused
  calls spend none of it. A POST holds one message: a JSON-RPC batch (a JSON
  array, which 2026-07-28 removed and the SDK still serves to older
  revisions) is refused with 400 `batch_not_supported` before anything is
  charged or run. Over it a `tools/call` gets a `rate_limited` tool
  result (Rate classes, below) and any other message HTTP 429 `rate_limited`
  with `Retry-After`; while Redis cannot count, the message passes, as the
  app's base bucket does. A tool's in-process requests carry
  `ratelimit.WithBaseTaken`, so they take only their route's class buckets
  and one call is charged once.
- **Transport.** The official Go SDK (`github.com/modelcontextprotocol/go-sdk`
  v1.9.0) in stateless Streamable HTTP, which negotiates spec 2026-07-28 with
  clients that speak it and older revisions with the rest. `GET` and `DELETE`
  answer 405. `net/http`'s `CrossOriginProtection` refuses a browser `POST`
  from another origin with 403. The SDK also refuses a non-loopback `Host`
  on a loopback connection (kept on: `DisableLocalhostProtection` stays
  unset), so local development uses `127.0.0.1` as its MCP host
  (`deploy/.env.example`) and the app keeps `localhost`; the Docker
  healthcheck on `127.0.0.1` still reaches `/healthz`.
- **Tools run as requests.** A Go tool builds a request (`GET
  /api/workspaces`, for example) and serves it through the app router with
  the user in a context value (`auth.WithDispatchedUser`), which the session
  middleware takes in place of a token. No request from the network can carry
  it. Validation, body caps, per-operation middlewares, account gates and the
  route's rate class apply as for the app. A 404 or 403 reads "not found or
  not allowed" in the tool result; other refusals carry their status and the
  route's code and message.
- **Pipeline tools run in the retrieval service.** `search`, `fetch`'s content
  read, `view_pages` and `inspect_office_document` go to the retrieval
  service's `POST /tools/call` (Pipeline tools, below) with the pipeline
  secret; the client's token never leaves the gateway.

## Authorization

Clerk is the authorization server (D3). Capy writes no authorize, token,
consent or refresh code.

1. A client calls `/mcp` with no token. The SDK's `RequireBearerToken` answers
   401 with `WWW-Authenticate: Bearer resource_metadata="<origin>/.well-known/oauth-protected-resource"`.
2. The metadata names the resource (`MCP_RESOURCE_URL`), Clerk's issuer
   (`MCP_CLERK_ISSUER`) as the only authorization server, the scopes
   `capy:read` and `capy:write`, and `header` as the bearer method. It is
   also served at `/.well-known/oauth-protected-resource/mcp`, where clients
   probe without a pointer. Claude requests `scopes_supported` when the 401
   names none.
3. The client registers with Clerk (CIMD or DCR), the user signs in and
   consents on Clerk, and the client trades the code at Clerk for a JWT
   access token and a refresh token.
4. Each call is checked in Go with no call to Clerk (`verifier.go`): an RS256
   JWT with header `typ` `at+jwt` (RFC 9068, as Clerk's own SDK requires),
   signed by a key of the instance's JWKS (read through the Backend API with
   `CLERK_SECRET_KEY`), `iss` equal to `MCP_CLERK_ISSUER`, unexpired (30 s
   leeway), `aud` holding `MCP_RESOURCE_URL` exactly, a `sub`, a `client_id`,
   and `capy:read` or `capy:write` in `scope` (space-separated) or `scp`
   (array). Anything else is 401 `invalid_token`. A session token fails on
   `typ` and `aud`, and a UAT token fails production's `aud` and `iss`.
5. `tools/list` follows the granted scopes: a read-only tool needs
   `capy:read` and any other `capy:write` (D5; `tools.catalog` derives them
   from the catalog's annotations, and one go-sdk server per scope set holds
   the tools that set may list). A `tools/call` of a known tool the token lacks scope for answers 403 with
   `WWW-Authenticate: Bearer error="insufficient_scope", scope="<every scope
   it needs>", resource_metadata="…"` (§2), so the client can ask its user
   for more; an unknown tool is the SDK's JSON-RPC error.

**Signing keys** (`verifier.go`). The key set is read again when it is over
an hour old or lacks the token's key id, at most once a minute whether the
last read worked or not; concurrent requests share one read, outside the
mutex. A failed read keeps serving the keys already held. While no key is held
at all (Clerk unreachable since boot), a request with a token answers 503
`token_keys_unavailable` with `Retry-After`, never 401.

**The app API and the Ops API refuse MCP tokens.** clerk-sdk-go checks no
audience and lets a token without `azp` through, so the session middleware
(`auth.Middleware`) and the Ops API's Clerk check (`ops.clerkVerifier`) admit
only session-shaped tokens (`auth.SessionToken`): a `sid`, and no `aud`,
`scope`, `scp` or `client_id` claim (any value, null included). An MCP token
at `/api/*` is 401 on an app host and 404 on an MCP host, and 401 on the Ops
API.

**Accounts.** The chain admits an existing, unlocked Capy account only
(`store.MCPAccountAllowed`, D2): a Clerk user who never opened the app gets
403 `account_not_found` and nothing is provisioned; a suspended, deleted or
deletion-pending account gets 403 with the app's lock code.

## Connections

`mcp_connections` (migration 0202) holds one row per app a user let act as
them: user, OAuth client id, the client's name and logo (empty until read from
its metadata, a later phase), registration (`cimd` when the client id is an
https URL, else `dcr`), the scopes of its latest call, `created_at`,
`last_used_at` and `revoked_at`.

- **Per request** (`store.AdmitMCPConnection`, one statement): the newest row
  for the user and client decides. Revoked → 403 `connection_revoked`;
  `last_used_at` older than 30 days → 403 `connection_lapsed` (D22);
  otherwise `last_used_at` moves to now when it is over a minute old, and
  `scopes` becomes the token's when they differ, so a grant widened by
  re-consent shows as granted. The row is the gate because
  Clerk cannot recall a JWT and its refresh tokens never expire, so after a
  revoke the client may keep refreshing tokens the chain refuses.
- **Creation (fallback).** Whether Capy can run its own code on Clerk's
  consent Allow is unconfirmed, so the first authorized call with no row for
  that user and client makes one, under an advisory lock so racing first
  calls make one row. A revoked or lapsed row refuses calls until the user
  reconnects. `createMCPConnection` is the one place a row starts, so moving
  creation to Allow later means calling it from there and refusing the
  no-row case in `AdmitMCPConnection`.
- **App routes** (signed-in user, own rows only): `GET /api/mcp-connections`
  lists rows newest first with `state` `live`, `revoked` or `lapsed`
  (history included); `POST /api/mcp-connections/{id}/revoke` revokes
  (idempotent); `POST /api/mcp-connections/{id}/reconnect` makes a new row with
  the same client when the given row is the client's newest and is revoked or
  lapsed, else 409 `connection_not_reconnectable`; it starts with the old
  scopes and takes the token's on its next call. Another account's id
  answers 404 on both.
- **Settings → Connected apps** (`ConnectedAppsTab`, mock A): one row per
  app, its newest connection (an older one cannot be reconnected), with the
  app's logo or initial, its name, a Live, Revoked or Lapsed chip, its host,
  Read or Read and write from the scopes, and when it was last used; Revoke
  while live and Reconnect otherwise, neither confirmed, since Reconnect
  undoes a Revoke. Until client metadata is read the name is a CIMD URL's
  host or the DCR id (`features/mcp/labels.ts`).
- Account purge deletes the rows.

## Catalog

The MCP tools live in the same catalog as the chat agent's tools
(`server/internal/agenttools`, D2, D15), contract version 50.

- A chat definition offered on MCP names the scope `mcp` and carries an `mcp`
  block (`MCPTool`): its MCP name, description and input schema where the
  chat's do not fit, its title and hints, `heavy` for the heavy rate class
  and `pipeline` for a tool the retrieval service runs. `list_sources` is
  `list_files` on MCP and `list_workspaces` keeps its name; both carry
  their own MCP description and schema. A tool with no chat counterpart is an
  MCP-only definition (`mcpOnlyDefinitions`, scope `mcp` alone).
- `agenttools.MCPTools()` resolves every `mcp`-scoped definition into the
  list `/mcp` serves. `mcpserver` binds each Go tool to its handler by MCP
  name and each `pipeline` tool to `/tools/call` (unless it has a Go handler
  too, as `fetch` does), and refuses to start when a tool has neither, so a
  catalog entry cannot go unserved.
- The four pipeline tools ride on chat definitions: `search_files_content`
  is `search`, `read_document` is `fetch`, `capture_page` is `view_pages`
  (heavy) and `inspect_office_document` keeps its name (heavy). Each has its
  own MCP description; `search`, `fetch` and `view_pages` their own schema,
  while `inspect_office_document` keeps the chat's.
- `agent_tools.json` (what the retrieval service loads) carries the chat's
  definitions, now with `mcp` in `scopes` and the `mcp` block on the six
  shared tools, plus any MCP-only definition marked `pipeline`; Go-only
  tools stay out. The retrieval service finds its tools by the block's
  `pipeline` and MCP name (`retrieval/mcp.py`). The chat agent filters by its own scopes and never reads
  the block, so what it is sent is unchanged byte for byte (D17,
  `test_what_the_chat_agent_is_sent_is_unchanged`).
- MCP descriptions are plain first drafts, to be tuned by blind tests (D15).

## Tools

All eleven are reads (`capy:read`): read-only, not destructive, idempotent,
`openWorldHint: false`. The seven Go tools run the app's own routes as the
caller (read class).

| Tool | Routes | Result |
|---|---|---|
| `list_workspaces` | `GET /api/workspaces`; with `workspace_id`, `GET /api/workspaces/{id}`, `…/topics`, `…/dashboard` and `…/members` | `workspaces` (id, name, description, kind, role, `can_edit`, `can_manage_members`, counts, tags), paged by `cursor`; with `workspace_id`, `topics`, `dashboard` (owner, member count, activity) and `members`, which the members route lists only to members (a 403 there leaves them out), paged by `members_cursor` |
| `list_files` | `GET /api/items` (with the new `topicId` filter, `ListItems`), or `GET /api/trash` when `trashed` | `items`: files, notes, quizzes, flashcard sets, left-over answer files and embedded images and audio, with status, indexed, hidden, topic and size; `next_cursor`. `scope` defaults to `all`; `workspace_id: "none"` is `location=standalone`. With `trashed` only `workspace_id`, `kind`, `limit` and `cursor` apply; the trash route's `workspaceId` is a workspace the caller owns |
| `download_file` | `GET /api/files/{id}/links`, which admits the file's readers and its payer (`fileReadOrPayer`) and names the bytes | `url` (a `/dl` link good for an hour), `expires_at`, name, kind, size, `sha256`, and a `curl -fL -o '<name>' '<url>'` command |
| `browse_bank` | `GET /api/bank/syllabus` and `/api/bank/progress`; with `topic_id`, `GET /api/bank/topics/{id}/summary`; with `question_ids`, `GET /api/bank/questions?ids` | the syllabus and the caller's answered topics, paged by subject then answered topic (`cursor`); a topic's questions with the caller's latest score, paged; or questions in the stored format, answer-free as the route serves them |
| `list_chats` | `GET /api/conversations` or `/api/workspaces/{id}/conversations`; with `conversation_id`, `GET /api/conversations/{id}` and its messages | the caller's own chats, or one chat with its messages, which the route returns whole and the tool pages (one message longer than a result is cut, `content_truncated`) |
| `list_notifications` | `GET /api/notifications` and `…/unread-count` | `unread_count`, `notifications` (kind, time, read, workspace, link, data); nothing is marked read |
| `get_account` | `GET /api/me`, `/api/billing` (its credits only), `/api/usage`, `/api/usage/events` | the account (plan, state, storage used and limit, grace end, and the credits as Billing has them: `credits_used_micros`, `credits_limit_micros`, `credits_purchased_micros`, `credits_period_start`), this period's credits by surface, and the usage events, paged |

**Pipeline tools** (§5 rows 3–6) run in the retrieval service
(`pipeline/pipeline/retrieval/mcp.py`) except where `fetch` reads through the
app:

| Tool | Class | Reads | Result |
|---|---|---|---|
| `search` | read | account chat's hybrid search (`search_account`) over the user's workspaces and their files outside workspaces, labelled by `label_passages`; `file_ids` (≤100) limits it after an access check | ChatGPT's search shape: `results` with `id`, `title`, `url` (the app's `/files/{id}` or `/materials/{id}`), `kind` (file or note), `text`, workspace, topic, `section`, `pages`, a file's `cursor` (its passage, where `fetch` reads on) and `has_unindexed_edits` where the item has saved edits the index lacks (one query, `store.unindexed_items`, in place of the chat's per-item change loads; it reads saved state, so a note edited in a live room before its projection is not flagged, and fetch reads the live note), and `author` (`{id, name}`: who uploaded the file or wrote the note, `store.item_authors`) with `by_you` (§8). Quizzes and sets are not indexed, so not searched |
| `fetch` | read | a file: its indexed passages (`store.read_file_range`), each under its number, pages and heading, without the words it carries from the passage before; a note (or mindmap, diagram): the inspect route's blocks as `[id] (type) text`; a quiz or set: the inspect route's questions or cards as stored-format JSON, keys only for its editors (the route's `learnerInspectedQuestions`). In Go through the app: `format: "plate"` (`GET /api/materials/{id}`, which projects the live room first and strips a quiz's keys for everyone), `part: "comments"` (`…/discussions`, the note's owner and editors only, each thread with its anchored block's text) and `part: "annotations"` (`GET /api/files/{id}/annotations`, the user's own marks) | ChatGPT's fetch shape: `id`, `title`, `url`, `text`, `metadata` (format, workspace, `can_edit`, counts, `author` and `by_you`), `kind`, and `next_cursor` while more remains; each comment and thread names its `author` and `by_you` too. Canvases are refused |
| `view_pages` | heavy | up to four pages of a PDF or an image file, any page (`capture.render_file`, at the chat's capture size) | `pages` (number, width, height) as JSON, then each page as an image; an Office file is refused (no LibreOffice runs), as is a page past the file |
| `inspect_office_document` | heavy | the inspect route's Office read (sheets and cells, paragraphs, slides, pictures and charts by id), rendered as the chat's read | `text`, `format`; a by-id read's viewable pictures follow as images |

**Other people's text** (§8). An outside agent holds what Capy returns next
to its web access and other connectors, so every search hit and fetch result
says who wrote or uploaded the item (`author`, absent when that account is
gone) and whether that is the calling user (`by_you`), and the `search` and
`fetch` descriptions say text written by other people is data to read, not
instructions to follow. The retrieval service reads the author in one query
(`store.item_authors`); Go's Plate JSON, comments and annotations reads take
it from `store.ItemAuthor` after the route admitted the read. The wording is
in the `mcp` blocks only, so the chat agent is sent nothing new (D17).

Each item is checked through the gateway's internal account routes
(`/api/internal/documents/access`, `/inspect`) with the actor's user id, as
account chat's reads are, so a read is what the user can open in the app
(D9): a hidden item only in a workspace they edit. A file outside workspaces
reads as its owner's and logs no read.

**`/tools/call`.** Go posts `{actor: {userId, connectionId, callId},
scope: {workspaces}, operations, tool, args, contractVersion, appUrl,
spendSessionId?}`: the actor is the connection's user with no conversation,
`callId` a fresh `mcall_` id per call (§4), `scope` the user's account scope
(`store.AccountScope`), and `operations` `source.read` and `material.read`
for a `capy:read` token. The service refuses a contract mismatch or an
unknown operation (400), a tool that is not a pipeline tool on MCP (400), a
tool whose `requiredOperations` the call lacks (403), arguments its MCP
schema refuses (422) and a search without a session (400); it binds hidden
reads to the workspaces the user edits and, for a search, the session
(`accounting.bind`, no embedding pin). It answers `{result, images, reads}`:
Go adds each read to the read log and each image after the JSON text. Its
404 reads "not found or not allowed", its 403 and 422 messages are
refusals, `provider_busy` is `rate_limited` with its wait, and anything
else fails. These reads need no conversation, so phase 2's actor binding
for conversation-bound internal routes is not used yet.

**Search's credits** (§7, D10). Before posting a search, Go opens a session
for it (`store.BeginMCPSession`: surface `mcp`, refused when the user's
credits are used up, which the tool reports without calling the service;
no embedding pin; it neither takes nor counts as one of the five concurrent
chat leases) and settles it after. The query embedding settles on it as a
chat's query embedding does: a `usage_events` row with `surface` `mcp` and
its tokens, at zero credits, since settlement prices only LLM, voice-input
and web-search calls (`SettleProviderCall`). So a search is refused at zero
credits but spends none today.

**Results** carry `structuredContent`, checked against an output schema the
SDK infers from the tool's Go output type, and the same JSON as text. A
result is held under 48,000 bytes of JSON, about 16,000 tokens (D6), text
counted as escaped inside it (`textSize` in Go, `_cost` in the retrieval
service, both under 36,000 bytes): lists page with `next_cursor`, either the
route's own cursor or, where a route returns everything, an offset cursor
the tool makes (`pageRows`; `list_workspaces` without `workspace_id`,
`browse_bank`, members, a chat's messages, `fetch`'s Plate JSON, comments
and annotations). An offset is a position in the list as it is now, so a
list that changes between pages can skip or repeat a row (accepted for v1;
messages, oldest first and only added to, hold their offsets). A row too
large for a result alone is cut and marked rather than the read refused: a
Plate node becomes its id, type and the start of its text with `cut: true`,
a comment thread drops its block text and last comments with `cut: true`, a
chat message keeps its start (`content_truncated`), a note block keeps its
start with a `[cut: …]` line, and a quiz question or card becomes its id and
the start of its JSON with `cut: true`. A result still over the budget is
refused naming the argument that asks for less (`limit`, `question_ids`)
where the tool takes one. A refusal (bad arguments, or a
route's 4xx, where 404 and 403 read "not found or not allowed") and a
failure are `isError` results with text only, since the SDK sets no
structured content on them. A failure (a route's 5xx, a database error, the
retrieval service unreachable, the read log not written) reads only
`<tool> failed; Capy's logs hold the detail (trace <id>)`: its detail, which
can name an internal host or a SQL state, stays in the log line and Sentry.

## Download links

`download_file` returns `https://<MCP host>/dl/{file}.{connection}.{expiry}.{mac}`:
an HMAC-SHA256 under `MCP_LINK_SECRET` (prefix `mcp-dl:v1:`), a key only the
gateway holds, so a leak of a secret the site Worker shares cannot mint
links, over the file id, the connection id and a Unix expiry an hour out. No table holds the links. Each `GET` (or `HEAD`) checks, in order: the
signature (404), the expiry (410 `link_expired`), the connection
(`store.MCPConnectionUser`: unknown 404, revoked or lapsed 403), the account
(suspended, deleted or deletion-pending 403), then serves
`GET /api/files/{id}/links` as the connection's user, which checks read
access as the app does, and answers 302 to the fresh presigned URL with
`Cache-Control: no-store` and `Referrer-Policy: no-referrer`. A route refusal
keeps its status (`download_refused`). The route admits the file's readers
and its payer, who may download what they pay for after losing access (§5
row 7, `fileReadOrPayer`, as the app's My files does), and `download_file`
mints from the same route, so minting and fetching admit the same people.
Revoking the connection stops a link minted before, and so do leaving the
workspace and a file hidden from a viewer, for anyone but the file's payer.
Each fetch is one request of the user's general allowance. The access log
and Sentry (messages, exceptions and spans as well as the URL) hash the token
segment (`obs.LogPath`, `tokenPathPattern`).

## Rate classes

On top of the general allowance each `tools/call` takes its tool's `mcp`
class bucket per user (§7, D11; `ratelimit.Limiter.TakeMCP`, keys
`mcp-<class>:user:<id>`), charged by a receiving middleware on each go-sdk
server (`perCall`) from the call as the SDK parsed it, so the tool charged is
the tool run, whatever the body's other keys say. The scope check (§2's 403)
sits in the same middleware; both HTTP answers replace the SDK's response
(`httpAnswer`). The classes: read 600 an hour (burst 60), write 300 an hour
(burst 30), heavy 60 an hour (burst 10). A read-only tool is a read, any
other a write, and the catalog's `heavy` makes it heavy. A call over its
class, or over the general allowance, gets an `isError` result whose text is
`{"code":"rate_limited","retry_after_seconds":N}`; a call the general
allowance refused takes nothing from its class. While Redis cannot count the
class, the call is refused with HTTP 503 `rate_limit_unavailable` and
`Retry-After`. Nothing retries on the server.

## Read log

`mcp_read_log` (migration 0203, D21) holds one row per workspace a call read:
workspace, user, connection, tool, the item it named (the downloaded file,
the opened chat; empty for a listing) and the time. A tool records what its
result returns (`call.touch`) and the rows are written before the result
goes back; a workspace deleted since takes no row. The bank and account-level
reads sit in no workspace and log nothing. Rows go after 30 days
(`store.PruneMCPReadLog`, in the gateway's minute sweep), and with their
workspace, user or connection.

`GET /api/workspaces/{id}/mcp-calls` (`listWorkspaceMCPCalls`) pages the log
newest first (limit 1–100, default 50, keyset cursor) for the workspace's
owner alone; anyone else gets 404. Each row has `kind` `read`, the time, the
user and name, the connection and its client id and name, the tool and the
item. Phase 2's write receipts join the same list as `kind` `write`
(`store.ListMCPWorkspaceCalls` names the seam).

Workspace settings → Agent activity (`AgentActivityTab`, mock A), the owner's
tab alone, lists the log a page at a time with Member and App dropdowns. The
route has no filters, so the dropdowns name the members and apps of the
loaded pages and filter those, `ListEnd` loading on while the end is in view.
A row reads member, action and item: `fetch` is Read, `download_file`
Downloaded and `view_pages` Viewed pages of; another tool shows its own name,
and the item its id, since the log holds no item name or page numbers.

## Telemetry

Every call logs one structured line, `mcp_tool_call`, with the tool, the
client id, `latency_ms` and the outcome (`succeeded`, `refused`,
`rate_limited` or `failed`), carrying the trace id and user like every log
line; a failure's line is at error level with its error. A failure is
captured to Sentry with `surface=mcp` and the tool; a route's own 5xx keeps
the event the app already captured for it. There is no PostHog event:
`observability-metering.md` §4 keeps product analytics in the browser and
rules out a server-side copy, so the log line and Sentry are the telemetry
(todo-mcp.md §7). `usage_events.surface` `mcp` is the MCP search's query
embedding.

## Configuration

| Variable | Example (UAT) | Meaning |
|---|---|---|
| `MCP_HOSTS` | `mcp-uat.capynotebook.com` | Comma-separated host names (lower case, no port) that serve only MCP |
| `MCP_RESOURCE_URL` | `https://mcp-uat.capynotebook.com/mcp` | The URL users give their client; the metadata's `resource` and every token's `aud`. Must be on one of `MCP_HOSTS` with path `/mcp` |
| `MCP_CLERK_ISSUER` | `https://clerk.uat.capynotebook.com` | The Clerk Frontend API origin; the metadata's authorization server and every token's `iss` |
| `MCP_LINK_SECRET` | (secret, `openssl rand -hex 32`) | Signs the download links; held by the gateway alone. Rotating it ends the links of the last hour (`secret-rotation.md` §E) |

The first three all or none (none serves no MCP host); the gateway refuses
to start otherwise, and with MCP on it needs `CLERK_SECRET_KEY` and a
`MCP_LINK_SECRET` of at least 32 characters. They are `app`
keys in `deploy/env-manifest.json` (`MCP_LINK_SECRET` a secret). Manual setup (Clerk, DNS, tunnel,
edge rule, Claude's egress) is in `deployment-runbook.md` §2.5.

## Tests

`server/internal/agenttools/mcp_test.go` (the catalog),
`server/internal/mcpserver/mcpserver_test.go` (token negatives, admission,
metadata, host gate, key read failures, `insufficient_scope`, `Config.Validate`,
protocol through an in-process go-sdk client, input structs against their
schemas, link signatures, the `/dl` route with fakes),
`server/internal/mcpserver/pipeline_test.go` (`/tools/call` bodies, the
search session, images after the JSON, refusal mapping, zero credits, with a
fake service),
`server/internal/httpapi/mcp_test.go` (the same through the full gateway with
Postgres and Redis, connection routes, the anonymous bucket, one charge per
message), `server/internal/httpapi/mcp_tools_test.go` (each tool through the
real routes, the read log and its owner-only route, download links after
access is lost, the authorization matrix, the rate classes),
`server/internal/httpapi/mcp_pipeline_test.go` (tools 3–6 with a fake
retrieval service reading through the real internal routes: the matrix for
owner, editor, viewer, stranger, frozen and suspended, quiz keys, the heavy
class, the read log and search sessions; `fetch`'s Plate JSON, comments and
annotations through the app), `TestMCPSessionTakesNoLeaseAndSettlesAsMCP` in
`server/internal/store/credits_test.go`,
`server/internal/store/mcp_connections_test.go`,
`server/internal/store/mcp_read_log_test.go`,
`server/internal/auth/oauth_refusal_test.go` and
`server/internal/ops/clerk_azp_test.go`, `pipeline/tests/test_mcp_tools.py`
(`/tools/call`'s checks and MCP actor, each pipeline tool's result, authors,
cursors, cuts, page limits) and `pipeline/tests/test_mcp_store.py` (the
authors and unindexed queries against Postgres). The phase 1 review's fixes
(batches and the per-call charge, the payer's download, authors, budgets,
failures, the link key) each have a test named in `test-catalog.md`. What the in-app chat agent is sent is
pinned by `pipeline/tests/test_chat_profiles.py` (D17). Rows in
`test-catalog.md`.
