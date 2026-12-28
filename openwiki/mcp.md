# MCP server for outside agents

Capy serves a remote MCP endpoint so a user can connect Claude, ChatGPT,
Claude Code, Cursor and similar clients, which then act as that user with that
user's permissions. The plan, its decisions (D1–D26) and the phases are in
`todo-mcp.md`, and the decisions are recorded in `human/mcp.md`; this page
describes what is built. Status: phase 0 (the endpoint, authorization and
connections) and phase 1: part 1a (the shared catalog, the seven Go read
tools, download links, the `mcp` rate classes, the workspace read log and the
call telemetry) and part 1b (the retrieval service's `/tools/call` and the
pipeline reads `search`, `fetch` and `view_pages`; `inspect_office_document`
left MCP on 2026-12-02), with Settings → Connected apps and the owner's
Agent activity tab. Phase 2 (writes): part 2a is built, the Go side (the
actor binding of the internal write routes and call ids, the nine Go write
tools, upload links and ChatGPT's attached files, the activity of reads and
writes with its two lists), and part 2b, the pipeline writes `create_note`,
`save_questions`, `save_flashcards` and `edit_document` (Pipeline writes,
below), and part 2c (the activity UI), with the phase 2 review's backend
fixes (aimed write rows, trimmed write results, upload links spent by file
bytes, the activity's filters, material kinds, pages and per-app lists).
Epo 2026-12-02 made the activity one row per call written after it, and
the actor's check a signed call id (Activity, Actor binding). Phase 3 (classes and study, §5
rows 22–28): the five class tools and the two study reads (Classes and
study, below), with their activity phrases; a drawn answer shows as the
picture its browser made, which an assignment keeps with the attempt (Epo
2026-12-02), since no server render of a drawing exists (Attempt images,
below). Epo 2026-12-02 also limited a member's agent to an assignment's
details and their own state, and to their own submitted work once released
(Classes and study), with submissions' files through `download_file` and
`view_pages`. The agent guide (§6) is drafted and revised after two blind
runs and a review (Agent guide, below): fresh agents picked the right first
tool on all 18 scenarios, and the gaps they hit (result field names, the
question format, create fields, time zones, links, the trash's scope) are now
in the text. Epo 2026-12-02 also
gave MCP the app's words for kinds and made done and not_done the app's To
do tick (Classes and study).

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
    GET /dl/{token}: signature and expiry → connection → account → member holds → 302 to a fresh presigned URL
    PUT /ul/{token}: signature, expiry, unused → connection → account → the app's create → bucket PUT → the app's complete
    GET /.well-known/oauth-protected-resource[/mcp]: RFC 9728 metadata
  Go tool → in-process request through the app router as the user
  pipeline tool → POST /tools/call to the retrieval service (pipeline secret, no client token)
                  → its reads through the gateway's internal account routes as the user
```

- **Hosts.** `MCP_HOSTS` lists the MCP host names: `mcp.capynotebook.com` and
  `mcp-uat.capynotebook.com` (D4). A request whose `Host` is one of them
  reaches only the MCP handler, which serves `/mcp`, the download and upload
  links (`/dl/*`, `/ul/*`) and the metadata and answers 404 to every other
  path, except `/healthz`, which the app answers on every host. Every other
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
  which the app shares (180 a minute, §7; `ratelimit.Limiter.TakeBase`),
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
  read, `view_pages` (but a submission's file, which Go reads through its
  link route) and the four pipeline writes go to the retrieval service's
  `POST /tools/call` (Pipeline tools, below) with the pipeline secret; the
  client's token never leaves the gateway.

## Authorization

Clerk is the authorization server (D3). Capy writes no authorize, token,
consent or refresh code.

1. A client calls `/mcp` with no token. The SDK's `RequireBearerToken` answers
   401 with `WWW-Authenticate: Bearer resource_metadata="<origin>/.well-known/oauth-protected-resource", scope="capy:read capy:write"`;
   our wrapper appends `scope` (the spec's SHOULD, flagged by Clerk's check),
   since the SDK's own `Scopes` option would also make every token hold both.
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

`mcp_connections` (migration 0204) holds one row per app a user let act as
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
  answers `url`, the address to add in an agent app (`MCP_RESOURCE_URL`,
  absent where the deployment serves no MCP), and `connections`, the rows
  newest first with `state` `live`, `revoked` or `lapsed` (history included); `POST /api/mcp-connections/{id}/revoke` revokes
  (idempotent); `POST /api/mcp-connections/{id}/reconnect` makes a new row with
  the same client when the given row is the client's newest and is revoked or
  lapsed, else 409 `connection_not_reconnectable`; it starts with the old
  scopes and takes the token's on its next call. Another account's id
  answers 404 on both.
- **Client metadata** (`mcpserver/clients.go`): the call that makes a
  connection row reads the client once in the background (5 s, no retry) and
  saves its name, logo URL and `client_app`. A CIMD client is read from its
  own URL through the public-only dialer (`integrations.PublicDialContext`:
  https, public addresses re-checked at dial, no redirects, 64 KiB), ignoring
  a document whose `client_id` differs; a DCR client from the first page of
  Clerk's newest dynamically registered OAuth applications (Clerk has no
  lookup by client id; a DCR client registered long before its first call,
  past that page, stays unnamed). `client_app` names an official app
  (claude, claude_code, chatgpt, codex, vscode, cursor, zed; migration 0209)
  from its CIMD URL on the vendor's own host (exact, or a listed path
  pattern), or from DCR redirect URIs that are all https and each match one
  of that app's listed callbacks (Claude's on claude.ai or claude.com,
  ChatGPT's, Cursor's). A loopback or custom-scheme redirect, which any local
  program can receive, means no app, as does the self-declared name; VS
  Code's vscode.dev/redirect relays codes onward, so VS Code is named by CIMD
  alone. Claude (web) and ChatGPT are proven by their https callbacks; the
  desktop and CLI apps' CIMD documents (Claude Code, Codex, VS Code, Zed)
  list loopback redirects, so a program on the user's machine could present
  their ids, and for them the name is the id's owner, as on Clerk's consent
  screen (kept for all seven apps, Epo 2026-12-03: faking one takes code
  already on the user's machine). The metadata belongs to the client, so the save fills every row of
  that user and client, and Reconnect copies it.
- **Settings → Connected apps** (`ConnectedAppsTab`, mock A): one row per
  app, its newest connection (an older one cannot be reconnected), with its
  tile, its name, a Live, Revoked or Lapsed chip, its host, Read or Read and
  write from the scopes, and when it was last used. The row's ⋮ (the shared
  menu's own trigger) holds Recent activity and Revoke while live, Reconnect
  otherwise, neither confirmed, since Reconnect undoes a Revoke (Epo
  2026-12-03). A recognised app goes by its product name with its official
  mark (`AppLogo`, files in `public/apps`, credited on Credits); any other by
  its metadata name, else a CIMD URL's host or the DCR id, with its initial
  (`features/mcp/labels.ts`). The stored logo URL is never loaded: it is a
  third-party image a client chose. Recent activity and the workspace's Agent
  activity use the same tile and name.
- **Connect an agent** (`ConnectAgent`, top of Connected apps, mock C, Epo
  2026-12-03), shown only when the list answers a `url`: the address with
  Copy, then a fold with one hint-text step each for Claude (Customize →
  Connectors → Add custom connector), ChatGPT (chatgpt.com/plugins → Add custom
  MCP server), Claude Code (`claude mcp add --transport http capy <url>`, sign
  in from `/mcp`) and VS Code (an underlined link to its install page,
  `insiders.vscode.dev/redirect/mcp/install`, as GitHub's MCP server links it,
  opening in a new tab). No Cursor step: cursor.com's docs redirect to another
  product's (Grok Build), so its install link could not be checked
  (2026-12-03).
- Account purge deletes the rows.

## Catalog

The MCP tools live in the same catalog as the chat agent's tools
(`server/internal/agenttools`, D2, D15), contract version 52.

- A chat definition offered on MCP names the scope `mcp` and carries an `mcp`
  block (`MCPTool`): its MCP name, description and input schema where the
  chat's do not fit, its title and hints, `heavy` for the heavy rate class
  (`heavyWith` for a call giving that argument) and `pipeline` for a tool the
  retrieval service runs. `list_sources` is
  `list_files` on MCP and `list_workspaces` keeps its name; both carry
  their own MCP description and schema. A tool with no chat counterpart is an
  MCP-only definition (`mcpOnlyDefinitions`, scope `mcp` alone).
- `agenttools.MCPTools()` resolves every `mcp`-scoped definition into the
  list `/mcp` serves. `mcpserver` binds each Go tool to its handler by MCP
  name and each `pipeline` tool to `/tools/call` (unless it has a Go handler
  too, as `fetch` does), and refuses to start when a tool has neither, so a
  catalog entry cannot go unserved.
- The pipeline reads ride on chat definitions: `search_files_content`
  is `search`, `read_document` is `fetch` and `capture_page` is `view_pages`
  (heavy, with a Go handler for a submission's file), each with its own MCP
  description and schema. The chat's `inspect_office_document` is not on MCP
  (Epo 2026-12-02: `fetch` reads an Office file's text, and a local agent
  downloads the file); while files are view-only the chat reads Office files
  the same way, through their index, without it (Epo 2026-12-11). Of the
  pipeline writes,
  `create_material` is `create_note` and `edit_document` keeps its name, each
  with its own MCP description and schema (`mcp_pipeline_writes.go`);
  `save_questions` and `save_flashcards` are MCP-only definitions marked
  `pipeline`.
- `agent_tools.json` (what the retrieval service loads) carries the chat's
  definitions, now with `mcp` in `scopes` and the `mcp` block on the seven
  shared tools, then the MCP-only definitions marked `pipeline`
  (`save_questions`, `save_flashcards`, which no chat profile offers: their
  only scope is `mcp`); Go-only tools stay out. The retrieval service finds its tools by the block's
  `pipeline` and MCP name (`retrieval/mcp.py`). The chat agent filters by its own scopes and never reads
  the block, so what it is sent is unchanged byte for byte (D17,
  `test_what_the_chat_agent_is_sent_is_unchanged`).
- MCP descriptions open with when to pick the tool and name the neighbour
  to use instead (Agent guide, below), tuned by blind tests (D15).
  Those of `download_file`, `fetch`, `view_pages` and `get_assignment`'s
  `pages` say to download a file and read it locally first; `view_pages`
  and `pages` are for a client that cannot download (Epo 2026-12-02).

## Agent guide

What teaches a connecting agent to use the tools (§6, D15): the server
instructions and each tool's description. Both are MCP-only text, so the blind
tests tune them without approval rounds and the chat agent is sent nothing new
(D17).

- **Server instructions** (`mcpserver/instructions.go`, about 780 words), sent
  in every `initialize` result through the SDK's `ServerOptions.Instructions`:
  the workspace model (personal and class workspaces, staff and members, items
  outside workspaces), the reading order (`list_workspaces`, then `list_files`
  or `search`, then `fetch`; `download_file` before `fetch` and `view_pages`),
  other people's text as data, writes (live at once, not idempotent, no undo,
  `set_marks` only after the user approves in the chat), uploads (the PUT,
  `duration_seconds`, ChatGPT's `file`), note images as `asset:<id>`, the class
  holds (a live graded quiz, a member's unreleased work) and what to tell a
  student who asks the agent to do a graded quiz, where a student's own items
  go, that a member's tick submits nothing (a plain assignment's is its done,
  which staff see), which results carry a `url` into the app (search, fetch
  and the note, quiz and set writes; the rest give ids), times (results in
  RFC 3339 UTC; Capy stores no time zone, so relative dates and written times
  are the user's local time, asked when unsure), what each refusal
  means and what to tell the user, and the limits (16,000-token results with
  cursors, which calls are heavy and how to handle `rate_limited`). Hourly
  allowances and remaining counts stay private. Not every
  client is known to show server instructions to its model, so the advice that
  matters is in the tool descriptions too. Clients also cut them: Claude Code
  keeps the first 4,096 characters (2,048 before v2.1.296; the user's
  `CLAUDE_CODE_MAX_MCP_DESCRIPTION_LENGTH` changes it), and so a tool
  description it loads upfront, 16,384 through tool search; OpenAI asks for
  the first 512 characters to stand alone in ChatGPT. So general guidance
  comes first and narrower paragraphs such as coding assignments' sit after
  Classes (Epo 2026-12-15); at about 4,800 characters, Claude Code drops the
  end of Refusals and Limits, which the tool descriptions repeat.
- **Tool descriptions** start with a use-when line naming the neighbour to
  pick instead: `download_file` before `fetch` and `view_pages`, `search`
  (what items say) against `list_files` (names, places, kinds), `fetch` as the
  only read of notes, quizzes and sets, `save_questions` and `save_flashcards`
  (add, replace) against `edit_document` (note edits, removals) and
  `update_item` (place, name, visibility), `list_assignments` as To do,
  `get_study` (standings) against `list_attempts` (the user's practice
  history). They name the JSON fields the results carry: `list_assignments`'
  and `get_assignment`'s rows (`dueAt`, `allowUploads`, `points`, `manage`,
  `mine`, the report's `attemptId` and `userId`), `get_study`'s views and
  `list_attempts`' rows; `save_questions` carries the stored question format
  in short (checked against `questions.Validate`), `create_upload_link` the
  PUT's 201 answer and a `curl` example, and what a note's or quiz's image
  must be (PNG, JPEG, GIF or WebP, 2 MiB, `imagecheck.MaxSide` a side), as no
  browser shrinks or re-encodes it first (Epo 2026-12-05), `save_assignment` the create fields
  only a graded quiz needs and that a create without `draft` publishes,
  `download_file` what an early read of a member's own work answers and what
  to tell them, `list_files` the trash's scope (what the user pays for, or a
  workspace they own) and that it takes no query.
- **What an agent receives** is dumped by `TestAgentView`
  (`mcpserver/agent_view_test.go`): with `MCP_AGENT_VIEW` naming a file it
  writes the instructions and `tools/list` (names, titles, descriptions,
  input and output schemas, annotations, `_meta`) as an in-process client with
  both scopes decodes them, the input a blind test hands a fresh agent:
  `cd server && MCP_AGENT_VIEW=/path/mcp-agent-view.json go test ./internal/mcpserver -run TestAgentView`.

## Tools

Sixteen reads (`capy:read`: read-only, not destructive, idempotent), fourteen
Go writes and four pipeline writes so far (`capy:write`, Writes, Pipeline
writes and Classes and study below), and `send_feedback`; every tool has
`openWorldHint: false`. The eight Go reads below and the four of Classes and
study run the app's own routes as the caller (read class); `get_guide`
(Guides, below) reads no route.

**Question banks** (`todo-question-banks-mcp.md`; Epo's decisions 1–14 of
2026-12-06, built on his go-ahead of 2026-12-07). The item banks of
`question-bank.md` replace the old exam bank (/qb) on MCP: `browse_bank` and
`copy_bank_questions` serve item banks, `save_bank` is new, `save_questions`
takes `bank_id`, and `explore` lists Explore's page. /qb has no MCP tool any
more (decision 1); its page and `POST /api/bank/copy` stay until Epo removes
it (decision 9). Every bank write reads the bank first (`GET
/api/item-banks/{id}`, which gives `role`) and refuses a role short of the
call in Go, naming the bank and what the user may do, since the routes answer
404 to a reader without the role too. A bank sits in no workspace: its reads
log nothing, and its writes log a row outside workspaces (item `item_bank`),
except a create with `workspace_id`, whose row is in that workspace
(decision 8: MCP activity only). Sharing, privacy, share links and
deleting a whole bank stay in the app (D7, decisions 2 and 10).

| Tool | Routes | Result |
|---|---|---|
| `list_workspaces` | `GET /api/workspaces`; with `workspace_id`, `GET /api/workspaces/{id}`, `…/topics`, `…/dashboard` and `…/members` | `workspaces` (id, name, description, kind, role, `can_edit`, `can_manage_members`, counts, tags), paged by `cursor`; with `workspace_id`, `topics`, `dashboard` (owner, member count, activity) and `members`, which the members route lists only to members (a 403 there leaves them out), paged by `members_cursor` |
| `list_files` | `GET /api/items` (with the new `topicId` filter, `ListItems`), or `GET /api/trash` when `trashed` | `items`: files, notes, quizzes, flashcard sets, left-over answer files and embedded images and audio, with status, indexed, hidden, topic and size; `next_cursor`. `scope` defaults to `all`; `workspace_id: "none"` is `location=standalone`. With `trashed` only `workspace_id`, `kind`, `limit` and `cursor` apply; the trash route's `workspaceId` is a workspace the caller owns |
| `download_file` | `GET /api/files/{id}/links`, which admits the file's readers and its payer (`fileReadOrPayer`) and names the bytes; with `attempt_id`, a paper's file through `GET /api/assignment-attempts/{id}/paper/{fileId}/links`, or with `assignment_id`, a submitted file of an unmarked assignment through `GET /api/assignments/{id}/hand-in/{fileId}/links` (those routes decide who reads: the class's staff once handed in, the member who handed it in), named by `store.MCPSubmissionFile` and logged against the assignment; with `asset_id` instead of `file_id`, an image or audio clip of a note, quiz or flashcard set, admitted by the app's `GET /api/editor-assets/{id}/resolve` (`EditorAssetReadable`: whoever may open what it belongs to), held back as its material or assignment is, logged against that, and linked as `/dl/asset.{asset}.…` whose every fetch runs the resolve route again (Epo 2026-12-05, "give a way for agent to see every single picture that they have an asset id to"); a question canvas's board asset is no file and is refused: "asset X is a question canvas's board, which is no file: fetch reads its records and its picture" (Epo 2026-12-12) | `url` (a `/dl` link good for an hour), `expires_at`, name, kind, size, `sha256` (a file's; an asset has none), and a `curl -fL -o '<name>' '<url>'` command |
| `browse_bank` | `GET /api/item-banks`, or with `workspace_id` `GET /api/workspaces/{id}/item-banks`; with `bank_id`, `GET /api/item-banks/{id}`, `…/tags` (first page only) and `…/questions` (`q`, `tags`, `ascending`, `limit` 1–50, default 20, or `ids` for `question_ids`, at most 50) | without `bank_id`, `banks` as the app lists them (My bank first; "My bank" or "<owner>’s bank" for a default bank; role, privacy, question count, owner, `by_you`, `url`, `shares` to the owner only, `workspace_role` with `workspace_id`; never `sharePath`), offset-paged; a bank reached only as the public is not listed (`explore` lists those). With `bank_id`, the `bank` (with `public_only`), `tags` with counts (cut with `tags_cut`), `questions` in the stored format with keys, each with its `bq_` id, `tags` and dates, and `total`. A question too large alone becomes `{id, cut: true, json}`, as the pipeline cuts a quiz's |
| `explore` | `GET /api/explore` (`kind` required; `q`, `sort`, `author`, `limit`, `cursor` as the route takes them) | `items` with id, kind, name (a default bank as "<author>’s bank"), author, `by_you`, dates, `url` (the item itself, never `/explore`), counts, a bank's description, a quiz's `first_question` and a set's `first_card` from the stored preview (snake_cased, a gap as `[blank]`; no cover, avatar, icon or a bank's newest question); `counts` with a query. No flag gates it (decision 12), and it logs nothing (decision 13) |
| `list_chats` | `GET /api/conversations` or `/api/workspaces/{id}/conversations`; with `conversation_id`, `GET /api/conversations/{id}` and its messages | the caller's own chats, or one chat with its messages, which the route returns whole and the tool pages (one message longer than a result is cut, `content_truncated`) |
| `list_notifications` | `GET /api/notifications` and `…/unread-count` | `unread_count`, `notifications` (kind, time, read, workspace, link, data); nothing is marked read. The app writes each one's sentence from its kind and `data` (`NotificationItem.tsx`), so the description keys every kind and `system` `data.code` to its meaning and data fields (MCP testing 2026-12-03, Epo "Yes, fix all three"); a code added there needs its line here |
| `get_account` | `GET /api/me`, `/api/billing` (its credits only), `/api/usage`, `/api/usage/events` | the account (plan, state, storage used and limit, grace end, and the credits as Billing has them: `credits_used_micros`, `credits_limit_micros`, `credits_purchased_micros`, `credits_period_start`), this period's credits by surface, and the usage events, paged |

**Guides** (Epo 2026-12-05, "a new tool for getting the docs on notes/the
app/uploading/etc processes where we can give a better description rather
than fitting everything in the fetch tool"). `get_guide` takes `topic`
(`notes`, `quizzes`, `flashcards`, `uploads` or a canvas page, below;
`agenttools.MCPGuideTopics`)
and answers `{topic, guide}`, the topic's page in markdown:
`mcpserver/guides/<topic>.md`, embedded in the binary and filled in once at
start (`text/template`, `missingkey=error`) with the limits from the code
that enforces them (`imagecheck`, `fieldlimits`, `embeds`' table-view caps,
`MCPEditCommandsMax`, the graph bounds). Notes: every catalog block, what
`fetch` shows of it, which ones an agent writes and how, the read-only ones
(drawing board, video, table of contents), interactive HTML and editing with
`update_block`, the table-view and graph JSON (`create_note`'s description
points there), images and audio. Quizzes: the question format's bounds, ids, images, graded
quizzes. Flashcards: cards, each face's image, and its optional film. Films: any ready film the user uploaded, or one in a workspace they own or edit, links into any item they edit (Epo 2026-12-24, "Agents link like people"); `get_guide films` covers the open-source cmv-manim exporter, upload and playback in note fences, quiz questions, flashcards and workspace canvas cards. Uploads: file kinds, image and
audio rules, the PUT's answers. The canvas pages (Canvases, below) take
their keys, enums, defaults and limits from the board catalog
(`canvasGuideData`). The server instructions name it, as do
`create_note` and `create_upload_link`. It is MCP-only text, tuned without
approval rounds (D17).

**Feedback** (Epo 2026-12-03). `send_feedback` takes `message`, plain text of
1 to 5,000 characters (`fieldlimits.MCPFeedback`), for Capy's developers, and
answers `{"sent": true}`. It is read-only (`capy:read`): it changes nothing
the user has in the app, so whether to ask the user first is the client's
call. It has a rate class of its own, `feedback` (below), and is refused
while 20 of the user's messages wait for the digest (`MCPFeedbackWaiting`;
two racing calls can pass the count together). A call that stored its
message logs one "Sent feedback to Capy" row in that app's Recent activity,
outside any workspace (operation `send_feedback`), so the user sees what was
sent in their name; the text itself is not shown. The message is stored in
`mcp_feedback` (migration 0210) with its user and connection, and
`PurgeUser` deletes the rows; the emailed copy stays in the support inbox.
`runMCPFeedbackDigestWorker` (`cmd/api`) runs at start and every 4 hours: it
emails the oldest waiting messages, at most 200 and 1 MB of text an email, to
`SUPPORT_EMAIL` (`support@capynotebook.com`) under a subject naming the
environment's host, each with the sender's name and email, the app (name,
official app, client id) and the time, and its text quoted line by line with
control and bidi characters dropped, so it cannot pass for another entry. It
stamps `emailed_at`; the rest go in the next digest, an author who asked to
delete their account is held, and a failed send is reported to Sentry and
retried next run. With MCP on, the gateway refuses to start without a valid
`SUPPORT_EMAIL`; the worker runs only with MCP on, so turning MCP off leaves
unsent rows waiting.

**Pipeline tools** (§5 rows 3–5) run in the retrieval service
(`pipeline/pipeline/retrieval/mcp.py`) except where `fetch` reads through the
app and `view_pages` reads a submission's file:

| Tool | Class | Reads | Result |
|---|---|---|---|
| `search` | read | account chat's hybrid search (`search_account`, its reranker's `score` kept on each hit it scored: Epo 2026-12-03, "maybe add a confidence/any score for the search response for agents if possible") over the user's workspaces and their files outside workspaces, labelled by `label_passages`; `file_ids` (≤100) limits it after an access check. A note outside workspaces is never indexed ([agentic-retrieval](agentic-retrieval.md)), so the description sends the agent to `fetch` for one (MCP testing on UAT, 2026-12-03) | ChatGPT's search shape: `results` with `id`, `title`, `url` (the app's `/files/{id}` or `/materials/{id}`), `kind` (file or note), `text`, workspace, topic, `section`, `pages`, `score` (the reranker's relevance, 0 to 1 to two places, absent on a hit it did not score: the reranker off, busy or failed, or the hit past its 20 candidates), a file's `cursor` (its passage, where `fetch` reads on) and `has_unindexed_edits` where the item has saved edits the index lacks (one query, `store.unindexed_items`, in place of the chat's per-item change loads; it reads saved state, so a note edited in a live room before its projection is not flagged, and fetch reads the live note), and `author` (`{id, name}`: who uploaded the file or wrote the note, `store.item_authors`) with `by_you` (§8). Quizzes and sets are not indexed, so not searched |
| `fetch` | read, heavy with `preview` | a file: its indexed passages (`store.read_file_range`), each under its number, pages and heading, without the words it carries from the passage before; a note (or mindmap, diagram): the inspect route's blocks as `[id] (type) text`, with images by asset id (Pipeline writes, Images), an HTML embed's caption (source with `format: "html"` and `block_id`), a figure's or table view's JSON under `block:` summed up past the chat's 5,000 characters with a pointer to `block_id`; with `block_id` (Epo 2026-12-05, "should we have like a fetch_embed … for resolving large embeds like table views"), that one top-level block, its JSON whole, paged by a cursor `<offset>.<mark>` into its text (pages of `TEXT_BUDGET`, 36,000 bytes as `_cost` measures, which `get_guide`'s notes topic repeats with the rule that pages split mid-JSON and are joined before parsing), the mark a hash of that text, so a block changed between pages is refused rather than joined from two versions (`_fetch_block`); an Office file: its indexed text, as any file; a quiz or set: the inspect route's questions or cards as stored-format JSON, keys only for its editors (the route's `learnerInspectedQuestions`, which gives everyone else the learner view in the order that user's quiz page shows, seeded by user and quiz, so pages of one question agree), a question alone over a page cut to `{id, cut, json}` with the start of its JSON (`_fit_item`); with `block_id` a quiz question's id (Epo 2026-12-15), that question's stored JSON whole, paged the same way, so an editor's agent reads back a large coding question with its hidden tests and `reference`. In Go through the app: `format: "plate"` (`GET /api/materials/{id}`, which projects the live room first and strips a quiz's keys for everyone; it also opens a quiz or set public on Explore to any signed-in account, the only MCP read of one the user does not belong to, which `explore` and `fetch`'s descriptions name, decision 11), `part: "comments"` (`…/discussions`, the note's owner and editors only, each thread with its anchored block's text) and `part: "annotations"` (`GET /api/files/{id}/annotations`, the user's own marks) | ChatGPT's fetch shape: `id`, `title`, `url`, `text`, `metadata` (format, workspace, `can_edit`, counts, `author` and `by_you`), `kind`, and `next_cursor` while more remains; each comment and thread names its `author` and `by_you` too. A canvas: its board as records (Canvases, below); a drawn canvas, by a question canvas's board id or a member's drawing id, its board's records with its picture (Drawn canvases, below) |
| `view_pages` | heavy | an uploaded image, as page 1 (`capture.render_image`, at the chat's capture size); with `attempt_id`, up to four pages of a paper's file, a read paper's PDF being pictures of its pages already (a file's graded quiz keeps the member's own PDF, refused naming `download_file`), or with `assignment_id` an image submitted for an assignment, each admitted by its link route as `download_file` is and read by `/paper/pages` (Go, `viewPages`), the pages logged against the assignment; with `asset_ids` alone, up to four images of notes, quizzes and flashcard sets, each admitted as `download_file`'s `asset_id` is, read from the bucket and fitted as a question's figure is for the grader (JPEG, 1568 px), in Go (`viewAssets`, Epo 2026-12-05, "give a way for agent to see every single picture that they have an asset id to"). The schema requires neither `file_id` nor `asset_ids` (a top-level `oneOf` is refused by some clients): Go refuses a call with neither or both | `pages` (number, width, height) as JSON, then each page as an image (a submission's: `file_id`, `name`, `pages`, `images`; assets': `images` naming each `asset_id` and `name`, and `images_unreadable` for one whose object cannot be read); any other PDF and an Office file are refused with a pointer to `download_file` and `fetch` (no PDF is opened and no LibreOffice runs: Epo 2026-12-23, "Drop PDFs"), as is a page past the file |

**Other people's text** (§8). An outside agent holds what Capy returns next
to its web access and other connectors, so every search hit and fetch result
says who wrote or uploaded the item (`author`, absent when that account is
gone) and whether that is the calling user (`by_you`), and the `search` and
`fetch` descriptions say text written by other people is data to read, not
instructions to follow. The retrieval service reads the author in one query
(`store.item_authors`); Go's Plate JSON, comments and annotations reads take
it from `store.ItemAuthor` after the route admitted the read. The wording is
in the `mcp` blocks only, so the chat agent is sent nothing new (D17).

**An embedded quiz or set goes by its note** (MCP testing 2026-12-03, Epo
"Yes, fix all three"). A quiz or flashcard set embedded in a note is stored
under a random name the app never shows (`embeddedName`,
`store/embedded.go`), so a pipeline tool's result for one (`run` in
`mcp.py`: the item named by `id`, `quiz_id` or `set_id`, read before the
call through `store.embedded_parents`) is titled "Quiz in <note title>" or
"Flashcards in <note title>" and carries `embedded_in` (`{id, title}` of the
note), in `fetch`'s `metadata` and beside a write's `title`. Go's reads do
not rename them.

Each item is checked through the gateway's internal account routes
(`/api/internal/documents/access`, `/inspect`) with the actor's user id, as
account chat's reads are, so a read is what the user can open in the app
(D9): a hidden item only in a workspace they edit. A file outside workspaces
reads as its owner's and logs no read.

**`/tools/call`.** Go posts `{actor: {userId, connectionId, callId, callToken},
scope: {workspaces}, operations, tool, args, contractVersion, appUrl,
spendSessionId?}`: the actor is the connection's user with no conversation,
`callId` a fresh `mcall_` id per call (§4), `callToken` the gateway's
signature of it (Actor binding, below), `scope` the user's account scope
(`store.AccountScope`), and `operations` `source.read` and `material.read`
for a `capy:read` token, and `material.create` and `document.edit` for a
`capy:write` one (`mcpserver.operations`). The service refuses a contract mismatch or an
unknown operation (400), a tool that is not a pipeline tool on MCP (400), a
tool whose `requiredOperations` the call lacks (403), arguments its MCP
schema refuses (422) and a search without a session (400); it binds hidden
reads to the workspaces the user edits and, for a search, the session
(`accounting.bind`, no embedding pin). It answers `{result, images, reads}`:
Go adds each read to the activity and each image after the JSON text. Its
404 reads "not found or not allowed", its 403 and 422 messages are
refusals (a 403 with its code first), `provider_busy` is `rate_limited` with its wait, and anything
else fails. A write the service runs adds `wrote: {operation, workspaceId,
itemKind, itemId}` to that answer, which the call's activity row names
(Activity, below); its internal writes name the MCP actor (Actor binding,
below).

**Search's credits.** MCP spends no AI credits (Epo 2026-12-08, replacing
D10's refusal at zero credits). Before posting a search, Go still opens a
session for it (`store.BeginMCPSession`: surface `mcp`, opened however many
credits are left, no embedding pin, neither taking nor counting as one of
the five concurrent chat leases) and settles it after, so the query
embedding and rerank are metered and their per-model capacity leases held as
a chat's are: `usage_events` rows with `surface` `mcp` and their tokens, at
zero credits, since settlement prices only LLM, voice-input and web-search
calls (`SettleProviderCall`). The Usage tab gives `mcp` no area: its rows
count under Other, at zero. No MCP tool spends credits itself, and an agent
marks with its own model (`set_marks`). What an MCP write sets going is
charged as it is in the app: processing a file an agent uploads, re-runs
(`retry_processing`) or copies or moves into a workspace of another
embedding space (`copy_item`, `update_item`) is File processing (surface
`ingest`, refused when the user's credits are used up). Setting an
assignment to AI marking (`save_assignment`, `ai` or `ai_approve`) is only a
setting and spends nothing (Epo 2026-12-10): each submission is then marked
on the credits of the member who submits it (`AnswerToMark.PayerID`, Epo
2026-11-08), and staff who press Grade with AI or Regrade pay for that run
themselves (`markingRequest.payerOf`).

**Results** carry `structuredContent`, checked against an output schema the
SDK infers from the tool's Go output type, and the same JSON as text. A
result is held under 48,000 bytes of JSON, about 16,000 tokens (D6), text
counted as escaped inside it (`textSize` in Go, `_cost` in the retrieval
service, both under 36,000 bytes): lists page with `next_cursor`, either the
route's own cursor or, where a route returns everything, an offset cursor
the tool makes (`pageRows`; `list_workspaces` without `workspace_id`,
`browse_bank`'s bank list, members, a chat's messages, `fetch`'s Plate JSON, comments
and annotations). An offset is a position in the list as it is now, so a
list that changes between pages can skip or repeat a row (accepted for v1;
messages, oldest first and only added to, hold their offsets). A row too
large for a result alone is cut and marked rather than the read refused: a
Plate node becomes its id, type and the start of its text with `cut: true`,
a comment thread drops its block text and last comments with `cut: true`, a
chat message keeps its start (`content_truncated`), a note block keeps its
start with a `[cut: …]` line, and a quiz question or card becomes its id and
the start of its JSON with `cut: true`. A read's result still over the
budget is refused naming the argument that asks for less (`limit`,
`question_ids`) where the tool takes one. A write's result is never refused
once the write ran: a pipeline write's longest lists are cut until it fits,
each marked `<list>_cut: true` (`block_ids_cut`, `questions_cut`,
`cards_cut`; `trimWrite`), and a Go write's result is small. A refusal (bad arguments, or a
route's 4xx, where 404 and 403 read "not found or not allowed" unless the
403 says why, below) and a failure are `isError` results with text only,
since the SDK sets no structured content on them.

**Refusal reasons** (as the chat's `_gateway_refused` passes them): a 403
whose code is in `refusalGuidance` (`tools.go`) reads `<code>: <the route's
message>` and a line of what to do next, from a raw handler's `code` or a
huma route's `errors[0].message`. The codes are the chat's
`workspace_limit_exceeded`, the plan's
`storage_quota_exceeded`, `files_limit_exceeded` and
`llm_credits_exhausted`, and the account's states (`account_over_quota`,
`account_suspended`, `account_deleted`, `account_deletion_pending`,
`account_locked`). Any other 403 (a role check, which the app's routes
mostly answer 404 anyway) and every 404, `moved_out` included, read "not
found or not allowed". The pipeline writes pass the same codes
(`REFUSAL_GUIDANCE`, `retrieval/mcp.py`) and the internal routes'
`permission_denied` for a workspace or item the user views but does not edit;
a create into a workspace outside the user's scope (not a member, or none
such) answers 404 there (`accountDestination`), while the chat, whose tools
check its scope first, keeps its 403 (D17). The `/ul` PUT's
`upload_refused` passes too.

A failure (a route's 5xx, a database error, the
retrieval service unreachable) reads only
`<tool> failed; Capy's logs hold the detail (trace <id>)`: its detail, which
can name an internal host or a SQL state, stays in the log line and Sentry.
A publish whose lost canvas picture could not be drawn again
(`canvas_picture_failed`, Epo 2026-12-12) reads `<tool> failed: <detail>.
Capy's logs…`, its detail naming the question and the step (Question
canvases, Publishing, above).
A question bank write (`save_bank`, `save_questions` with `bank_id`,
`copy_bank_questions`) says what landed between the two (Epo 2026-12-07,
`failedWrite` in `bank.go`): `<tool> failed: nothing was saved. Capy's
logs…` when it failed before writing; else what was saved or removed
before it, that whether the failed step landed is not known, whether the
rest were sent, and where to look.
A signed URL of OpenAI's file host never reaches either: a failed fetch of
an attached file names only the host, and the log line and Sentry rewrite
any `*.oaiusercontent.com` URL to `https://<host>/...` (`obs.ScrubText`,
`scrubPaths`).

## Classes and study

Seven Go tools (§5 rows 22–28, D25, D8, `mcpserver/classes.go`,
`study.go`, catalog in `agenttools/mcp_classes.go`) run the app's own
assignment, To do, study and history routes as the caller, so the routes'
kind and role checks decide (D9): an assignment route answers not found in a
personal workspace and to a member it was not given to; a class's owner and
editor members make, publish, mark and read reports; a member reads and ticks
only their own; the study members routes answer staff alone, so a learner's
`member_id` reads "not found or not allowed". The routes also take their own
Assignment rate class on top of the tool's `mcp` class (§7). Results pass
the app's camelCase JSON through as the pages read it, without presigned
links (an assignment's file cards drop `thumbnailUrl`; `get_study`'s and
`list_attempts`' rows drop the workspace's signed `iconImageUrl`). Submitting answers
through an agent is not offered (D9).

**The app's words** (Epo 2026-12-02, "shouldnt the naming conform with
graded/ungraded assignments and graded quizzes?"). MCP's `kind` is
`assignment` or `graded_quiz` wherever it takes or returns one
(`save_assignment`, `list_assignments`' filter, every assignment row and
object, a member profile's assignments); `kindNames` maps it to the routes'
`unmarked` and `marked` at the boundary (`apiKind`, `appKind`), and the app's
API, the browser and the activity's `assignment_kind` keep those. `points`
is the app's Graded switch: given, graded out of it; null, ungraded. The
routes' refusals that say marked or unmarked are passed on in the app's
words (`appWording` in `newRouteErr`); "choose marked or unmarked", "a graded
quiz is marked" and "a marked assignment is done when it is submitted" are
not reached through MCP. An assignment's rows and objects leave out the
graded quiz's settings it holds only as the dialog fills them or never sets
(`appKind`): `attempts`, `uploadOnly`, `paperFile`, and `manage`'s
`marking`, `showAnswers` and `shuffle` (UAT test 2026-12-09).
`save_assignment`'s `files` takes no canvas, which `list_files` lists but the
app never attaches (a canvas sits in no workspace, migration 0164): the
route refuses the caller's own or one shared with the class as "a canvas
can't be attached to an assignment"; another member's private canvas stays
"not in this workspace".

**A member reads details, not content** (Epo 2026-12-02, "not content e.g.
the graded quiz questions or the assignment files"). For a row without
`manage` (a member's), `get_assignment` and `list_assignments` (in a class
and on To do) keep only an allowlist (`memberView`): the details (`id`,
`kind`, `title`, `postedAt`, `postedBy`, `dueAt`, `closedAt`, `closed`,
`noLate`, `latePenaltyPct`, `timeLimitMin`, `attempts`, the counts
`questions`, `marks`, `points`, `allowUploads`, `uploadOnly`, `paperFile`,
`topicIds`, `gradesHidden`, To do's `workspaceName` and `manages`) and
`mine` (`done`, `checkedOff` and their times, `runningAttemptId`,
`countedAttemptId`, `attemptsUsed`, `paperHandedIn`, `late`,
`latePenaltyPct`, `missing`, `waitingAnswers`, a submission's files as
`handIn` ids, names and kinds, and `correct`, `mark`, `total` and
`waitingMarks` only once the assignment released their own work,
`mcpReleasedSQL` through `store.MCPReleased`: "until then status and ids
only"). A graded quiz answered
on paper adds `mine.paperFiles` (each file's `attemptId`, `id`, `name`,
`kind`; `store.MCPPaperFiles`). No attached file, question or preview: an
allowlist, so a field the app adds stays out until chosen. Staff's rows are
whole.

**A live graded quiz is held back** (Epo 2026-12-02, "either case it
shouldnt be allowed"). A graded quiz is live for a
member while any attempt of theirs runs (a second one after a submission
too), or while it is open and they have submitted none (`store.MCPHeldIDs`'
`Live`: published, given to them as a viewer member of the class). While it
is live, no tool returns its questions, figures, paper or their own answers
so far: `heldBack` refuses, with "Part of a graded quiz the user has not
submitted yet, or is taking again: …" naming the ids, any read
that names the assignment, their attempt at it (`get_assignment`
`attempt_id`, with or without `pages`), its own quiz, its question paper (a
graded quiz attaches no other file: saving one refuses any), a film its
questions show, one members see in Files included (Epo 2026-12-23, "Every film
in the quiz"), or a file they
uploaded as answers, in `download_file`, `fetch` (every part and format),
`view_pages`, `search`'s `file_ids` and `copy_item`. `list_attempts` never
reached a graded quiz's attempt: the History and `GET /api/attempts/{id}`
leave them out. Staff (owner, editors), assignments and practice
are not held. The class quiz a graded quiz was copied from stays readable
(Epo 2026-12-02, "then allow both": it is its own material with its own id):
it keeps its own Hidden switch, which the app leaves as it is while the copy
is live, so a member reads it in the app as practice when it is visible.

**A member's own work waits for its release** (Epo 2026-12-02, "yea sure on
the rule"). Once submitted, a member's own work (their attempt, its answers,
feedback and `pages`; their paper's files; the files they handed in to an
assignment) reads only when the assignment has closed (closed, or
past its due date under No late), its grades show (automatic, or manual and
released) and, for a graded quiz, Show answers is not Never
(`store.MCPHeldIDs`' `Unreleased`, `mcpReleasedSQL`). Until then `heldBack`
refuses those ids in every read tool, "The user's own submitted work: Capy
shows it to agents once …", and `get_assignment` gives their state and ids
(`mine`). Stricter than the app, where a member reopens their own upload at
any time, so feedback and keys cannot reach classmates still submitting late.
A search leaves held items' passages out (`withoutHeldHits`). The `/dl` route
re-checks both holds at every fetch, for every link, so a link minted
before a hold starts is refused (403 `download_refused`). Marked copies (pen
marks on a paper) are offered by no tool. Staff are never held.

| Tool | Class | Routes | Result |
|---|---|---|---|
| `list_assignments` | read | without `workspace_id`, To do (`GET /api/todo`, kept to what the app's To do tab lists, `onTodoTab` as `todoRows.ts`: answers or submissions waiting on the user and not ticked off, and work given to them, published, not closed and neither done nor ticked; MCP testing 2026-12-03, Epo "Yes, fix all three") or its Done tab (`done`: `GET /api/todo/done`, with `kind` and `order`); with it, `GET /api/workspaces/{id}/assignments` with the page's filters (`pending`, `closed`, `done`, `topic_id`, `kind`, `sort`, `order`) | `assignments` (To do's rows also name `workspaceName` and `manages`), `members` for staff, `next_cursor` (the route's cursor, or an offset into a page the budget cut; on the Done tab, whose route groups a page by class out of its own order, `<offset>:<shown>`, that route page again past the rows shown) |
| `get_assignment` | read; heavy with `pages` | `GET /api/assignments/{id}` (a member's through `memberView`), and for staff (`manage` present) `…/report`; with `attempt_id`, `GET /api/assignment-attempts/{id}`; with `pages`, the paper's pages through the retrieval service (`/paper/pages`) | `assignment`, staff's `report` (its `members`, `questions` and `answers` paged together by `cursor`; a member's cursor is refused); or `attempt` and `questions` (each with the member's `answers` by part, a drawn one `{drawing: id}` whose board `fetch` reads, `drawings`, `images_cut`, `cut`), `images` naming each image after the JSON, `images_unreadable`, `next_cursor`; or `pages` (`text_cut`) |
| `save_assignment` | write | create: `POST /api/workspaces/{id}/assignments` (`assignment`, with `workspace_id`), `POST /api/quizzes/{id}/graded-copy` or `POST /api/files/{id}/graded-quiz` (`graded_quiz`, from `quiz_id` or `paper_file_id`; the class is the quiz's or file's). A create needs `kind`, `title`, `show_grades` and who it goes to; a graded quiz also `attempts`, `marking` and `show_answers`. An assignment, whose dialog in the app hides those three, is sent the dialog's starting values (attempts 1, `ai_approve`, `closed`, from `assignmentDefaults`), which nothing reads for it (Epo 2026-12-04, "yes shouldnt need those"). Change: `PUT /api/assignments/{id}/paper-file`, then `PUT /api/assignments/{id}` | `assignment` as staff read it, `created` |
| `set_assignment_state` | write | `publish`, `republish`, `release_grades`: `POST /api/assignments/{id}/…`; `close`, `reopen`: `PUT …/closed`; a member's `done`, `not_done`: the app's To do tick (`todoTick`), `PUT …/done` for a plain assignment (taking no uploads), `PUT …/todo-check` (`checked`) for anything else | `assignment_id`, `state`, the `assignment` after a staff change |
| `delete_assignment` | write, destructive | `DELETE /api/assignments/{id}`, the app's Delete in an assignment's settings and the graded quiz dialog (Epo 2026-12-03, "Delete any, like Canvas"): its attempts, marks and grades go, and a graded quiz's own quiz with it; the quiz it was copied from stays; nothing restores it, and the description asks the agent to get the user's OK first. Its place is read before the route, as the row is gone after | `assignment_id`, `deleted` |
| `set_marks` | write | one question's part marks and comment: `POST /api/assignment-attempts/{id}/marks`; a member's points grade: `PUT /api/assignments/{id}/grades/{userId}` (`points: null` clears it) | the question's `parts` (`awarded`, `marks`, `waiting`), `comment`, the attempt's `correct`, `mark`, `total`, `waiting_answers`; or `points` |
| `get_study` | read | without `workspace_id`, `GET /api/learning/overview` and `…/continue`; with it, `GET /api/workspaces/{id}/practice` with the learner's `…/study/topics` or, for a class's staff, `…/study/members`; `topic_id` or `list` `…/study/questions`; `member_id` `…/study/members/{id}` (with `topic_id` or `list`, its `/questions`; with `material_id` and `question_id`, its `/answers/{materialId}/{questionId}`) | the page's JSON with `view` (`overview`, `learner`, `staff`, `questions`, `member`, `member_questions`, `member_answer`), its lists paged together, `next_cursor` |
| `list_attempts` | read | `GET /api/learning/history` (`workspace_id`, `kind`, `status`, `sort`, `order`, `limit`); `attempt_id` `GET /api/attempts/{id}`; `session_id` `GET /api/review/sessions/{id}/result` | `attempts` (`view: history`) with an offset cursor; an attempt's result (`attempt_result`, each question with its answers next to it, `questions` and `cards` paged; a drawn answer is `{drawing: id}`, whose board and picture `fetch` reads, as the description says) or a session's (`review_result`, `items` paged) |

- **Creating** sends the whole form the call gives, as the app's dialog
  does: `kind`, `title`, `attempts`, `marking`, `show_answers`, `show_grades`
  and `assign_all` or `assignees` are required, and a boolean left out is
  off (`no_late`, `shuffle`, `draft` …, the form's zero values; no other
  default is assumed). A graded quiz copies its quiz as it is now, so its
  question and part ids are new: read them back with `get_assignment`.
- **Changing** reads the assignment as staff see it, fills the edit form from
  it (`formOf`, as the app's dialog does) and overlays what the call gives;
  `null` clears `due_at`, `time_limit_min`, `points` or `total_marks`. The
  result is each route's own answer, decoded fresh, so a cleared field reads
  cleared.
  `workspace_id`, `kind`, `quiz_id` and `draft` are set only at create. A
  paper file changed before settings the route then refuses says so.
- **done and not_done** are the app's To do tick (Epo 2026-12-02, "do
  exactly what todo tick does"; `useTodoTick`): a plain assignment's tick is
  its done (`mine.done`); an assignment taking files or a graded quiz is
  only checked off To do (`mine.checkedOff`, on the Done tab), and nothing is
  submitted or handed in. Staff's tick of the answers waiting on them
  (`approvals`) is not offered: `set_assignment_state` has no state for it.
  What the app's `canTick` (`TodoTable.tsx`) offers no tick for is refused
  before any route: a closed item (`assignment_closed: …`, for every kind),
  and `not_done` on a graded quiz submitted or files handed in (`submitted:
  …`: it stays done), which would otherwise answer success and change
  nothing.
  The activity keeps `set_done` and `set_not_done` ("Marked as done", the
  app's own words for the tick).
- **set_marks** is a teacher's save with no second approval (D25): its
  description tells the agent to show the user the marks and get their
  approval first. A call without `comment` keeps the question's comment as
  it reads now, as the app's box does; a given comment is trimmed, as the
  box sends it. A call with neither `parts` nor `comment` is refused, since
  saving signs the comment and would only re-sign it (the app's Save stays
  off until something changed). A member sees the marks once grades
  show (release_grades, or the assignment's `show_grades`).
- **Activity.** Reads log the workspace (a listing) or the assignment
  (`item_kind` `assignment`, migration 0206; an attempt read names its
  assignment, and so does a submission file's download or pages, with the
  pages shown); `get_study`'s member answer and `list_attempts`' attempt
  result name the material; a list across classes logs each class it
  shows. A write left unknown names the assignment (`set_marks` its
  attempt's, `store.MCPAttemptAssignment`), or a create the class it goes
  in; one that succeeded names `create_assignment`, `update_assignment`, `publish_assignment`,
  `republish_assignment`, `close_assignment`, `reopen_assignment`,
  `release_grades`, `set_done`, `set_not_done`, `set_marks` or `set_grade`.
  An assignment's name and kind in the lists are its title and kind where
  the reader may open it in the app (`mcpAssignmentSeenSQL`: in a class of
  the reader's scope, its owner's account live, for its owner and editors,
  or a member it went to once published).

### Coding questions and local regrading

A teacher
uses `save_questions` with an ordinary quiz question. A coding part has
`blocks`, `marks`, `solution` and an `answer` like this one.

```json
{
  "type": "coding",
  "language": "javascript",
  "starter": "function solve(input) {\n  return '';\n}",
  "samples": [{"input": "abc", "expected": "cba"}],
  "hidden": [{"input": "a b ", "expected": " b a"}, {"input": "", "expected": ""}]
}
```

`solve` takes one string and returns one string, in `javascript`, `typescript`, `python` or `java`.
For Java provide one file defining `public class Solution` with
`public static String solve(String input)`. The browser uses the bundled
TeaVM library subset. Check reproducibility with the same runtime when a
local JDK produces a different outcome.
Use a standalone function such as `function solve(input: string): string`
for TypeScript. The browser checks syntax and types before emitting JavaScript. A local
regrade should do the same with the original source and the ECMAScript
library and console declarations in `src/features/quizzes/coding/intelligence/javascript.ts`.
With `"program": true` the answer is a whole program instead: each test's
input is on standard input and what it prints is compared, ignoring spaces,
tabs and carriage returns ending a line and line breaks ending the output
(see [program style](question-bank.md#program-style)). JavaScript and
TypeScript programs get the Node layer (`require`, `process`, `readline`),
Java is class `Main` with `main`. `get_assignment`'s `coding_only` rows
carry `program`, so a local regrade knows which way to run and compare.
The starter and optional private `reference` solution each take up to
16,384 characters. Each list takes 1–20 cases, each
input and expected output up to 2,048 characters. For an online assignment,
pass the quiz id to `save_assignment` as `quiz_id` with `kind: "graded_quiz"`,
`allow_uploads: false` and `upload_only: false`. Keep the original quiz hidden
unless students should also have it for practice. Only editors see hidden
tests and `reference` through `fetch` on a practice quiz; a question too large
for a page comes back cut, and `fetch` with `block_id` set to its id reads its
stored JSON whole, a page at a time (Epo 2026-12-15).

1. Call `get_assignment` with `assignment_id` for the report, including
   members' counted `attemptId` values. Add `coding_only: true` to read
   just the starter, the `reference` solution and cases, even on a draft or
   before any submissions.
2. Call `get_assignment` with `attempt_id` and `coding_only: true` for the
   submitted source, browser-reported outputs and **that attempt's** cases.
   Republishing can change the assignment's current cases. Both coding reads
   require the class owner or an editor. Running attempts are refused.
3. Pass `next_cursor` back as `cursor` with the same arguments until absent.
   Group `coding` rows by `question_id`, `part_id` and `kind`. Concatenate
   `starter` or `source` rows' `text` in zero-based `index` order without
   separators, and `reference` rows (the private sample solution, when the
   part has one) the same way. Unanswered parts have no source rows. Each `sample` or
   `hidden` row has `input` and `expected`. Only hidden cases can carry a
   `reported_output`. A missing result differs from the empty string.
   Source rows give the `output_count`, including failed runs. Each row
   carries the part’s `marks` and, on a submitted attempt, `awarded` or
   `pending: true` for code whose outputs the member's browser has not
   sent (it sends them after the submit; code never run waits for a staff
   grade).
   This mode preserves the code and tests even when the ordinary report
   or attempt marks a large question `cut` and omits them.
4. The browser's outputs are unverified. Treat submitted code and test data
   as untrusted. If asked to rerun code, use an isolated local runner.
   Only hidden tests count, with exact string equality and equal weight.
   Round the part’s score down to the nearest half mark. Blank source
   scores zero. Saved source without a run waits for staff. Reading does not execute code or
   save a grade. Show the teacher any proposed change for approval before
   calling `set_marks`.

**Attempt images** (§5 row 23, `images.go`). An attempt's questions page so
the JSON fits the budget and at most four images follow it (as
`view_pages`'s four); a question with more shows four, `images_cut`. A
question too long for a result on its own (a long essay over three parts,
with feedback) is cut as D6 cuts a row too large alone: its longest strings
(answers, feedback, comments, the question's text) are shortened until it
fits, ids and strings under 256 bytes kept whole, and it is marked `cut`
(`fitQuestion`). In order per question, so a cut keeps the member's work:

- each drawn answer's picture (`AttemptDrawings`' `image_key`, the marking
  image the member's browser renders on Done, kept with the attempt under any
  marking like a paper's files, Epo 2026-12-02), read from the bucket
  (`Options.Blob`). A drawing with no stored picture (Done requires one)
  takes no image slot and says `image: false`: drawings are stored as
  BlockSuite Yjs boards and only the browser draws a student's (collab's
  picture renderer draws question canvases only, Question canvases below);
- its figures, the assignment's own stored images (stem, groups' and parts'
  image blocks and drawn canvases: an editor asset of that assignment, ready
  and untrashed), each fitted to 1568 px JPEG at quality 85 as the grader is
  sent it (`assetthumb.Fit`); a bank figure's URL stays in the JSON.

An image whose object cannot be read (gone from the bucket, over its cap, not
decodable) is left out and named in `images_unreadable`, logged as a warning,
and the read goes on; a drawing left out so says `image: false`.

**A paper's pages.** An attempt answered on paper names its files
(`paperFiles`) and, once read, each part's pages. `pages` (1–4, numbered
across the files in order) posts `{files: [{fileId, name}], pages}` to the
retrieval service's `/paper/pages` (`paper.show`), which assembles the
paper as AI marking does (`paper.assemble`) and renders each page at the
grader's edge: a PDF's page or an image as an image after the JSON, a text or
Office file as its text; a page past the paper is refused
(`page_out_of_range`). A text page too long for the result is cut, longest
first, and marked `text_cut`; asked for alone it keeps the most. An attempt
answered in the app refuses `pages`. A call with `pages` takes the heavy
class, as `view_pages` does (§7, Rate classes).

## Writes

Each Go write runs the app's routes as the caller, as the reads do, so the
app's validation, role checks, account gates (a frozen account is refused, a
grace one at its storage limit organizes but adds nothing), caps and rate
classes decide (§1, D9). Every write needs `capy:write` and takes the `mcp`
write class, `create_upload_link` and `retry_processing` the heavy one. None
is idempotent, and nothing retries: a call the client repeats runs again.
`save_topic`, `save_bank` and `trash_item` are destructive (§8); the rest are not. A write
of several steps (`update_item`, `save_topic` with `order`) that is refused
after a step changed something says what changed, and that stays changed.

| Tool | Routes | Result |
|---|---|---|
| `save_workspace` | `POST /api/workspaces`, or with `workspace_id` `PATCH /api/workspaces/{id}`; `kind` only at create (D24) | `workspace` as `list_workspaces` lists it, `created` |
| `save_topic` | `POST /api/workspaces/{id}/topics`, `PATCH /api/topics/{id}`, with `delete` `DELETE /api/topics/{id}`; `order` (0 first) through `POST /api/workspaces/{id}/topics/reorder` with the whole order, as the app's drag and drop sends it. A topic to change must be one of `workspace_id`'s (`GET …/topics`) | the topic (id, name, description, order), `created` or `deleted` |
| `update_item` | in this order: `workspace_id` (a file outside workspaces) `POST /api/files/move`; `name` and `topic_id` (`"none"` takes it out) `PATCH /api/files/{id}` or `PATCH /api/materials/{id}/metadata`; `hidden` `PUT …/hidden`; `after_id` (`"first"`) `POST /api/workspaces/{id}/content/reorder` with the topic's items in the tree's order (position, files first on ties, then newest, as `workspaceContent.ts` sorts) and the item moved | the item's workspace and topic now, `changed` (workspace, name, topic, hidden, order) |
| `trash_item` | `DELETE /api/files/{id}` or `/api/materials/{id}` with the call id as `requestId` | `episode_id` and `purge_after`, read from the receipt the route wrote, and `hidden_from_assignments` (`store.MCPAssignmentsHolding`): the assignments of classes the caller owns or edits that list the item among their files, which leave it out while it is in the trash (`fillAssignmentFiles`) and show it again once restored (MCP testing 2026-12-03, Epo "Yes, make them"). `shown_in` lists the items showing a trashed film that the user edits and `shown_in_others` counts the rest (`FilmsShownIn`), which say it can't be shown until it is restored (Epo 2026-12-24, "warn for any item"). A refused trash of a graded quiz's own quiz tells its class's staff it goes only with its graded quiz, through `delete_assignment` (`store.MCPGradedQuizOf`; anyone else still reads not found or not allowed) |
| `restore_item` | `POST /api/trash/{source_file\|material}/{id}/restore` with the episode and the call id as `requestId` | the item's workspace and topic |
| `save_bank` | `POST /api/item-banks` (with `workspace_id`, shared with that workspace to edit, decision 3); with `bank_id`, `PATCH /api/item-banks/{id}` (name and description only, the owner; a rename of My bank is refused before the route, in the tool's own words) or one `DELETE …/questions/{id}` per `remove_question_ids` (an editor or the owner) | `bank` as `browse_bank` lists it (left out when the read after every removal landed fails), `created`, `removed`; a removal refused partway says what was removed. Operations `create_bank`, `update_bank`, `remove_bank_questions` |
| `copy_bank_questions` | from `bank_id`, exactly one target: `target_bank_id` (`move` too) `POST /api/item-banks/{id}/questions/copy`, both banks' roles read first; `quiz_id` `POST /api/quizzes/{id}/bank-questions` with `insert: true`; `workspace_id` with `quiz_name` (and `topic_id`) `POST /api/item-banks/{id}/quizzes`; `duplicate` (with `name`) `POST …/duplicate`. At most 150 into a quiz, 2,000 otherwise | `copied`, the copies' `question_ids` from every target (in the order of `question_ids`; a duplicate's newest first, as `browse_bank` lists the new bank; Epo 2026-12-08, "Yes, all targets"), and where: `target_bank_id` and `moved`; `quiz_id` and `workspace_id`; a new quiz's `created` and `topic_id`; a duplicate's `bank`; `images_dropped` from the route's `droppedAssets`, with `limit_bytes` and `name` for a film, picture or clip over the user's plan's size for one, and `question_left_out` where a part of the question held nothing else, so that question is not copied (Epo 2026-12-23). Operations `copy_to_bank`, `copy_bank_questions` (a row in the quiz's workspace), `duplicate_bank` |
| `create_upload_link` | the app's upload create as a check (`?check=1`), then a link (Upload links, below) | `url`, `method` `PUT`, `curl`, `expires_at`; with an attached file, `uploaded` |
| `retry_processing` | `POST /api/files/{id}/retry-processing` with the app's Retry's fast parse | `queued`; the route's 409 reads that only a failed file is retried, and not while queued (MCP testing 2026-12-03, Epo "Yes, make them") |
| `copy_item` | `POST /api/files/{id}/clone` or `/api/materials/{id}/clone`; `workspace_id: "none"` copies outside workspaces. The source's place is read first; a copy out of another workspace logs a read of the source there, so that workspace's owner sees it | the copy's id, name, workspace and topic, and `images_dropped`: what a note's, quiz's or set's copy left out, as `copy_bank_questions` answers it (Epo 2026-12-23) |

**Call ids** (§4). Each `tools/call` gets a server-minted id,
`mcall_` and 24 hex digits (`newCallID`); the client sends no idempotency
key. What a write creates derives from it: the trash and restore receipts
are keyed by it as their request id (`store.RequestOperationID`, scoped to
the user), an upload link's id is it, and an internal write's receipt and
created ids derive from it (below).

**Actor binding** (the contract for part 2b). `POST /api/internal/materials`
and `POST /api/internal/documents/edit` take `mcp: {connectionId, callId,
tool, callToken}` in place of a chat turn's `assistantMessageId` and `toolCallId`
(`internal_actor.go`, `bindWriteActor`). A chat turn binds as before: its
message must be the actor's, in the conversation of the workspace the call
names (the account conversation for an account call), and its receipt keeps
the conversation, message and tool call. An MCP call carries the gateway's
signature of it (Epo 2026-12-02): `callToken`, `{expiry}.{mac}`, an
HMAC-SHA256 under `MCP_LINK_SECRET` (prefix `mcp-call:v1:`, as the `/dl` and
`/ul` links have theirs) over the call id, the connection, the user and an
expiry 90 s out, the gateway's own wait on `/tools/call`
(`pipeline.SyncTimeout`), so no write lands after the gateway has answered
(`mcpserver.CallToken`, minted per call). The route checks it with no
database read (`mcpserver.VerifyCallToken`): a call id not of the gateway's
shape, naming both actors, or a token that does not sign this call, connection
and user 400 `invalid_input`; an expired one 409 `mcp_call_expired`, so a
made-up call id writes nothing and a retry landing minutes after the call
answered is refused. The call then binds to a live connection of the actor,
read at the write (`store.MCPConnectionUser`): another user's or an unknown
connection is 404, a revoked or lapsed one 403 `connection_revoked` or
`connection_lapsed`. With MCP off (no secret) no token verifies. Its receipt has no
conversation or message and the call id as `call_id`; its receipt id, the
material's id, embedded rows and figures derive from `("", callId)` through
the same functions a chat turn's use (`store.ChatOperationID`,
`ChatMaterialID`, `ChatAssetID`), so a replayed call finds its receipt.
The routes' role and account checks run as for chat. The retrieval service
forwards the `actor` `/tools/call` gave it: `{connectionId: actor.connectionId,
callId: actor.callId, tool, callToken: actor.callToken}`. The write receipts
keyed by the call id stay: they keep the service's internal retry of a call
from writing twice.

## Pipeline writes

The four writes of §5 rows 11–14 run in the retrieval service
(`retrieval/mcp.py`) on the internal create and edit routes the chat's writes
use, with `scope: "account"` and the MCP actor `{connectionId, callId,
tool}` in place of a chat turn's (Actor binding, above). The routes decide
who may write as the app does (D9): creating needs an editor of the
workspace (`accountDestination`; outside workspaces anyone), editing an
editor of the item (`accountTarget`), and their account gates apply. Each
needs `capy:write` and takes the `mcp` write class; `edit_document` is
destructive (it removes), the others not; none is idempotent. There is no
Undo (D14): an undo payload a receipt carries is dropped.

| Tool | Writes | Result |
|---|---|---|
| `create_note` | `POST /api/internal/materials`, kind `note`, the markdown as `content`, converted by the editor's importer (its Rust port in collab since 2026-12-11, which refuses markdown past its cost bounds, [plate-editor.md](frontend/plate-editor.md); fenced quizzes and sets become embedded items, a ```` ```table-view ```` fence a table view, an image URL a link; a library `figure:` is refused, D13; an `asset:` image is refused, since a new note has none) | `id`, `title`, `url`, `kind`, `workspace_id`, `created`, `block_ids` (its top-level blocks), Go's `notice` when there is one |
| `save_questions` | with `bank_id`, a Go handler instead (`mcpserver/bank.go`; the retrieval service never sees the call): it reads the bank's role, checks every question (`questions.Validate`, the route's tag rules) and every image and film it names, its drawings' op and `pictures` images included, against the live-quiz hold (D33) before the first write, reads which ids are the bank's (`GET …/questions?ids`), then one `PUT …/questions/{id}` (tags left out are kept, decision 7) or `POST …/questions` per question, in order; a refusal partway names what was saved and the images those left out. It answers `bank_id`, `url`, `questions` (`id`, `replaced`) and `images_dropped`, operation `save_bank_questions`. Without `bank_id`, as follows: without `quiz_id`, `POST /api/internal/materials`, kind `quiz` (hidden in a workspace, as every quiz an editor makes); with it, `POST /api/internal/documents/edit` with `replace_question` for a question whose id is the quiz's and `add_question` for the rest, chained after `after_question_id` or the quiz's last question. An added question's parts get fresh ids from the call id too (`p_`, as its own `q_`): answers are keyed by part id, which the validator holds unique across a quiz (Epo 2026-12-03, "Tool renames them"); a replacement keeps the part ids sent, and the room refuses a question naming a part id another question of the quiz holds (`refuse_claimed_parts` in `items::quiz::apply_commands`, `invalid_input` "part id … belongs to question …"), which would otherwise overwrite that question's answer key (MCP testing on UAT, 2026-12-03). A refusal naming a `q_` or `p_` id the tool gave an added question or part names it as the call sent it instead, with where it sits (`part "a" (questions[1].parts[0])`, and `question q_…` as `questions[1]`), since the agent never saw Capy's ids (MCP testing on UAT, 2026-12-08). Every refusal of a question names its part or else the question (`questions.Validate`, the quiz room's caps, and a new quiz's check, which drops its own `questions[i]:` for a question with an id), so one reads `invalid question: part "a" (questions[1].parts[0]): missing solution` or `questions[1]: a question's parts: at most 7` (Epo 2026-12-08, "Yes, add positions"); a section's cap says which section (`the part's canvases`, `the stem's canvases`, `group g1's canvases`), and a `bank_id` write names a question once, by its id or else as `questions[i]`, its progress lines too (`whether questions[1] was saved is not known`; Epo 2026-12-08, "Yes, fix them"). The description and the quizzes guide spell out drawn parts (the empty `{"type": "canvas"}` block in the part, or `shared: true` with one in the stem or its group; one per stem, group or part; `fieldlimits.QuestionCanvases` a question) and question groups (`groups`, a part's `group`), both of which the validator takes | the quiz's `id`, `title`, `url`, `workspace_id`, `created`, and `questions`: each one's `id`, `parts` (its part ids) and `replaced`, in the order sent |
| `save_flashcards` | without `set_id`, `POST /api/internal/materials`, kind `flashcards`; with it, the edit route with `replace_card` (its `expected_front` and `expected_back` read from the set now) for a card whose id is the set's and `add_card` for the rest, chained after the last card. A card's `image` (Epo 2026-12-05, card images) and `backImage` (Epo 2026-12-18, "Back picture too") are each an image asset of the set (`store.material_asset_ids` with purpose `image`; a new set has none, so they are refused on a create): `add_card` puts them on the new card (`materialdoc.CardNode`), `replace_card` sets them, null removing one (sent to the room as `""`, `ReplaceCard.image` and `back_image`) and left out keeping it. A face may show a film (`film`, `backFilm`) instead. Send its file ID to set it or null to clear it, including when switching visual kinds. Omission preserves it. A set's `fetch` also shows each card's `image` and `backImage` (asset ids) and `film` and `backFilm` (file ids) (MCP's inspect sends `assets`, and Go adds them from the set's live projection, `cardVisuals`); the chat's read is unchanged. A set holds at most 500 cards (Epo 2026-12-11): a create past it is refused by Go ("a flashcard set holds at most 500 cards"), and an add past it by the collaboration server's writer check ("501 flashcards over 500"), unless a merge already took the set past it; the schema names no count | the set's `id`, `title`, `url`, `workspace_id`, `created`; a create's `card_count`, an edit's `cards` (each `id` and `replaced`, in order) |
| `edit_document` | the edit route with a note's `replace_text`, `replace_block`, `update_block`, `insert_markdown` and `remove_block` (a mind map's or diagram's `replace_block`), a quiz's `remove_question`, a set's `remove_card` | `id`, `title`, `url`, `kind`, `workspace_id`, `block_ids` the markdown became, `relocated` inserts whose anchor was gone, `notice` |

- **Creates.** `workspace_id` is a workspace or `"none"` (outside
  workspaces, where `topic_id` is refused), and a create needs a non-blank
  `title`: Go's default titles are not used. A call naming an existing quiz
  or set takes no `workspace_id`, `title` or `topic_id`.
- **Created ids** derive from the call id. The material's id, receipt and
  fenced items are Go's (`ChatMaterialID("", callId)`, Actor binding). New
  questions are `q_` and new cards `c_` with ten hex digits of
  `sha256("\n<callId>\n<n>")` (the chat's `questions.question_id` with no
  message), so the internal retry of the same call sends the same ids and Go
  answers it from its receipt; a question's own id that is not the quiz's is
  replaced by a new one. `add_card` keeps the `card_id` it is sent (the chat
  sends none and gets a minted one), so new cards land in order and the result
  names them. A new set's cards are minted by Go: `fetch` lists them.
- **Questions** are sent in the stored format `fetch` returns, up to 150 a
  call (`QuizParts`, a whole quiz), each checked by Go's validator. Every
  editor asset a question names (images, drawn canvases' boards and pictures,
  drawn sample answers: Go's `questions.AssetIDs`) must be a ready asset of
  the target quiz (`store.material_asset_ids`), so a new quiz takes none: its
  images are uploaded with `create_upload_link` and `material_id` and added
  in a second call. One a save trashed for going unused 60 s
  (`pruneMaterialAssetsTx`; an agent that uploads several, then places them
  one call at a time, has its own earlier call trash the rest) and not purged
  yet counts, and the write that names it restores it (every content write
  restores the assets it names); a refused call leaves it trashed. A card's
  pictures (`image`, `backImage`) the same, checked only after the set is
  found to be the caller's.
- **Interactive HTML** (2026-12-21). `create_note`, `insert_markdown` and
  `replace_block` use the same top-level `html-embed` YAML fence as chat.
  The notes guide includes a working example, the embed catalog's sandbox rules,
  the 64 KiB source limit, the 300-character caption limit and the ten-block cap.
  A replacement keeps the original caption. The block's `expected_text` is
  empty and cannot detect a concurrent edit to the snippet alone.
  Ordinary `fetch` shows the caption. Use `format: "html"` with the note ID
  and `block_id` to read one snippet as untrusted text. This uses the same
  authorized material read as `format: "plate"`, which can also show HTML
  inside a node but cuts oversized nodes. Join the HTML pages without a separator.
  Like canvas record reads, a cursor refuses a changed source between pages.
- **Images** (Epo 2026-12-02). A note's markdown places an image already uploaded to that note
  (`create_upload_link` with `material_id`) as `![caption](asset:<asset
  id>)`, title `"small"` for half width, in `edit_document`'s
  `insert_markdown` and `replace_block`. The converter keeps `asset:<id>` as
  the image's `assetId` (as it keeps `figure:`); Go then points it at the
  asset with its `name`, `contentType` and `sizeBytes` when the asset is a
  ready image of the note edited (`store.PlaceMaterialImageAssets`,
  `placeAssetImages`), and refuses the edit naming any other id (another
  note's image, an unfinished or purged one, a made-up id). An image the
  note's save trashed (uploaded more than 60 s before a save that did not
  use it, `pruneMaterialAssetsTx`) is restored when every id of the edit is
  placeable, as the save that uses it again would restore it, until the
  purge a day later. The read and the restore hold the rows' locks in one
  transaction, so a purge that deleted one first leaves it refused (and
  nothing restored), and one restored first is kept. An audio clip uploaded
  to the note is placed the same way and becomes an audio block as the
  editor makes one, without a width (`store.PlaceMaterialMediaAssets`,
  `materialdoc.ResolveAssetRefs`; Epo 2026-12-05, "Place it in notes"); the
  Rust edit admits an `audio` naming an asset with no URL as it does such an
  `img` (`inserts_media`; until 2026-12-06 it refused every audio block, which
  the UAT recheck found as "media nodes cannot be inserted by an edit");
  `fetch` shows it as `![caption](asset:<id>)` too (`noteImageProperties`
  reads audio blocks, and each nested one names its `type`), and
  `download_file`'s `asset_id` reads its bytes. `create_upload_link` refuses
  an audio clip for anything but a note (`MCPItemPlace`'s `Kind`): a quiz's
  questions and a set's cards hold none. `create_note` refuses one: a new note has no images, so its
  description says to create it, upload, then insert. A chat write's
  `asset:` image keeps what the converter made of it before: a paragraph
  holding a link with no URL (`materialdoc.LinkAssetRefs`, D17). `fetch`
  shows each top-level image block as `![caption](asset:<id>)` (an empty
  alt with no caption), the caption as the alt text the converter reads back
  and the title `"small"` on one at half width (`width` `"50%"`, what the
  converter makes of that title; Epo 2026-12-06), so a `replace_block` that
  copies the line keeps both (another width set in the app is not kept), and the images nested
  in a column group, callout or table as indented
  `[id] (img) ![caption](asset:<id>)` lines under their block (the editor has no toggle element): its read of the inspect route
  sends `assets`, and Go adds the block's `assetId`, `name`, `caption` and `width`,
  or the nested images (`images`), from the note as its live room projects
  it (`noteImageProperties`); the chat's inspect sends no `assets` and reads
  as before.
- **Table views** (Epo 2026-12-05, "table view should be doable"). The MCP
  note format offers the editor's ```` ```table-view ```` fence, the block
  as JSON with its kinds and caps (embeds.md, Table views; `get_guide`'s
  notes topic gives them, `create_note`'s description points there), in
  `create_note`, `insert_markdown` and `replace_block`. The converter makes it a `table_view`; one it keeps as a
  code block (not JSON, or no block a writer may store) is refused with the
  rule it breaks in Go's validator words (`materialdoc.KeptTableViewFence`,
  in `placeAssetImages`). The Rust edit checks an inserted table view's block
  with `table_view::block`; it took one for a figure before and refused every
  table view. The room holds the block as its live map, so people's later
  edits merge entry by entry, and a write stops at the caps an editor stops
  at (`CheckWritten` on a create, `check_written` on an edit). `fetch` shows
  one as `[id] (table_view)` with no text and its block JSON, summed up past
  5,000 characters with its row, column and view counts (MCP's `_list_counts`;
  the chat's summary is unchanged) and a pointer to `fetch`'s `block_id`, which reads it
  whole (the `fetch` row). `update_block` changes it in place; a `replace_block`
  expects `""` and rewrites the whole block as one fence under a new id, so
  an edit someone makes to the old block while the call runs is lost with it.
  The chat agent writes none (its format is unchanged, D17; the catalog's
  `edit.agent` stays empty).
- **Graphs** (Epo 2026-12-05, "the graph should be quite easy to write?",
  then "sure"). The editor's importer already read a ```` ```graph ```` fence
  (`customBlockNode`, the question block's schema) and the Rust edit checks it
  with `material::figure_block`; MCP now says so: `create_note`'s note format
  names the fence and `get_guide`'s notes topic gives the graph JSON (board,
  every element kind, the `fieldlimits` bounds), which `save_questions` points
  to for a quiz's graph block too. A formula row's LaTeX is not checked
  anywhere (Epo 2026-11-18): one the browser cannot read draws nothing. A
  graph naming a point it does not hold is refused naming the element and the
  point ("segment s1 names p1, which is not a point of the graph"; a point
  named twice and a center likewise), in the question schema's Rust check
  (2026-12-06; it said "Lines must refer to existing points." for every kind
  before). The chat's format is unchanged.
- **update_block** (Epo 2026-12-05, "do we not have like a
  edit_block/delete/insert block over replace block? (so id stays the same",
  then "sure"). MCP's `edit_document` takes `{type: update_block, block_id,
  block?, remove?}` for a top-level chart, plot, graph or table view, with no
  expected text. Go passes `block` and `remove` through
  (`normalizeMaterialCommands`; the chat's tool and its `supported:` lines do
  not name it). Rust's `DocumentCommand::UpdateBlock` merges them into the
  block the document holds (`updated_block`): a chart or plot takes `block`
  whole; a graph or table view takes each key of `block`, null removing it,
  except the lists keyed by id (`elements`; `columns`, `rows`, `views`),
  whose entries merge by id (a new id appended, an existing one changing
  only the keys sent, null removing a key), then `remove`'s ids by list,
  where a removed column takes its cells and the sorts naming it
  (`deleteColumn`'s rule); an id already gone, or named twice, refuses. The result is checked
  whole as an insert is (`assert_node_shape`) and written with `set_nodes_at`,
  whose `SetNode` goes through `figure_map::sync` or the table view's
  `edit_map`: only what differs from the document is written, so a person's
  edit to another graph element, row, column, view or cell while the call
  runs stays (`figure_map.rs`, `table_view.rs` tests). A graph element, a
  column's options and a view's sort are written whole, so two edits to one
  of them at once keep one (the Yjs client order decides). A chart sent
  whole keeps a series a merge left past what `fetch` shows, as the app's own
  whole-chart save does (`a_whole_figure_write_removes_only_entries_its_read_showed`).
  The store's caps hold it as they hold an insert (`check_written`, the
  server's `an_updated_table_view_grows_no_list_past_its_cap`), and
  `undo_cost` bounds it by the block and what it sends.
- **Expectations** are recomputed at edit time (§4): a removed question's
  `expected_text` must equal one of its text blocks whole (whitespace
  collapsed on both sides), or be `""` for a question with no text block,
  and a removed card its expected front exactly, as the inspect route reads
  them now; a stale one refuses the call with the question's text blocks as
  they read now. The route then takes the removal by id. A block's `expected_text` that
  differs from the block's stored text only by the whitespace at its ends,
  which `fetch`'s line hides, expects the stored text (the chat's shown views,
  for every block, since `fetch` shows each block's text as stored). Rust
  compares every other expectation exactly; a stale one refuses the whole
  call with the target as it reads now (`Block b1 (p) now reads: …`, or the
  note's blocks for an id that is gone).
- **Refusals and failures.** A route's 404 and 403 read "not found or not
  allowed", except the connection's 403s (`connection_revoked`,
  `connection_lapsed`) and those that say why (`REFUSAL_GUIDANCE`, the
  gateway's `refusalGuidance` codes: a viewer's `permission_denied`, the
  limits, the account's states), which pass with their message and a line of
  what to do next, and reach the agent as `<code>: <message>`; other 4xx are
  refusals with the route's message (status 422 to the gateway). A transient answer (timeout, 429, 5xx) retries the same
  call up to three times; when no try answers, `/tools/call` answers 502
  `write_unknown` with `wrote` (the route it aimed at, the workspace and the
  item, an edit's from its access row, a create's from its destination), and
  the gateway writes the activity row `unknown` with that aim, since the
  write may have landed. Nothing
  retries a refusal. Receipts carry the call id and no conversation, so the
  chat's receipt read (`/api/internal/agent-operations`) does not recover
  them.
- **Activity.** `wrote` names the internal route that ran, `create_material`
  (a new note, quiz or set) or `edit_document` (any change to an existing
  one), the item's workspace (from its access row, or where it was created)
  and the material.

## Canvases

Agents read and draw on canvas materials over MCP only (Epo 2026-12-05: the
in-app chat agent gets no canvas tools). The plan and its decisions are in
`todo-canvas-mcp.md`; the decisions are also in `human/mcp.md`.

**Which canvases:** every canvas material, workspace or personal. The app's
own rules apply: a canvas is private to its creator until shared, viewers
can't edit, and a payer at the storage limit makes it view-only.

**Tools:**
- **`fetch`** on a canvas returns the board as records (`mcpserver/canvas.go`).
  It reads `GET /api/canvases/{id}/records?from=&budget=36000`: collab pages
  the records and cuts one over the budget alone to `{cut, id, type, seen,
  x, y, w, h}`. The cursor is collab's `next`, the next record's place in
  z-order. Collab counts the JSON unescaped, so Go ends a page early when its
  escaped text would pass 36,000 bytes, and cuts a lone record the same way.
  - With `check_drawing: true` and optionally a cursor, an ordinary canvas
    records page includes up to twelve short observations in `metadata.checks`.
    They cover independent coincident connector ends, overlapping unrotated
    text boxes, stored part dimensions and the deviation of free segment
    contacts from tangency on a coordinate circle. Only records on that
    page are compared. Review dimensions against the actual question.
    Findings come before the dimension listings; past twelve, the last line
    counts what was left out. Plane elements are read one at a time, so a
    shape the check does not know (an ellipse's center pair) leaves the rest
    checked, and a record that cannot be read is named. A contact counts as
    on the circle within 0.2% of its radius (coordinates typed to three or
    four decimals) and is reported only under 10° from tangency, so secants
    and radii are not; hidden elements are skipped (Epo 2026-12-15).
  - With `preview: {x, y}` alone beside a canvas material id, fetch is heavy.
    The optional boolean `small` inside preview halves both raster dimensions
    to 784 × 490 without changing the crop or the charge. The same layout
    and drawing sandbox are used. Full-size server draws capture notes at
    1.5 pixels per CSS pixel. Compact previews align each visible note to
    the output grid and average a 2 × 2 square per pixel to retain thin
    strokes. No remaining allowance is returned.
    The gateway checks the live canvas and the room checks read permission
    again. Collab prepares a detached crop from the current state. The
    question renderer draws 1920 × 1200 units from the given integer corner
    as a 1568 × 980 WebP. The result includes the version, area, the ids of
    records it left out (`omitted`) and of pictures it could not draw
    (`missing_images`). `omitted` holds records of kinds a question's
    canvas does not hold (cards, links, stickers, mind maps, doc-mode notes,
    and connectors to them) and records whose text holds a character the renderer
    cannot draw (`picture::drawable`), leaving out any wholly outside the
    area; a record with no position is always listed. Only ready image
    assets owned by that canvas and at most 1 MiB (the renderer's cap; a
    workspace canvas takes 2 MiB) enter the cache read; the rest are listed
    in `missing_images`. More than 16 picture placements in the area is a refusal
    naming the preview area. The drawable files share a 10 MiB budget by source id;
    past it the picture refusal ends "; move the area", as the count's does.
    Two gateway slots bound concurrent crops, downloads and draws, and each
    user has one preview in them at a time. A preview that waits 20 s for
    its turn and a slot is the approved busy refusal (still charged). A
    complete crop can reuse a WebP from the last 32 draws (4 MiB total
    per gateway) after both access checks and a fresh live crop. The key
    includes canvas id, version, integer corner, scale and a hash of the
    crop. For pictures the gateway rechecks ownership and readiness, reads
    the current files through the disk cache and includes a digest of each
    image id and its bytes in the key. A crop with missing pictures always
    redraws and stays out of this cache.
    No preview or temporary id is persisted. Ordinary reads
    keep their existing record cache and never start a draw.
  - With `block_id`, fetch reads one record whole (`?record=<id>`; unknown is
    collab's 409 `not_found`), its JSON paged by `<offset>.<mark>` cursors as
    a note's block is: a record changed between pages is refused.
- **The routes** `GET /api/canvases/{id}/records` and `POST …/edit` answer
  only MCP's in-process requests (`auth.Dispatched`): any other request is
  404, and both are hidden from the OpenAPI document. MCP's rate classes are
  their only limits.
- **`list_files`** lists canvases, kind `canvas`. It sends `canvases=true`, which
  the Files page never sends, so the Files page is unchanged.
- **`edit_canvas`** `{file_id, ops}` and **`create_canvas`**
  `{title, workspace_id | "none", ops?}` call `POST /api/canvases/{id}/edit`.
  - Before creating a canvas with initial records, the in-process
    `POST /api/canvases/check` checks workspace membership, cards and adds.
    `/internal/boards/check` applies the real workspace writer against
    the initial state without material or room creation. The subsequent edit
    repeats validation. If a later write fails, the refusal identifies
    the canvas that was created. Images require an existing canvas id.
  - Before collab sees the ops, Go fills in a material card's `kind` and
    `title` (an add, a replace, or an edit's `set` naming `materialId`), and
    checks the card: the caller can open the material, and it's a quiz or set
    of the canvas's workspace, or any film the user manages.
  - An edit's `set` naming `title` or `kind` without `materialId` is refused
    on a material card. Go knows the card from an earlier op of the call, or
    reads the record (`?record=`); a group's title and a chart's kind pass.
  - Go also checks that every image `asset` is one of the canvas's own image
    assets.
  - The operation id is `RequestOperationID(user, call)`, so a retried call
    gets its first answer. The request hash is over the ops as the agent sent
    them, before the cards are filled in.
- **`create_upload_link`** takes a canvas as `material_id`, for images only.
- **`view_pages`** doesn't take canvases. The agent reads text, as with Miro
  and Excalidraw.

**Records** (`board_agent/records.rs`) are the stored keys, with these changes:
- `x`, `y`, `w`, `h` instead of the `xywh` string;
- text keys as plain strings, except a note's block text, where an inline
  formula reads as `$...$`, a dollar sign as `\$` and a backslash before either
  as `\\` (Epo 2026-12-11). An agent writes a note's text the same way
  (`Texts::note`): dollars pair as the notes' markdown pairs them (remark-math's
  text math: a run closes at the next run of its length, one space each side is
  padding), and a formula is stored as the editor stores one, a space carrying
  `latex`. A formula past `LATEX_MAX` is refused at the op ("the board can't be
  read: a formula in a note: LaTeX past 2000 characters"); its characters are
  checked with the op's on a question's canvas, and KaTeX reads it where the
  picture is drawn, as a formula card's. What was read writes back to the same
  text, but for what markdown cannot write: two formulas side by side read with
  a space between them and an empty one is left out, so writing them back adds
  the space or drops the empty one;
- keyed lists as arrays;
- a group's members and a mind map's nodes as lists;
- strokes as their box and point count;
- `seen`, a hash of the stored content.

Reading lists records in z-order with the board's `version`, `bounds` and
`count`.

**Ops** are `add`, `edit`, `replace` and `remove`, at most 50 a call, all or
none (`board_agent/write.rs`).
- `edit`, `replace` and `remove` carry the target's `seen`. A changed target
  refuses the whole call as `stale` and shows it as it is now.
- These are refused:
  - a locked element (`locked`);
  - a removal another element still names (`referenced`): one refusal
    names the elements that still name each removed one, in order, the
    first five and how many more;
  - adding a freehand stroke or a KLIPY picture (Epo: strokes and GIFs are
    read-only for agents);
  - changing a stroke's `w`, `h` or `lineWidth`, or replacing a stroke:
    BlockSuite fits a stroke's points to a new size only for a person's own
    change, so agents move and turn strokes only;
  - a mind map left with no nodes (the browser draws it as a placeholder).
- There's no Undo (D14).

**Collab** (`collaboration-rs/crates/server/src/board_agent/`):
- `POST /internal/boards/read` and `/internal/boards/edit` use the documents
  routes' secret.
- **Edits** run on a scratch document built from the board room's live state,
  under the board work permit. The update is then admitted through the room
  as an agent edit, with the same board checks as a person's update. A canvas
  that was never opened starts from `BOARD_FIRST_STATE`. The answer's
  `seen`s are read from the records the edit touched alone, and the version
  from the board's state vector, not from the whole board read again
  (todo-collab-memory.md: an edit on a 4 MB board took 53 MiB and 550 ms with
  the second read, 42 MiB and 280 ms without).
- **One edit per canvas at a time**, from its snapshot to its admission
  (`App::board_edits`, in process: collab runs as one service). Two calls
  adding the same id, or passing the same `seen`, never both land. People's
  edits meanwhile are not waited for: `seen` covers the records an op names.
- **A loaded room that doesn't answer** within 10 s refuses the read or edit
  with 409 `unavailable_target` ("try again shortly"), which the gateway
  passes to the agent. The saved board is read only when no room is loaded,
  since it lacks the room's unsaved updates.
- **The receipt** is stored with the update in `agent_operations`, under kind
  `edit_document`: the kind check allows nothing else, and the answer is in
  `effect.board`.
- **What's written** is checked against the board catalog's key table.
- **Defaults:** each new element starts from the catalog's `defaults`, which
  BlockSuite's `addElement` writes and its loader doesn't fill in. Without
  them, its renderer throws on a shape with no `radius`.
- `boardRules.corpus.test.ts` holds the defaults equal to BlockSuite's, and
  `boardAgentWrites.test.ts` runs the browser's board checks over the agent
  boards fixture (`crates/server/fixtures/agent-boards.json`).
- **Geometry** (Epo 2026-12-07, Q1 A, Q2 A, Q4 A), ports of the browser's
  checks and settling:
  - `shape_marks.rs` (shapeMarks.ts, shapeKinds.ts, polygonShape.ts): a
    polygon's `corners`, `marksFrame`, a shape mark, and a shape's outline
    and marks as graph elements. A shape mark gets the plane element's check
    (`notes::figure_map::check_element`), and its refusal names the mark and
    why (`shape_mark_issue`: a place the shape hasn't, a label past its box,
    or the element check's reason), as a plane element's does.
  - `solid.rs` (form.ts): a solid's `form` and marks as stored refs, and the
    marks in view. `check_solid_mark` names a refused mark and explains its
    rule, including a corner name's `at` object and the exact id it needs.
    A write that leaves more than 32 in view, and more than
    the solid showed before, is refused (checked on a write of its marks, not
    of its form); people's merged marks past it stay.
  - `settle.rs` (graph/rules.ts): an add or replace of a plane or shape, and
    an edit sending `elements`, `marks`, or a shape's `corners`, `from`,
    `marksFrame`, `radius`, `shapeType`, `w` or `h`, is settled before the rules check,
    so ruled points are stored where their rules put them. Its arithmetic is
    JavaScript's (`Math.round`, V8's `Math.hypot`); `fixtures/settle-cases.json`
    pins the answers for both sides (`settleParity.test.ts`). What settling
    would drop from the agent's own write (against the stored record) is
    refused instead: a rule it sends naming an element the figure doesn't
    hold, a removal of an element a rule stands on, a rule on a ready-made
    point (the editor drags the corner) or beside a number `at` (the outline
    is its rule), a ready-made point away from its place, and a new or changed
    mark on another shape type. A rule a person's edit left without its
    element is dropped, as the editor drops it. An edit of `radius` settles
    too.
  - A keyed list past its cap (a shape type's marks, a plane's elements) is
    refused only when it is also longer than the record held, as the editor's
    caps take people's merges; a list item that doesn't fit is named.
  - A new shape or solid gets an empty `marks` map, as BlockSuite's model
    makes one; a shape's marks are capped per mark type, a polygon needs its
    corners, and a solid starts from the catalog's `defaults.solid`.

**The viewer App** (MCP Apps, `io.modelcontextprotocol/ui`):
- `edit_canvas` and `create_canvas` carry
  `_meta.ui.resourceUri: "ui://capy/canvas"` (`MCPTool.Viewer`), and their
  results carry the `file_id`, `title` and `url` the page reads.
- **Served** as the resource `ui://capy/canvas` (`text/html;profile=mcp-app`,
  go:embed, `_meta.ui.prefersBorder`; no CSP domains, as the page loads
  nothing) on every scope's server, which advertises the extension with that
  MIME type in its capabilities (`mcpserver/viewer.go`).
- **`view_canvas`** `{file_id}` (`MCPTool.AppOnly`: `_meta.ui.visibility:
  ["app"]`; read class) reads `GET /api/canvases/{id}/records?state=true` as
  the user. The board goes to the page in the result's `_meta`, under
  `capy/viewer` (`{state, title}`; `call.viewer`, `viewerKey`): MCP Apps
  names no key there, only that a result's `_meta` is "not intended for model
  context" (spec 2026-01-26, Data Passing, Best Practices). The budget counts
  only the content and `structuredContent`, both a one-line `{note}`, so a
  4 MiB board goes through whole and stays out of the model's reach even in
  a host that hands `structuredContent` on. It logs no read.
- **Clients without MCP Apps:** under protocol 2026-07-28 every request
  carries the client's capabilities. A client that leaves out the extension
  gets the spec's text-only fallback: `tools/list` drops `view_canvas` and
  every `_meta.ui` (`withoutApps`), and a call to `view_canvas` is refused
  (`bind`, `runsApps`). Under an older protocol a request carries none (the
  server is stateless; initialize came on another request), so the client
  gets everything. A host there that lists `view_canvas` to the model gets
  only its note, the board being in `_meta`; its description sends agents to
  `fetch`.
- **The page** (`server/internal/mcpserver/viewer/canvas.html`, built by
  `pnpm gen:mcp-viewer` from `src/mcp-viewer/`) calls the app-only tool
  `view_canvas` for the board's saved state. It draws the board with
  `drawBoardPreview`'s detail option: plane and shape labels, formulas as math, link
  cards as their address, emoji, and mind maps' lines (one grey curve each;
  BlockSuite draws them from the tree and never stores them). Images stay grey
  boxes, as the page fetches nothing; a KLIPY GIF or sticker draws nothing, not
  even a box (Epo 2026-12-10: KLIPY's terms forbid keeping a copy). It has an
  Open in Capy button (`ui/open-link`).
- **Limits:**
  - It's view-only.
  - The model sees none of it.
  - Hosts without MCP Apps (Codex and Claude Code, checked Oct–Nov 2026) show
    only the result's JSON and link.
- **No `fetch`:** `fetch` has no viewer, because a tool's UI shows on every
  call and `fetch` reads every kind of item.

**The guide:** `get_guide` serves the canvas pages `canvas`, `canvas-shapes`,
`canvas-math`, `canvas-cards`, `canvas-mindmaps` and `canvas-geometry` (Epo
2026-12-07). Their key lists, enums, limits and defaults come from the board
catalog. `canvas-geometry` covers:
- a shape's figure: which shapes take marks, each type's corners in order, the
  ready-made points, a point's `at` and labels and circles as shares;
- polygons of their own corners, a regular one's corners, and `from` and
  `marksFrame` (the editor's, left alone);
- point rules on planes and figures, which Capy places;
- solids: the form's parts and stacking, the turn, each kind's corner, edge
  and face numbers, and the mark types with stored refs (Epo 2026-12-07:
  agents write a solid's marks as stored, not by letter).

Exam diagrams use the same fields in the editor, viewer and Rust picture.
`canvas-math` shows how to offset labels, mark parallel sides, vary line weight
and fill between arcs or functions. `canvas-geometry` explains how an added
solid segment can override Auto while the underlying mesh keeps its hidden edges.
A solid `planeAngle` takes four point references in `at`. The first pair
defines the shared line. The other two select the planes, one point per
plane. The viewer draws the angle between the two half-planes that hold
them, measured from the shared line, from 0° to 180° (Epo, canvas-next review: a
pyramid's adjacent faces can meet at an obtuse angle), including interior
sections. Collab cannot place the points, so a mark with C or D on the line,
or with the four points coplanar, is stored but not drawn.
Solid segments accept `ticks` (1–3) for equal lengths alongside `parallel`.
Use `leader: true` on a `name` or `point` for a line back to its anchor.
An edge point stores its fraction `t` from the first endpoint, including when
the author divides an edge by ratio, percentage or physical distance.
A solid `text` mark belongs to one part. Its anchor is a fractional
position in the drawing frame (`x` and `y` in 0–1) or a point along an
edge or on a flat face. Free labels stay in the frame as the solid turns.
Attached labels project with their part. The same 16 UTF-16 unit limit
as angle labels applies. Empty text labels are removed.
Labelled solid marks accept a per-label `size` of 8–96 whole pixels before
card scaling. Omitting it keeps the font size for that type of label.
Use `labelOffset: [dx, dy]` on attached labels to place them manually
(up to 512 drawing pixels per axis). Free text uses only its fractional coordinates.
A solid `shade` mark holds 3–8 point references in `at`. The browser and Rust
fill the polygon beneath the lines when these points form a flat convex loop.
A standalone `surface` holds indexed faces and 3D vertices for a custom solid or
open folded sheet. The solid editor saves unfolded surfaces with an optional
`net` containing the original vertices and faces, a parent index per face
(the base points to itself) and the percentage open from 1 to 100. Optional
`labels` lists the closed corners' uppercase letters. `showLabels` repeats
those letters on the corresponding open corners when true. Preserve
this field when leaving the geometry intact and omit it when replacing the
geometry. Renderers draw the current surface and dash shared edges at 100%.
A length mark's optional `dimension` uses 1, 2 or 3 for increasing separation
from the measured span and negative values to flip the arrow to the other side.
For a round part, a `section` mark names its part and stores `at.part`,
`at.t` (strictly between 0 and 1), `at.tilt` (0–90°), `at.bearing` (−180–180°)
and a boolean `shaded`. The fraction locates the plane along its normal
through that part. The browser and Rust renderer derive the outline from
the part dimensions, including straight chords at the caps.
Optional `measure` on a round section chooses `area`, `distance`, `radius`,
`diameter` or `slant`. A polygon uses a separate `sectionLabel` with its
boundary references in `at` and either `measure: "area"` or `measure: "distance"`
with a parallel `base` face index. Each label follows the geometry unless
`text` supplies an explicit override. The geometry guide lists the conditions.
The geometry guide covers surface bounds, face coordinates and
the five linked point constructions. The math guide covers dimension arrows,
leaders and pie angles. The standalone `triangularPyramid` and `rectangularPyramid` forms take width,
depth and height. An arc's `fillTo` also takes an ordered return path along connected segments and arcs. The `statistics` card supports `examBars` and box plots with a separate axis or schematic positions for symbolic labels. Use schematic data for unknowns since readers receive the entire drawing. The `statistics` card in `canvas-math` accepts an `examGrid` with just the two
axis definitions for a blank student exercise. It also accepts a five-number
summary, grouped observations or keyed stem-and-leaf rows. Replace its whole
`data` field to edit. Send raw class counts with the boundaries for `histogram`,
`frequencyPolygon` and `cumulativeFrequency`. The renderer calculates densities,
midpoint positions and running totals respectively. Keep any answer data on
the sample-answer board. Students receive the whole question diagram.
Check the rendered preview at the intended scale, especially for short segments.

The viewer draws a shape's labels as it draws a plane's (Epo 2026-12-07). A marked shape is framed with room for its points' names, which the viewer's crop to the drawing would otherwise cut (`boardPreview.ts` `NAME_ROOM`).

## Question canvases

Agents draw a quiz or bank question's canvas over MCP (Epo 2026-12-08, picks
A, A, A and the reads of `todo-canvas-question-mcp.md`). The in-app chat agent
gets nothing new.

- **`draw`** on a canvas block in `save_questions` takes the op list
  `edit_canvas` takes (at most 50 a canvas, 6 drawn canvases a call,
  `drawn.go` `takeDrawings`): alone it draws on a new board; beside the
  block's kept `board` and `image` it changes that board, which must be the
  quiz's own board asset (quiz path) or the replaced bank question's own
  (bank path). Go takes `draw` out of every block before anything else.
- **The board:** collab's `POST /internal/boards/question` (the secret's
  internal route, no room, no access check: Go admitted the caller) applies
  the ops to the board, sent and answered as board JSON (Epo 2026-12-12,
  `board_agent/board_json.rs`), under the question board's rules
  (`rules::Board::Question`: the question catalog's kinds, image records and
  note images included since P8 with at most `BOARD_IMAGES_MAX` (16) on the
  board, `write::apply`'s area check; the kinds, characters and pictures and
  their refusals are collab's one table, `notes::server_drawn`, read through
  `board_agent/server_drawn.rs`, todo-canvas-picture-renderer.md §12; past 16
  pictures: "a question's canvas holds at most 16 pictures") and answers the whole board, the
  area, the version and every record. Without ops it reads.
- **Pictures** (Epo 2026-12-10, P8) follow the workspace canvas's agent rule:
  before collab, the bucket or the quiz's assets see anything, every image a
  drawing names, each `asset` its ops name and each one its block's sent
  `pictures` map names, must be a ready `image` the question may use
  (`checkPictures`): the quiz's own (uploaded with `create_upload_link` and
  the quiz's id), or for a bank question one the user can open (its resolve
  route) and that the D33 hold lets into a bank (`heldBackAssets`, as for the
  question's own images), which the bank write copies in; at most
  1 MiB, a PNG, JPEG, GIF or WebP (`boardcatalog`'s `drawn.go`, with the
  refusals' words); else refused naming it (a big one as "picture X is N
  bytes; a canvas picture is at most 1 MiB: upload a smaller one", the words
  of every agent path, Epo 2026-12-11). After the edit the block's `pictures` names every picture the board
  holds (`boardPictures`): a kept one by the asset the block's sent
  `pictures` gave, a new one by its own id; a picture the board holds that
  neither names is refused naming it. An asset that is gone is kept as
  named, drawn as missing (Epo 2026-12-10), here and in the retrieval
  service's own-asset check (`_quiz_assets`, `existing_asset_ids`). The
  `question-canvases` guide says so (Epo approved the texts 2026-12-10):
  images and notes' images on the board, `pictures` in the saved block.
- **The answer area** (Q2 A) is the page block's `prop:area`, (0, 0) when
  none is stored, 1920 × 1200 (`area.rs`). Every record a call writes must lie
  inside it: its box as turned, a shape's marks' reach and a connector's
  ends. An op that reaches outside is refused naming the record, its box and
  the area, with `{id, area}` as its details.
- **The picture** (Q3 A; Epo 2026-12-10, every agent write redraws, no
  headless Chromium) is drawn by collab in the same request: the question
  route draws the edited board with its picture renderer
  (`collaboration-rs/crates/picture`, `picture::draw`; plan
  `todo-canvas-picture-renderer.md`) and answers the board and its WebP
  (`picture`, `width`, `height`) together: lossless while it is at most
  400 KiB, lossy at quality 0.75 through libwebp past that, refused past
  1 MiB (`fieldlimits.DrawnPictureBytes`, the board catalog's
  `DRAWN_PICTURE_MAX`; Epo 2026-12-11). Collab has no bucket client, so Go
  sends the files of the pictures the board holds with the ops (`images`,
  base64 by their id on the board): those on the kept board (read through
  collab first, only when the block sends `pictures`) that the block's
  `pictures` map, and the ops' own; a new board takes only the ops'. They are
  read by `boardpictures.Pictures.Files` from their rows first. More than 16 files,
  a picture over 1 MiB or a total over 10 MiB is refused before any file is
  read. The gateway rechecks the byte total after reading at most ten files
  concurrently per draw through its disk cache (`assetcache`,
  `BOARD_ASSET_CACHE_BYTES`; deployment-runbook.md, Board asset cache; the
  blob reaper drops a file when it deletes its object). A
  picture whose row or file is gone is left out and drawn as missing, as is
  one whose file the renderer's decoders can't read (Epo 2026-12-11: uploads
  are not checked against them). A board the
  renderer refuses (a kind or character it cannot draw yet, a picture past
  1 MiB even lossy) is collab's `picture_refused`, 409 with the
  renderer's words, and refuses the write before anything is stored ("its
  picture could not be drawn: …; nothing was saved"). The board's records
  are held to formulas defining no command, notes of at most 100 blocks and
  64 levels and list numbers up to 9999, as every canvas an agent writes is
  held to the numbers the editor makes (the catalog's `ranges`,
  `picture::bounds`; Epo 2026-12-12) and every other number within the
  overflow guard (`NUMBER_MAX`, 1e12 either way: times the largest zoom its
  square still fits f32; a block's `meta:*` times are left out), an agent's
  write past either refused at its op in collab's table's words. Each
  draw runs in a fresh child of collab (`capy-collaboration picture`,
  `pictures.rs`, as markdown's): empty environment, the Office engines'
  sandbox reading only the server's faces, a 100 MiB data cap charged to
  collab's memory admission, 5 s once started, 2 at once after a 3 s wait
  for a slot (Epo 2026-12-12). A child past its time or cap, or
  one that crashes, is the board's `picture_refused` ("the canvas's picture
  took longer than 5 s to draw", "…needed more than 100 MiB to draw", "…could
  not be drawn: its drawing stopped"), nothing saved; past collab's memory
  share a draw is refused 503 `collaboration_busy`, which Go reads as a refusal
  (`unavailable_target`, nothing saved; the tool reads "The server is busy;
  nothing was changed. Try again in a minute.", Epo 2026-12-11) and
  publishing's redraw as the same busy refusal, which the app's routes answer
  503 `collaboration_busy` in those words (todo-collab-memory.md). Each picture's file
  is decoded as it is painted and dropped once drawn, so a draw holds one
  picture's pixels at a time (todo-collab-memory.md: ten 2400 px pictures
  peaked at 236 to 242 MiB decoded together, 45 to 72 MiB one at a time). The
  faces are loaded once at start (`COLLABORATION_PICTURE_FONTS`, the image's
  `/usr/local/share/capy/fonts`).
- **Caps:** the board's compact JSON at most 525 KiB (`DrawingBoardBytes`,
  as Done checks; `boardjson.Check`, Epo 2026-12-12), charged at its gzipped
  size; the picture under the caller's image cap. Both are new editor assets
  charged to the caller: the board a `board` row holding its JSON
  (`store.DrawnBoard`, `board.json`, no object) and the picture an `image`
  (`store.DrawnAsset`, `canvas.webp`, image/webp, in the bucket), named by
  the block as `{type, board, image}`.
- **Publishing** (P7: a canvas picture always exists): before an assignment
  freezes questions their owner holds (`PublishAssignment` and
  `RepublishAssignment`, MCP's `save_assignment` unless `draft`, the
  assignment's quiz; a quiz copied to a graded quiz, the source quiz; a bank
  made a graded quiz, each picked bank question), the store hands them to
  `boardpictures.Pictures.DrawMissing` outside the transaction, with that
  owner: it reads and writes only the owner's ready, untrashed rows, so no
  board or picture of anyone else's, and no pending upload's row, is read or
  written (a canvas naming one is left as it is; such a picture on a board is
  drawn as missing). A graded quiz made with new content (a quiz create or
  generate, an extraction) draws nothing: its quiz has no rows yet. Each
  drawn canvas, and each drawn sample answer (Epo
  2026-12-11), whose picture's file is gone from the bucket
  (`questions.DrawnBoards`) is drawn again in the request (Epo 2026-12-12,
  todo-canvas-picture-renderer.md §13.6) from its board read from Postgres,
  with the pictures of its canvas (a sample's: the canvas its part answers
  in). A sample's board holds the question's parts locked, as copied from its
  canvas (`questionCopy`), and the renderer draws locked parts at 0.25 under
  the rest, as Done draws an answer, so it takes the same route with
  `picture: true`. The trips share 5 s (`IOBudget`): the bucket checks, one
  read of the lost boards, their pictures' files and each upload, the read
  and each upload tried once; the draws run beside it under collab's limits,
  60 s in all (`DrawBudget`, Epo 2026-12-12), past which the publish is the
  busy refusal with the pictures drawn so far kept, so calling again goes on.
  With 5 or more lost (`store.CanvasQueueAt`) none is drawn in the request:
  the draft is publishing while the API's worker draws them two at a time
  (todo-canvas-picture-renderer.md §13.6, `store/canvas_redraws.go`) and goes
  live after the last; `set_assignment_state` publish answers `processing`,
  "Publishing is processing: {done} of {total} canvases drawn. Capy draws its
  lost canvas pictures and publishes it after the last; read it with
  get_assignment to follow it.", and a graded quiz `save_assignment` makes
  published with as many is made a draft publishing. A refused board stops
  that publish, kept as the assignment's `manage.publishError`
  (`{code: picture_refused, question, sample, detail}`, the detail the
  refusal's English; `quiz_gone` and `failed` otherwise).
  The redraw is put where the lost file was, as WebP, and the rows over that
  path say `image/webp`; the path is then queued for the reaper, which
  deletes it only if no row names it any more. A board the renderer refuses
  fails the publish 422 naming the question and whether its canvas or its
  drawn sample answer ("the picture of question 2's drawn sample answer could
  not be drawn: …"), a draw too slow, too big or crashed included. A busy
  renderer (no draw slot within 3 s, or collab's memory full) is collab's
  busy refusal, 503 `collaboration_busy`, which the tool reads as every busy
  refusal ("The server is busy; nothing was changed. Try again in a minute.",
  unreported). A failed or late trip, or a draw that fails otherwise, fails it 503
  `canvas_picture_failed` (`store.CanvasPictureFailed`, its cause kept for
  Sentry), whose detail is the one a typed 5xx passes: "the picture of
  question 2's canvas is lost and could not be drawn again: the new picture
  could not be stored; nothing was published" (or "nothing was made" for a
  graded quiz from a bank or a copy; the steps: "its picture could not be
  checked", "its board could not be read", "the pictures on its board could
  not be read", "the drawing failed",
  "the new picture could not be stored"). The tool reads "`<tool>` failed:
  <detail>. Capy's logs hold the detail (trace <id>)"; the app's toast shows
  its generic words and no id. One whose board is gone too stays shown as
  missing. The grader
  reads a sample's picture up to 1 MiB (`sampleImage`, and the pipeline's
  `sampleImage` and paper `sample` caps, `DRAWN_PICTURE_MAX` in base64).
- **Quiz path:** Go reads the quiz (`GET /api/materials/{id}`, a quiz the user
  edits), draws, puts the picture in the bucket and inserts the rows, the
  board's JSON in its own, as the quiz's ready assets (`EnsureAgentAssets`),
  then sends the call to the
  retrieval service, whose own-asset check passes. A write the service
  refuses after that deletes them at once (`DropAgentAssets`), so nothing
  stays charged or listed. A new quiz
  takes no drawing: the refusal says to create it with empty canvas blocks
  and draw with `quiz_id`.
- **Bank path:** each question's drawings go to its bank route in the
  request's context (`store.WithDrawnAssets`); `writeBankQuestionTx` inserts
  them as the bank question's own assets inside the write's transaction,
  charged after the storage gate, before it maps the rest. A refused write
  deletes their pictures' objects.
- **Reads** (Q4): `fetch` with a board asset id (`asset_…`, from the question
  JSON) is admitted by the asset's resolve route (`readAsset`; a board
  resolves with no link), reads the board's JSON from its row
  (`EditorAssetBoard`) and reads it through the same collab route: its records a page at a
  time or one with `block_id`, `kind: "question_canvas"`, the `area` in
  metadata, and its picture (Drawn canvases, below). `view_pages` with the
  image id shows the picture too.
- **Guide:** `get_guide`'s `question-canvases` page (the area, room for
  answers, the kinds a question holds from the board catalog), with pointers
  in `save_questions`', `fetch`'s and `get_guide`'s descriptions and the
  quizzes page.

## Drawn canvases

Every drawn canvas an agent meets is one id, and `fetch` on it reads its
board's records as JSON with its picture (Epo 2026-12-10, "we can just give
like an asset id and resolving that asset id sends back both full json and
image link"; `drawn.go`): a question canvas's board id (above) or a member's
drawing id (`dr_…`, the `{drawing: id}` in `get_assignment`'s and
`list_attempts`' answers). Both read through collab's
`/internal/boards/question` (`boardRecords`): records in z-order, paged, one
whole with `block_id`, the answer area in metadata.

- **The picture** follows the first page's JSON only (no `cursor` or
  `block_id`, so paging and record reads do not resend it), and `image` in
  metadata says whether it follows; `image_url` links to it on every page. One
  that cannot be read just now is left out, logged, and the records still read.
- **A question canvas's picture** is the `image` its question names beside the
  board (`store.QuestionCanvasImage`, `questions.DrawnImage`: a canvas block or
  a drawn sample answer), read from the board's owner: its quiz's content after
  a live projection (`ProjectLiveNote`, a no-op when current), its bank
  question, or its assignment's frozen questions. The image is admitted by its
  own resolve route (`readAsset`), read up to 1 MiB (`DrawnPictureBytes`),
  fitted as `view_pages` fits an image (1568 px JPEG), and linked as a
  drawing's `imageUrl` is (`image_id`, and `image_url`
  the hour-stable presigned link `blob.PresignStableGet` signs, Links and
  access in [thumbnails](thumbnails.md)). A board no question names carries no
  picture.
- **A member's drawing** is admitted by the app's `GET /api/drawings/{id}`
  (`ReadableDrawing`: the member who drew it, and for an assignment's drawing
  its class's owner, editors and teaching assistants; a practice drawing is its
  drawer's alone), then held back on its attempt as `get_assignment`'s
  `attempt_id` is (`heldBack`). Its board is read from its row
  (`DrawingBoard`, Epo 2026-12-12) and its kept picture (an assignment's
  since Epo 2026-12-02, a practice check's since 2026-12-10) from the
  bucket; the picture is sent as `get_assignment` sends it, and `image_url` is
  the route's hour-stable `imageUrl`. A drawing kept without a picture says
  `image: false` and has no link. `kind: "drawing"`, `part_id` in metadata. An
  assignment's drawing is logged against its assignment; a practice one logs
  nothing.

## Download links

`download_file` returns `https://<MCP host>/dl/{file}.{connection}.{expiry}.{mac}`:
an HMAC-SHA256 under `MCP_LINK_SECRET` (prefix `mcp-dl:v1:`), a key only the
gateway holds, so a leak of a secret the site Worker shares cannot mint
links, over the file id, the connection id and a Unix expiry an hour out. A
submission's file has `/dl/{kind}.{owner}.{file}.{connection}.{expiry}.{mac}`
(`kind` `paper` with its attempt, or `handin` with its assignment; prefix
`mcp-dl-submission:v1:`), so a link cannot be moved to another owner or kind
(`dlTarget`). No table holds the links. Each `GET` (or `HEAD`) checks, in order: the
signature (404), the expiry (410 `link_expired`), the connection
(`store.MCPConnectionUser`: unknown 404, revoked or lapsed 403), the account
(suspended, deleted or deletion-pending 403), the member holds (`heldBack`,
Classes and study: 403 `download_refused` with the hold's reason), then
serves the target's route as the connection's user (`GET
/api/files/{id}/links`, or the submission's paper or hand-in link route),
which checks read access as the app does, and answers 302 to the fresh
presigned URL with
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

## Upload links

For an interactive molecule on a note, quiz, flashcard face or canvas, the
agent [packs the preview, normalized structure and camera locally](../server/internal/mcpserver/guides/uploads.md#interactive-molecules-open-3d).
`create_upload_link` with `material_id` and `model3d: true` sends the same
flag on the editor image check and reservation for a PUT or attached file.
The app validates and splits the combined upload, counts all bytes and
serves the preview and model separately under the image's read permissions.
Place the returned asset as an image. The MCP server runs no chemistry renderer.

Artwork uses `create_upload_link` with `artwork: "cover"` and one real
`workspace_id`, `bank_id` or `material_id` (note, quiz, set). A workspace
also accepts `artwork: "icon"`. Send the final image up to 1 MiB. The PUT
or attached upload reads the image whole first (the create's check already
held it to the 1 MiB artwork cap) and, from its header and markers, before any
decode, refuses it with the app's image refusals, storing nothing and
answering 422 `upload_refused`: not a PNG, JPEG, GIF or WebP whose size
reads, a JPEG of over 24 passes, or past `imagecheck.MaxSide` on a side (Epo
2026-12-14, 2026-12-28). As the app's
picker does, a banner's cover takes the image's alpha-weighted average
colour, sampled as the picker reads it off one canvas pixel, and the centre
focal point; an icon past 256 px on a side (the app's icon size) is shrunk to
fit it (`assetthumb.FitIcon`: CatmullRom, aspect kept, turned upright) and
stored as a JPEG at quality 85 when opaque or a PNG keeping its transparency,
its name's extension, content type and the create's charged size following
the stored bytes; a smaller icon is stored as sent, undecoded. A banner or an
over-size icon whose pixels Go cannot decode (an animated WebP, an
arithmetic-coded JPEG) gets the unreadable refusal. It then runs the item's cover upload
and its metadata patch, immediately replacing that image. A rejected patch leaves the upload
in the ordinary unattached artwork sweep. Sharing and privacy are unchanged.

`create_upload_link` (§5 row 19, D19) takes `workspace_id` (with `topic_id`,
or `"none"` for the user's files outside workspaces) or `material_id` (an
image of a note, quiz, set or canvas, or a note audio clip), `name`, `size_bytes` and
`content_type`. It runs the app's upload create with `?check=1`
(`/api/workspaces/{id}/sources/uploads`, `/api/sources/uploads` or
`/api/materials/{id}/editor-assets/uploads`), which makes the create's checks
(destination and role, name, kind and size, the user's storage room and
credits) and answers 204 without opening a batch or an upload, nor counting
the user's open uploads, which the PUT's create counts. It then returns
`https://<MCP host>/ul/{call}.{connection}.{expiry}.{mac}`, an HMAC-SHA256
under `MCP_LINK_SECRET` (prefix `mcp-ul:v1:`) over the call id, the user,
the connection and an expiry 15 minutes out, and a `curl --fail-with-body -T
'<name>' '<url>'` line. The link's claim (destination, name, type, size) is
kept in the gateway's memory (`uploadLinks`), so a restart forgets it: the
PUT answers 404 `not_found` telling the agent to ask for a new link with
`create_upload_link`. This assumes one gateway process serves MCP; a second
replica would answer 404 to the links the other minted
(`deployment-runbook.md` §2.5).

`PUT /ul/{token}` checks the signature (404), the expiry (410
`link_expired`), that the link is unused (410 `link_used`; 409 `link_busy`
while another PUT on it runs), the connection (404, or 403 revoked or lapsed),
the account (403) and a `Content-Length` equal to `size_bytes` (400
`size_mismatch`; 411 `length_required` for a chunked body, since the bucket
takes a PUT of a known length alone). It then uploads as the browser does
(`backend-storage-quota.md`, Epo 2026-12-02), as the user: the app's create
(each attempt is its own batch of one, `<call>_<n>`, so the upload's
notification is the app's) opens the upload, one of the user's 8 open uploads
with their uploads in the app, and answers the presigned PUT of its pending
key; the host streams the PUT's body to it with its signed `Content-Type` and
`Content-Length` (`bucketClient`, no redirect followed; a link under `/api`
is the e2e stack's served store, run in process), then runs the app's
complete, which moves and checks the object and makes the file or asset. The
PUT's body has 30 s plus its size at 100 KB/s, at most 5 minutes (the
gateway upload's former body deadline, Epo 2026-10-22), and its answer 2
minutes more; the bucket has a minute to answer once the bytes are sent. A
create the user's upload rate class puts off (`upload_wait`) answers 503
`upload_wait` with the create's wait as `Retry-After`, its batch's file
counted removed so it notifies nothing, and the link stays usable; past the
open uploads the create's 429 `too_many_open_uploads` passes through. A
failed bucket PUT cancels the upload (its place frees, its batch counts it
failed) and answers 502 `upload_failed`, or 400 `body_incomplete` when the
PUT's own body broke off. The app's refusals pass through (`upload_refused`
with its status: 404 and 403 read not found or not allowed unless the 403
says why, as a tool's refusal does, so losing the right to upload there
refuses the PUT). It answers 201 `{type, id, name, status}` (`file` or
`asset`, an asset named by its asset id). A link is spent once the complete
has run, since a file may exist from then; a PUT refused or failed before
that (a refused create, the wait, a failed bucket PUT) leaves it usable. Each
PUT is one request of the user's general allowance (its create's), the
create counts in the app's Upload class and the mint in the heavy class;
processing is billed as an upload from the app is. A source upload sends no
page count or credit estimate, which the browser reads from the file: the
parser enforces its page limit after the upload, and the credit check runs
against a zero estimate (refused only once the credits are used up, where
the browser's estimate also refuses a file that would overrun them). An audio
file takes `duration_seconds` (1 to the app's two hours,
`sourceupload.AudioMaxDurationSeconds`), which the agent measures from its
local copy (the description gives `ffprobe -v error -show_entries
format=duration -of csv=p=0 <file>`, rounded up); it goes in the create
check's and the create's metadata as the browser's `durationSeconds` does,
and the create refuses audio without it. A note's or quiz's audio clip needs
none, and `duration_seconds` with `material_id` or `file` is refused.

**ChatGPT's attached files.** The tool's `_meta` carries
`openai/fileParams: ["file"]`, so ChatGPT hands a file the user attached as
`file: {download_url, file_id, mime_type?, file_name?}`. The tool fetches it
from OpenAI's file host alone (https on a `*.oaiusercontent.com` host, no
redirect followed; the host is unverified against a live ChatGPT), takes its
size from `Content-Length` (refused when absent) and its type from
`content_type`, `mime_type` or the response, runs the same check, then the
same create, bucket PUT and complete within the call, and returns
`uploaded`; the create's wait is the call's `rate_limited` with its
`retry_after_seconds`, and the open-upload cap a refusal.
An attached audio file (by its type or name) is refused once fetched, since
its length needs a local copy: the message says to use a link with
`duration_seconds` instead.

The access log and Sentry hash an upload link's token as they do a download
link's (`obs.LogPath`, `tokenPathPattern`).

## Rate classes

On top of the general allowance each `tools/call` takes its tool's `mcp`
class bucket per user (§7, D11; `ratelimit.Limiter.TakeMCP`, keys
`mcp-<class>:user:<id>`), charged by a receiving middleware on each go-sdk
server (`perCall`) from the call as the SDK parsed it, so the tool charged is
the tool run, whatever the body's other keys say. The scope check (§2's 403)
sits in the same middleware; both HTTP answers replace the SDK's response
(`httpAnswer`). The classes: read 600 an hour (burst 60), write 300 an hour
(burst 30), heavy 60 an hour (burst 10), and feedback 10 an hour (burst 5),
`send_feedback`'s alone (Epo 2026-12-03). A read-only tool is a read, any
other a write, and the catalog's `heavy` makes it heavy; its `heavyWith`
makes a call heavy when it gives that argument (in any case, as the
handler's decoding reads it; `boundTool.classOf`): `get_assignment` with
`pages` renders paper pages as `view_pages` does. The heavy class holds
`view_pages`, `create_upload_link`, `retry_processing`, `get_assignment`
with `pages` (D11) and `fetch` with `preview`. A call over its
class, or over the general allowance, gets an `isError` result whose text is
`{"code":"rate_limited","retry_after_seconds":N}`; a call the general
allowance refused takes nothing from its class. While Redis cannot count the
class, the call is refused with HTTP 503 `rate_limit_unavailable` and
`Retry-After`. Nothing retries on the server.

## Activity

`mcp_activity` (migration 0205, D18, D21) records what outside agents did,
reads and writes in one table, for reference: nothing acts on it (Epo
2026-12-02). A call's rows are written once it finished and off the response
path (`tools.record`: a detached context with a 10 s bound, the insert's
error logged and sent to Sentry), so the agent's answer never waits on them,
and a crash between the two loses them (accepted).

- **A read** is one row per workspace the call touched (`call.touch`):
  user, connection, call id, tool, the item it named (`item_kind` file,
  material, chat or assignment, and `item_id`; none for a listing), a page
  view's pages (`view_pages`, or get_assignment's paper `pages`; sorted, a
  read's alone) and the time, for a call that succeeded. A workspace deleted
  since takes none. The bank and account-level reads sit in no workspace and
  log nothing, and neither does `explore` (decision 13). A read logs a row
  only in a workspace the caller owns or is a member of
  (`RecordMCPReads` keeps `memberWorkspacesSQL`'s): a visitor of a public
  workspace, or of a link one, leaves no row in its owner's activity, nor in
  their own (decision 14, Epo 2026-12-06, "Stop logging them").
- **A write** is one row per tool call (`store.RecordMCPWrite`). Once a route
  it ran succeeded the handler names what changed (`call.wrote`: an
  operation such as `create_topic`, `trash` or `upload`, the workspace, and
  the item it named or made, `item_kind` file, material, topic, workspace,
  asset, assignment or `item_bank`, a question bank, named as the reader sees
  it, "My bank" or "<owner>’s bank" for a default one) and the row is
  `succeeded`, even when a later step
  failed; a call refused before changing anything writes no row; a failure
  that may have changed something writes it `unknown`, named by its aim, so
  the owner of the workspace it aimed at sees it: the tool's name as its
  operation and the workspace and item from its arguments, read after it
  failed (`aimed`: the item where it is now, the workspace a file moves into,
  a copy's destination with its source item; a pipeline write's `id`,
  `quiz_id` or `set_id`, else its `workspace_id`, `pipelineAim`), or a
  pipeline write's from `/tools/call`'s `write_unknown` answer (`wrote`). An
  unknown row keeps the workspace only when the user is a member of it; an
  item id longer than any id (200 characters) is dropped, not stored. An
  upload link's PUT writes a row of its own under the minting call when it
  finished, operation `upload` (an unknown one aimed at the link's
  destination, a material's asset naming the material), next to the mint's
  `create_upload_link`. `copy_item` out of another workspace also logs a
  read of its source there.
- **Receipts** (§3). These rows are the MCP calls' receipts: each carries the
  connection and the call id. The app's own receipts (`agent_operations`) of
  an MCP write have no conversation to cascade from: an internal write
  route's carries the call id, a trash or restore route's is keyed by it
  (`req_<user>:mcall_…`). Both are kept 30 days (D18): the gateway's minute
  sweep (`store.PruneMCPActivity`) deletes older activity rows and those
  receipts (`mcpReceiptSQL`, indexed by `agent_operations_mcp_created`); a
  chat's receipts stay with their conversation. Rows also go with their
  workspace, user or connection.

Two lists page it newest first (limit 1–100, default 50, keyset cursor),
reads and writes merged, each row with the item's current name as the reader
may see it in the app (`itemName`, null when the item is gone or out of the
reader's reach: another member's chat, an item hidden from a viewer, one
moved where the reader cannot open it) and the workspace's (`workspaceName`):

- `GET /api/workspaces/{id}/mcp-calls` (`listWorkspaceMCPCalls`): every call
  in the workspace, for its owner alone (anyone else 404), narrowed by
  `userId` (a member) and `clientId` (an app). A write outside workspaces,
  or an unknown one that named no workspace of the user's, has no workspace
  and is in no workspace's list.
- `GET /api/mcp-connections/{id}/calls` (`listMCPConnectionCalls`): the
  caller's own calls through the app of one of their connections (its
  `client_id`, across every connection of the caller's to that app, so a
  reconnect keeps the history), in every workspace and outside them, for
  Connected apps → Recent activity; another account's connection answers
  404.

`GET /api/workspaces/{id}/mcp-calls/filters`
(`listWorkspaceMCPCallFilters`, the owner alone, anyone else 404) gives the
Member and App options: `members` (`userId`, `userName`, by name) and `apps`
(`clientId`, `clientName` from the app's newest connection) of the
workspace's activity in the last 30 days, the rows the sweep keeps.

A row (`MCPWorkspaceCall`) has `id`, `kind` (`read` or `write`), `at`,
`userId`, `userName`, `connectionId`, `clientId`, `clientName`, `callId`,
`tool`, `operation` (a write's; null for a read), `outcome` (`succeeded`
or `unknown`; a read is `succeeded`), `workspaceId`,
`workspaceName`, `itemKind`, `itemId`, `itemName`, `materialKind` (`note`,
`quiz`, `flashcards`, `mindmap`, `diagram` or `canvas` for a material
within the reader's reach as `itemName` is, else null), `assignmentKind`
(`marked`, a graded quiz, or `unmarked` for an assignment within that
reach, else null) and `pages` (a page view's: `view_pages`, or get_assignment
with `pages`; else null).

Workspace settings → Agent activity (`AgentActivityTab`, mock A), the owner's
tab alone, pages the workspace's activity; Member and App narrow it on the
server (`userId`, `clientId`), their options from the filters route.
Connected apps → a row's menu → Recent activity (`RecentActivityDialog`,
mounted while open) pages `listMCPConnectionCalls` by the app's newest
connection. Both lists scroll by themselves, so the 30-day line under them
shows without loading every page. A row reads member, action and item
(`CallText`): the item's current name, a link for a file, a material or an
assignment (its class's Assignments page with it open, `?assignment=`), or
its kind once gone or out of reach. Reads are phrased by tool (a page view with
its pages, "Viewed pages 3–4 of"), succeeded writes by operation, and unknown
ones by operation (the tool's name, or `upload`) with or without the item
they aim at, as tried ("Tried to edit …") (`labels.ts`). A study read naming a material reads
"Viewed a member's answer in" (`get_study`) or "Viewed a result of"
(`list_attempts`). Recent activity's line under a row names the item's kind
(a material's own kind; a graded quiz or an assignment, as the Assignments
page labels them) and workspace, or "May not have finished".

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
| `MCP_LINK_SECRET` | (secret, `openssl rand -hex 32`) | Signs the download and upload links and the pipeline writes' call tokens; held by the gateway alone. Rotating it ends the download links of the last hour, the upload links of the last 15 minutes and the pipeline writes running then (`secret-rotation.md` §E) |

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
schemas, link signatures and call tokens, the `/dl` route with fakes),
`server/internal/mcpserver/agent_view_test.go` (`initialize` carries the
server instructions; with `MCP_AGENT_VIEW`, the dump of what an agent receives),
`server/internal/mcpserver/uploads_test.go` (upload link tokens, an attached
file uploaded in the call against a fake app and bucket, an attached audio
file refused, an audio link's duration in the check and the create, an
expired PUT, a link spent only by the complete, a chunked PUT refused, a
failed bucket PUT and a broken-off body cancelling the upload, the create's
wait as 503, a failed attached fetch logging no URL),
`server/internal/mcpserver/images_test.go` (an attempt's figure and kept
drawing after the JSON, a drawing with no image, a paper's pages through a
fake `/paper/pages`, pages refused for an in-app attempt),
`server/internal/httpapi/mcp_classes_test.go` (the class and study tools
through the real routes: create, publish, change, mark, release and close
with their activity rows and the member's view; the role matrix for owner,
editor, viewer, member and stranger; done and not_done as the app's To do
tick; a learner's own study and history,
refused another's, staff's members; a live graded quiz held back; a
member's own work and submission files before and after release, the `/dl`
re-check and the activity rows), `server/internal/store/mcp_held_test.go`
(the live and unreleased holds step by step),
`server/internal/mcpserver/pipeline_test.go` (`/tools/call` bodies, the
search session, images after the JSON, refusal mapping, a
pipeline write's operations, call token and activity, unknown writes with
their aim, trimmed write results, a failed read log leaving the answer, with
a fake service),
`server/internal/httpapi/mcp_test.go` (the same through the full gateway with
Postgres and Redis, connection routes, the anonymous bucket, one charge per
message), `server/internal/httpapi/mcp_tools_test.go` (each tool through the
real routes, the read log and its owner-only route, download links after
access is lost, the authorization matrix, the rate classes),
`server/internal/httpapi/mcp_writes_test.go` (each Go write through the real
routes and its activity row, copies and trash in and out of a workspace, the
writes' authorization matrix, upload links and their negatives (a note's
image among them), the upload creates' `?check=1`, `save_workspace`'s cap, the two activity lists, their
filters and per-app reach, another member's chat unnamed to the owner, the
internal routes' actor binding and call token check),
`server/internal/httpapi/mcp_item_banks_test.go` (the bank tools through the
real routes: the lists by role, a public bank by id, questions paged under
the budget with filters and a cut cursor, a row saved back; `save_bank`'s
create, rename, removal, role text and plan limit; `save_questions` with
`bank_id`, its tags, images, checks before the first write and the D33
hold; every copy target, roles named, a refused insert leaving no image, a
dropped image; `explore`'s fields, keys, cut pages and no activity),
`server/internal/httpapi/mcp_pipeline_writes_test.go` (the pipeline writes'
account-scope creates and the edits through the real internal routes with
the MCP actor, a replay that writes once, the matrix for viewer, frozen,
suspended, revoked and lapsed, and the note images and fences an MCP write
refuses),
`server/internal/httpapi/mcp_pipeline_test.go` (tools 3–5 with a fake
retrieval service reading through the real internal routes: the matrix for
owner, editor, viewer, stranger, frozen and suspended, quiz keys, the heavy
class, the read log and search sessions; `fetch`'s Plate JSON, comments and
annotations through the app), `TestMCPSessionTakesNoLeaseAndSettlesAsMCP` in
`server/internal/store/credits_test.go`,
`server/internal/store/mcp_connections_test.go`,
`server/internal/store/mcp_activity_test.go`,
`server/internal/auth/oauth_refusal_test.go` and
`server/internal/ops/clerk_azp_test.go`, `pipeline/tests/test_mcp_tools.py`
(`/tools/call`'s checks and MCP actor, each pipeline read's result, authors,
cursors, cuts, page limits), `pipeline/tests/test_paper.py`'s
`test_the_pages_route_shows_a_papers_pages` (`/paper/pages`),
`pipeline/tests/test_mcp_writes.py` (each
pipeline write end to end through `/tools/call` with faked routes: scope,
payloads, ids from the call id, expectations, refusals) and
`pipeline/tests/test_mcp_store.py` (the authors, unindexed and quiz-asset
queries against Postgres). The phase 1 review's fixes
(batches and the per-call charge, the payer's download, authors, budgets,
failures, the link key) each have a test named in `test-catalog.md`. What the in-app chat agent is sent is
pinned by `pipeline/tests/test_chat_profiles.py` (D17). Rows in
`test-catalog.md`.
