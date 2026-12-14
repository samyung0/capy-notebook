# Canvas authoring and MCP previews · review handoff

Review `codex/canvas-next` against `635b085a5`. The last feature commit was `dafe446aa`. Merge `c3c1634e0` brought in `origin/main` on 2026-12-14. These commands pin the review to that snapshot.

```sh
git diff --stat 635b085a5...c3c1634e0
git log --no-merges --oneline 635b085a5..c3c1634e0
git show --remerge-diff c3c1634e0 -- human/ openwiki/ vendor/ collaboration-rs/crates/picture/
```

**Landing order matters.** `claude/coding-program-style` lands first. Its pending edits are outside this snapshot. After it lands, fetch and merge `origin/main` into `codex/canvas-next` and review `git diff origin/main...HEAD`. Check `questions.rs`, `src/features/questions/validation.ts`, both message catalogs, question-bank decisions and tool schemas for lost changes. Preserve coding validation and the drawing restrictions below. Run `pnpm gen:api:full` and `pnpm gen:mcp-viewer` from the combined sources and inspect the generated diff.

## Review in risk order

Report findings by severity with a file and line, a short reproducer, the expected and actual result, and who is affected. Separate confirmed defects from questions.

1. **Copy permissions and isolation.** Start at [CopyCanvasDialog](../src/features/quizzes/drawing/CopyCanvasDialog.tsx), [canvasCopy](../src/features/blocksuite/canvasCopy.ts), [serverDrawn](../src/features/blocksuite/serverDrawn.ts) and [canvas_board.go](../server/internal/store/canvas_board.go). Only teachers can import into question canvases and drawn samples. Verify source access and picture ownership at read time. Check omission warnings, the combined picture limit immediately before paste and cancellation during a slow read. A failed or oversized import must leave the destination untouched.
2. **MCP read path and memory.** Trace [gateway](../server/internal/mcpserver/canvas_preview.go) through [room preview](../collaboration-rs/crates/server/src/board_agent/preview.rs). Both check access. Only ready pictures belonging to that canvas may load. Check that a detached render leaves records, history and assets unchanged. Review duplicate cold reads, independent waiter cancellation, invalidation during a fill and `BOARD_ASSET_CACHE_BYTES` in [assetcache](../server/internal/assetcache). The [picture measurements](../bench/collaboration/reports/2026-12-13-picture-assets.md) informed keeping the ten-picture limit.
3. **Rendering and validation.** Compare the [shared catalog](../server/internal/boardcatalog), [browser rules](../src/features/blocksuite/boardRules.ts), [room validation](../collaboration-rs/crates/server/src/board_agent/solid.rs) and [Rust drawing](../collaboration-rs/crates/picture/src/kinds/solid/). Browser and Rust drawing remain separate. Inspect refreshed `exam`, `exam-constructions`, `solids` and `statistics` references and tolerances. Check the vendored shape hook survived alongside main’s note changes.

## UAT walkthrough after integration

Use a fresh shared workspace, a teacher, a student and an MCP session. Keep downloaded exam papers out of Git.

- Put two pictures, a quiz, flashcards, a film and a hidden document-only note with a picture on a source canvas. Open **More → Use existing canvas** on a question with nine pictures. Confirm omissions appear before downloads and only the first eligible picture fits. Close or switch drawings mid-copy, then retry. Verify one undo removes the entire paste, the source stays intact and Done creates independent assets. Samples add no pictures and keep the question locked. Students have no picker.
- In notes and workspace canvases, test a drawn film without WebGPU. Expect an authorized saved still when available, otherwise a notice. Video playback works without WebGPU. Both film kinds stay off questions and answers.
- Use `get_guide` for `canvas-geometry` and `canvas-math`, then `edit_canvas`. With a diagram near the origin, call `fetch` with `{"id":"<canvas-id>","preview":{"x":0,"y":0}}`. Compare the 1568 × 980 WebP of the 1920 × 1200 area with Done. Check `version`, `area`, `omitted` and `missing_images`. Repeat after revoking access. Ordinary fetch should return records without drawing.
- On a cube choose **Angle → Two planes**, then F, H, A, E. Expect 54.7°. Rename to β, drag and resize the label, rotate, save and reopen. Divide AB 5∶3 and check the point stays at 62.5% after deformation. Try an inverted pyramid attachment, a cut, explicit dashed lines and undo after a peer edit. Repeat at 360 px. Crowded labels can still need manual placement. Compare stroke widths at 100% board zoom.
- Check independent Cartesian scales and axis controls, equal polar units, linked marks after resizing, dense bar labels, unequal histogram bins and cumulative frequency. Student answers hide the data pane.

## Verification boundary

On `c3c1634e0`, 637 Vitest tests in 58 files passed, along with focused Go tests for MCP, asset caching, the board catalog and pictures. Type checks passed with 118 known vendor diagnostics excluded. API regeneration matched and the MCP viewer rebuilt. All 25 picture comparisons passed on Apple Silicon.

Before the main merge, 14 focused Playwright cases and 41 Rust unit tests passed. Rerun `pnpm e2e:msw:editor --workers=1 drawing-answer.spec.ts drawing-board.spec.ts` after integration. Full CI, Linux x86_64 comparisons and live MCP UAT remain pending.
