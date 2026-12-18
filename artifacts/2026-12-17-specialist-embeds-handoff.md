# Specialist embeds review and landing handoff

Review `codex/specialist-embeds` first. The independent `codex/flashcard-figures` session starts from the last feature commit `5f0f743bd`. Leave richer card faces and review scheduling to that branch. Bring any landing fixes into it after this work lands.

The integration commit `96c6c5750` includes `origin/main` at `51edc0fc0`. Both branches appended a decision to `human/deployment-runbook.md`. The merge kept both entries. The handoff commit only changes documentation. Review the cumulative diff because an intermediate server chemistry tool was removed before handoff.

```sh
git diff --stat 51edc0fc0...codex/specialist-embeds
git diff --check 51edc0fc0...codex/specialist-embeds
git log --oneline --first-parent 0ed7a31ab..codex/specialist-embeds
```

## What ships

- The formula menu converts chemical notation to editable LaTeX with mhchemparser. It does no balancing. A file-first import uses RDKit.js in a browser worker for 2D drawings and 3Dmol.js for 3D views. Paste SMILES is available in 2D. The limits are 128 KiB of input, 100 drawing atoms and 2,000 model atoms.
- One 1440 × 720 still goes through the normal browser image compressor. The list thumbnail remains separate. A 3D picture has a linked normalized model and camera. Open 3D is available on individual pictures in notes, interactive boards, quiz and bank figures, flashcard fronts and submitted drawings. Printing, exports, marking and flattened previews use the still. **Everyone with model access can inspect the coordinates and bonds.** Public bank companions are public.
- In-app chat retains its existing tools. External MCP authors render locally and upload a still per [the upload guide](../server/internal/mcpserver/guides/uploads.md). The native chemistry editor is shelved. The [feasibility study](2026-12-17-specialist-embeds.md) and [Linux measurements](../bench/editor/reports/2026-12-17-chemistry.md) include earlier options. The [current embed rules](../openwiki/embeds.md#chemical-equations-structures-and-models) govern this release.
- Two independent changes merit review. [Thumbnail scaling](../server/internal/assetthumb/assetthumb.go) averages eligible opaque PNG and WebP images at exact 2× or 3× reduction. [The Python sandbox](../pipeline/capy_sandbox.py) uses portable waiting without waitid and avoids signalling a reaped PID. Linux keeps its group cleanup path. No database migration or server chemistry dependency is required.

## Review priorities

1. **Picture ownership and billing.** Trace [the upload format](../src/lib/modelPicture.ts), [server split](../server/internal/imagecheck/model.go) and [reference resolution](../server/internal/httpapi/model_picture.go). The upload combines the raster, model and 12-byte footer. Copies and repeat saves can substitute a padded reference. Check size and source authorization, malformed input, concurrent changes, and failure cleanup after only one object is written. The picture owns both keys. It consumes one placement and its combined charge under existing limits. The note or board stores no model coordinates.
2. **Read and copy paths.** Review private resolution with `?model=1`, [share token checks](../workers/site/public.ts), [bank hashing](../server/internal/bank/assets.go), [drawing links](../server/internal/httpapi/drawings.go), assignment snapshots and asset ID remapping in the store. Test a teacher-provided picture and a student's own picture together. A second Done must preserve both without downloading the model into the browser. Check that clones survive source deletion and [final cleanup](../server/cmd/api/blob_workers.go) retains the claim on a failed companion delete.
3. **Interaction and ordinary images.** Check 360 px and desktop, keyboard and touch. Open 3D sits at the upper left of a board picture and below a flashcard picture, independent of flip. Test replacing an image, undo, stale imports after losing edit access and WebGL failure. Failure keeps the still and an inline message. Confirm ordinary photos, image-only uploads and 2D reactions continue to work.

## Checks and release gates

Before integration, 96 focused Vitest cases across 12 files, six Chromium editor cases, the Rust 16-picture question board test and app, board and site type checks passed. The board check still excludes the 118 pinned vendor diagnostics. After removing the chat prototype the focused Python run passed 273 tests with 40 skipped. The post-merge Go run covered six packages with the filters below. Full CI, Linux sandbox coverage and deployed browser checks remain pending.

```sh
pnpm test:go ./internal/httpapi ./internal/imagecheck ./internal/bank ./internal/store ./internal/assetthumb ./cmd/api -run 'ModelPicture|ABoardsPictures|EditorPaysForTheImage|EditorAsset|CanvasPictures|BlobDelet|Reap|KnownObject|BlobSweep|PublicAsset|RasterFigure|BoardRules|ThumbnailCaptureCutOff|TestMake|AverageOpaque|StoreQueuesAKey'
pnpm exec vitest run --maxWorkers=1 src/features/chemistry/source.test.ts src/features/materials/MediaAssetView.test.tsx src/features/notes/export/export.test.ts src/features/blocksuite/canvasCopy.test.ts src/features/blocksuite/boardBlobs.test.ts src/features/quizzes/drawing/drawingBoards.test.ts src/features/quizzes/drawing/DrawingBoardScreen.test.tsx src/features/quizzes/drawing/drawnUpload.test.ts workers/site/public.test.ts src/features/quizzes/drawing/CanvasFrame.test.tsx src/features/blocksuite/boardRules.test.ts src/features/materials/assetLoader.test.ts src/lib/modelPicture.test.ts
EDITOR_E2E_PORT=4530 pnpm e2e:msw:editor --workers=1 --timeout=120000 chemistry.spec.ts
pnpm run fonts:picture && cargo test --manifest-path collaboration-rs/Cargo.toml -p server board_agent::tests::a_question_canvas_holds_up_to_sixteen_pictures
pnpm test:pipeline -q pipeline/tests/test_skills.py pipeline/tests/test_agent.py pipeline/tests/test_chat_profiles.py pipeline/tests/test_decoder_sandbox.py pipeline/tests/test_questions.py
```

- Land the whole branch together after review and CI. Deploy the API and share Worker with the client so model uploads and reads agree. An older server does not understand the combined upload.
- On UAT, publish a disposable public bank figure. Check the still and its adjacent JSON from both app and share origins. **Public bank CORS is unverified.** A visible image alone does not prove the model can load. See [bank setup](../openwiki/deployment-runbook.md). Verify the private and shared routes again after access is revoked.
- Open the all-blocks MSW biology note at “3D molecule” for a local smoke test. With a fresh network log, expect the still alone before Open 3D, then the model and viewer. Repeat with WebGL unavailable. MSW does not exercise bucket access, quota or production CORS.
