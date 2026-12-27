# MCP server for external agents

Status 2026-12-02: phases 0–3 are built on `claude/mcp-server`
(`openwiki/mcp.md` says what is built and what phase 1 still lacks: the
per-page parity runs and the UAT journey). The agent guide (§6) is drafted
and revised after two blind runs and a review (all 18 scenarios picked the
right first tool; the gaps went into the text). Epo 2026-12-02: MCP's assignment
kinds are `assignment` and `graded_quiz`, and done/not_done are the app's To
do tick, refusing what the app offers no tick for. Epo settled every decision on
2026-12-01 (Decisions → Decided), D17 the last; none is open. Reviewed
by Fable 5.2 the same day (3 blockers, 9 major, 3 minor, all folded in; map at
the end). The plan is on `claude/mcp-plan`; the build is on `claude/mcp-server` from
origin/main fd16bd24f (worktree `.claude/worktrees/mcp-server`). ROADMAP.md parks "Website MCP / extra tool
surfaces"; this plan un-parks it at Epo's request (2026-11-30): "the mcp should
have more features/tools than the ones exposed to the agent harness, since we
expect to let user connect much more powerful AI agents".

## Base branch

- New work branches from origin/main. The main checkout is 538 commits behind
  and carries unrelated edits; do not build there.
- No open branch touches the code this plan changes: film-ui, embed-quiz-keys,
  canvas-open-2 and blocksuite-notes leave `agenttools.go`, `retrieval/*`,
  `retrieve/service.py`, auth, ratelimit and the internal routes alone. The
  study-* and bench-* branches that touched them (2026-11-03..05) already
  landed through other merges.
- What the in-app chat agent is sent (its prompts, tool list, descriptions,
  schemas and result text) changes only with Epo's approval first; MCP work
  that leaves those bytes alone needs none (D17).

## Today

- **Harness tools.** Contract v49, hand-written in
  `server/internal/agenttools/agenttools.go:915-1439`, generated to
  `pipeline/pipeline/generated/agent_tools.json`, executed by
  `pipeline/pipeline/retrieval/tools.py`. Two profiles, workspace and account
  chat (`retrieval/profiles/`). 27 definitions, 26 offered (Office edit is off
  while `FilesEditable = false`): search_workspace, list_sources,
  list_workspaces, search_files_summary, search_files_content, read_document,
  capture_page, search_library, read_library, search_images,
  search_web, read_skill, create_workspace, create_topic,
  create_material, add_questions, add_question_media, inspect_document,
  edit_document, resolve_source_change, trash_file, list_trashed_files,
  restore_file, create_deck, write_slide, inspect_office_document, plus
  Python-only AskUser.
- **How they reach data.** Reads mostly hit Postgres directly from the pipeline
  (hybrid search, `read_file_range`, page renders from B2). Writes go to Go
  `/api/internal/*` with the static `X-Pipeline-Secret` and a body `userId`; Go
  re-derives the role on every call (`internal_documents.go:47-79`,
  `internal_account.go:74-142`), and note edits go on to collaboration-rs,
  which admits them like a person's edit (`room.rs:2517-2581`).
- **Turn-bound state.** About eight internal write routes require an
  `assistantMessageId` and check the conversation's owner and workspace
  (`internal_documents.go:625-636`, `internal_account.go:104-122`,
  `internal_topics.go:40-66`, `internal_trash.go:32-57`, `internal_files.go:59`,
  `internal_materials.go:46`). Operation ids are `sha256(assistantMessageId,
  toolCallId)` and created ids derive from them (`tools.py:441-451`,
  `internal_documents.go:886`, `internal_topics.go:97`); receipts cascade with
  the conversation (`0001_init.sql:839`). The `ToolContext` carries library
  reads and shown figures (provenance), seen blocks and shown views (edit
  expectations), decks and their working directory, skills read, and passages
  shown (capture_page) (`tools.py:194-198, 276-290`).
- **Undo.** An HMAC payload that lives only in the browser for 24 h; a lost
  payload means no Undo (Epo 2026-10-21/22, `human/agentic-retrieval.md:733,737`;
  `store/undo_payload.go:15-25`).
- **Auth.** Only Clerk session JWTs in the bearer header. The session middleware
  checks `azp` against the allowlist but lets a token with no `azp` through and
  checks no audience (`auth/middleware.go:39-43`; clerk-sdk-go v2.8.0
  `http/middleware.go:193-196`). It guards only `/api/*` (`auth/middleware.go:166-170`).
  No API keys, PATs, OAuth-issued tokens or `/.well-known/*` routes exist.
- **Rate limits.** One global middleware on every path; without a user in
  context it uses the anonymous bucket, 60/min per client address
  (`ratelimit/middleware.go:269-276`, `ratelimit.go:103`). Path suffixes pick
  the AI, Upload, Review, Assignment and other classes (`middleware.go:92-142`).
- **Edge.** The gateway routes by path, not host. The rule blocking
  `/api/internal/` and `/internal/` lists hosts by name
  (`deploy/cloudflare/rules.json:8`).
- **Blocked surfaces.** Uploaded files are view-only (`sourceupload/editing.go:13`);
  every collaboration route refuses canvas boards
  (`collaboration-rs/crates/server/src/edits.rs:412-416`).
- **REST surface.** About 270 user operations (`openapi.yaml`) plus about 25 raw
  routes (uploads, SSE, chat). Uploads authenticate by session
  (`huma_sources.go:269`). Note bodies, quiz questions and flashcard cards have
  no REST write; only rooms and the internal edit route write them.

## Goals and non-goals

- Goal: a remote MCP server a user connects to Claude, ChatGPT, Cursor, Claude
  Code and similar clients, acting as that user with that user's permissions.
- Goal: a superset of the harness. What the in-app agent does, plus what it
  never got (uploads, file and material management, quizzes with keys, the
  question bank, assignments, graded quizzes and marking, later comments), shaped for agents
  that hold large contexts and run long jobs. Where the harness's shape suits a
  cheap model in one turn, MCP merges or reshapes it (§5).
- Goal: the agent sees what the user sees (Epo 2026-12-01: "the mcp can
  provide tools so that the agent can see what the user see in the website").
  Every page a signed-in user opens has a read that returns what the page
  shows, as the page's own routes check it (§5, What the user sees).
- Goal: one tool catalog. Harness and MCP share definitions, handlers and
  authorization; the in-app chat keeps its prompts and tool list byte for byte
  (the GLM cache rule).
- Non-goal: a second in-app agent, BYOK (removed by Q290), outward actions
  (emails, invites, public links), billing, account or membership changes.
- Non-goal: a public developer API with API keys. OAuth for MCP only.
- Constraint: no production users yet and ROADMAP parked this, so v1 is the 31
  tools in §5 (phases 0–3); the rest waits for real connections.

## Proposal

### 1. Where it runs

The Go gateway hosts the MCP endpoint on its own middleware chain; the pipeline
keeps executing its tools.

```
MCP client ─HTTPS─▶ Cloudflare ─tunnel─▶ Go gateway
                                         host gate: MCP host serves only /mcp, /dl/*, /ul/* and /.well-known/*; app hosts 404 them
                                         /mcp chain (outside the global limiter and the session middleware):
                                           verify OAuth JWT → load account (no provisioning) → connection row
                                           → mcp rate bucket per user and connection → dispatch
                                           ├─ pipeline tool ─▶ POST pipeline /tools/call (X-Pipeline-Secret, actor = connection)
                                           │                   └─▶ tools.py handler ─▶ PG / Go internal (actor binding) / collab
                                           └─ Go tool ───────▶ in-process request through the chi router as that user
                                                               (validation, body caps, per-op middleware, rate classes apply)
```

- **One catalog.** `agenttools.Definition` gains `ScopeMCP`. Harness definitions
  keep their bytes; a definition may carry an `mcp` block (name, description,
  annotations) for wording written for outside models (D15). Contract v50, no
  harness change.
- **Pipeline tools** run through a new internal route `POST /tools/call` in
  `retrieve/service.py`: `{actor: {userId, connectionId, callId, callToken}, scope,
  operations, tool, args, contractVersion}`. The pipeline builds a
  `ToolContext` for an MCP actor and dispatches the handler. The MCP profile
  starts from the account profile, which already takes `workspace_id` and
  resolves a readable set. Seven v1 tools run here (§5): search, fetch,
  view_pages, create_note, save_questions, save_flashcards and
  edit_document; save_questions and save_flashcards are
  new handlers, and fetch picks its read by item kind.
- **Actor binding.** One Go helper replaces the `assistantMessageId` check on
  the two internal write routes v1 uses, `/api/internal/materials` and
  `/api/internal/documents/edit`: the actor is either a chat turn (assistant
  message, as today) or an MCP connection (row exists, belongs to the user,
  not revoked) whose call the gateway signed: call id, connection, user and
  an expiry as long as the gateway's 90 s pipeline wait under `MCP_LINK_SECRET` (Epo 2026-12-02, no stored row
  to look up). The workspace and item checks after it stay as they are.
  Trash, topics and workspaces go through REST, so their internal routes keep
  the conversation check.
- **Go tools** (beyond the harness) run as in-process HTTP requests through the
  chi router with the verified user placed in the context by the MCP chain
  (a context value, unreachable from the network). Huma validation,
  `MaxBodyBytes`, per-operation middlewares, account gates and the existing
  path rate classes all apply unchanged; the adapter renders the JSON as
  compact markdown or `structuredContent`. Raw routes (uploads) work the same
  way.
- **Accounts.** The MCP chain refuses a Clerk user with no Capy account ("sign
  in to Capy once first") instead of provisioning one as `admitClerkIdentity`
  does for the app.
- **Transport.** Streamable HTTP in stateless mode, official Go SDK
  `github.com/modelcontextprotocol/go-sdk` (v1.8.0 stable; spec 2026-07-28 is
  served only with `Stateless: true`). State across calls (an upload, later) is
  a server-minted handle passed as a tool argument, stored keyed by
  `user_id:handle`, never trusted as authentication.
- **Host.** `mcp.capynotebook.com`, UAT `mcp-uat.capynotebook.com`, on the same
  tunnel and process (D4), gated by host in Go as drawn above (`/dl/*` is
  download_file's link, `/ul/*` create_upload_link's), and added to the edge rule that blocks
  `/api/internal/` and `/internal/`.

### 2. Authorization

Target spec 2026-07-28 (stateless core; DCR deprecated in favour of Client ID
Metadata Documents, CIMD).

- **Clerk is the authorization server.** The token's `sub` is the Clerk user id
  the app already uses, and no Capy authorize, token, consent or refresh code
  gets written. Clerk has OAuth 2.1 with S256 PKCE on by default, CIMD (GA
  2026-09-17), DCR behind a toggle, custom scopes (2026-08-21), a consent
  screen that stays on for CIMD and DCR clients, and Dashboard → Agents → MCP
  servers, which puts the RFC 8707 `resource` into `aud`.
- **Flow** (D3): agent → Capy → Clerk → agent → Capy.
  1. The agent calls `/mcp` with no token. Capy answers 401 pointing at its
     resource metadata, which names Clerk as the authorization server.
  2. The agent registers with Clerk (CIMD or DCR) and opens Clerk's authorize
     page in the user's browser. Clerk signs the user in with their Capy
     account.
  3. Consent shows on Capy's own page (`<OAuthConsent />`, §3), and Allow
     writes the connection row.
  4. Clerk redirects to the agent with a code, which the agent trades at Clerk
     for a JWT access token and a refresh token.
  5. Every tool call then goes to Capy alone: Go checks the JWT against Clerk's
     cached keys and the connection row, with no call to Clerk. The agent
     returns to Clerk only to refresh, about once a day.
- **Registration.** CIMD on (Claude, ChatGPT). DCR on too: Cursor and VS Code
  only do DCR, and Claude falls back to DCR unless the metadata lists both
  `client_id_metadata_document_supported` and `"none"` in
  `token_endpoint_auth_methods_supported` (spike checks Clerk's). Open to
  any client (D20, decided): the consent screen shows the client's own
  metadata (name, logo, client id URL or redirect host), with no verified or
  unverified marking and no client allowlist.
- **Tokens.** JWT access tokens, verified in Go against Clerk's JWKS: signature,
  `iss`, `exp`, `aud` equal to the MCP resource URL, scopes. clerk-sdk-go has
  no OAuth-token helper, so this is our `TokenVerifier` for the go-sdk's
  `auth.RequireBearerToken`, which also serves the 401 `WWW-Authenticate` with
  `resource_metadata` and the RFC 9728 document. Access tokens live a day and a
  JWT cannot be recalled, so revoke works through the connection row (§3).
- **The app API refuses MCP tokens (built in phase 0).** The session path
  refuses any token that carries `aud`, `scope` or `client_id`, or lacks `sid`,
  whatever the spike observes; the MCP chain accepts only tokens whose `aud`
  is its resource URL. Tests on both hosts.
- **Scopes.** `capy:read` and `capy:write`, no third scope (D5, decided): the
  class tools sit in these two and roles keep students from staff tools. `tools/list`
  varies by granted scope, which the spec allows; a tool needing more answers
  403 `insufficient_scope` naming every scope it needs.
- **Edge.** Cloudflare must pass Claude's egress (160.79.104.0/21) and the
  `Mcp-Method`, `Mcp-Name` and `MCP-Protocol-Version` headers. Claude gives
  OAuth endpoints 10 s, uses only the first `authorization_servers` entry, and
  needs the PRM `resource` equal to the URL it was given.
- **Spike must confirm:** Clerk's `"none"` auth method for Claude's CIMD; `iss`
  in authorization responses (RFC 9207); refresh-token rotation for public
  clients (Clerk's never expire); whether consent shows again for a client
  already granted (§3); any plan gating on OAuth apps; Claude's 2026-07-28 rollout (older
  clients negotiate 2025-11-25).

### 3. Connections

A table `mcp_connections`: id, user_id, OAuth client id, client name and logo
(from its metadata), registration kind (CIMD or DCR), scopes granted,
created_at, last_used_at, revoked_at. Built in phase 0 (the spike's Revoke
needs it).

- Created when the user presses Allow on the consent page. Re-consent after a
  revoke makes a new row; the revoked one stays as history. DCR registers a new client per
  connection, so rows grow; the 30-day lapse (D22) bounds them, with no per-user
  cap (D11b).
- Settings → Connected apps lists them: the client's name, logo and client id
  or redirect host as its metadata gives them, scopes, last used, recent activity,
  Revoke. Mocks first.
- The MCP chain reads the row on every request (a primary-key lookup; the
  gateway is one process, so any cache is dropped on Revoke). The row is the
  gate: Clerk's `revokeToken()` needs the grant's own opaque access or refresh
  token and cannot revoke JWTs (clerk.com/docs/reference/backend/oauth-applications/revoke-token,
  read 2026-12-01), so after Revoke the client may keep refreshing tokens that
  the chain refuses.
- The consent screen is Clerk's `<OAuthConsent />` hosted on Capy's own page
  (Clerk supports this; clerk.com/docs/reference/components/authentication/oauth-consent).
  It prints the client's metadata (D20), and Allow creates the connection row,
  so a fresh consent, not a refreshed token, is what reopens a revoked or
  lapsed connection. Spike: confirm Clerk shows consent again for a client the
  user already granted, and that Capy's page can run its own code on Allow
  (Clerk's component page says neither). If it cannot, the first call with no
  row for that user and client makes one, and a revoked or lapsed row refuses
  calls until the user presses Reconnect in Connected apps.
- A connection unused for 30 days lapses (D22): the chain treats a row whose
  `last_used_at` is older as revoked; a new consent makes a new row.
- Activity is the `agent_operations` receipts with the connection id, kept 30
  days (D18) since there is no conversation to cascade from.
- A workspace's owner sees every MCP call that touched the workspace (D21):
  a read log (user, connection, tool, item, time) written by each read, next
  to the writes the receipts already record, kept 30 days like them. Built
  as one `mcp_activity` row per call written once it finished (a write
  `succeeded`, or `unknown` when a failure may have landed), off the response
  path; the log is for reference and nothing acts on it (Epo 2026-12-02). Shown in
  workspace settings; mocks first. The log shows, it gates nothing (D9). Account purge
  already deletes every receipt the account acted as (Q355) and drops the
  rows with the account.

### 4. Turn state, translated for MCP

The harness rules exist for a cheap model inside one turn. External agents run
their own loop, so each piece of turn state needs a stateless answer:

| Turn state (`tools.py`) | MCP |
|---|---|
| Op id from `(assistantMessageId, toolCallId)`; created ids derived from it | Server-minted call id per `tools/call` (JSON-RPC ids repeat across stateless requests); created ids derive from it. No client idempotency key and no server retry; the pipeline's internal retry to Go stays |
| Write routes bound to a conversation | The actor-binding helper (§1) |
| Seen blocks and shown views let an edit expect an embedded block's shown text (`tools.py:279-290`) | The edit compares against what fetch's block view (the inspect route) renders now, recomputed at edit time |
| Decks and their working directory live until turn end | Decks are not offered on MCP; agents build a PPTX themselves and upload it |
| Source changes resolve only on a document already read (`tools.py:4662-4694`) | resolve_source_change is not offered: files are view-only, and fetch reads notes in their current state |
| Writes unlock after `read_skill` | No gating. Skill texts become server `instructions` and MCP prompts; write descriptions carry the rules that matter |
| capture_page only for a page shown in a passage this turn | Any page of a PDF or image file the actor can read; at most 4 pages per call (D6) |
| 12 planning responses, 160 calls per turn, 4 per response | Rate limits (§7) |
| Results clipped at 8,192 tokens | 16,000 tokens with cursors on lists and reads (D6; Claude Code warns above 10,000 and caps at 25,000 by default) |
| Retention between messages, AskUser | Not applicable; the client owns its context and asks its own user |
| search_web | Not offered; every client has its own and Capy would pay (D12) |
| Undo payload in the browser | No Undo for MCP edits (D14): the agent makes the opposite edit, restore_item brings back what it trashed |

### 5. Tools

Names are the MCP names (D15). R = `capy:read`, W = `capy:write`, D =
destructive hint. This list comes from `mcp-tool-review.md` (2026-12-01,
accepted by Epo the same day), which holds each tool's code references, cost
and the client-support sources.

**v1, 30 tools** (numbered to 31: 6 went on 2026-12-02)

| # | Tool | R/W | What it does | Backed by | Who |
|---|---|---|---|---|---|
| 1 | list_workspaces | R | The user's workspaces with kind (class or personal), rights and counts; with `workspace_id`, that workspace's topics, its Dashboard (owner, member count, latest activity) and its members | Go: `GET /api/workspaces`, `GET /api/workspaces/{id}/topics`, `…/dashboard`, `…/members` | any user; members as the route lists them |
| 2 | list_files | R | One paged list. `workspace_id` (or `"none"` for items outside workspaces), `topic_id`, `kind`, `query` (name), `scope` (default all), `sort`, `limit` ≤100, `cursor`, `trashed`. File rows carry status and indexed | Go: `GET /api/items` with a new `topicId` filter on `ListItems`; `GET /api/trash` when `trashed` | as the routes check |
| 3 | search | R | Hybrid content search across the user's items, also in ChatGPT's `search` shape. A flag for edits not yet indexed replaces the per-hit change loads | pipeline: `search_files_content` | any member |
| 4 | fetch | R | One read for every kind: a file's text by range with a cursor (an Office file's too); a note's id-tagged blocks (Plate JSON with `format: "plate"`); a quiz's or set's full stored-format JSON, current, keys for editors only; a note's comment threads, each with the block it is anchored to; a PDF's own annotations. Also ChatGPT's `fetch` shape | pipeline: `read_document` for files, the inspect route for materials, `GET /api/materials/{id}` for Plate JSON, `GET /api/materials/{id}/discussions`, `GET /api/files/{id}/annotations` | any member; comments for editors, as the app shows them |
| 5 | view_pages | R | An uploaded image, up to 4 pages of a paper answered by upload with `attempt_id`, or an image submitted for an assignment with `assignment_id`; only for a client that cannot download (download_file comes first). Any other PDF (Epo 2026-12-23) and Office files have no pages and are refused | pipeline: `capture_page` (Pillow); Go for a submission's file: its link route, then `/paper/pages` | any member; a submission's file as its link route decides · heavy |
| 6 | ~~inspect_office_document~~ | | Dropped (Epo 2026-12-02): fetch reads an Office file's text and a local agent downloads the file. The chat's tool stays | | |
| 7 | download_file | R | A link to the original file that resolves when fetched, with name, size, type, sha256 and a `curl -L -o` line; with `attempt_id` or `assignment_id`, a submission's uploaded file. The first choice for any file | Go: new `GET /dl/{token}` on the MCP host, then `getFileLinks`, or `GET /api/assignment-attempts/{id}/paper/{fileId}/links`, `GET /api/assignments/{id}/hand-in/{fileId}/links` | anyone who can read the file, and its payer; a submission's file as its link route decides |
| 8 | browse_bank | R | No arguments: the syllabus, with the topics the caller has answered in. `topic_id`: its questions with the caller's latest result on each. `question_ids`: those questions | Go: `/api/bank/*` reads, `GET /api/bank/progress`, `GET /api/bank/topics/{id}/summary` | any signed-in user while the bank is configured |
| 9 | save_workspace | W | Create a workspace (name, description, kind, tags), or with `workspace_id` change its name, description or tags; kind is set only at create | Go: `POST /api/workspaces`, `PATCH /api/workspaces/{id}` | any user (10 owned, 50 combined); update: as the route checks |
| 10 | save_topic | W | Create or update a topic (name, description, order), or `delete: true`: the topic goes and its items stay, outside any topic | Go: `POST /api/workspaces/{id}/topics`, `PATCH /api/topics/{id}`, `DELETE /api/topics/{id}` | workspace editor; D when it deletes |
| 11 | create_note | W | A note from markdown | pipeline: `create_material` (Plate's importer in V8 inside collab) | workspace editor |
| 12 | save_questions | W | Create a quiz, or add and replace questions by id, in the stored format fetch returns. New quizzes start hidden | pipeline: new handler on the internal create and edit (`add_question`, `replace_question`) | material editor |
| 13 | save_flashcards | W | Create a set, or add and replace cards by id | pipeline: new handler on the internal create and edit (`add_card`, `replace_card`) | material editor |
| 14 | edit_document | W | Note block edits, `remove_question`, `remove_card`, each with the expected-text check | pipeline: same handler | material editor; D when it removes |
| 15 | update_item | W | Rename, move to a topic, place after another item (`after_id`), hide or show, move a file from outside workspaces into one | Go: `PATCH /api/files/{id}`, `PATCH /api/materials/{id}/metadata` (quizzes `…/quizzes/{id}/metadata`, sets `…/flashcards/{id}/metadata`), `POST /api/workspaces/{id}/content/reorder`, `PUT …/hidden`, `POST /api/files/move` | as each route checks |
| 16 | trash_item | W | Move a file or material to trash | Go: `DELETE /api/files/{id}`, `DELETE /api/materials/{id}`, call id as `requestId` | file or material editor, or the payer; D |
| 17 | restore_item | W | Restore from trash | Go: `POST /api/trash/{kind}/{id}/restore` with the listing's `episodeId` | the payer or the workspace owner |
| 18 | copy_bank_questions | W | Copy bank questions into a quiz, or into a new one | Go: `POST /api/bank/copy` | editor of the target workspace |
| 19 | create_upload_link | W | A one-use link the client PUTs a file to: into a workspace (and topic), outside workspaces, or as an image or audio clip of a note or quiz; an audio file takes `duration_seconds`, measured locally. Returns the link, a `curl -T` line, and the file or asset id to watch in list_files or to name in markdown and question JSON | Go: the app's upload creates as a check (`…/sources/uploads?check=1`, `…/editor-assets/uploads?check=1`), then a new `PUT /ul/{token}` on the MCP host that runs the create, streams the bytes to its bucket link and runs the complete, as the browser does | workspace editor, or anyone for outside workspaces; material editor for assets · heavy |
| 20 | retry_processing | W | Process a failed file again from its stored bytes, as the app's Retry does | Go: `POST /api/files/{id}/retry-processing` | the file's owner, who pays as for automatic reprocessing · heavy |
| 21 | copy_item | W | Copy a file or material into a workspace the user edits, or outside workspaces, with a name and topic. A file's copy shares the original's index, so nothing is processed again (`bench/clone`) | Go: `POST /api/files/{id}/clone`, `POST /api/materials/{id}/clone` | owner and editor members; never a class's viewers (`openwiki/authorization-permissions-lifecycles.md` clone rows) |
| 22 | list_assignments | R | With no `workspace_id`, the caller's To do across their classes (`done: true` for its Done tab). With one, that class's assignments, with the app's filters: `pending` (what waits on staff: answers to mark, grades to release), `closed`, `done`, `topic_id`, `kind` (`graded_quiz` or `assignment`), sort, cursor | Go: `GET /api/todo`, `GET /api/todo/done`, `GET /api/workspaces/{id}/assignments` | any class member; staff see all, a member their own |
| 23 | get_assignment | R | One assignment's settings. Staff also get the report: questions with mark schemes, each member's state, the answers waiting. With `attempt_id`, one member's answers next to each question, its mark scheme and the marks so far, with pictures, drawings and uploaded pages as images, for the client to mark. A member gets the details only (name, due date, time limit, state, settings) and their own state (`mine`, with attempt and submitted file ids), never questions or attached files; their own submitted work reads once it is released (Build notes) | Go: `GET /api/assignments/{id}`, `GET /api/assignments/{id}/report`, `GET /api/assignment-attempts/{id}` | class staff; a member for their own · heavy with `pages` |
| 24 | save_assignment | W | Create or change an assignment: `kind` `assignment` (a task on members' To do) or `graded_quiz`; title, due date, who it goes to, attempts, lateness, time limit, points (the app's Graded switch) or total marks, marking mode, when answers and grades show, files, `draft`. A graded quiz starts from a practice quiz (`quiz_id`, copied as it is now) or a workspace file as its question paper (`paper_file_id`, answered by upload, marked by hand); its own questions then change through save_questions | Go: `POST /api/workspaces/{id}/assignments`, `POST /api/quizzes/{id}/graded-copy`, `POST /api/files/{id}/graded-quiz`, `PUT /api/assignments/{id}`, `PUT /api/assignments/{id}/paper-file` | class staff (owner and editor members) |
| 25 | set_assignment_state | W | Staff: `publish` a draft, `republish` an open graded quiz with its quiz's questions as they are now, `close` it to late submissions or `reopen` it, `release_grades`. A member: `done` or `not_done`, the app's To do tick: a plain assignment's tick is its done, anything else is only checked off To do, nothing submitted (Epo 2026-12-02) | Go: `POST /api/assignments/{id}/publish`, `…/republish`, `PUT …/closed`, `POST …/release-grades`, `PUT …/done` (a plain assignment), `PUT …/todo-check` (anything else) | class staff; a member only `done` and `not_done` |
| 26 | set_marks | W | One question's marks per part and its comment on a member's attempt, or a member's grade on an assignment graded on points. Saved as a teacher's save, with no second approval; the description tells the agent to get its user's approval first | Go: `POST /api/assignment-attempts/{id}/marks`, `PUT /api/assignments/{id}/grades/{userId}` | class staff |
| 27 | get_study | R | With no `workspace_id`: Learning's Overview (what to do next, how each workspace stands) and Continue. With one: Practice (suggested reviews with their reason, quizzes and sets, the caller's topic reviews) and the study standing. A learner: their own label per topic (Not started to Mastered, with "9 of 10 right"), and with `topic_id` or `list: "wrong"` those questions with their latest result. Class staff: the members' standings per topic, and with `member_id` one member's profile, their questions and latest answers | Go: `GET /api/learning/overview`, `GET /api/learning/continue`, `GET /api/workspaces/{id}/practice`, `…/study/topics`, `…/study/questions`; staff `…/study/members`, `…/study/members/{memberId}`, `…/members/{memberId}/questions`, `…/members/{memberId}/answers/{materialId}/{questionId}` | a learner for their own; class staff for members |
| 28 | list_attempts | R | The caller's practice history: quiz and flashcard attempts and review sessions with score and status, filtered by workspace, kind and status. With an attempt or session id, its result with every answered item, keys as the app shows them | Go: `GET /api/learning/history`, `GET /api/attempts/{id}`, `GET /api/review/sessions/{id}/result` | the caller's own |
| 29 | list_chats | R | The caller's chats in a workspace or on their account, as the app lists them; with `conversation_id`, its messages | Go: `GET /api/workspaces/{id}/conversations`, `GET /api/conversations`, `GET /api/conversations/{id}/messages` | the caller's own |
| 30 | list_notifications | R | The inbox, newest first, with the unread count. Reading does not mark anything read | Go: `GET /api/notifications`, `GET /api/notifications/unread-count` | the caller's own |
| 31 | get_account | R | Plan, storage used against the quota, credits and this period's usage, usage events. Changes stay in the app (D7) | Go: `GET /api/me`, `GET /api/billing` (its credits), `GET /api/usage`, `GET /api/usage/events` | the caller's own |
| 32 | send_feedback | R | Feedback for Capy's developers, 1 to 5,000 characters, stored until the account is deleted and emailed to `SUPPORT_EMAIL` every 4 hours; refused while 20 of the user's wait, in a rate class of its own (10 an hour), and shown as "Sent feedback to Capy" in the app's Recent activity. Read-only: nothing of the user's changes, so asking first is the client's call (Epo 2026-12-03) | Go: `store.AddMCPFeedback` (no app route) | the caller's own |

Seven run in the pipeline (3–5, 11–14; view_pages of a submission's file is
Go's) and twenty-three are Go tools through the router, plus send_feedback,
which writes its own table. Only an upload or a
retry starts LibreOffice (at ingest, as from the app); the heavy class holds
view_pages, create_upload_link, retry_processing and get_assignment with
`pages` (it renders paper pages as view_pages does). Viewers never get quiz keys or hidden items
(`human/authorization-permissions-lifecycles.md:10`).

**Assignments (22–26).** To do has no items of its own: it lists what each
class gave the caller (`huma_todo.go:38`), so list_assignments covers it and
save_assignment is how a teacher puts something on members' To do. The routes
already check roles (`huma_assignments.go:17-22`: staff make and mark, members
take and read their own) and run the app's Assignment rate class. Not offered:
answering or submitting an assignment through an outside agent (not for now,
Epo 2026-12-01), deleting
one (it deletes the results with it; there is no trash), mark with AI,
approve AI marks and regrade (Capy's own AI), and marked copies (pen marks on a
member's paper). `marking` takes the app's three values; with `ai` or
`ai_approve`, Capy's AI marks when members submit, as when a teacher picks it
in the app, not from the tool call.

**Study (27–28).** What the study pages show is readable (D8, Epo
2026-12-01). Read progress (read and unread, Mark as read) went on
2026-11-03, and nothing is scheduled by date: no due date or due count is
stored or shown. What remains is practice: which quizzes and sets were
practised, each item's memory state (it orders reviews and picks the
suggestions), every graded answer (it counts the topic labels), attempts and
review sessions. Studying through an agent (starting a review, checking
answers, rating cards) is Later. A class's staff get their members' standings
as Members shows them (D9).

**What the user sees** (Epo 2026-12-01). Every page of the signed-in app on
main 69ae3ab5f (`src/router.ts`), with the read that returns it:

| Page | Shows | Read |
|---|---|---|
| Workspaces | workspaces, kind, role | list_workspaces |
| Workspace Dashboard | owner, members, latest activity, To do, suggestions | list_workspaces with `workspace_id`; list_assignments; get_study |
| Files view, Files page, Trash | items, status, trash | list_files |
| A note, quiz, set or file | its content, a note's comments, a PDF's own annotations | fetch, download_file, view_pages |
| Canvas page and tab | canvases, their cards | none for now: no agent reads or edits canvases yet (Epo 2026-12-01) |
| Chats, account chat | conversations and messages | list_chats |
| To do, Assignments | assignments, results, reports | list_assignments, get_assignment |
| Members | members' standings, a member's profile | get_study with `member_id` |
| Study, Practice | labels, Frequently wrong, suggestions, quizzes and sets | get_study |
| Learning: Overview, Continue, History, a review's result | what to do next, standing, attempts | get_study, list_attempts |
| Question bank | syllabus, questions, the caller's results | browse_bank |
| Notifications | inbox, unread count | list_notifications |
| Settings, Subscription, Billing | profile, plan, storage, credits, usage | get_account (changes stay with D7) |

Behind feature flags, so none until
they ship: Schedule, Tasks, Explore. Share and invite links: the agent acts as
the signed-in user, who opens the item itself.

**Class and personal workspaces.** One tool list per scope; `tools/list` does
not vary by workspace, since one connection spans all of them. Each call runs
the route's own kind and role checks: assignment routes answer 404 in a
personal workspace and to a class's viewers who were not given the work
(`openwiki/authorization-permissions-lifecycles.md`, assignments table), which
the MCP result reports as "not found or not allowed". list_workspaces gives
each workspace's kind and the user's role, and the class tools' descriptions
say who may call them.

**Build notes.**

- *download_file.* The token is an HMAC-SHA256 over file id, connection id and
  a one-hour expiry, built like share links; no table. Each GET checks the
  signature and expiry, that the connection row is live, and the user's read
  on the file (`fileReadOrPayer`, as `getFileLinks` does), then answers 302 to
  a freshly presigned B2 URL. That is the "resolve on click" the 2026-09-11
  rule asks for (`human/authorization-permissions-lifecycles.md:22`), and
  Revoke kills it. Files only; embedded images and audio later. The
  description names the clients that cannot fetch a URL (Claude.ai individual
  plans, ChatGPT) and points them to fetch and view_pages; every read
  description says download_file comes first (Epo 2026-12-02). Built since:
  the link resolves through an app route at each fetch, the plain file links
  route or, for a submission's uploaded file (`attempt_id` or
  `assignment_id`), its paper or hand-in link route, and re-checks the
  member holds below, so a hold that starts after minting refuses the link
  (403 `download_refused`).
- *create_upload_link* (Epo 2026-12-01: uploads are needed in v1). The tool
  takes `{workspace_id | "none", topic_id?, name, size_bytes, content_type}`
  for a file, or `{material_id, name, size_bytes, content_type}` for a note's
  or quiz's image or audio clip, and runs the app's upload create as a check
  (`?check=1`) as the user, so destination, quota room and type checks are
  the app's. The link's token is an HMAC over the call id, user, connection
  and a 15-minute expiry. `PUT /ul/{token}` checks the signature, expiry and
  live connection and a `Content-Length` of the declared size, then uploads
  as the user as the browser does since the direct upload (Epo 2026-12-02):
  the app's create (one of the user's 8 open uploads), the bytes streamed to
  its presigned bucket link, the app's complete; the link is used once its
  complete ran. A create the upload rate class puts off (`upload_wait`)
  answers 503 with `Retry-After`. The create counts in the app's Upload
  class (120/h burst 20) as well as the mcp heavy class. Processing is billed as an upload from the app is;
  the client watches status in list_files. Clients that cannot reach a URL
  from their sandbox (Claude.ai individual plans; ChatGPT's Python has no
  network) need another intake: ChatGPT's `openai/fileParams` hands the
  server a `download_url` for a file the user attached (S12 in the review),
  which the server fetches into the same upload, from OpenAI's file host
  only; Claude.ai waits on the files extension (Later). Built since
  (Epo 2026-12-02): an audio file takes `duration_seconds`, which the agent
  measures from its local copy (the description gives the ffprobe line), and
  goes to the create check as the browser's length does; an audio file
  attached through `openai/fileParams` has no length and is refused with a
  message saying so.
- *save_questions.* Without `quiz_id` it creates the quiz (`POST /api/quizzes`
  already takes stored-format questions, or the internal create). With
  `quiz_id`, a question whose `id` exists is replaced and the rest are added,
  after `after_question_id` when given. Removal stays with edit_document.
  Missing: the handler, a raised command cap so one call can replace a whole
  quiz, and a check that an image block names an asset of the target quiz.
- *save_flashcards.* `{set_id?, title?, workspace_id?, topic_id?, cards: [{id?,
  front, back}]}`; the handler fills the expected front and back from a read
  at edit time. Card images later.
- *fetch of a note.* Blocks show plain text, math as `$tex$` and Mermaid as its
  source, not bold or links, so a `replace_block` rewrite can drop them; the
  description steers agents to `replace_text`, and the lab runs check it.
- *A note's images* (Epo 2026-12-02, "images only and leave html-embed out").
  Built: `![caption](asset:<id>)` in edit_document's markdown places an image
  uploaded to that note with create_upload_link, checked in Go as a ready
  image of the note (one a save trashed is restored); fetch shows an image block the same way, its
  caption as the alt text; create_note refuses one (a new note has none); an MCP
  write refuses html-embed fences; a chat write's `asset:` image stays the
  link it was (D17) (openwiki/mcp.md Pipeline writes). Built since: fetch
  names the images nested in a column group, callout or table under their
  block (the editor has no toggle element); an image the note's save
  trashed after 60 s unused is restored when an edit places it, until its
  purge a day later.
- *get_assignment with `attempt_id`.* A drawn answer comes with its picture
  whenever one was stored: the browser makes it on Done under every marking
  and the attempt keeps it like a paper's files (Epo 2026-12-02); Done
  refuses an assignment drawing without it. Missing: a check of how a paper
  answered by upload reaches the client (`markPaper`).
- *A live graded quiz* (Epo 2026-12-02). Built: until a member submits a
  graded quiz (while their attempt runs, or while it is open and they have
  submitted none), no tool reads it for them: their attempt, its own quiz,
  its attached files and their answer uploads are refused by id in every
  read tool, a search drops their passages, and their get_assignment names
  no attached file at all, as for any member (openwiki/mcp.md Classes and
  study). Staff, assignments
  and practice are not held. The class quiz a graded quiz was copied from
  stays readable (Epo 2026-12-02: two materials with two ids, "then allow
  both"): it keeps its own Hidden switch, which the app does not change while
  the copy is live, so members read it there too. A graded
  quiz attaches one file, its question paper (any other is refused when the
  assignment is saved), so the attached files held are the paper only.
- *A member's view and own work* (Epo 2026-12-02). Built: a member's
  get_assignment and list_assignments rows keep the details (name, due date,
  time limit, state, settings) and `mine` (done, checked off, attempt ids,
  attempts used, paper handed in, late, missing, the marks once their own
  work is released (status and ids only until then), and
  for an upload graded quiz their paper's file ids and names), never the
  questions or attached files. Their own submitted work (an attempt's
  answers and feedback, `pages`, the files of their paper or of an
  assignment's submission) reads only once the assignment has closed, its
  grades show (automatic, or manual and released) and, for a graded quiz,
  Show answers is not Never; until then every read tool refuses those ids
  and says why. Marked copies are offered by no tool. Staff are unaffected.

**Not in v1** (the review has the reasons in full):

- Merged into the tools above: read_file, inspect_document, get_quiz,
  get_flashcards → fetch; search_titles, list_trash, get_processing_status →
  list_files; update_file, update_material, set_visibility → update_item;
  create_workspace → save_workspace; create_topic, update_topic → save_topic; add_questions, add_question_media →
  save_questions (the harness's three-kind shorthand is not offered);
  create_flashcards → save_flashcards; get_usage → get_account.
- Dropped: resolve_source_change (files are view-only, and fetch reads notes in
  their current state); list_changes (no route filters by "changed since");
  create_deck and write_slide (agents build a PPTX themselves and upload it
  with create_upload_link).

**Later**, each behind its decision or review:

| Area | Tools | Waits on |
|---|---|---|
| Notes as markdown | `fetch(format: "markdown")` | a V8 export route for Plate's serializer |
| Bytes to and from Claude.ai | Claude's file-transfer extension (`io.modelcontextprotocol/files`, beta), both directions | a Connectors Directory listing, and a Capy file host that serves the bytes itself (the extension refuses redirects) |
| Writing note comments | add_comment, reply_comment, delete_comment (own only) on a note's comment threads (reading is in fetch); editors only; threads are flat and have no resolved state; a new thread anchors to a passage of the note, which `POST /api/materials/{id}/discussions` takes as block id, offsets, version and quote; replies notify | a user asking |
| Answering assignments | a member answering and submitting through an outside agent | not for now (Epo 2026-12-01) |
| Studying through an agent | start_review, check_answer, submit_rating | a user asking |
| Canvas JSON for attempts | send an attempt's canvas JSON so a local agent can render it (Epo 2026-12-02) | longer term |
| Item banks | item bank tools | a user asking |
| Office edits; canvas reads and edits | | `FilesEditable`; agent support for canvases (none yet, Epo 2026-12-01) |

**Left to the app.** Every write route in `openapi.yaml` (168) and the raw
upload routes, checked 2026-12-01 against the v1 tools, the Later table and
D7, for a step an agent would have to hand back to its user.

Would have stranded an agent; added to v1 (D24, Epo 2026-12-01):

| Step the user does in the app today | Route | Proposal |
|---|---|---|
| Retry a file whose processing failed | `POST /api/files/{id}/retry-processing` | retry_processing, heavy class: an agent's upload that fails otherwise waits for a click on Retry |
| Rename a workspace, change its description or tags | `PATCH /api/workspaces/{id}` | create_workspace becomes save_workspace (create or update: name, description, tags; kind only at create) |
| Delete a topic (its items move out of it, nothing is trashed) | `DELETE /api/topics/{id}` | save_topic takes `delete: true`; D when it deletes |
| Copy a file or material into another workspace or outside | `POST /api/files/{id}/clone`, `POST /api/materials/{id}/clone` | copy_item. A file's copy shares its index (`bench/clone`); download then upload would process it again |
| Put items in order within a topic | `POST /api/workspaces/{id}/content/reorder` | update_item takes `after_id` |

Stays in the app on purpose:

- **D7 (never offered):** sharing and share links, invites and members,
  billing, account, integrations and drive imports (the agent has its own
  connectors), permanent delete, workspace delete and transfer.
- **Undo (D14):** the agent makes the opposite edit; trash restores.
- **Later table:** writing comments, answering assignments, studying
  through an agent, canvases, Office edits, labels, tasks and events. (A note with an
  embedded quiz or set needs no tool: create_note's markdown takes quiz and
  flashcards fences, `collaboration-rs/crates/notes/src/markdown.rs:43-58`.)
- **Capy's own AI:** Make a quiz (extractions, generate), mark with AI,
  regrade, voice transcription.
- **Small, the agent can live without:** "Index now" on a note in a
  workspace with automatic processing off (search flags unindexed edits;
  fetch reads the current note); PDF annotations (each reader's own marks);
  blank Word or Excel files (build locally, then upload); cloning a whole
  shared workspace (copy_item covers single items).

Tools that change what other people see (save_assignment, set_assignment_state,
set_marks, update_item's `hidden`, later comments) are annotated
non-idempotent and say in their description that members see the change.

**No tool calls Capy's own AI** (Epo 2026-12-01). The client is the stronger
agent, so it does the reasoning: a quiz from a paper is download_file or fetch
then save_questions, and marking is get_assignment then set_marks.
make_quiz_from_file and approve_ai_marks are not offered. set_marks saves a
mark exactly as a teacher's save does, with no second approval; its
description tells the agent to get its user's approval before calling it.

**Never offered** (D7): account deletion, billing and Stripe sessions, spending
limit and auto-reload, workspace delete and transfer, member role changes and
removal, invites, privacy and share-link changes, share redeem, permanent trash
delete, integrations, notification prefs, profile and customization, anything
operator.

### 6. Instructions and prompts

- **Written after the tools work** (Epo 2026-12-01). Drafted 2026-12-02: the
  server instructions (`mcpserver/instructions.go`: the workspace model, ids,
  which read tool for which need, writes without undo, uploads and note
  images, the class holds, refusals, limits) and each tool's "use this when,
  use that instead" line in its `mcp` block (openwiki/mcp.md Agent guide).
  `TestAgentView` dumps what a client receives for the blind tests (§9, Lab),
  which tune both. Round 1 (two Sonnet agents, 18 scenarios): every first
  pick right; the text then gained result field names, the question format,
  create fields, time zones and the student cases (a graded quiz asked of
  the agent, where their own items go, the upload PUT's answer). Round 2
  and a review: the exact live-quiz hold, the tick refusals the app's
  `canTick` implies, times returned in UTC and relative dates in the user's
  local time, which results carry an app `url`, the trash's scope, and an
  early read of a member's own work. The advice that matters goes in the tool descriptions,
  which every client shows its model; not every client is known to use server
  instructions.
- **Prompts.** The `editing` skill text, and Capy's study routines once their
  tools exist (quiz me, review what is due, turn files into notes and a set).
- **Later.** MCP Apps (stable `io.modelcontextprotocol/ui`, rendered by Claude,
  ChatGPT, VS Code and Cursor) for Capy's quiz and flashcard players inside the
  client; the tasks extension (beta) for long jobs if clients adopt it;
  resource templates only if `fetch` proves insufficient.

### 7. Limits, rate classes, metering

- The `/mcp` chain sits outside the global limiter, so no MCP call lands in the
  per-IP anonymous bucket that every Claude.ai user would share. After the
  token check each call counts once against the user's general allowance,
  shared with the app (`user:base`, 180 a minute), and against an `mcp` class
  per user on top, as the app's class buckets sit on top of the general one:
  reads 600/h burst 60, writes 300/h burst 30, heavy (view_pages,
  create_upload_link, retry_processing, and get_assignment with `pages`,
  which renders pages as view_pages does) 60/h
  burst 10 (D11, decided). Tier-3 calls also take their route's existing
  class (uploads, assignments) but not the general allowance a second time.
  Same for Free and Pro (D23, decided). Refused with 503 when Redis is down,
  as the AI class is.
- A limited call returns an `isError` result `{code: "rate_limited",
  retry_after_seconds}`; no server-side retry.
- Search embeddings settle inside a chat turn's provider session today, and
  settlement prices only LLM, voice-input and web-search calls
  (`SettleProviderCall`), so a chat's query embedding settles at 0 credits;
  reranks settle at zero credits too (`human/observability-metering.md:43`).
  An MCP search runs the same mechanism (D10): a session with
  `usage_events.surface` `mcp`, no provider-session lease, refused at zero
  credits, its embedding settled as chat's is, at 0 credits today. Pricing
  embeddings, for chat and MCP together, is a separate decision for Epo.
- No tool calls Capy's AI to reason (§5). Models run only where the client
  cannot stand in: query embeddings and reranks for search, and file
  processing after an upload, which bills as an upload from the app does.
- Telemetry: one structured `mcp_tool_call` log line per call (tool, client,
  latency, outcome; a failure's line carries its error), Sentry on failures,
  trace ids on every call. No PostHog event: `openwiki/observability-metering.md`
  §4 rules out a server-side PostHog copy beside `usage_events` and the logs.

### 8. Safety

- **Tokens.** Audience-bound; the app API refuses MCP tokens and the MCP chain
  refuses session tokens (§2). No token passthrough: internal hops keep their
  secrets.
- **Same gates as the app.** Lifecycle checks, frozen and over-quota rules,
  per-call role checks; a revoked connection or a suspended account stops the
  next call.
- **The client is the exfiltration path.** An outside agent holds what Capy
  returns next to its own web access and other connectors, and Capy cannot
  see what it does with it. Content written by other members, and by students
  in a class, leaves Capy on one user's consent. Capy's mitigations: no tool
  sends anything out of Capy, passages written by someone else are labelled
  as such (GitHub lockdown mode's idea), and every read is only what the
  user can open in the app (D9). A teacher's agent marking with
  get_assignment sends members' answers to the client's model, as a teacher
  copying them out could.
- **Annotations.** Set explicitly on every tool, since the defaults are
  `destructiveHint: true` and `openWorldHint: true`: `title`, `readOnlyHint`,
  `destructiveHint`, `idempotentHint`, `openWorldHint: false`. Claude's
  directory and ChatGPT's review require them; ChatGPT confirms every write
  with its user anyway.
- **Results.** Lists and searches return `structuredContent` plus the same JSON
  as text (the spec asks for both); content reads return markdown.
- **Refusal reasons.** Built: a route's 403 whose code says why (a viewer's
  `permission_denied`, the workspace, storage, file and credit limits, the
  account's states, as the chat's `_gateway_refused` passes them) reaches the
  agent as `<code>: <message>` with a line of what to do, in the Go tools,
  the `/ul` PUT and the pipeline writes; any other 403 and every 404 still
  read "not found or not allowed" (openwiki/mcp.md Tools, Pipeline writes).
- **Writes stay recoverable.** Trash, not delete; edits go through the room so
  live editors see them land.
- **Origin check** on `/mcp`: an invalid `Origin` gets 403.

### 9. Tests, benches, docs

- Go: catalog test (every MCP tool has a handler, names unique, schemas valid,
  annotations set); auth negatives (session token at `/mcp`, MCP token at
  `/api/*` on both hosts, wrong and missing `aud`, a UAT token on production,
  revoked connection, refresh after expiry); download links (bad signature,
  expired, revoked connection, read lost since minting, a member hold since
  minting, a submission's file under another attempt); upload links (bad
  signature, expired, used twice, body over the declared size or of another
  type, revoked connection, no quota room, editor right lost since minting); host gate both ways; the limiter
  never sees an MCP call as anonymous; an authorization matrix per tool
  (owner, editor, viewer, non-member, a class member given the work or not,
  a member's own work before and after its release, frozen, suspended,
  outside agents; viewers get no keys and no hidden items).
- Python: `/tools/call` scope and operations checks, MCP actor receipts, the
  stateless edit expectation.
- Protocol: an in-process go-sdk client in Go tests (list, call, errors).
- Chat unchanged: a snapshot test of what the chat agent is sent (system
  prompt, tool list with descriptions and schemas) fails on any byte change,
  so a change to it needs Epo's approval (D17).
- Parity: a Playwright run per page of §5's What the user sees opens the page
  as a seeded user and compares what it shows with the matching read.
- Read log: each read writes one row, only the workspace's owner sees it,
  rows go after 30 days.
- UAT journey: a scripted MCP client with a test connection reads a seeded file,
  edits a note, and a Playwright page sees the edit land.
- Lab: `lab/mcp-eval` drives Claude through the Messages API MCP connector
  against UAT on scripted tasks. Blind tests: fresh subagents get only the
  server instructions, the tool list and a task ("mark this graded quiz",
  "find the figure on page 12", "edit this PPTX"); their transcripts show which
  tool they picked, where they guessed and what they misread; the texts are
  rewritten and the run repeated until the picks settle. After phase 3.
- Docs: `openwiki/mcp.md` with a row in AGENTS.md; `human/mcp.md` for the
  decisions; test catalog; deployment runbook (DNS, tunnel, edge rule, Clerk
  OAuth settings, allowed egress); ROADMAP un-parked.
- Release: the `asset:` note images change the converter collaboration-rs
  bundles, so the release deploys Go first and rebuilds collaboration-rs in
  the same release (deployment-runbook.md §0): either alone loses or breaks
  the image (an MCP edit lands without it, or a chat write's stays
  `asset:<id>`).

## Phases

| Phase | Builds | Done when |
|---|---|---|
| 0. Spike | Clerk OAuth on the UAT instance (MCP server entry, CIMD, DCR, scopes); go-sdk stateless `/mcp` on its own chain with the host gate and edge rule; the session-path refusal of OAuth tokens; a minimal `mcp_connections` with Revoke; list_workspaces | Claude.ai, ChatGPT, Claude Code and Cursor each connect and call it; the next call after Revoke fails; every auth negative in §9 passes; the §2 confirm list is answered |
| 1. Reads | Catalog scope and v50, `/tools/call`, tools 1–8 and 29–31 of §5 with the `/dl` route, the `topicId` filter, the folded reads (Dashboard, members, comments, annotations, bank results), the workspace read log and its owner view (D21), Connected apps page, `mcp` buckets, telemetry, docs | Tests green, UAT journey reads and downloads; each page of §5's What the user sees (phase 3's pages there) reads back what the page shows |
| 2. Writes | Actor binding on the two internal routes, call ids, tools 9–21 with the save_questions and save_flashcards handlers, the `/ul` route and the `openai/fileParams` intake, activity list | UAT journey uploads a PDF and edits a note live; matrix tests and lab tasks pass |
| 3. Classes and study | Tools 22–28, the drawn-answer render for get_assignment | UAT journey: a teacher's agent makes and publishes a graded quiz, a second account submits it in the app, the agent marks it and releases grades, the second account sees them; a member's connection is refused every staff action; the second account's labels and attempts read as its Study page and History show them |
| 4+ | The "Later" table, each after its decision or review | |

## Decisions for Epo

### Decided

- **D1. Un-park "Website MCP"** for external agents only (Epo 2026-12-01); the
  in-app chat keeps its prompts and tools byte for byte.
- **D2. The architecture in §1** (Epo 2026-12-01): Go hosts `/mcp` on its own
  chain; one catalog with an MCP scope; pipeline tools through `/tools/call`;
  Go tools as in-process requests through the router; the MCP chain refuses
  users with no Capy account.
- **D4. Hosts** `mcp.capynotebook.com` and `mcp-uat.capynotebook.com` (Epo
  2026-12-01), host-gated in Go and added to the edge rule.
- **No tool calls Capy's own AI** (Epo 2026-12-01): "its weird to have an
  agent call another agent when the caller itself is a better agent". Grading
  pulls the data and lets the client mark; make_quiz_from_file and
  approve_ai_marks are dropped; D10 covers search embeddings only (§5, §7).
- **set_marks equals a teacher's save** (Epo 2026-12-01): no second approval;
  the tool's description asks the agent to get its user's approval before
  calling it (§5).
- **D20. Open client registration** (Epo 2026-12-01): CIMD and DCR, any
  client; the consent screen prints the client's metadata; no unverified
  marking, warning or allowlist (§2, §3).
- **D22. A connection lapses after 30 days unused** (Epo 2026-12-01). Clerk
  refresh tokens never expire; Notion's stop at 180 days, Stripe's at 14 (§3).
- **D11. MCP rate limits** (Epo 2026-12-01): per user, reads 600/h burst 60,
  writes 300/h burst 30, heavy 60/h burst 10, on top of the general
  allowance, which MCP calls share with the user's app traffic rather than
  getting a counter of their own (§7).
- **D23. Same limits for Free and Pro** for now (Epo 2026-12-01), as the app's
  own limits are (`ratelimit.go` DefaultConfig).
- **The 18-tool v1 from `mcp-tool-review.md`** (Epo 2026-12-01), with the
  review's decisions: download_file in v1 through a resolve-on-fetch link
  (uploads followed as D19, five more as D24, the class tools as D25,
  the study reads as D8 and the page reads as D26, making 31 tools); fetch, view_pages and inspect_office_document stay
  for chat clients that cannot download (inspect_office_document went on 2026-12-02); quiz and set writes in the stored
  format (save_questions, save_flashcards); resolve_source_change dropped;
  list_files on `/api/items`, absorbing search_titles and list_trash, without
  descriptors, with a new `topicId` filter; trash, restore, workspaces and
  topics through REST; notes in fetch as blocks, Plate JSON on request,
  markdown later; the drops listed in §5.

- **D19. Uploads in v1** (Epo 2026-12-01: "upload is definitely needed"):
  create_upload_link with the `/ul` route, and ChatGPT's `openai/fileParams`
  intake, both through the app's direct upload (create, bucket PUT,
  complete; §5). Claude's file-transfer
  extension stays Later. upload_text_file (a text file from the tool's
  arguments, for clients that cannot reach an upload link) is dropped: a
  `.txt` uploads like any file, and create_note covers text for the rest.
- **D24. Five steps only the app did** (Epo 2026-12-01, "Add all five"):
  retry_processing and copy_item as tools 20 and 21; save_workspace in place
  of create_workspace; topic delete through save_topic; ordering through
  update_item's `after_id` (§5, Left to the app).
- **D3. Sign-in through Clerk, connections kept by Capy** (Epo 2026-12-01:
  "user (agent) -> capy -> clerk -> back to capy (and we manage connected
  apps on our side too"). Clerk is the authorization server with CIMD and DCR
  on; Go verifies its JWTs. Capy keeps the connections table and the Connected
  apps page, since Clerk's docs show no user-facing list of authorized apps
  and no list-grants API. Capy writes its own authorize and token routes only
  if the spike finds a Clerk gap (§2 Flow, §3). Sources:
  modelcontextprotocol.io/specification/2026-07-28 (authorization,
  client-registration, transports), clerk.com/docs/oauth/how-clerk-implements-oauth,
  clerk.com/changelog/2026-09-17-client-id-metadata-documents-ga,
  claude.com/docs/connectors/building/authentication,
  developers.openai.com/api/docs/mcp, github.com/modelcontextprotocol/go-sdk.
- **D25. Assignments and graded quizzes in v1** (Epo 2026-12-01: "we need
  those"): list_assignments (which covers To do), get_assignment,
  save_assignment, set_assignment_state and set_marks as tools 22–26, in
  phase 3 (§5).
- **D8. Study reads match the website** (Epo 2026-12-01: "the mcp can
  provide tools so that the agent can see what the user see in the website").
  get_study (Learning's Overview and Continue, Practice, Study, Members) and
  list_attempts (History, results) as tools 27 and 28 in `capy:read`. Read
  progress went on 2026-11-03 and nothing is due by date, so nothing is held
  back; the 2026-11-04 decision kept `read_study_progress` out of the in-app
  chat (`human/study-progress.md:91`), which stays so. Studying through an
  agent is Later.
- **D26. Reads for every page** (Epo 2026-12-01, same words): list_chats,
  list_notifications and get_account as tools 29–31; the Dashboard, members,
  note comments, PDF annotations and bank results folded into
  list_workspaces, fetch and browse_bank. Canvases stay out until agents
  support them (§5, What the user sees).
- **D5. Two scopes, no `capy:teach`** (Epo 2026-12-01: "those can go into
  read and write, so D5 sure"). Roles already keep students from staff tools
  (§5).
- **D6. Limits for outside agents** (Epo 2026-12-01): any page of a PDF or
  image file, 4 per call; results up to 16,000 tokens with cursors; no skill
  gating; rate limits instead of turn caps (§4).

- **D7. Never offered** (Epo 2026-12-01: "the list looks fine now"): the
  list in §5.
- **D9. Same permissions as the app** (Epo 2026-12-01: "this should follow
  the same permission pathway we have right?"). No owner switch: each read is
  what the user can open in the app. A note's comments go to its owner and
  editors, as the app lists them (`listMaterialDiscussions` asserts an
  editor); members' answers and marks go to a class's owner and editors; a
  member reads their own. Submitting through an agent is not included for now.
- **D10. Search embeddings charged as chat's are** (Epo 2026-12-01: "charged,
  same mechanism"): settled on a session with surface `mcp` as a chat's
  query embedding is, no provider-session lease, refused at zero credits.
  Settlement prices embeddings at 0 credits today, for chat too (§7).
  Replaced 2026-12-08 (Epo, "mcp should not use any credits"): a search is
  never refused for credits and the Usage tab has no Connected apps area
  (openwiki/mcp.md, Search's credits).
- **D11b. No cap on connections** (Epo 2026-12-01). A connection is one app
  the user allowed and has not revoked or left unused for 30 days (D22).
- **D12. No search_web** (Epo 2026-12-01).
- **D13. No library tools** (Epo 2026-12-01: "remove from plan").
- **D14. No Undo for MCP edits** (Epo 2026-12-01: "the agent can just edit
  with the opposite operation"). The agent reverses its own edit with the
  opposite one and restore_item brings back what it trashed; the app's
  browser-only Undo stays as decided. Some steps have no opposite: publishing,
  releasing grades and marks notify members, and a deleted topic comes back
  with a new id.
- **D15. An `mcp` block on each definition** (Epo 2026-12-01): MCP names,
  descriptions and annotations where the harness wording does not fit, tuned
  by the blind tests (§9).

- **D16. v1 = phases 0–3, the 31 tools in §5** (Epo 2026-12-01; 30 since inspect_office_document went on 2026-12-02); the rest
  waits for a decision or a user asking. The quiz and flashcard players in the
  chat (MCP Apps) come after v1 ("later").
- **D18. MCP receipts kept 30 days** (Epo 2026-12-01).
- **D21. A workspace's owner sees every MCP call in it** (Epo 2026-12-01): a
  read log next to the write receipts, 30 days (§3). Figma, Stripe, Notion,
  Atlassian, Slack and Google log every MCP call for admins.

- **D17. Chat prompts change only with Epo's approval** (Epo 2026-12-01:
  "if its not changing whats sent to the chat agent its fine"). The
  2026-10-21 request was this rule from the prompt-tuning rounds, not a ban on
  files: `agenttools.go`, `tools.py` and `edit.rs` can change as long as the
  chat agent's prompts, tools, descriptions, schemas and result text stay byte
  for byte. MCP-only wording (D15) is tuned by the blind tests without a
  round of approvals.

### Open

None.

## Open questions

- Whether the pipeline needs a separate concurrency pool for `/tools/call` so
  MCP traffic never queues a live chat turn.
- Whether to strip invisible Unicode and HTML from other people's text (GitHub)
  and wrap results in random-id untrusted tags (Supabase); both call it best
  effort.
- Whether a session after Revoke and re-consent should see its earlier activity.

## Other apps, surveyed 2026-12-01

About 20 official servers (Figma, Canva, Miro, Notion, Linear, Atlassian,
Asana, GitHub, Stripe, Supabase, Slack, Google Workspace, Classroom and the
NotebookLM API, Microsoft 365, Evernote, Quizlet) from vendor docs and live
OAuth metadata. What this plan shares with nearly all of them: a remote server
on its own `mcp.` host over Streamable HTTP (GitHub and Notion stateless on
2026-07-28; GitHub on the official Go SDK); MCP tokens kept off the REST API
(Notion, Asana); acting as the user with existing permissions and coarse
scopes; no sharing, member, billing or permanent-delete tools; trash for
deletes; markdown content and ChatGPT-shaped `search`/`fetch` (Notion); AI
costs from in-app credits. Every one runs its own authorization server; Capy's
equivalent is Clerk. Registration splits: closed (Figma's catalog, GitHub,
Slack, Asana, Google) and open (Notion, Canva, Miro, Linear, Evernote). No
education server lets an agent grade (Classroom's 17 tools create coursework
and read submissions). Incidents to design against: Asana's cross-organisation
leak (2025-06) and GitHub's process-wide cache mixing users (CVE-2026-48529).

## Fable 5.2 review, 2026-11-30

The reviewer worked from the code at 698c9e99d and checked the go-sdk releases,
the 2026-07-28 authorization spec and Clerk's OAuth doc (all agreed). Findings
and where they landed:

1. Blocker: MCP tokens pass the app API (no `azp`, no audience) → §2 refusal
   built in phase 0, tests in §9.
2. Blocker: a separate host separates nothing (path routing, edge rule by host)
   → host gate in Go and the edge rule, §1, D4.
3. Blocker: the global limiter throttles `/mcp` by IP before auth → own chain
   outside the limiter, §1 and §7.
4. Major: calling huma handlers directly skips validation, body caps, per-op
   middleware, rate classes, and provisions accounts → in-process requests
   through the router, no provisioning, §1.
5. Major: `callId` undefined; about eight routes bind to the conversation →
   server-minted call ids, the actor-binding helper, receipt retention (D18).
6. Major: server-side Undo reverses recorded decisions → no Undo for MCP
   (D14): the agent makes the opposite edit.
7. Major: library provenance is turn state → library tools removed from the
   plan (D13).
8. Major: unlisted turn state (shown views, decks, read-before-resolve, trash
   scope) → the §4 table (decks and resolve_source_change were later dropped
   by the tool review).
9. Major: the client is the exfiltration path; students' answers → §8 rewritten,
   reads follow the app's permissions with no owner switch (D9), no teach
   scope (D5).
10. Major: upload and download links are new capability surfaces → moved later
    behind a security review (D19); uploads came into v1 by D19 on 2026-12-01
    with a single-use link bound to its user and destination (§5).
11. Major: connection identity and revocation → no cache on the row (the
    "unverified" marking was later dropped by D20), Clerk-side revoke in the
    spike list, §3.
12. Major: phase 0 could not meet its exit → minimal connections table and auth
    negatives moved into phase 0.
13. Minor: tools that notify others; viewer keys → non-idempotent annotations,
    matrix row.
14. Minor: D10 restated existing reranks → D10 covers embeddings only,
    charged as chat's are.
15. Minor: scope heavy for a parked feature; material and topic management
    missing → v1 cut (D16), material and topic management added (since merged
    into update_item and save_topic by the tool review); D17 marked as a
    memory note, not a recorded decision.
