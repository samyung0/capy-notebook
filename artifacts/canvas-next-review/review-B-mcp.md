# Review B: MCP canvas preview read path and memory

Reviewer surface: `fetch` with `preview` (Go gateway → collab read → Go picture files → collab question draw), `assetcache`, tool schema, bench report. Worktree `/Users/sam/.codex/worktrees/canvas-next/capy-notebook`, HEAD `5e3d54b05`, diff `1e50eb26f..HEAD`.

Checks run: `go test -race -count=1 ./internal/assetcache` (pass), `go test ./internal/mcpserver -run 'Preview|Canvas|Fetch|Guide|Instructions'` (pass), `go test ./internal/agenttools` (pass; includes the generated `agent_tools.json` freshness check). No cargo (not mine). `git status --short` is clean.

## Confirmed defects

### M1. medium: a workspace-canvas picture between 1 and 2 MiB makes the whole preview fail
- `server/internal/mcpserver/canvas_preview.go:41` → `server/internal/boardpictures/boardpictures.go:131-132`.
- Workspace canvases upload images with the material's `imageMaxBytes`, which is `planlimits.EditorAssetBytes("image")`, 2 MiB on every plan (`src/features/blocksuite/boardAsset.ts:116`, `src/api/editorAssets.ts:95-102,174`, `server/internal/planlimits/catalog.go:53-58`). `fitImage` only compresses down to that cap. Question boards cap pictures at 1 MiB (`PictureBytesMax`), and `Pictures.Files` returns a `*Refusal` for any row over that size. `previewError` turns that into a refusal for the whole call.
- Repro: a person pastes a 1.5 MiB screenshot into a workspace canvas near (0,0). The agent calls `fetch {"id":cv,"preview":{"x":0,"y":0}}`. Expected: a preview with that picture drawn or listed in `missing_images`. Actual: `picture asset_… is 1572864 bytes; a canvas picture is at most 1 MiB: upload a smaller one`, with no image. The agent can't fix this without replacing someone else's picture.
- This conflicts with the stated rule that a board never fails on an asset it can't resolve (Epo 2026-12-10, boardpictures package doc) and with `openwiki/mcp.md:1089-1090`, which says unresolved pictures are reported in `missing_images`.
- Affected: any MCP agent previewing a canvas that people put photos or screenshots on.
- Status: confirmed by tracing the upload cap, the preview filter and the Files refusal. Not run end to end.

### L1. low: `omitted` lists unsupported records from the whole canvas, not only the preview area
- `collaboration-rs/crates/server/src/board_agent/preview.rs:25-52`. The unsupported check (`mindmap` nodes, cards, links, GIF stickers, doc-mode notes) inserts into `omitted` and `continue`s before the area test. Only supported records get the `outside` test.
- Repro: a canvas with a material card at (10000,10000). Preview at (0,0). Expected: `omitted: []`. Actual: `omitted: ["<card id>"]`. The result text tells the agent to "Check … omitted records", so it is misled into thinking the area is incomplete.
- Side effect: `canvas_preview.go:54-56` refuses with "too many omissions for a canvas preview" once the metadata passes 36,000 bytes (about 1,500 ids). A large mind map anywhere on the canvas can block previews of an empty corner. That case is rare.
- No leak: the ids are the canvas's own records, which an ordinary `fetch` already returns.
- Status: confirmed by reading the code. The Rust test `preview_filters_cards_before_loading_files…` only crops at (0,0) on a board where everything sits in the area.

### L2. low: the preview fails as a whole on content the question renderer refuses
- `preview.rs` filters only by kind. The renderer refuses a character outside `picture::drawable` (`collaboration-rs/crates/picture/src/text.rs:272`) and the `bounds` checks. The browser enforces those only on server-drawn boards (`src/features/blocksuite/serverDrawn.ts:148-155`, `characters` true only when `serverDrawn`). So a workspace-canvas note or text holding such a character inside the area makes the preview a `picture_refused` refusal.
- The message names the character. The agent can move the area but can't get a picture of that region.
- Status: confirmed by tracing the renderer path. How often this happens depends on the `DRAWABLE` table, which I did not enumerate.

### L3. low: the agent-facing text for "too many pictures" talks about a question's canvas, and the Go check for it is dead code
- Rust refuses first: `preview.rs:126-131` `server_drawn::pictures(placements)` returns "a question's canvas holds at most 10 pictures". An agent previewing a workspace canvas is told about a "question's canvas".
- The Go check at `canvas_preview.go:21-23` can never fire: every image id comes from a placement, so `len(Images) ≤ placements ≤ 10`. If it did fire, its text would start with no subject: `PictureOneMore()` returns "is one too many; …", which expects a picture id before it.
- Status: confirmed by reading the code.

### L4. low (docs): the heavy-class list in `openwiki/mcp.md` leaves out `fetch` with `preview`
- `openwiki/mcp.md:1709-1711` still lists the heavy class as `view_pages`, `create_upload_link`, `retry_processing` and `get_assignment` with `pages`.
- The table row (`:434`), `instructions.go:34` and `classes_test.go:142` all include `fetch`+`preview`.
- Status: confirmed.

## Questions (could not settle)

### Q1. low-medium: the gateway has no cap on concurrent previews
- Per preview, Go holds up to ten 1 MiB files from `Files`. Same-path cold reads share one slice. Then `postCollaborationUpTo` runs `json.Marshal` on `{board, picture, images}`, which turns the files into about 13.3 MiB of base64 (`server/internal/store/collaboration_documents.go:175`), plus marshal growth, the board (≤ 525 KiB) and the answer (≤ 12 MiB limit). That is roughly 25–40 MiB in the gateway per preview, all allocated before collab's memory admission can refuse busy.
- Collab bounds its own side: 2× body reserved before reading (`http.rs:465-490`), 2 draw slots with a 3 s wait, 100 MiB charged per child, `RLIMIT_DATA` on Linux.
- Go's only bound is the heavy class: 60 an hour, burst 10 per user. Ten users each bursting 10 previews of picture-heavy canvases is about 100 × 25–40 MiB in the gateway on the 3.8 GiB UAT host, while collab refuses all but 2 as busy.
- The MCP question-board edit path (`EditQuestionBoard`, write class, burst 30) already had the same profile, so this is not new in kind. Previews make it reachable from a read.
- To settle: measure the gateway's RSS with 10–20 concurrent previews of a canvas holding ten 1 MiB pictures, or decide whether a gateway semaphore for board draws is wanted (no fallback needed; refusing busy is fine).

### Q2. low: shapes and images joined by a connector are kept even when far outside the area
- `preview.rs:63`: `outside.retain(|id| !attached.contains(id))` keeps every connector endpoint wherever it sits.
- An image block outside the area that is a connector endpoint is kept. It then counts toward the 10-picture refusal and its file is read and sent to the child, even though the crop never shows it.
- Large connected diagrams also push the board text toward `DRAWING_BOARD_MAX`, giving "too much content in this preview area".
- The comment says this is needed "to locate its connector". To settle: confirm whether the renderer can draw a connector whose far end is missing. If not, this is intended and costs only work.

### Q3. low: trashed asset rows are not excluded
- `canvas_preview.go:34` checks `MaterialID`, `Status` and `Purpose`, but not `row.Trashed` (`trashed_at`, set by `pruneMaterialAssetsTx`).
- A board that still names a pruned image of the same canvas (for example, a peer's undo before the next save) draws it. This is the canvas's own image and the same reader sees it in the browser, so it is not a permission issue.
- To settle: decide whether "ready" was meant to include "untrashed", as `DrawMissing`'s doc says for question pictures.

### Q4. low: a non-canvas id with `preview` gets a generic answer
- `fetch.go:56-68` sends any id with `preview` to `fetchCanvas` before the `drawing_`/`asset_` branch. `GET /api/canvases/{id}` 404s, so an agent passing a note id, a question canvas board id or a drawing id gets "not found or not allowed" rather than "preview is for canvas materials only".
- The schema text does say "Use only with a canvas material id". Not traced to the exact refusal string.

## Answers to the developer's questions (what I verified)

1. **Access: pass.**
   - Path: `perCall` → `AdmitMCPConnection`. That is per HTTP request, so a revoked or lapsed `mcp_connections` row refuses at once (`server.go:355,374-389`). Then `heldBack` (live graded quiz and unreleased holds).
   - `fetchCanvas` → `t.canvas` = in-process `GET /api/canvases/{id}` as the user. That returns only the caller's own canvases or ones shared with a workspace they belong to; a trashed one is refused in Go (`canvas.go:73-82`, `huma_canvas.go:157`).
   - Then `/internal/boards/read` with the actor runs `access::assert_access(Read)` (`board_agent/mod.rs:363-374`). That uses `LIVE_ROLE_SQL`: `trashed_at IS NULL`, `canvas_shared`, hidden or graded quiz, locked accounts.
   - The internal calls use `postDocumentAuthority` with `X-Collaboration-Secret`, the same as the existing board read and edit; collab's `board()` checks `authorized()` (`http.rs:455`).
   - There is no render cache. `assetcache` holds raw objects keyed by object path, and every read is preceded by the access checks and the per-canvas row filter, so revocation applies on the next call.
   - Not re-audited: `live_role`'s canvas-privacy SQL itself, which predates this branch.
2. **Pictures: pass.**
   - Go passes only ids whose row has `MaterialID == canvas id`, `status ready`, `purpose image` (`canvas_preview.go:31-37`). The renderer gets only those files, and every other `sourceId` draws as the placeholder.
   - An agent writing `sourceId` of another user's asset gets it listed in `missing_images` and never loaded. No bucket read happens, because the cache key is the row's `object_path`, never the board's string.
   - `missing_images` = the board's own `sourceId`s in the area minus the files read. `omitted` = the canvas's own unsupported record ids (see L1 for scope).
   - Neither tells the caller whether a foreign asset exists: owned and foreign ids both just show as missing when not loadable.
3. **Detached render: pass.**
   - `RoomCmd::BoardState` only encodes a join (`room.rs:2264`). The stored-board read is a read-only RepeatableRead transaction (`mod.rs:293-327`).
   - `preview::prepare` mutates a `scratch` doc built from that copy.
   - The question draw builds its own doc from board JSON with "no room, receipt or access check" and writes nothing.
   - No save, dirty mark, checkpoint, undo or `base_projection` path is touched. `version` is taken before the crop's mutations.
4. **Memory and work: bounded in collab; see Q1 for the gateway.**
   - Collab crop: whole-state copy plus scratch doc, charged 25× state bytes through `agent_work` (busy past collab's share), on `spawn_blocking` (`mod.rs:376-400`). The read route is `tokio::spawn`ed, so it runs to completion if Go leaves; that work is bounded.
   - Collab draw: body reserved 2× before reading. Files are capped at 10 × 1 MiB (`question_images`). The child is charged 100 MiB, with 2 at once, a 3 s wait and a 5 s deadline. The decoder limits each side to 2400 px with `max_alloc` (`picture/src/kinds/image.rs:139-142`), so a 10,000² PNG never decodes; upload also refuses it (`imagecheck.CheckEditorImage`, `MaxSide` 2400). Pictures decode one at a time (`display.rs:83`). The 1568×980 pixmap is about 6 MiB in the child.
   - Nothing heavy runs on the async runtime. There is no time cap on the crop (same as the existing `state` read). The 2 s work cap belongs to room admission of updates and does not apply here.
5. **assetcache: pass.**
   - Concurrent misses collapse to one fill. A waiter's cancellation returns only that waiter. An owner's cancellation marks the fill `canceled` and the waiters retry, one becoming the new owner (tested).
   - A `Drop` during a fill deletes `fills[file]`, and `keep` installs only while `fills[file] == pending` under the lock, so no stale file is stored after invalidation. A later reader starts a fresh fill, and the old owner's cleanup does not delete it.
   - Accounting is bytes on disk (no in-memory cache). Eviction is LRU, with an mtime order across restarts. An entry larger than the cap is not kept.
   - `BOARD_ASSET_CACHE_BYTES` unset, unparsable or ≤ 0 refuses startup (`cmd/api/main.go:106-114`, `assetcache.Open`), so there is no silent default (AGENTS.md: pass).
   - The key is sha256(object path), and nothing user-specific is cached. Waiters share one `[]byte`, which the callers only read.
   - `-race` run passes.
6. **Tool contract: pass, with L3 and L4.**
   - `preview` {x, y} is an integer in ±`NumberMax`, required, with `additionalProperties:false`, and is `heavyWith: "preview"` (`agenttools/mcp.go:238,273-276`).
   - The output fields are `version`, `area`, `omitted`, `missing_images` and `image`.
   - An ordinary fetch is unchanged (`canvasPage`/`canvasRecord`; collab `page()`), and no draw starts.
   - Errors: non-integer → "preview needs integer x and y coordinates"; preview with cursor, block_id, format or part → refusal; out of range → collab 400 `invalid canvas preview` as a refusal; too large → "too much content in this preview area"; renderer refusal or busy → refusal text.
   - The description gives the 1920 × 1200 area (in `x`'s description) but not the 1568 × 980 output size. That is minor; the image carries its size.
   - Previews are in the heavy class like `view_pages` (60 an hour, burst 10). There is no metering, and none is needed (no model or GPU).
7. **Merge: pass.** `agent_tools.json` at HEAD has both `preview`/`heavyWith` and coding `program?: true`. `go test ./internal/agenttools` confirms the JSON is generated from the Go source. `openwiki/mcp.md` keeps both the `program` paragraph (`:746`) and the preview text (`:434`, `:1084-1092`).
8. **Bench: partly.** The report supports "don't raise to 16/20 yet": the 16-picture RGBA16 PNG draw crossed the 5 s deadline, and cost grows linearly. It does not show ten is safe on the 2 vCPU Linux host, for these reasons:
   - It ran on a busy M1.
   - The candidate build was mixed-optimisation.
   - It bypassed admission.
   - It reported child RSS of 252–290 MiB for ten RGBA16 PNGs, which it leaves unreconciled with the 100 MiB Linux data cap (`pictures.rs:46-55` cites a separate 2026-12-12 Linux run at 55 MiB).
   - It did not measure the preview path or the gateway's peak memory ("MB allocated is cumulative").
   - Layout: scripts are under `scripts/`, the report is under `reports/` with a dated name, and the README entry is added. No fixtures folder is needed because inputs are generated by `magick`. This passes the AGENTS.md `bench/` rules.

## `human/` decisions touched
- "Epo approved (2026-12-13) visual feedback … on-demand workspace canvas preview": pass (built as described, read-only, heavy).
- Epo 2026-12-12 renderer limits (2 processes, 3 s wait, 5 s deadline, 100 MiB): pass, reused unchanged.
- Epo 2026-12-10 "a board never fails on an asset it cannot resolve": partial fail for previews (M1).
- AGENTS.md "no defaults without sign-off" (`BOARD_ASSET_CACHE_BYTES`): pass.

## Test gaps
- No Go test for a non-`ready` asset, an over-1 MiB asset (M1) or a trashed asset in a preview. No test that a Rust access refusal surfaces as a refusal.
- No Rust test that a record outside the area is dropped and not listed in `omitted` (L1), or that a connector-attached image outside the area is or isn't loaded (Q2).
- No test that `fetch` with `preview` is actually charged heavy end to end; there is only `classOf`'s generic test plus the catalog's `heavyWith` value.
- No assetcache test of a `Drop` racing a second reader that starts a new fill while the old owner is still reading. The code handles it; I traced it.

## Not covered
- The `guides/*.md` content and `viewer/canvas.html` (out of scope).
- `live_role` canvas-privacy SQL (pre-existing).
- Rust behaviour was not run (no cargo).
- Live UAT preview not run.
