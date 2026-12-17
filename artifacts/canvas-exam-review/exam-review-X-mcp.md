# Review X: MCP and server, codex/canvas-exam (ff831909e vs f41980b6b)

Scope: server/ (mcpserver canvas.go, canvas_checks.go, canvas_preview.go, fetch.go, instructions.go, server.go, tools.go, guides, viewer; httpapi/canvas_board.go; store/canvas_board.go; boardcatalog; agenttools; questions), collaboration-rs server (board_agent mod/rules/solid/tests, pictures.rs, http.rs check route, protocol.rs, tests/picture_child.rs), pipeline agent_tools.json, openwiki/mcp.md, human/mcp.md, bench/collaboration report and script, protocol bump.

What I ran (no DB, nothing written to the worktree):
- `go vet` on mcpserver, boardcatalog, agenttools, questions: clean.
- `go test -count=1` on the same four packages: all pass (mcpserver 19.5 s).
- `vitest run src/mcp-viewer/canvas.build.test.ts`: pass, so the committed viewer matches its sources.
- A scratch test added through `go test -overlay` (the file stays in the scratchpad) comparing `boardcatalog.TypeScript()` and `Rust()` with the committed `src/api/board.generated.ts` and `collaboration-rs/crates/board-catalog/src/lib.rs`: both in sync.
- A second overlay test calling `drawingChecks` on hand-built records, used for findings 1–3 below. Output is quoted with each finding.
- Not run: Rust tests (cargo build of the server crate is too heavy for the shared Mac) and the DB-backed httpapi test `TestNewCanvasChecksBeforeCreation`.

## Findings, ranked

### 1. Medium: check_drawing skips a whole plane when it holds an ellipse (or any element whose `center` is not a string)
`server/internal/mcpserver/canvas_checks.go:23` declares `Elements[].Center string`. A graph `ellipse` stores `center` as `[x, y]` (canvas-math guide: "ellipse: center `[x, y]` and radii"; questions.go:1308). `json.Unmarshal` returns an UnmarshalTypeError, and line 42 (`if json.Unmarshal(raw, &r) != nil || r.Hidden { continue }`) then drops the entire record. Nothing tells the agent. So a plane with a circle, a near-tangent segment and one decorative ellipse gets no tangency observation.
Confirmed: the test's own tangent plane (which reports 2.2906°) returns `[]` once `{"id":"e","type":"ellipse","center":[3,3],"radii":[1,0.5]}` is added.
This is the same pattern as P6, where one bad item makes the whole result disappear instead of just being skipped. Fix: decode `center` as `json.RawMessage` (or skip elements one at a time), and report a record that could not be read instead of dropping it.

### 2. Medium-low: the tangency check has no threshold, so it flags secants and misses rounded tangent points
canvas_checks.go:105–123. Every segment from a free point on a circle to a free exterior point gets reported with "… is X° from tangency. Use a touch rule if intended." The check has no upper bound.
- False positives on normal exam figures. Intersecting secants (P outside, A and B on the circle, segments PA and PB) produce `g segment PA at A on c is 18.4349° from tangency. Use a touch rule if intended.` and the same for PB. A radius extended to an external point reports 90°. A teacher's secant figure therefore reads as two "fix to tangent" hints, and an agent could follow the nudge and turn the secants into touch rules.
- False negatives on the case the check exists for. The on-circle test is `|OP| − r ≤ 1e-6·r` (line 117). An agent that types a computed tangent point to 3–4 decimals, e.g. T = (0.5, 0.866) on the unit circle from P(2, 0), falls outside the tolerance and gets `[]`. The unit test only passes because A = (1, 0) is exactly on the circle.
- Hidden elements (`"hidden": true`) are not read, so undrawn helper segments are checked too.
Suggest: only report deviations below a small angle (for example under 10°), and use a looser on-circle tolerance for rounded coordinates.

### 3. Low-medium: the 12-observation cap is silent, and solid dimensions can use it all up
canvas_checks.go:34 keeps the first 12 observations with no "more omitted" marker. Lines 60–70 add one observation per numeric-sized solid part, on every solid, every time. These are listings, not findings.
Confirmed: 13 one-part cuboids followed by two connectors with coincident free ends returns 12 dimension lines and no junction observation.
Both openwiki/mcp.md ("up to twelve short observations") and the guide promise junction and overlap checks, and the agent cannot tell that some were dropped. Suggest: put the dimension listings after the real observations, or count them separately, and add a truncation flag in metadata.

### 4. Low (P5/P6): an hourly allowance is still published to agents
human/mcp.md:111 (Epo approved 2026-12-15) says "Keep rate allowances private", and openwiki/mcp.md ~L318 says "Hourly allowances and remaining counts stay private". instructions.go was cleaned up, but the `view_pages` description still says "Heavy: 60 heavy calls an hour, uploads included." (`server/internal/agenttools/mcp.go:296`, generated into `pipeline/pipeline/generated/agent_tools.json:594`). Every MCP client lists this tool description. The rate refusal itself only carries `retry_after_seconds` (tools.go:440, server.go:535 Retry-After), and guides and errors hold no numbers. So the leak is this one string.

### 5. Low: the gateway preview slots wait without a deadline and without per-user fairness
canvas_preview.go:76–81 uses one channel of 2 slots per gateway (server.go:171), shared by all users. A waiting request blocks until a slot frees or its context is cancelled. Cancellation is handled correctly: the select returns without acquiring, and a held slot is released by `defer`. Two costs remain:
- The heavy charge is taken at admission, so queue time and a later cancellation still cost the user a heavy call.
- One user's burst (heavy burst 10) can queue ahead of every other user's preview. Cache hits wait for a slot too, because the live crop runs inside the slot.
Collab's own draw slots time out (`pictures.rs` `self.wait`), so the queue does drain. This matches "bounded preview concurrency" as approved. A short wait deadline that returns a busy refusal would keep it bounded on the agent's side as well.

### 6. Low (P8): the angle-scale set is copied by hand into five places
The values 0.5, 1, 1.5, 2, 3 for `arcScale`/`labelDistance` are written out separately in `server/internal/questions/questions.go:1207–1211`, `collaboration-rs/crates/server/src/board_agent/solid.rs:277–283`, `crates/notes/src/questions.rs:609`, `crates/picture/src/kinds/solid/form.rs:~690` and TS (`ANGLE_SCALES`, validation.ts). The generated catalog does not hold them. Today all five agree.

### 7. Low (P10): test gaps on new behaviour
- rules.rs: the new refusal texts (enum "must be one of …", the stem key message) have no test.
- board_agent/solid.rs: the `arcScale`/`labelDistance` gating by mark type has no Rust test. TS form.ts is covered in figure.test.ts.
- The agent writer accepting connector `strokeStyle:"dot"` has no Rust test (only the TS corpus).
- Preflight tests cover only "collab says invalid" (Go fake) and "two equal ids" (Rust). Refusal by workspace membership, by card visibility and by an asset op at preflight are untested.
- check_drawing tests cover only tangent and solid output. Connector junctions, text overlap and the `check_drawing` + `preview`/`block_id` refusal are untested.

### 8. Info: preflight vs real write
Traced and fine for the stated targets:
- The MCP `createCanvas` (canvas.go:334–348) calls `POST /api/canvases/check` before `POST /api/canvases`.
- `checkNewCanvas` (httpapi/canvas_board.go:113–145) runs `requireWorkspaceMember` (the same gate as `createCanvas`, huma_canvas.go:136), refuses non-add ops and any `asset` at any depth, then runs `checkCanvasOps` with the requested `CanvasWorkspaceID`. Card fill and visibility therefore use exactly the edit's `cardMaterial` rules.
- Collab's `check_new` (board_agent/mod.rs:193) applies the same `write::apply` with `Board::Workspace` to `BOARD_FIRST_STATE`. That is the state a never-opened canvas edit starts from, with the same `MAX_UPDATE_BYTES` check.

Not repeated at preflight, so a failure after creation is still possible: room admission's depth/order/inline checks and work cap, `access::assert_access`, memory busy/room reset, and `StorageFullErr`. Creation's own `gateStorageTx` makes the storage case an edge case. All of these return the "The canvas … was made" refusal with id and URL (canvas.go:358–365), as designed. I found no path that leaves an orphan silently. Account state is covered by `requireAccountEdit` on create.

### 9. Info: preview cache, checked and correct
- Order: `t.canvas` (GET /api/canvases/{id}: trash and role) → slot → `ReadCanvasPreview` (collab re-checks actor read access and crops live) → image ownership → `pageRoom` omission refusal → only then cache lookup. A revoked, private or trashed canvas fails before any cache access.
- Key = canvas id + crop version + {x, y, small} + sha256(crop board JSON). The crop board is deterministic `board_json`, so hits are real.
- Crops with any picture reference are never cached, so assets are always re-read. Refusals are never cached.
- Bounded at 32 entries and 4 MiB (test covers). Access is mutex-guarded, and the returned slice is only read.
- `small` sits inside `preview`, and heavy classification is "any `preview` key" (`heavyWith`), so compact previews are charged heavy.
- Rust refuses `small` unless it is a read-only picture of an existing board (mod.rs:807), so it can never reach a saved board.
- Minor: a collab renderer upgrade without a gateway restart could serve up to 32 old renders of unchanged boards.

## Pattern verdicts (scope X)
- P1 NOT REPEATED. Both protocol.rs and protocol.ts go 56 → 57 (MIN_MATERIAL 57, outdated(56) test, plate-editor.md history updated). Go boardcatalog has the eight plane booleans with defaults and `connectorStrokeStyle` including `dot`. questions.go accepts and range-checks `arcScale`/`labelDistance`. board_agent/solid.rs accepts them only on the four angle marks. The generated TS and Rust catalogs are in sync (overlay test). Statistics `data` keys and `discarded` are validated in the picture crate, which is outside this scope and I did not audit.
- P5 REPEATED, minor: finding 4. The human/mcp.md 2026-12-15 lines otherwise match the code (preflight, actionable messages, read-only checks, 2-slot bound, reuse, small previews, rate limits unchanged).
- P6 REPEATED: finding 1 (whole-record drop) and finding 4 (docs vs tool text). Preview access checks and the size documentation (784 × 490, 32/4 MiB, 2 slots) match the code.
- P7 NOT REPEATED: the viewer build test passes, the agenttools contract test passes, and the board catalog is in sync.
- P8 REPEATED, minor: finding 6.
- P10 REPEATED, minor: finding 7.
- Bench report and script (bench/collaboration/reports/2026-12-15-canvas-previews.md, scripts/picture-assets/preview.mjs): consistent with the code and the layout rules, and the claims are scoped (no gateway, queueing or cache-hit numbers).
