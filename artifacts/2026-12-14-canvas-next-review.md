# Review of `codex/canvas-next` · 2026-12-14

Tree reviewed: `codex/canvas-next` at `5e3d54b05`, which is `08490387f` plus a merge of `claude/coding-program-style` (`1e50eb26f`). The merge is local, not pushed. Canvas work under review: `git diff 1e50eb26f 5e3d54b05` (266 files, +30,196/−2,065).

Six read-only reviewers (Opus 5.5, high effort) each took a disjoint part; the main session did the merge, the checks and a hands-on pass against HKDSE papers from dse247.com. Detailed reports and screenshots are in [canvas-next-review/](canvas-next-review/). Nothing was fixed: every item below needs a decision or a fix by the branch's owner.

## The merge

- One conflict: `server/internal/mcpserver/viewer/canvas.html` (generated). Rebuilt with `gen:mcp-viewer` from the combined sources.
- `pnpm gen:api:full`: no drift.
- `questions.rs`, `validation.ts`, `questions.go`, `coding.go`, both message catalogs, `agent_tools.json` and `openwiki/mcp.md` keep both sides' changes (checked by three reviewers).
- Pre-commit hook passed on the merge commit.

## Findings, most serious first

### Needs a decision before landing

1. **Angle → Two planes draws the supplementary angle on a real exam question.** `src/features/solid/figure.ts:428-433` (`planeBend`), mirrored in `collaboration-rs/crates/picture/src/kinds/solid/figure.rs:360+`.
   - HKDSE 2023 Paper 2 Q40: right pyramid VABCD, AB∶AV = 5∶4, θ between △ABV and △BCV; the answer is cos θ = −25/39 (about 129.9°).
   - Dihedral angle on faces ABV and BCV reads 129.9° ([screenshot](canvas-next-review/dihedral-129.9.jpg)). Two planes with line V–B and points A, C reads 50.1° and draws one arm outside the solid, away from C ([screenshot](canvas-next-review/two-planes-50.1.jpg)).
   - The code reverses the second arm whenever the angle is obtuse ("Planes are unoriented"). `planeMarks.test.ts:132` asserts it and the MCP guide documents "the smaller angle up to 90°", but no decision in `human/` records it.
   - Reports: [E](canvas-next-review/review-E-solid-editor.md) (defect 1), [G](canvas-next-review/review-G-dse-hands-on.md).
2. **The collaboration protocol is not raised for this branch.** `collaboration-rs/crates/server/src/protocol.rs:172-175`, `src/features/collaboration/protocol.ts:214`. Both stay at 54, the number `claude/coding-program-style` set. This branch adds stored shapes (pie `arcs`, plane `ppuY` and `hide*`, solid `surface`/`net` and new mark types, new graph keys and point rules), which openwiki's "When to bump" lists as must-bump. Traced case: a tab on the coding build changes a pie slice's fill and silently drops a co-editor's new `arcs` mark. Affects co-editors on UAT between the two deploys. Report: [C](canvas-next-review/review-C-validation.md) (C1).
3. **Histograms always plot frequency density, also with equal class widths.** `src/features/blocksuite/statisticsPaint.ts:300,336`; the Rust painter mirrors it. Edges 0–40 in tens with frequencies 8, 13, 12, 7 draw as 0.8, 1.3, 1.2, 0.7 under the teacher's "Frequency" label ([screenshot](canvas-next-review/histogram-equal-widths.jpg)). A teacher cannot get a frequency axis today. The recorded decision covers only unequal widths. Report: [F](canvas-next-review/review-F-graph-stats.md) (F1).
4. **Frequency polygons are not joined to the axis.** `statisticsPaint.ts:172`. The polygon runs through the class mid-points only; the Hong Kong textbook convention closes it at the mid-points of the empty classes on each side. With unequal widths it plots raw counts. Report: F (F2).
5. **Three approved wording decisions were removed from `human/question-bank.md`.** The 2026-12-11 lines approving "10 pictures and films" are gone and the texts now say "at most 10 pictures" (`server/internal/boardcatalog/drawn.go:45`, `collaboration-rs/crates/notes/src/server_drawn.rs:69-71`). The 2026-12-13 film decision explains why, but no line records the new wording being approved. Reports: C (C2), [A](canvas-next-review/review-A-copy.md) (Q3).

### Defects, medium

6. **A workspace-canvas picture between 1 and 2 MiB fails the whole MCP preview.** `server/internal/mcpserver/canvas_preview.go:41` → `server/internal/boardpictures/boardpictures.go:124`. Workspace canvases accept 2 MiB images; the preview applies the 1 MiB question-board limit and refuses instead of listing the picture in `missing_images`. Report: [B](canvas-next-review/review-B-mcp.md) (M1).
7. **Free text on a solid lands somewhere else on the card.** `src/features/blocksuite/boardSolidEditor.ts:837-863`, `solidLabels.ts:35-44`. It is stored relative to the whole editor area, not the solid, so it moves on the board card, the student's copy and the marking picture, and drifts with editor zoom. Reproduced: [in the editor](canvas-next-review/free-text-in-editor.jpg), [on the card](canvas-next-review/free-text-on-card.jpg). Report: E (defect 4).
8. **A cut re-letters the surviving corners.** `src/features/solid/construction.ts:396,432-436`, `boardSolidEditor.ts:2569-2571`. On the 2012 Paper 1 Q18 pyramid, keeping one side renamed B, C, V to A, B, C. Report: E (defect 2).
9. **Edit vertices and faces keeps the part id when vertices are removed or reordered,** so existing marks attach to different vertices without warning. `boardSolidEditor.ts:2463-2468`. Report: E (defect 3).
10. **AGENTS.md rules in the new UI.**
    - The solid editor's native `<select>`s grew from 3 to 23, with about 20 raw number inputs and no react-hook-form or zod; `StatisticsEditor.tsx` on the same branch uses the shared `Select`.
    - About 30 new hint strings in the solid editor and about 12 in the statistics and graph panes, plus a grey "Complete the fields to preview" box.
    - New container queries let small-screen styles override larger ones (`drawingBoard.css:3015, 3068, 3237, 3379, 3586`).
    - Reports: E (defects 5, 6), F (F6, F7).

### Defects, low

- Custom L-shaped prisms get inward normals on the two notch faces, so angle arms there dash wrongly (`src/features/solid/mesh.ts:384-428`). E (7).
- Moving a vertex without Free deform skips the self-intersection check (`moveSurface.ts:65-66`). E (8).
- A size typed as 3.742 is saved in full and shown as 3.74 in one panel, 3.742 in another. E (9).
- Divide edge writes `'cm'` and `' · '` without paraglide (`solidDivision.ts:188, 202, 204`). E (10).
- Nets of pentagonal and hexagonal prisms are refused by the 16-vertex limit (`net.ts:28-33`). E (11).
- Schematic box-plot labels are treated as crowded at twice their real width, in both painters (`statisticsPaint.ts:84`, `statistics.rs:421`). F (F3).
- Adding a diagram to a full board shows "This diagram changed or was removed" and locks Save (`boardStatistics.ts:166`). F (F4).
- A bad Divide ratio disables the button with no message (`GraphConstruction.tsx:46-48,146`). F (F5).
- MCP preview: `omitted` lists unsupported records from the whole canvas, not the area; undrawable characters fail the whole preview; the too-many-pictures refusal speaks of "a question's canvas"; the heavy-class list in `openwiki/mcp.md:1709-1711` omits `fetch` with `preview`. B (L1–L4).
- Closing the copy dialog does not abort a download already under way; the result is discarded (`CopyCanvasDialog.tsx:29-36`). A (L1).
- The geometry guide says degenerate `planeAngle` points are refused; the writer accepts them and nothing is drawn. Solid text "up to 16 characters" counts UTF-16 units. Some limits are hand-copied literals outside the catalog. C (C3–C5).

### Open questions and risks

- **Linux picture comparisons have never run.** References were made on Apple Silicon and each budget is today's count plus 16 pixels, so CI on Linux x86_64 may fail on first push, and a change of 16 pixels or fewer passes unnoticed. [D](canvas-next-review/review-D-rust-drawing.md) (Q1).
- **No cap on concurrent previews in the gateway.** Each holds about 25–40 MiB in Go before the collaboration server can refuse; the only bound is the heavy rate class (burst 10 per user). The bench report supports not raising the ten-picture limit but does not show ten is safe on the UAT host. B (Q1).
- **Students' clients receive each element's full data:** a regular-scale box plot's five values, grouped counts, a plane's hidden elements and each curve's LaTeX. Neither picture prints them. F, D (Q3).
- **Student answer rules are enforced in the browser only** (existing design, not new). C (Q1).
- **A solid is saved as one value,** so two peers editing it at once lose one edit. E.
- **Hatching cost:** every hatched element paints a full-picture mask in Rust; a board with many could pass the 5 s drawing deadline. D (Q2).
- Stem-and-leaf cannot carry the DSE header row ("Stem (tens)" exceeds the 6-character stem limit); "Upper edge" does not say limit or boundary; no straight-segment cumulative frequency polygon. F (Q1–Q3).
- The removed part of a cut solid cannot be drawn dotted, as 2012 Paper 1 Q18 Fig. 5(b) prints it (known gap, stated in the author's report).

## What holds

- **Copy into a question canvas:** access is checked in Go and again in the collaboration server; only the source canvas's own ready pictures are listed, loaded and saved; the paste is built on a throw-away copy and rechecked before it lands (nine existing pictures → exactly one more fits); one undo removes it; Done uploads independent assets; omissions are named before downloads; late results never paste into another drawing; samples add no pictures. No high or medium defect. A.
- **MCP preview:** revoked or lapsed connections, trashed, private and hidden canvases are refused; there is no render cache; another user's image is never read; the detached render leaves the room, saved state, history and assets untouched; drawing runs in a child process with a 5 s deadline and a memory cap; `assetcache` shares concurrent misses, survives one caller's cancellation, cannot store a stale file after a deletion, and refuses to start without `BOARD_ASSET_CACHE_BYTES`. B.
- **Validation:** browser, Go and Rust room agree on every new field; generated files are current; NaN, infinities and huge numbers are refused where it matters; float-noise vertices from a cut are accepted by every layer. C.
- **Rust against browser drawing:** no place found where the two draw a figure differently today, and no reachable panic. D.
- **Solid geometry:** 54.7° on the cube, 35.26° line-to-face, cylinder and cone sections, the 78.57 cross-section area, 5∶3 stored as t = 0.625. Undo is one step per action and leaves a peer's newer edit alone. Locked solids are never written. The vendored shape hook survived the merge. E.
- **Exam figures rebuilt by hand:** 2023 Paper 2 Q29 and 2012 Paper 1 Q7 (box-and-whisker, with no answer printed), 2012 Paper 1 Q18 Fig. 5(a) and the cut model of Fig. 5(b). G.

## Checks run on the merged tree

| Check | Result |
| --- | --- |
| Vitest, `src/features/{blocksuite,solid,graph,questions,quizzes,films,canvas}` | 145 files, 1,556 tests pass |
| `pnpm run check` (lint and full type check) | pass; 118 known vendor diagnostics |
| `pnpm review:validate-boundaries` | 6 pass |
| `pnpm gen:api:full` | no drift |
| Go: `assetcache` (`-race`), `mcpserver` preview/canvas/fetch, `agenttools`, `boardcatalog`, `questions` | pass |
| `cargo test -p server board_agent` | 86 pass |

Not run: `pnpm e2e:msw:editor --workers=1 drawing-answer.spec.ts drawing-board.spec.ts`, the Rust picture comparisons (`cargo test -p picture`), Go tests that need the test database, a live MCP session on UAT, and anything at 360 px.

## Fixes · 2026-12-15

Epo answered "fix all please". Every finding above under "Needs a decision", "Defects, medium" and "Defects, low" is fixed on `codex/canvas-next` in the commit after `5e3d54b05`. The open questions and risks are not changed.

| Finding | Fix |
| --- | --- |
| 1. Two planes | Each arm stays on its own point's side, so the mark is the angle between the two half-planes, 0° to 180°. 2023 Paper 2 Q40 now reads 129.9° ([screenshot](canvas-next-review/after-two-planes-129.9.jpg)). Both painters, the guide and the docs. |
| 2. Protocol | `CLIENT_PROTOCOL` and `MIN_MATERIAL` are 55. The deploy request must name "client protocol 54 -> 55, material 54 -> 55". |
| 3. Histograms | Frequency when every class width is equal, frequency density otherwise. Both painters. |
| 4. Frequency polygons | Closed on the axis at the mid-point of an empty class each side, with the axis extended over both. Both painters. |
| 5. Wording | The pictures-only texts are recorded as approved in `human/question-bank.md`, on the strength of "fix all please". |
| 6. Preview picture over 1 MiB | Left unread and listed in `missing_images`. |
| 7. Free text | The editor lays free text on the card's frame, so it sits by the solid where the card puts it ([editor](canvas-next-review/after-free-text-in-editor.jpg), [card](canvas-next-review/after-free-text-on-card.jpg)). Moved labels' pixel offsets are unchanged: they still do not scale with the editor's zoom. |
| 8. Cut letters | Kept corners keep the names they showed; new corners take letters the solid did not use ([screenshot](canvas-next-review/after-cut-keeps-letters.jpg)). New corners are stored rounded. |
| 9. Edit vertices and faces | A new part id when the vertex count or the face list changes, so marks hide until Undo. |
| 10. Project rules | The solid panels use the shared Select and Input (react-hook-form, zod) through `solidFields.tsx`; 29 how-to and prompt texts are gone from the solid editor and 14 hints and placeholders from the statistics and graph panes; the five container queries are narrow-first. |
| Low: L-prism arms | Line-face and face angle arms on a custom solid are split by the faces in front, as other arms are. |
| Low: vertex move | A plain move refuses faces that cross or lie on each other. |
| Low: 3.742 | The size field shows three decimals, as the other panels do. Figure labels keep two. |
| Low: Divide units | Through paraglide. |
| Low: nets | A custom solid takes 24 vertices (16 before), so pentagonal and hexagonal prisms unfold. |
| Low: schematic labels, full board, Divide ratio | Fixed as described in report F. An invalid fill range now shows an error. |
| Low: MCP preview | `omitted` covers only the area; a record with an undrawable character is left out and listed; the too-many-pictures refusal speaks of the preview; the docs list the heavy class. |
| Low: copy dialog | Closing aborts the download and the fit under way. |
| Low: guide and literals | The guide says a degenerate `planeAngle` is stored but not drawn, and counts UTF-16 units; label offset, fill range, net opening and mark parts come from the catalog. |

New picture fixture `exam-angles` and the regenerated `frequencies` hold the Rust renderer to the browser on the changed drawings.

