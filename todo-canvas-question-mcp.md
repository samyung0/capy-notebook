# MCP agents draw a question's canvas (plan, 2026-12-08)

**Status (2026-12-08): built** on `claude/epic-robinson-d80644` with Epo's
picks ("Yes, recommended picks": Q1 A, Q2 A, Q3 A, the reads), not pushed;
landing goes through the coordinator. How it works now is in
`openwiki/mcp.md` (Question canvases). Changed from the plan below: Go draws
before the retrieval service writes, so the pipeline (§3 step 4) is
unchanged; a new quiz takes no drawing; at most 6 drawn canvases a call.
**2026-12-10:** Epo rejected the board-render service (headless Chromium on
a server); it is removed, and collab draws the picture itself with its Rust
renderer in the same request (`todo-canvas-picture-renderer.md` §2, §8). Left:
the blind agent run on UAT's test quizzes (§3 step 6) after a deploy.

Asked by Epo through the "MCP tools UAT testing" session: agents send a canvas
part's question drawing, not only an empty `{"type": "canvas"}`, in quizzes
(a graded quiz's own quiz included) and in question banks.

Builds on canvas over MCP (landing tip b5438c734 on `claude/canvas-geometry-95f2d4`, which
`claude/epic-robinson-d80644` now matches; not on main yet): the Rust board writer, the board catalog and the canvas guides.

## 1. What is there today

- A drawn canvas block is `{type: "canvas", board, image}`, both quiz editor
  assets: `board` a gzipped Yjs v1 update of a BlockSuite doc (the same doc
  shape and element records as a canvas room), `image` the picture
  (`questions.go:630-643`, `boardAsset.ts`).
- Only the browser makes either: Done in the full-screen board saves the
  board and renders the picture with BlockSuite's own renderer
  (`drawingBoard.ts` `toImage()`, `lightImage('marking')`), 1568 × 980 px
  of the answer area, WebP/JPEG/PNG at most 300 KiB (`DrawnSample.tsx`).
- **The answer area** is 1920 × 1200 board units (`AREA_W`, `AREA_H`),
  stored as its top-left corner in the page block's `prop:area` (none
  stored: at (0, 0)). It is what the picture shows and what the grader
  sees. Elements outside it stay on the board but in no picture.
- Students see a board preview SVG of the question (`CanvasFrame.tsx`) and
  answer on a copy that locks every question element (`questionLock.ts`);
  their marking picture fades the question to 25% (`QUESTION_FADE`).
- Question boards refuse mind maps, picture/link/material cards
  (`boardcatalog.go`), and a canvas block's board takes no images; board
  assets are capped at 400 KiB gzipped (`DrawingBoardBytes`).
- MCP: `save_questions` without `bank_id` goes to the pipeline
  (`mcp.py` `_save_questions`, assets must be the quiz's own); with
  `bank_id` to Go (`mcpserver/bank.go`, `adoptBankAssetsTx`).
  `copy_bank_questions` already copies board and image rows onto the same
  stored objects. Person-owned banks take canvases (`questions.Policy{}`);
  only the old shared exam bank refuses them.
- `create_upload_link` makes only image and audio assets, so an agent can
  make no board. Nothing on the server renders a board
  (`openwiki/mcp.md`, Attempt images).
- The Rust writer already works on an in-memory doc (`write::apply`), but
  its rules are fixed to the workspace board (`rules.rs` `BOARD`).

## 2. Proposal

**Q1. How an agent sends the drawing.**
- **A (recommended):** the canvas block in `save_questions` takes `draw`, the
  op list `edit_canvas` takes (add, edit, replace, remove):
  `{"type": "canvas", "draw": [...]}` for a new drawing, or with the block's
  `board` and `image` kept to change one (a teacher's own strokes stay).
  The server applies the ops to the block's board (or a new one), checks
  it, renders the picture, stores both as the quiz's or bank's own assets
  charged to the caller, and the question lands as `{type, board, image}`.
  One call, the same ops and guide as canvases, both quiz and bank paths.
- B: `edit_canvas` and `view_canvas` address a question's canvas
  (`file_id` plus question and part). Incremental too, but a second write
  path into quiz documents.
- C: the agent draws on a workspace canvas, then
  `{"type": "canvas", "from_canvas": <id>}` copies it (the "teacher canvas
  starts from an existing canvas" follow-up of 2026-12-05). The agent can
  use `view_canvas` while drawing, but kinds a question refuses fail only
  at the copy.

**Q2. The answer area, shown and enforced.**
- **A (recommended):** the area stays where it is stored, at (0, 0) to
  (1920, 1200) on a new board, y down. Every element an agent writes must
  lie inside it (its box as turned, a shape's marks' reach, a connector's
  ends), or the write is refused naming the element, its box and the area.
  Every read of a drawn canvas reports the area. The guide says the area is
  what students answer in and the grader sees, so leave room for answers.
- B: the server moves the area to frame what was drawn (refused past
  1920 × 1200). Nothing to aim at, but the agent can't choose where the
  answer room is.
- C: report the area only and let anything through. A drawing may fall
  outside what the grader sees.

**Q3. Who makes the picture.**
- **A (recommended):** a headless Chromium runs the app's own picture code
  (`toImage()` on a bare board page, the same build), so the picture is
  what Done makes for every element kind, formulas and notes included, and
  there is no second renderer to keep in step. It's a new small render
  service (likely on the ingest host, one browser, one render at a time),
  called synchronously by the write with a timeout. A failed render refuses
  the write ("nothing was saved"), so the board never lands without its
  picture. About 1–3 s per drawing.
- B: the board preview (`boardPreview.ts`, which students already see as
  the question) bundled into collab's V8 (collab embeds V8 for Markdown),
  with a text-measuring shim and an SVG rasteriser (resvg). It's lighter to
  run, but the picture would differ from Done's: straight connectors,
  formulas as raw LaTeX unless a math-to-SVG path is added, fonts bundled
  twice.
- C: a Rust or Go port of the drawing. A second renderer to maintain.

**Q4. What agents read back.**
- **Recommended:** `fetch` on a quiz or bank shows each drawn canvas as its
  board's element records (as a canvas reads) with its `area`, so an agent
  can edit it with `draw`. The picture opens with `view_pages`
  `asset_ids`, which already takes quiz and bank images.

## 3. Build (after the picks; A, A, A, recommended reads)

1. Collab (Rust): a question board mode for the writer, with the question
   catalog's kinds, no images, `prop:area`, no lock flags, and the area
   check. A pure endpoint takes board bytes (or none) plus ops and returns
   the new bytes, the area and the records, with no room involved.
2. Render service: a bare page in the app build that loads a board and
   returns `toImage()`'s bytes; a headless Chromium wrapper; deploy and
   runbook lines; parity tests against the browser's own picture.
3. Go: create `board` and `image` asset rows server-side (an
   `EnsureAgentAssets` variant: blob put, ready rows, charged to the
   actor); the bank `save_questions` path; `fetch` shows drawn canvases
   with records and area.
4. Pipeline: `_save_questions` resolves `draw` through collab and the
   render service before its writes, and keeps its own-assets check.
5. Texts: the `save_questions` description and a guide page on question
   canvases (area, room for answers, kinds a question refuses). The bank
   session ("Plan MCP tools for question banks") owns `save_questions`'
   wording, so I'll agree the text with it. These are MCP prompt texts, so
   I'll tell you before they change.
6. Tests (Rust writer and area, Go assets and bank path, pipeline, render
   parity), then a blind agent run on UAT's test quizzes
   (`mat_48ddfa2e351614f8`, graded `as_b09cb1927a` with its shared stem
   canvas, `mat_7c13b80ed8e1821e`).

Not changed: the shared exam bank keeps refusing canvases; students' copies
and grading are unchanged; the in-app chat agent gets nothing new.
