# Review A: copying a canvas into a question canvas or drawn sample, and the film fallback

Worktree `/Users/sam/.codex/worktrees/canvas-next/capy-notebook`, HEAD `5e3d54b05`, diff `1e50eb26f..HEAD` over the paths assigned to surface A. Read-only: no tracked file was changed. `git status --short` was empty at the start and is empty now.

Checks run (one at a time):
- `vitest run --dir src src/features/blocksuite/canvasCopy.test.ts`: 9 passed
- `vitest run --dir src src/features/quizzes/drawing/CopyCanvasDialog.test.tsx`: 2 passed
- `vitest run --dir src src/features/films/FilmView.test.tsx`: 1 passed
- Not run: the Go tests `TestCanvasCopyReadsLiveStateAndOnlyItsOwnPictures`, `TestCanvasCopyPagesAcrossReadableWorkspaces` and the `thumbnails_test.go` addition. They need the test-database harness. I traced them by hand.

## Summary

No high or medium defects found on this surface. The access model is sound. Both new routes are reads gated by the same canvas role as the room (`GetCanvas` → `materialAccess` → `canvasRole` in Go, then `access::assert_access(Read)` in collab). The list filter `lostCanvasSQL` applies the same rule in SQL. Picture ownership is enforced twice before the paste (the server's `ownImageAssetIds` and the client's `materialId` check) and once more at save (`checkCanvasPicturesTx`: the picture must be the question's own). The paste is built on a throw-away doc and rechecked against question rules, the size cap and the picture cap right before it is applied, as one undo step. Done uploads the pictures as new assets of the quiz or bank, so they share no storage with the source canvas. The findings below are low-severity or questions.

## Answers to the developer's questions

1. **Who can import.** The "teacher only" rule is set in the UI only. No server rule is needed: no import endpoint exists, and the paste is a local edit to a board the editor can already change, saved through the normal Done path. In `DrawingBoardScreen.tsx:305-308`, the menu entry is set only when `!readOnly && isServerDrawn({canvas, sample})`. `CanvasField` and `DrawnSampleField` render only inside `QuestionCard`'s edit branch (`QuestionCard.tsx:703`, `:1820`). Students answer through `CanvasAnswer` with `canvas`/`sample` false, so they have no picker. A student or viewer can call `GET /api/canvases?includeShared=true` and `GET /api/canvases/{id}/snapshot` directly, but only gets canvases they could already open in a room:
   - Snapshot: `GetCanvas` returns 404 when the role is empty or the canvas is trashed (`canvas.go:168-187`). Collab then checks read access as the same actor (`board_agent/mod.rs:362-373`).
   - List: `NOT lostCanvasSQL` (`listing.go:56-62`) means own, or shared with a live creator, and the caller a member of a live workspace. This matches `canvasRole` (`share.go:342-357`): no link or public visitor, no leaver, a private canvas only for its creator. The test `TestCanvasCopyReadsLiveStateAndOnlyItsOwnPictures` covers a nonmember (404), another member's private board (404) and a trashed source (404).
   - The only change is that a whole-state read, which was MCP-only through `getCanvasRecords?state=true` (`canvas_board.go:58`), now has a browser route. A view-token room join already hands the same state to the same readers, so no new data is exposed.
   - Verdict: no permission break. The "only teachers" claim is a UI rule, which is all the decision ("Students keep their own answer tools") asks for.
2. **Source access and picture ownership.**
   - The server's `CanvasImageAssets` returns `material_id = source AND purpose='image' AND status='ready'` (`canvas.go:306-313`).
   - `prepareCanvasCopy` keeps a picture only if its `sourceId` is in that set (`canvasCopy.ts:145`). Otherwise it warns "missing image" before any download.
   - `picturesOf` checks `image.materialId === source && purpose === 'image'` on each loaded asset (`CopyCanvasDialog.tsx:33`).
   - `loadAsset`'s `check` authorises each id against the asset's own material.
   - Naming another canvas's, workspace's or user's asset id gets it omitted (with a warning), or refused when loaded. At save, `checkCanvasPicturesTx` (`canvas_pictures.go:43-55`) refuses any picture that is not the question's own.
   - One caveat: the server list includes pruner-trashed assets (Q1 below).
3. **Omissions and question-board rules.**
   - `prepareCanvasCopy` removes everything the catalog keeps off question boards, each with a named warning shown before any download: material cards (quiz, flashcards, film, others), links, stickers/emoji (`embed-capy-picture`), mind maps with their nodes, doc-only notes with their pictures, connectors left dangling, items Done would refuse (characters, number ranges, formulas under the stricter `inlineRefusal`), and pictures past the cap or not the source's own.
   - From the catalog dump: question and workspace boards differ only in the three `embed-capy-*` surface blocks, `mindmap`, and the question page's `area` prop. Blocks under notes (paragraph, list, image) are the same on both, so nothing forbidden can hide inside a note.
   - `trial` reruns `checkSavedBoard(…, 'question')` on the combined doc. That throws on any misfit, so anything that slipped past would refuse the paste rather than land.
   - Films and video films are omitted (`unsupported` → `drawing_board_film`).
4. **Picture limit.**
   - At prepare, `pictureAddRefusal(held, …)` starts from the destination's `pictureCount()` and adds pictures in drawing order (`canvasCopy.ts:130-161`). With nine pictures already on the board, the first picture is taken (9 < 10) and the second refused, which is correct.
   - `trial` recounts `COUNTED_KINDS` in the combined doc, right before `Y.applyUpdate` in `addCopy` (`canvasCopy.ts:319-325`, `drawingBoard.ts:1406`), and refuses on more than 10. A destination that filled up meanwhile refuses the whole paste with the too-many message and leaves the board untouched. The test "rechecks picture capacity if the drawing filled up after preparation" covers this.
   - In practice the destination cannot change during the copy: the dialog is modal and the board is in memory, not a room.
5. **Cancellation.**
   - Close calls `pending.abort()`. The effect cleanup aborts on unmount and on a change of source. Back resets.
   - When the board remounts or is put away, `setCopying(null)` runs (`DrawingBoardScreen.tsx:344`, `:484`), which unmounts the dialog and aborts.
   - `onAdd` is skipped once the signal is aborted, and `onAdd` itself also checks `board.current === copying && !hiddenNow`.
   - So a late result never pastes into a closed or different board. In-flight downloads are not aborted, only discarded (L1).
6. **Atomicity.**
   - The trial runs on a detached `Y.Doc` copy. The size cap, question rules and picture cap all throw before `holdCopies` or any edit to the editor.
   - `addCopy` calls `captureSync`, then one `store.transact(applyUpdate)`, then `captureSync`. BlockSuite's `transact` uses the `spaceDoc.clientID` origin that the `UndoManager` tracks, and a nested `applyUpdate` joins the outer transaction, so this is one undo step. The e2e test (`drawing-answer.spec.ts:826-835`) covers undo and redo of a plane.
   - The source is only read: the snapshot is a copy, and the detached doc is destroyed.
   - Done uploads the held files under the new nanoid ids as new quiz or bank image assets (`DrawnSample.tsx:76-93`: `kept?.[id]` never names a new id). So the copy shares no blob keys or asset rows with the source. Trashing or purging the source canvas cannot affect the question, and the reverse also holds.
7. **Samples.** `pictureAddRefusal` always refuses on a sample, so every source picture is omitted with `drawing_sample_no_pictures`. The board is also mounted with `images.none`. Pasted records lose `lockedBySelf` (`canvasCopy.ts:197`), and existing records are not touched. The question parts stay locked, and pasted items are not mistaken for question parts.
8. **Storage quota.** Nothing is charged or reserved at paste. Pictures stay in memory, and in the device draft where one exists. At Done they go up through `uploadEditorAsset(quizId, …)` or `uploadBankQuestionAsset`, the same reservation path as a picture pasted by hand. They are billed as any question-canvas picture, to whoever the upload path charges. No new quota path exists.
9. **Films.**
   - `getFile` signs `thumbnailUrl` for a film only after `fileRead` succeeds on a live file (`huma_content.go:267-292`). A trashed read returns before that point.
   - `FilmView` sets the image `src` only in the embedded `no-webgpu` branch, and shows the notice when there is no still or it fails to load (`FilmView.tsx:350-372`).
   - Films cannot reach question or answer boards: the catalog keeps `embed-capy-material` on workspace boards only, the copy omits it, and the question-rule recheck would throw.

MSW and types:
- `src/mocks/canvas.ts:516-524` matches the real endpoint: 404 without a role or when trashed, `{state, ownImageAssetIds}`, and a single V1 update (`storedBoardUpdates` returns a single-element array). The mock list's `includeShared` branch follows `roleOn`, as the real list follows the canvas role. The mock does not model the 409 `unavailable_target`, which is acceptable.
- `CanvasSnapshotBody` is re-exported from `src/api/types.ts` and imported from there (`canvas.ts:9`, `drawingBoard.ts:1488`). `canvas.ts` still imports `CanvasListItem`/`CanvasPage` from `@/api/gen/model`, but that was there before this branch.

## Confirmed defects

### L1 (low): a closed copy keeps downloading and fitting pictures
`src/features/quizzes/drawing/CopyCanvasDialog.tsx:29-36`. `picturesOf` checks the signal between pictures. However, `loadAsset(asset)` takes no signal, and neither does `fitImageOffThread`, which spins up a worker per picture. Reproducer: pick a source with 10 large pictures, press Add, then close the dialog. The current download and fit run to completion and are thrown away. The loop stops at the next `throwIfAborted`, so at most one picture's work is wasted. This does not lose data or paste into the wrong board, because the result is discarded. Who is affected: a teacher on a slow connection, a little. Confirmed by reading the code.

## Questions

### Q1 (low): pruner-trashed pictures count as eligible, then fail the whole copy after Add
- Where: `server/internal/store/canvas.go:302-313`. `CanvasImageAssets` deliberately includes trashed assets (per its comment, so the browser can tell a missing image from a deleted one). `getCanvasSnapshot` reuses it as "the only image assets eligible for copying".
- Reproducer: a live room names a picture whose asset the pruner trashed. This happens when the image is restored by undo more than 60 s after a projection dropped it, before the next projection.
- Expected: the picture is either omitted with a warning before downloads, or copied (the room still shows it).
- Actual: `prepareCanvasCopy` accepts it. `picturesOf` then hits `AssetGone` from the `check`, and the whole copy fails with "missing image" only after the teacher presses Add.
- What would settle it: whether the editor-asset check answers `readable: false` for a trashed canvas asset to a non-creator. If it does, filtering `trashed_at IS NULL` in the snapshot handler only, or treating `AssetGone` as an omission, would fix it. The case is rare.

### Q2 (low): any misfit on the source refuses the whole copy with a generic message
- Where: `src/features/blocksuite/canvasCopy.ts:77-78`. `checkSavedBoard(update, 'workspace')` collects misfits, and any misfit throws `canvas_copy_failed`. The workspace canvas itself opens with those items as placeholders.
- Expected per the decision ("a warning before removing unsupported items"): arguably, omit the misfit with a warning.
- Actual: the copy is refused outright, without saying why.
- This is defensible under "fail explicitly". Epo to confirm.

### Q3 (low): the recorded "pictures and films" wording decisions were removed without a separate wording decision
- Where: `human/question-bank.md` loses three 2026-12-11 decisions on the "10 pictures and films" wording, including the approved Go refusal text "picture X is one too many; a question's canvas holds at most 10 pictures and films together". `picturesMax.ts` now always says `drawing_pictures_too_many`.
- The 2026-12-13 films-exclusion decision makes the old wording wrong, so removing it follows. But no decision records the new wording, and whether the Go text was changed belongs to another reviewer's surface (`boardcatalog/drawn.go`).
- Epo to confirm.

## Decisions checked (human/)

- question-bank 2026-12-13, teachers copy a readable canvas with a warning before omissions; students keep their own tools: **pass**.
- question-bank 2026-12-13, discard on dismissal or a change of target drawing, recheck picture capacity right before paste, warn before omitting doc-only notes with their pictures: **pass**.
- question-bank 2026-12-13, no films on question, sample or answer boards (supersedes the 12-10 question-owned film): **pass**. Copy omits films, including video films. The catalog keeps them on workspace boards.
- question-bank 2026-12-10, an answer board points to the question's pictures; the cap counts every block: **pass**. Unchanged, and the copy keeps the block count.
- question-bank 2026-12-10, "dont fail the save simply because the asset cannot be resolved": not contradicted. A copy fails before any save, and Done keeps its missing-picture behaviour.
- films 2026-12-13, a stored first frame for a drawn film without WebGPU when the reader can access the film: **pass**.
- AGENTS.md rules checked: react-query values are destructured in the dialog, `cn()` is used, new types come through `api/types.ts`, and both catalogs carry every new key. Not checked: the 360 px layout of the dialog (no browser allowed).

## Test gaps

- No unit test of `addCopy` with pictures or notes. The e2e test covers one plane through undo, redo and Done, not pictures, nor that Done uploads new assets under new ids.
- No test that a student's answer board has no "Use existing canvas" menu entry. Only the props say so.
- The Go snapshot test has no viewer reading another member's *shared* canvas in a workspace where the viewer lost membership, and no workspace whose owner is not live. The SQL and `canvasRole` agree on both by reading, but neither case is tested.
- `FilmView.test.tsx` covers the still and the notice. Nothing tests that `FilmEmbed` passes `thumbnailUrl` only from the live single-file read.

## Not covered

- Visual or 360 px checks of `CopyCanvasDialog`, and a nested dialog when `DrawingBoardScreen` sits inside a dialog (no browser).
- The Go tests needing the database harness. They were read, not run.
- The collab whole-state read was read only up to its access check (`board_agent/mod.rs:339-398`). Its memory and work accounting belongs to surface B.
- The statistics editor additions that pass through `Canvas.tsx`, `WorkspaceCanvas.tsx`, `DevDrawingBoard.tsx` and `useCanvasBoard.ts` are only prop plumbing here. They were checked for wiring, not behaviour.
