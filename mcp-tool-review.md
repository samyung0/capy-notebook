# MCP tool review

2026-12-01. This review covers every tool in `todo-mcp.md` §5: tiers 1, 2 and 3a, plus the "Later" table. Each was checked against the code at 698c9e99d (this worktree, branch `claude/mcp-plan`).

- Nothing was built or run. Costs are read from the code, not measured.
- Client support comes from vendor docs and bug reports read today; sources are at the end.
- Line references point into this checkout.

Terms used below:

- **Harness**: the in-app chat agent.
- **Handler**: its Python function in `pipeline/pipeline/retrieval/tools.py`.
- **Collab**: collaboration-rs, the Yjs room server.
- **Stored format**: the shared question format (`openwiki/question-bank.md:123`).

## What the code says, in short

1. **view_pages never starts LibreOffice.**
   - `capture_page` renders PDFs with PyMuPDF and uploaded images with Pillow. It refuses Word, Excel, PowerPoint and text files (`capture.py:45-61, 127-143, 337-361`).
   - LibreOffice runs once per Office upload, at ingest on the Netcup host (`parser/odl/document.py:131-157`).
   - The PDF that run makes is not kept: migration 0016 dropped `preview_blob_path` (`server/migrations/0016_native_office_citations.sql:19`).
   - So the heavy step on this surface is uploading and re-processing files, not viewing pages.
2. **inspect_office_document is the heaviest read.**
   - It runs the Office engine, a child process of collab.
   - There is one such process by default (`deploy/.env.example:390`), and the app's own exports and asset reads share it (`collaboration-rs/crates/sources/src/engine/mod.rs:1-19`).
3. **inspect_document is light.** Collab reads the stored note with "no room load, no bootstrap write" (`collaboration-rs/crates/server/src/edits.rs:435-447`).
4. **Markdown into notes runs JavaScript inside collab.**
   - create_note, `insert_markdown` and `replace_block` all go through Plate's importer in an embedded V8 (`collaboration-rs/crates/notes/src/markdown.rs:1-40`).
   - Limits: 10 s including the wait in its queue, 512 MiB of JS heap, about 0.8 GiB of process memory.
5. **REST already covers several planned writes.**
   - These tier-2 writes have REST routes that need no conversation binding: trash, restore, the trash list, create workspace, and topics.
   - `POST /api/quizzes` already creates a quiz from stored-format questions (`huma_quizzes.go:54, 103-137`).
   - The internal edit route already takes stored-format questions and cards (`internal_documents.go:1022-1070`).
6. **resolve_source_change is close to dead.**
   - Its file branch cannot fire while `FilesEditable = false`.
   - Its note branch fires only because `read_document` reads the search index, which lags behind edits. A read of the note's current state makes it unnecessary.
7. **A download URL helps only clients with a shell.**
   - Claude.ai's sandbox reaches an allowlist that only Team and Enterprise owners can extend. ChatGPT's Python tool has no internet.
   - Inline file bytes work only in Claude Code.
   - Claude's file-transfer extension (beta) refuses redirects and needs a Connectors Directory listing.

Result: the plan's roughly 35 v1 tools become **18** (§3). No capability is lost except the ones listed as dropped.

## 1. Tool tables

Columns:

- **Today**: the harness definition (`agenttools.go`), its handler, and the Go route it reaches.
- **Cost**: server-side work per call.
- **Needed?**: whether a strong outside agent (Claude Code, Claude.ai, ChatGPT, Cursor) needs it.
- **Scope · who**: the OAuth scope, and who may call it.
  - Every read applies the route's own visibility rule: viewers never get hidden items or quiz keys.
  - Every tool works the same in class and personal workspaces. A class's students are viewers there.

### Tier 1: reads (v1)

| Tool | Today | Cost | Needed? | Scope · who | Recommendation | Reason |
|---|---|---|---|---|---|---|
| list_workspaces | `agenttools.go:943`. Handler `tools.py:976` prints the account scope loaded when the turn starts (`workspaces_text`, `:962`): name, id, "view and edit" or "view only". No kind, no topics. | One query when the turn starts. | Yes: every other call needs the ids, the kind and the user's rights. | read · any user, for workspaces they own or belong to | **Change.** Back it with `GET /api/workspaces` (`huma_workspaces.go:44`; returns `kind`, `canEdit`, `canManageMembers`, counts). With a `workspace_id`, also return that workspace's topics (`GET /api/workspaces/{id}/topics`, `huma_content.go:79`). | MCP has no turn start to load a scope at. REST already returns the kind and rights, and topics are needed to file things. |
| list_files | `list_sources` (`agenttools.go:933`). The account copy adds `workspace_id` (`profiles/account.py:36-46, 97-99`). `tools.py:596` calls `_list_account` (`:1015`), which calls `/api/internal/documents/list` (`internal_documents.go:91`) and `store.workspace_outline` (descriptors, passage counts). Without `workspace_id` it lists the newest items outside workspaces and says "only the newest N" (`tools.py:1010`). No cursor. | Two queries. | Yes | read · any member | **Change.** Back it with `GET /api/items` (`huma_items.go:33-84`). Absorb search_titles (`query`) and list_trash (`trashed: true`, backed by `GET /api/trash`). Shape in §5.5. | One paged, filterable listing across workspaces, outside workspaces and trash. The route already applies `workspace_item_visible` (`store/items.go:140-147`). |
| search | `search_files_content` (`agenttools.go:965`). `tools.py:894` calls `search_account` (`search.py:338`): a query embedding, a cross-encoder rerank and a Postgres hybrid query. Then it labels hits with `/api/internal/documents/access` and makes one `/api/internal/changes` call per hit's item for unindexed edits (`tools.py:944-953`). | Two provider calls (embedding 40 micros, D10; rerank at zero credits), one PG query, one Go call per hit's item. | Yes. Capy's index is the only way to search content without downloading every file. | read · any member | **Keep.** Drop the per-item change load: reads now return current notes. Keep a one-line "has edits not yet indexed" flag. | Also serves ChatGPT's `search` shape. |
| fetch | New name: `read_document` for a whole item. | — | Yes | read · any member; quiz keys for editors only | **Keep, as the one read tool.** It takes in read_file, inspect_document's read role, get_quiz, get_flashcards and read_note_markdown (§5.3). | One tool reads every kind: file text, note blocks, quiz and set JSON. |
| search_titles | `search_files_summary` (`agenttools.go:953`). `tools.py:1213` calls `store.summary_search`: Postgres full-text search over names and descriptors, no embedding, 10 hits, then the access check. | One query. | Marginal. Content search plus a name filter cover it. | read | **Merge into list_files** (`query`). | `/api/items` matches name substrings only; descriptors drop out (decision 5). |
| read_file | `read_document` (`agenttools.go:1016`; at most 12 chunks). Handler `tools.py:1289` (account read `:1248`) calls `store.read_file_range` on `rag_chunks`. | One query. | Yes, as fetch's paging. | read | **Merge into fetch** (`cursor`). | Same handler behind both. |
| view_pages | `capture_page` (`agenttools.go:1030`). `tools.py:1413` accepts only pages a passage shown this turn cites (`:1445-1452`), then calls `capture.render_file` (`capture.py:337`). | See the view_pages cost note below. | Yes for chat clients: images are the one binary they all take (ChatGPT unreliably). A shell client can render locally after download_file. | read · any member · heavy class | **Keep.** PDFs and images only, at most 4 pages a call. The description says Word, Excel and PowerPoint have no pages. | Moderate cost, already in the heavy class (60/h). |
| inspect_document | `agenttools.go:1291`. `tools.py:3336` calls `/api/internal/documents/inspect` (`internal_documents.go:297`), which calls collab `inspect_material` (`edits.rs:438`). Collab reads the stored Yjs base and rows in one repeatable-read transaction (the quiz keys document too) and merges any live room on its replica. | Light. Scales with the note, at most 2 MiB (`materialdoc/document.go:181`). | Yes for edits: block ids and the expected text. | read · any member; quiz keys only for material editors (`internal_documents.go:340-355`) | **Merge into fetch.** A material's fetch returns this view. | It is the current state, unlike `read_document`'s index, so it doubles as the JSON export (§5.3). |
| inspect_office_document | `agenttools.go:1378`. `tools.py:4083` calls the same Go route with an Office query, which reaches collab's sources inspect (`sources/src/store.rs:1518-1590`): a Go session call, the base bytes from B2 (disk-cached by SHA, `store.rs:480-506`), a seed, then the Office engine. Pictures read by id are decoded by Pillow on the render pool (`capture.py:318`). | The heaviest read. See the inspect_office_document cost note below. | Shell clients: no (download_file plus python-docx or openpyxl is better). Chat clients: yes, their only structured read of cells, slides and Office pictures. | read · any member · heavy class | **Keep, in the heavy class** (decision 2). | Without it, Claude.ai and ChatGPT read Office files only as extracted text. |

**view_pages cost.**

- The first page asked for in a file downloads the whole stored PDF from B2 into a 2 GiB LRU disk cache (`config.py:288-291`, `capture.py:127-143`).
- Each page is then rendered by PyMuPDF at a 1,568 px long edge (`config.py:294`, `capture.py:364-418`). An A4 page is about 1,108×1,568 RGB, roughly 5 MB, saved as JPEG at quality 80.
- Rendering runs on a two-thread pool shared with chat captures, deck scripts and Office picture decodes (`limits.py:300-307`).
- Images go through Pillow. No LibreOffice, no credits.

**inspect_office_document cost.**

- The engine runs on collab's Background lane.
- There is one process by default (`deploy/.env.example:390`), capped at 3 GiB (`:391`), with a 120 s timeout.
- That process is shared with exports, rebases and asset reads. An agent paging through an XLSX queues behind the app's own Office work, and the app's work queues behind it.

### Tier 2: writes (v1)

| Tool | Today | Cost | Needed? | Scope · who | Recommendation | Reason |
|---|---|---|---|---|---|---|
| create_workspace | `agenttools.go:981` (cuts over-limit fields). `tools.py:1085` calls `/api/internal/workspaces` (`internal_account.go:316`), bound to the assistant message. | One insert. | Sometimes | write · any user (cap 10 owned / 50 combined) | **Change.** A Go tool on `POST /api/workspaces` (`huma_workspaces.go:45`; name, description, kind, tags). | Needs no conversation binding. REST refuses over-limit fields instead of cutting them, which an outside agent can handle. It also lets the agent choose class or personal. |
| create_topic | `agenttools.go:1001`. `tools.py:1138` calls `/api/internal/topics` (`internal_topics.go:30`), bound to the conversation. | One insert. | Yes | write · workspace editor | **Merge** with update_topic into **save_topic** on REST (`POST /api/workspaces/{id}/topics`, `PATCH /api/topics/{id}`; `huma_content.go:80, 83`). | Create-or-update in one tool, like Linear's `save_*`. |
| create_note | `create_material`, kind note (`agenttools.go:1145`). `tools.py:2211` calls `/api/internal/materials` (`internal_materials.go:216`; conversation binding `:270-283`). The markdown converts in V8: `internal_materials.go:483` → `store.ConvertAgentMarkdown` (`collaboration_documents.go:285`) → `notes/src/markdown.rs`. | V8 import inside the collab process: input up to 1 MiB, 10 s including the queue, 512 MiB heap, about 0.8 GiB budgeted (`markdown.rs:8-18`). Then the note is indexed (embeddings). | Yes | write · workspace editor, or anyone for an item outside workspaces | **Keep.** | Markdown is what agents write well. The V8 queue is shared with the in-app agent, and the writes class (300/h) bounds it. |
| create_flashcards | `create_material`, kind flashcards; same route; `cards: [{front, back}]`. | Light (no V8). | Yes | write | **Replace with save_flashcards** (§2). | Round trip with fetch's JSON, plus card updates. |
| add_questions | `agenttools.go:1177`: three kinds (single-answer multiple choice, short answer, open), at most 20 a call. `tools.py:4462` → `write_questions` (`:4305`) turns the shorthand into the stored format (`questions.py`). It then calls the internal create (kind quiz) or the internal edit with `add_question` / `replace_question` (`internal_documents.go:1043-1070`, validated by `materialdoc.QuizQuestionNode`). Collab `edit_material` (`edits.rs:1247`) lets a loaded room admit the edit, or else writes without a room. | Light | Yes. But the shorthand cannot write multiple-answer, shuffle, parts, groups, canvases or the other answer types (`openwiki/question-bank.md:123-175`). | write · material editor; a new quiz in a workspace starts hidden | **Replace with save_questions** in the stored format (decision 3). | fetch returns that format, and Go already validates it on both the create and edit paths. |
| add_question_media | `agenttools.go:1207`. `tools.py:4467` → `write_media` (`:4364`): puts the media after the question's text and rewrites the question whole (`replace_question`). | Light | Only as part of a question. | write | **Merge into save_questions.** | A chart or plot is just a block in a stored-format question. With the library off (D13), charts and plots are all that remain. |
| edit_document | `agenttools.go:1307`. `tools.py:3497` calls `/api/internal/documents/edit` (`internal_documents.go:555`), then collab `edit_material`. `insert_markdown` and `replace_block` go through V8 (`internal_documents.go:874-880`). | Light; V8 when markdown is involved. | Yes: note edits, `remove_question`, `remove_card`. | write · material editor (files refused while view-only) | **Keep.** | The expected-text check is cheap insurance against editing a stale read. |
| resolve_source_change | `agenttools.go:1272`. `tools.py:3005` has two branches. A file image change goes to `/api/internal/source-changes/resolve` (`internal_sources.go:12`). A note data placeholder goes to `/api/internal/note-changes/resolve` (`internal_note_changes.go:66`). | Light | No | read | **Drop** (§5.4). | Nothing on MCP produces something to resolve. |
| trash_item | `trash_file` (`agenttools.go:1336`; workspace scope only). `tools.py:3123` calls `/api/internal/trash` (`internal_trash.go:74`), bound to the conversation. | One transaction. | Yes, when the user asks. | write · destructive hint · file or material editor, or the payer | **Change.** A Go tool on `DELETE /api/files/{id}` (`huma_content.go:418`: file editor or payer) and `DELETE /api/materials/{id}` (`huma_materials.go:89`), with the call id as `requestId`. | Covers items outside workspaces too, and needs no binding. |
| restore_item | `restore_file` (`agenttools.go:1361`). `tools.py:3190` calls `/api/internal/trash/restore` (`internal_trash.go:113`). | One transaction. | Rarely | write · the payer, or the workspace owner | **Change.** `POST /api/trash/{kind}/{id}/restore` (`huma_trash.go:49`) with the listing's `episodeId`. | Same reasons as trash_item. |
| list_trash | `list_trashed_files` (`agenttools.go:1350`). `tools.py:3151` calls `/api/internal/trash` (`internal_trash.go:163`): workspace owner only, 100 rows, no cursor. | One query. | Rarely | read · the payer, or the workspace owner | **Merge into list_files** (`trashed: true` → `GET /api/trash`, `huma_trash.go:48, 131`, with filters and a cursor). | One listing tool. |

### Tier 3a: beyond the harness (v1)

| Tool | Today | Cost | Needed? | Scope · who | Recommendation | Reason |
|---|---|---|---|---|---|---|
| update_file | `PATCH /api/files/{id}` with `{name, topicId}` (`huma_content.go:93`, `apimodel/requests.go:123`). `POST /api/files/move` moves up to 20 files into a workspace and topic (`:95`). `PUT /api/files/{id}/hidden` (`huma_hidden.go:31`). | One query. | Yes | write · file editor; hidden: workspace owner or editor; move: the payer | **Merge into update_item** (§2). | Same fields as materials. |
| update_material | `PATCH /api/materials/{id}/metadata` with `{title, topicId, scope…}` (`huma_materials.go:87`, `requests.go:178`). `PUT /api/materials/{id}/hidden` (`huma_hidden.go:33`). | One query. | Yes | write · material editor | **Merge into update_item.** | |
| update_topic | `PATCH /api/topics/{id}` with `{name, description, order}` (`huma_content.go:83`). Reorder: `:81`. | One query. | Yes | write · workspace editor | **Merge into save_topic.** | |
| list_changes | The plan backs it with `GET /api/items`. But `ListItems` sorts by `added_at` / `created_at` and has no "since" filter (`store/items.go:42-74`). Materials carry `updatedAt`; file rows carry none. | — | Sometimes, for agents that sync. | read | **Drop from v1.** | No route backs it. An `updatedSince` filter on `/api/items` would be new work. |
| get_processing_status | `GET /api/files/{id}` (`huma_content.go:91`). `status` and `indexed` are already on every `/api/items` row (`store/models.go:185-193`). | One query. | Yes, as a field. | read | **Merge into list_files and fetch.** | |
| retry_processing | `POST /api/files/{id}/retry-processing` (`huma_source_documents.go:82`). It re-ingests the whole file on the ingest host: LibreOffice for Office files (`document.py:131-157`), OCR or VLM for pages without text, embeddings. | The heaviest on this list. | Rarely; most failures are permanent. | write | **Drop from v1.** The app's Retry button stays. | Fewer heavy tools. AGENTS.md keeps retries for things users cannot retry themselves. |
| upload_text_file | The ticket and multipart routes (`server.go:302-311`), which authenticate by session (`huma_sources.go:269`). Then ingest (no LibreOffice for text or CSV) and embeddings, billed as an upload. | Moderate (ingest host). | Partly. create_note covers text the agent writes, and emitting 1 MB inline is about 250k output tokens. | write | **Move to Later**, with binary uploads (D19). | The real need is uploading files from a shell client or a chat attachment (§2, upload). |
| read_note_markdown | No server export exists. Markdown only goes into notes (`markdown.rs:1-6`); the browser exports notes (`human/authorization-permissions-lifecycles.md:118`). | A new V8 route for Plate's serializer, with the same limits and queue as the import. | Useful for formatting fidelity. | read | **Later**, as `fetch(format: "markdown")` (decision 7). | fetch's block view and Plate JSON cover v1. |
| get_quiz | `GET /api/quizzes/{id}/edit` (`huma_quizzes.go:56, 92-101`): material editors only (`AssertMaterialEditor`, `huma_materials.go:99-107`). It returns stored-format questions with keys from `materials.content`, without first projecting the live room (`getQuiz` does, `:70`). | One query. | Yes | read · keys for editors only | **Merge into fetch**, backed by inspect: that read merges live rooms and strips keys for non-editors. | One read, always current. |
| get_flashcards | `GET /api/flashcards/{id}/cards` (`huma_flashcards.go:41, 124`): `{id, front, back, image}` from `materials.content` (`store/queries.go:2699-2713`), no live projection. | One query. | Yes | read | **Merge into fetch.** | |
| set_visibility | `PUT /api/files/{id}/hidden` and `PUT /api/materials/{id}/hidden` (`huma_hidden.go:31, 33`). | One query. | Yes, for teachers. | write · workspace owner or editor | **Merge into update_item** (`hidden`). The description says members see the change. | |
| browse_bank, get_bank_questions | `GET /api/bank/syllabus`, `/topics/{topicId}/questions`, `/questions?ids`, `/questions/{id}`, `/questions/{id}/edit` (`huma_bank.go:119-123`). Any signed-in user can read when the bank is configured; the edit read is for bank editors only (`huma_bank.go:98-116`). | One query. | Yes, for teachers building quizzes. | read | **Merge into browse_bank.** No arguments: the syllabus. `topic_id`: its questions. `question_ids`: those questions. | |
| copy_bank_questions | `POST /api/bank/copy` (`huma_bank_progress.go:82, 175`): into an existing quiz, or a new quiz in a workspace and topic. | Light | Yes | write · editor of the target workspace | **Keep.** | |
| get_usage | `GET /api/me` (`huma_account.go:129`) and `/api/usage` (`:153`). | One query. | No. No MCP tool spends AI credits except search embeddings, and the refusals say why. | read | **Drop from v1.** | |

### Later table

| Tool | Today | Cost | Needed? | Recommendation | Reason |
|---|---|---|---|---|---|
| create_upload_link | A new sessionless route. Uploads authenticate by session today (`huma_sources.go:269`). | The heaviest thing this surface can start: ingest, meaning LibreOffice for Office files, OCR or VLM, and embeddings, all on the ingest host. Billed as an upload. | Yes: "put this local PDF in Capy" is the main thing shell users will ask. | **Keep in Later (D19).** Add two intake paths alongside it: ChatGPT's `openai/fileParams`, which hands the server a `download_url` for a user's file (S12), and possibly the upload side of Claude's file-transfer extension (unverified). | A model cannot emit megabytes of base64 in tool arguments, so every client needs a by-reference path. |
| get_download_link | `GET /api/files/{id}/links` (`huma_content.go:92, 292-345`) presigns locally, valid 300 s (`server/cmd/api/main.go:224`). The bytes never pass through the gateway. | Nothing on Capy's servers; B2 egress. | Yes, for shell clients. | **Promote to v1 as download_file**, behind a URL that resolves on fetch (§2, §5.2, decision 1). | Epo's direction. It is the cheapest tool on the surface. |
| create_deck, write_slide | `tools.py:4475, 4503`: ppt-master scripts on the render pool, a deck working directory, the internal files route (`internal_files.go:42`). | Heavy (Python scripts building a PPTX). | No. Outside agents build PPTX themselves (python-pptx), then upload it. | **Drop for MCP.** | Uploads cover it. |
| Comments (list, add, reply, resolve) | `POST /api/discussions/{id}/comments`, `PATCH` and `DELETE /api/comments/{id}` (`huma_collaboration.go:114-116`). Anchored comments need a collab anchor route. | Light | Sometimes | **Keep in Later (D9).** | They notify other people. |
| Assignments, staff | `/api/workspaces/{id}/assignments`, `/api/assignments/{id}` with `publish`, `closed`, `release-grades` and `report`, `/api/assignment-attempts/{id}/marks`, `PUT /api/assignments/{id}/grades/{userId}` (`huma_assignments.go:95-118`). `mark-with-ai` and `approve-ai-marks` (`:110-111`) stay unoffered (decided). | Light | Yes, for teachers. | **Keep in Later (D9, `capy:teach`).** | Students' answers would go to an outside model. |
| Assignments, learner | `GET /api/todo` (`huma_todo.go:38`), `getAssignment`. | Light | Some | **Keep in Later (D9).** | |
| Study | `/api/workspaces/{id}/study*` (`huma_study.go:123-140`). | Light | Some | **Keep in Later (D8).** | |
| Library (4 tools) | Harness `search_library`, `read_library`, `search_images`, `capture_library_page`. | Embeddings; page renders as in view_pages. | Some | **Keep in Later (D13).** | Provenance is held per turn. |
| Item banks, inbox, chats | `/api/item-banks/*` (`huma_item_banks.go:122-134`), `/api/notifications` (`huma_account.go:136-139`), `/api/conversations*` (`huma_chat.go:58-75`). | Light | Rarely | **Later, when someone asks.** | |
| Office and canvas edits, anchored comments | `FilesEditable = false` (`sourceupload/editing.go:13`). Collab refuses canvases (`edits.rs:412-416`). | — | — | **Unchanged.** | |

## 2. New tools proposed

| Tool | Route, or what is missing | Scope · who | Cost | Reason |
|---|---|---|---|---|
| **download_file** (replaces get_download_link) | See the download_file design below. | read · anyone who can read the file (viewers download: `human/authorization-permissions-lifecycles.md:10`), and the payer after losing access | Nothing on Capy's servers: an HMAC, two primary-key lookups and a local presign. B2 egress. | The download Epo asked for. It resolves when fetched, as the 2026-09-11 rule requires (§5.2). It reaches Claude Code, Cursor, VS Code and other shell agents. |
| **save_questions** (replaces add_questions and add_question_media) | See the save_questions design below. | write · material editor, or a workspace editor for a new quiz | Light, no V8. | One JSON format in and out, with the stored format's full range of question types. |
| **save_flashcards** (replaces create_flashcards) | `{set_id?, title?, workspace_id?, topic_id?, cards: [{id?, front, back}]}`. Without `set_id`, the internal create (`cards`). With `set_id`, `add_card` / `replace_card` (`internal_documents.go:1022-1042`). The handler fills `expectedFront` and `expectedBack` from a read made at edit time. Missing: the handler. Card images are left out of v1. | write · material editor | Light | A round trip with fetch. |
| **update_item** (merges update_file, update_material, set_visibility) | `{target: {kind: file\|material, id}, name?, topic_id?, hidden?, workspace_id?}`. These map to `PATCH /api/files/{id}`, `PATCH /api/materials/{id}/metadata`, `PUT …/hidden`, and `POST /api/files/move` (only for a file outside workspaces moving into one). Missing: nothing; it is a Go tool on four routes. | write · as each route checks | Light | Halves the update tools. Not destructive, so ChatGPT does not show a destructive warning on every rename. |
| **save_topic** (merges create_topic, update_topic) | `{topic_id?, workspace_id, name?, description?, order?}` maps to `POST /api/workspaces/{id}/topics` or `PATCH /api/topics/{id}`. | write · workspace editor | Light | Create-or-update (Linear). |

**download_file design.**

- **Route:** a new `GET https://mcp.capynotebook.com/dl/{token}` on the MCP host. The host gate then serves `/mcp`, `/.well-known/*` and `/dl/*`.
- **Token:** an HMAC-SHA256 over file id, connection id and expiry (one hour), built the same way as share links (`human/authorization-permissions-lifecycles.md:3`). It needs no table.
- **On each GET:**
  1. Check the signature and expiry.
  2. Check the connection row is live.
  3. Re-check the user's read on the file, as `getFileLinks` does (`fileReadOrPayer`).
  4. Answer with a 302 to a freshly presigned B2 URL.
- **Tool result:** the URL, name, size, MIME type, `sha256` (`FileLinks.SourceSHA256`), and a ready-to-run `curl -L -o` line.
- **What is new:** the route, and the token signer. Files only in v1; embedded images and audio come later.

**save_questions design.**

- **Arguments:** `{quiz_id?, title?, workspace_id?, topic_id?, after_question_id?, questions: [stored format]}`.
- **Without `quiz_id`:** create the quiz. `POST /api/quizzes` already takes these questions (`huma_quizzes.go:54, 103-137`), or the internal create can.
- **With `quiz_id`:** a question whose `id` already exists in the quiz is replaced; the rest are added. Both go through the internal edit route's `replace_question` and `add_question` (`internal_documents.go:1043-1070`).
- **Removal:** stays with edit_document.
- **Missing:**
  - the handler;
  - a raised command cap, so one call can replace a whole quiz;
  - a check that a question's image block names an asset of the target quiz (I did not find one).

No other new tool is proposed. Every gap above is filled by merging existing routes rather than by adding surface.

## 3. Proposed v1 tool list (18)

| # | Tool | R/W | Backed by | Annotation notes |
|---|---|---|---|---|
| 1 | list_workspaces | R | Go: `GET /api/workspaces`, plus topics for one workspace | |
| 2 | list_files | R | Go: `GET /api/items`; `GET /api/trash` when `trashed` | |
| 3 | search | R | pipeline: `search_files_content` | ChatGPT shape |
| 4 | fetch | R | pipeline: `read_document` for files; the inspect route for materials; `GET /api/materials/{id}` for Plate JSON | ChatGPT shape |
| 5 | view_pages | R | pipeline: `capture_page` (≤4 pages, PDFs and images) | heavy class |
| 6 | inspect_office_document | R | pipeline: same handler | heavy class |
| 7 | download_file | R | Go: new `/dl/{token}` route plus `getFileLinks` | |
| 8 | browse_bank | R | Go: `/api/bank/*` reads | |
| 9 | create_workspace | W | Go: `POST /api/workspaces` | |
| 10 | save_topic | W | Go: topic routes | idempotent on update |
| 11 | create_note | W | pipeline: `create_material` (V8) | |
| 12 | save_questions | W | pipeline: new handler; internal create and edit | new quizzes hidden |
| 13 | save_flashcards | W | pipeline: new handler; internal create and edit | |
| 14 | edit_document | W | pipeline: same handler | destructive when it removes |
| 15 | update_item | W | Go: file and material metadata, hidden, move | says members see a `hidden` change |
| 16 | trash_item | W | Go: `DELETE` file or material | destructive |
| 17 | restore_item | W | Go: trash restore | |
| 18 | copy_bank_questions | W | Go: `POST /api/bank/copy` | |

This list changes four things in the plan:

- **Pipeline vs Go.** Eight tools run in the pipeline (3–6, 11–14) and ten are Go tools through the router.
- **Actor binding.** The §1 helper is needed on two internal write routes, `/api/internal/materials` and `/api/internal/documents/edit`, instead of about eight. Trash, topics and workspaces go through REST, and decks are dropped.
- **Heavy class.** It holds view_pages and inspect_office_document; uploads join it in Later. Nothing in v1 starts LibreOffice.
- **Dropped:** search_titles, read_file, inspect_document (as a tool), resolve_source_change, list_trash, update_file, update_material, update_topic, set_visibility, list_changes, get_processing_status, retry_processing, upload_text_file, read_note_markdown, get_quiz, get_flashcards, add_questions, add_question_media, create_flashcards, get_usage. Each is either merged above or listed as dropped with its reason.

## 4. Decisions for Epo

Recommendation first. None of these reopens a recorded decision.

1. **Downloads (narrows D19).**
   - Recommended: offer download_file in v1, with a link on the MCP host that resolves when fetched (§2). No inline bytes. Claude's file-transfer extension comes later, once Capy is in the Connectors Directory and has a file host that serves the bytes itself (the extension refuses redirects, so B2's 302 cannot be used).
   - Alternative: hand out the 300 s presigned B2 link as it is. Simplest, but a user who clicks it later in a chat gets a dead link, which is exactly what the 2026-09-11 rule prevents. The link would also sit in a third party's transcript.
2. **Keep the small reads for chat clients.**
   - Recommended: fetch (text), view_pages (PDFs and images) and inspect_office_document (heavy class). Claude.ai individual plans and ChatGPT cannot download.
   - Alternative: drop inspect_office_document until a user asks. Office files then read only as their extracted text in chat clients.
3. **Quiz and flashcard writes in the stored format.**
   - Recommended: save_questions and save_flashcards take the same JSON fetch returns. add_questions' three-kind shorthand is not offered on MCP.
   - Alternative: offer the shorthand for parity with the harness, and add the stored format later.
4. **Drop resolve_source_change.** Notes are read in their current state. Search keeps a flag for edits not yet indexed.
5. **list_files on `/api/items`, absorbing search_titles and list_trash, with no descriptors in rows.**
   - Recommended: as stated, plus a small new `topicId` filter on `ListItems`.
   - Alternative: keep descriptors by joining `rag_content_summaries` into `ListItems`. That changes the Files page's query, which `TestItemsCost` guards.
6. **Tier-2 lifecycle writes through REST** (trash, restore, workspace, topics). Actor binding then covers only two internal routes.
7. **Notes in fetch: id-tagged blocks by default, Plate JSON on request, Markdown later.**
   - Blocks show plain text, with math as `$tex$` and Mermaid as its source (`notes/src/edit.rs:211-262`). They do not show bold or links, so a `replace_block` rewrite can drop them. The description steers agents to `replace_text`, and the lab runs check it.
   - Markdown needs a new V8 route.
8. **Drop from v1** (listed in §3, each with its reason in §1).

## 5. Notes on Epo's six points

### 5.1 Fewer server-heavy tools

From cheapest to heaviest, as read from the code:

| Cost | Tools | What runs |
|---|---|---|
| Postgres only | list_workspaces, list_files, fetch (files), browse_bank, update_item, save_topic, trash and restore, download_file | Queries, plus a local presign |
| Light, collab reads or writes | fetch (materials), edit_document without markdown, save_questions, save_flashcards | Yjs decode in Rust, no room load. An edit goes through the room only when one is already open. |
| Provider calls | search | A query embedding and a rerank |
| Moderate | view_pages | A one-time B2 download of the PDF, then a PyMuPDF render per page on a shared two-thread pool |
| Moderate, single queue | create_note, markdown edits | V8 import in the collab process |
| Heavy, single process | inspect_office_document | The Office engine process, one by default |
| Heaviest, ingest host | uploads, retry_processing | LibreOffice for Office files, OCR or VLM for pages without text, embeddings |

Epo believed some formats make view_pages start LibreOffice. They don't:

- view_pages refuses Office files.
- Office files have no stored PDF to render, since migration 0016.
- LibreOffice runs only at ingest (`document.py:131-157`) and for legacy conversion (`:160-180`).

How heavy the inspect tools really are:

- **inspect_document** is light: no room load.
- **inspect_office_document** is the one heavy read, because of the shared engine process.

### 5.2 A download tool

The recorded rule: "a presigned read URL is consumed at the moment it is minted: links that a user clicks later … resolve on click" (`human/authorization-permissions-lifecycles.md:22`).

A tool that returns `GET /api/files/{id}/links` would keep the rule's letter only if the agent fetches at once. In a chat transcript it does not, and the link is a B2 credential. That leaves three shapes:

| Option | How it fits the rule | Clients it reaches | Capy cost |
|---|---|---|---|
| **Resolve-on-fetch link on the MCP host** (recommended) | It is the "resolve on click" itself. Each GET re-checks the connection and the file read, then presigns. Revoking the connection stops it. | Claude Code, Cursor, VS Code, Codex-style shells (S5, S6, S15, S17). Not Claude.ai: its sandbox reaches only an allowlist (GitHub, npm, PyPI…) that only Team and Enterprise owners can extend (S3). Not ChatGPT: its Python tool "cannot make external web requests" (S11). | None. The bytes go from B2 to the client. |
| Inline bytes (`EmbeddedResource` blob) | No link at all. | Only Claude Code, which saves the blob to disk and gives the model the path (S7, undocumented), up to its 16 MiB response cap, about 12 MB of file (S5). Claude Desktop rejected a PDF blob (S7, S8). ChatGPT: not found. Box's base64 path "failed at 20MB". | Bytes pass through the gateway: base64 is 1.33× the file, in memory, per call. That breaks "Bytes never proxy through the gateway" (`huma_content.go:290-291`). |
| `resource_link` | — | No client follows it automatically (S9, S14). | — |
| Claude's file-transfer extension (beta) | Anthropic fetches a self-authorizing HTTPS URL that must stay valid about an hour. **Redirects fail.** Anthropic must approve each file host, and shared CDN hosts are refused. | Claude.ai and Desktop, but only when the connector is listed in the Connectors Directory, uses protocol 2026-07-28, and, on Team or Enterprise, an owner has turned on file downloads. At most 10 files a result and 290 s per GET (S2). | A Capy file host that streams the bytes itself (a Worker reading B2, say): new infrastructure. |

The resolve-on-fetch link reaches every client that can use a link today, so it goes in v1. Its description names the clients that cannot use it and points them to fetch, view_pages and inspect_office_document.

The file-transfer extension is the only documented way to get bytes into a Claude.ai chat. It waits for a directory listing. ChatGPT has no documented way to get bytes into its Python tool, so text and images stay its path; OpenAI support recommends text alongside images (S13).

How other vendors do it:

- Notion gives a separate tool that turns file references into signed URLs lasting a few minutes.
- GitHub returns an embedded resource, and an open PR switches to text and image content for client compatibility.
- Box returns a single-use URL plus curl.

### 5.3 Exports and imports

What the routes return today:

- `GET /api/quizzes/{id}/edit` returns `apimodel.Quiz` with `questions` as stored-format maps including keys (`apimodel.go:397-424`).
  - It is for material editors only.
  - It reads `materials.content`, which can lag a live room until the idle projection runs.
  - `GET /api/quizzes/{id}` projects first, but gives seeded learner views without keys (`huma_quizzes.go:66-88`).
- `GET /api/flashcards/{id}/cards` returns `[{id, materialId, revision, front, back, image}]` from `materials.content`.
- `GET /api/materials/{id}` returns the whole Plate envelope. It projects the live room when stale, and always strips quiz keys (`huma_materials.go:312-350`).
- The inspect route returns the current state with merged live rooms: note blocks with ids, each quiz question as stored-format JSON (keys for editors only), and each card as `{"back","front"}` (`notes/src/edit.rs:979-984`).

Proposal:

- **fetch of a quiz or set** returns its full JSON from the inspect route: current, and role-aware.
- **fetch of a note** returns id-tagged blocks, or with `format: "plate"` the envelope from `GET /api/materials/{id}`.

Imports:

- **Whole quiz create from JSON** exists today (`POST /api/quizzes`, Go-validated).
- **Whole set create** exists through the internal create with `cards`. `POST /api/flashcards` takes no cards.
- **Add and replace by id** exist on the internal edit route for questions and cards.
- **Whole replace in one atomic call** is not built. It needs a raised command cap.
- **Plate JSON import of notes** exists only into workspaces (`POST /api/workspaces/{id}/materials`, validated by `materialdoc.Marshal` and `ValidateKind`, `huma_materials.go:243-300`). Not proposed for v1: agents write markdown better than Plate.

### 5.4 resolve_source_change

It has two branches:

- **File image changes.** These need an Office file's saved but unpublished edits. `FilesEditable = false` issues no edit session, room or save (`sourceupload/editing.go:3-13`), so none can exist.
- **Note data placeholders.** A chart, plot, graph, Mermaid or table-view change larger than about 150 tokens since the last index becomes a placeholder in a read's pending changes (`materialdoc/note_effects.go:78-100`). The resolve returns that block's text before and after.

Notes stay editable, so the second branch still fires. It exists only because `read_document` reads the index, and the placeholder stands in for what the index lacks. With fetch reading materials through the inspect route, the agent already holds the current block. Epo's read is right: drop it.

### 5.5 list_files

Proposed arguments, mapped onto `GET /api/items` (`huma_items.go:16-26`):

| Argument | Maps to |
|---|---|
| `workspace_id` (one, or `"none"` for items outside workspaces) | `workspaceId`, or `location=standalone` |
| `topic_id` | new `topicId` filter on `ListItems` |
| `kind` | `kind` (file kinds, note, quiz, flashcards) |
| `query` | `q` (name substring) |
| `scope` | `all` by default on MCP: owned plus every visible item in the user's workspaces |
| `sort` | `sort` |
| `limit` | ≤100 |
| `cursor` | the opaque `nextCursor` |
| `trashed` | switches to `GET /api/trash` (same filters, a cursor) |

- **Rows:** id, type, kind, name, workspace, topic id, status and indexed (files), counts (materials), hidden, added. Thumbnails left out.
- **Topic names:** come from list_workspaces.
- **What it loses against today's list_sources:** descriptors and passage counts.
  - Search finds by content, so I'd not add them (decision 5).
  - Submissions and embedded images or audio appear as their own `type`. The default `kind` filter keeps files and materials.

### 5.6 Merging

| From | To |
|---|---|
| read_file, inspect_document's read role, get_quiz, get_flashcards, read_note_markdown | fetch |
| search_titles, list_trash, get_processing_status | list_files |
| update_file, update_material, set_visibility | update_item |
| create_topic, update_topic | save_topic |
| add_questions, add_question_media | save_questions |
| create_flashcards | save_flashcards |

- One `method` argument for everything (GitHub's style) was not used: it would mix destructive and safe annotations in one tool.
- trash_item stays separate so its destructive hint applies only to it.
- create_note stays separate from the save tools because it takes markdown through V8, not JSON.

## Sources

Read 2026-12-01.

- S1 claude.com/docs/connectors/building — images in tool results supported; resources supported; tool results up to about 150,000 characters; 240 s timeout.
- S2 claude.com/docs/connectors/building/files.md — the `io.modelcontextprotocol/files` extension (beta). The limits quoted above: directory listing, host approval, no redirects, protocol 2026-07-28, owner toggle on Team and Enterprise, 10 files, 290 s.
- S3 support.claude.com/en/articles/12111783 — sandbox egress: a default allowlist of package hosts. Team and Enterprise owners can add domains or allow all domains. MCP connections work regardless of the egress setting.
- S4 platform.claude.com/docs/en/agents-and-tools/tool-use/web-fetch-tool — the API's web_fetch refuses URLs that came from MCP connector results. Whether claude.ai applies the same rule is unverified.
- S5 code.claude.com/docs/en/mcp — 25,000-token default output limit; images shown and saved to `tool-results/`; 16 MiB response cap; resources via `@` mentions.
- S6 code.claude.com/docs/en/sandboxing — the Bash sandbox is off by default.
- S7 github.com/anthropics/claude-code/issues/94746 and S8 /issues/93946 — a PDF blob was rejected in Desktop; Claude Code saves blobs to disk.
- S9 github.com/anthropics/claude-code/issues/53453 — resource_link is not followed.
- S10 github.com/anthropics/claude-ai-mcp/issues/238 — tool-result images sometimes missing.
- S11 help.openai.com/en/articles/8437071 — ChatGPT's Python "cannot make external web requests or API calls".
- S12 developers.openai.com/apps-sdk/reference — `openai/fileParams` goes from ChatGPT to the server only (`download_url`, `file_id`).
- S13 community.openai.com/t/…/1375446 — MCP image results are not guaranteed; support recommends text.
- S14 community.openai.com/t/…/1384027 — the model does not read general MCP resources.
- S15 docs.grok.com/build/agents-window/mcp (formerly cursor.com/docs/context/mcp) and S16 forum.cursor.com/t/168824 — Cursor passes images to the model and supports resources.
- S17 code.visualstudio.com/api/extension-guides/ai/mcp — "Return content in a tool result"; resources only for MCP Apps in Copilot sessions.
- Vendors:
  - developers.notion.com/guides/mcp/tools-files-reference — a separate tool for signed file URLs.
  - github.com/github/github-mcp-server/pull/1956 — moving from embedded resources to text and image content.
  - blog.box.com/upload-and-download-binary-mcp-how-box-solved-last-mile-agentic-file-editing — a single-use URL; base64 failed at 20 MB.
