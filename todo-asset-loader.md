# One loader for stored files

Asked by Epo 2026-12-10: images, audio, boards and films that notes,
quizzes, flashcards and canvases load from the bucket should be kept on the
device and not downloaded again on every load, with access still checked
for each file. Shared pages, the exam bank's `{url}` figures and KLIPY GIFs
are out of scope. Branch `claude/asset-loader` carries
`claude/films-streaming` (drawn films play as they download), on which the
film part builds.

## Decided so far (Epo, 2026-12-10)

- Bytes stay on the device for a day or more; access is checked on load and
  again every 5 to 10 minutes while shown.
- The check is per file, not per material: a trashed asset, or one whose
  read is refused, stops showing even while its note still opens.
- One loader for every material kind. The canvas session's embed policy
  (`todo-canvas-picture-renderer.md` §12 on its branch, what each kind pulls
  in and how it draws) stays a catalog; this plan only changes how bytes are
  fetched.

## Today (main cb3ce35fe)

Every load signs a new 5-minute link per file (`PresignGetWithExpiry`), so
the browser's cache never matches the last load's download, and nothing
keeps asset bytes on the device (`sourceCache.ts` holds Office bytes, DOCX
pages and Yjs device copies only).

| Where | How it loads | A reload downloads |
| --- | --- | --- |
| Note, question, flashcard images and audio | `useResolvedAsset` → `GET /api/editor-assets/{id}/resolve` → `<img>`/`<audio src>` | every one, as it nears the screen |
| Canvas images | `BoardBlobSource` → `assetImages.load` (`boardAsset.ts`) | every one at open, off-screen ones too |
| Question canvases, drawn samples | `boardFromAsset`, `CanvasField.canvasLoads` (gzipped board) | each board |
| Films (notes, canvas cards, slides, viewer) | `GET /api/files/{id}/links` → worker fetch | the whole film, on every mount |
| Answer files (papers, submissions) | `papers.go` links → `<img>`, pdf.js | every file; a student's PDF twice |
| Submitted drawings | hour-stable links, `private, max-age=3600` | nothing within the hour (unchanged) |

Each resolve also costs 3 queries on the gateway and one token of the
user's 180-a-minute bucket; a canvas with 40 images spends 40.

## How it will work

### The check: one batched request

`POST /api/editor-assets/check` with up to 200 asset ids answers, per id,
either **readable** (purpose, type, name, size, material id and a fresh
signed link; signing is local, so every readable id gets one) or **gone**.
Its rules are `resolveEditorAsset`'s (`editor_assets.go:474`) by
construction:

- one query reads the asset rows;
- material-owned assets go through `ReadableMaterialIDs` (`share.go:398`),
  extended to return each material's role and kind, which also answers the
  quiz-editor case for a trashed asset (`EditsAssetQuiz`: the asset's own
  material a live quiz, the role from the parent note);
- the rare owners (assignment copies, bank questions and covers,
  workspace-only assets, the trash fallback) loop the existing per-asset
  function, `editorAssetReadable`, so their rules stay in one place.

`resolve` stays as a one-id call of the same function: the MCP server reads
assets through it (`mcpserver/files.go:283`), and opening the full-size
image in a new tab uses it. Note export resolves its ids in one `check`
instead of one after another (`documentAdapters.ts:148`). The redundant
`EditorAssetObjectPath` read in `resolve` goes.

Files keep their own check, the links call they make today, which answers
`sourceSHA256` for films.

### Two stores on the device

`sourceCache.ts` rewrites its whole index on every read and drops entries a
concurrent write's snapshot didn't count (`settle`, `sourceCache.ts:148`).
One Office file at a time rarely races; 40 canvas images at open would.

- **Assets** get their own store (`assetStore.ts`, its own Cache Storage
  cache and index), keyed `asset/<id>`: an asset's bytes never change after
  upload (`editor-assets/{id}/{random}{ext}`, written once). Writes go
  through one queue under `navigator.locks` so tabs don't race; a read
  marks use in memory and the index is written with the next write.
- **Files** (films) stay in `sourceCache.ts` keyed by SHA-256, as Office
  bytes are (`sourceBytes`, `sourceOpen.ts:112`): a file id's bytes can
  change (Office edits, exports, conversions), its SHA-256 cannot. Its
  writes move under the same lock.
- Both belong to the signed-in account and go at sign-out or when another
  account signs in (`claimSourceCache` claims both), and both leave offline
  drafts their reserve; a refused draft write evicts from either.

### The loader (`src/features/materials/assetLoader.ts`)

Replaces `resolvedAssetLinks.ts` and the boards map in `boardAsset.ts`. Per
asset id it holds the `Blob` in use (from `cache.match().blob()`, never an
array), its `blob:` URL when a view needs one, the views holding it and
when access was last confirmed.

- **Asking.** Ids asked within a short timeout (not an animation frame,
  which never fires in a hidden tab) go in one `check`: a canvas's images at
  open, a note's images as they near the screen.
- **Showing.** Confirmed in the last 5 minutes: shown at once from memory or
  the device. Otherwise checked first, then shown from the device copy, or
  downloaded with the check's link and stored.
- **While shown.** Every 5 minutes one `check` covers every id some view
  still holds.
- **Gone** (that id, in an answer): the device copy is deleted and the
  answer is not remembered, so the next ask checks again. What the view
  shows is today's: an editable note keeps its skeleton for its own asset
  waiting to be restored (undo, cut and paste, `MediaAssetView.tsx:267`); a
  canvas asks again for a peer's image still uploading (`boardAsset.ts:77`);
  elsewhere the removed look (`RemovedMedia`). A canvas image gone while
  the board is open leaves `BoardBlobSource` and its block redraws as
  missing.
- **No answer** (offline, a 5xx, a 429, a 401 on the whole request): the
  device copy shows, as a held link does today, and is checked again on
  `online`.
- **Released.** A `blob:` URL is revoked a short while after its last view
  goes; a note keeps its views mounted, so that is when the note closes.
  The canvas gets `Blob`s, never URLs (BlockSuite makes its own).
- **Sign-out** clears the loader's memory with the stores
  (`forgetAssetLinks`'s callers, `AuthProvider.tsx:77`,
  `MaterialBody.tsx:408`).

### Per kind

- **Images** in notes, questions, flashcards and pinned cards:
  `useResolvedAsset` takes the loader's `blob:` URL. The near-screen wait
  stays.
- **Audio**: see Q4.
- **Canvas images**: `assetImages.load` asks the loader, so a board's images
  are one `check` at open and device reads after the first.
- **Question canvases and drawn samples**: `boardFromAsset` and
  `CanvasField.canvasLoads` ask the loader, which rechecks them like any
  asset.
- **Films**: the links call stays the check. With a SHA-256 the page reads
  the device copy and hands the bytes to the worker. Otherwise the worker
  streams the download as on `claude/films-streaming` and posts the whole
  file (`FilmIntake` already holds it) before its last take or its video;
  the page stops the worker only once it has both, and stores the bytes
  after the hash check. A video film's bytes are posted after muxing, which
  reads them. No second download.
- **Film identity**: `FilmEmbed.tsx:57`, `SlideFilm.tsx:147` and
  `SlideFilmPicker.tsx:111` key `FilmView` by link, and its effect runs on a
  new link: they key by file id, and `resumeAt` too (`FilmView.tsx:44`), so
  a new link neither restarts the film nor loses its place.

## Considered

**Hour-stable links and the browser's cache** for images and audio
(`PresignStableGet` plus a `Cache-Control` on the link): no device store
and no batch. Not taken: a reload offline shows nothing, the link lives
longer, R2's docs don't say it honours `response-cache-control`, and the
stable link carries no type and disposition overrides today
(`blob_test.go:166`, a security decision of 2026-10-14).

## Later

**Answer files.** `PaperPane`, `SubmissionFilePane` (`PdfView`,
`usePhotoPage`, `WordCopy`) and marked copies (`previewUrl`, no SHA-256)
read by URL. Moving them onto bytes costs pdf.js its range loading (a cold
open paints later) and a copy per document (pdf.js takes the array it is
given). The one cheap fix, a student's PDF opened twice
(`PaperPane.tsx:237`), can go alone.

## Steps

1. Gateway: `check` and `resolve` on one function, with tests per owner
   kind (material, a quiz editor's trashed asset, assignment copy, bank
   question, bank cover, workspace, trash reader) and a mixed batch.
2. Device stores: `assetStore.ts`; `sourceCache.ts` writes under the lock.
3. Loader, replacing `resolvedAssetLinks.ts`; `useResolvedAsset`, canvas
   images, boards and note export move onto it; MSW mock and the UAT e2e
   (`accountDeletion.spec.ts`) follow.
4. Films: device copy by SHA-256, the worker's bytes handed back, keyed by
   file id.
5. Measure on UAT: bytes and requests for a reload of a note with images, a
   canvas with images, a quiz with a canvas and a film, before and after.

## Tests

- Go: `check` per owner kind and refusal, a mixed batch, the 200-id cap,
  `resolve` answering as `check` does for one id.
- Vitest: one `check` for ids asked together; a confirmed id shows without
  a request for 5 minutes; a gone id deletes the device copy, marks its
  views and is asked again next time; an editable note's waiting asset
  keeps its skeleton; no answer shows the device copy; the 5-minute recheck
  covers held ids only; two tabs' writes both land; a film stored once from
  the worker's bytes; a film keeps its place across a new link.
- Playwright (CI): a reload of a note with an image makes no request to the
  bucket.

## Docs

`authorization-permissions-lifecycles.md` (device copies, the 5-minute
recheck, what gone does), `frontend/error-handling.md` (offline),
`films.md`, `test-catalog.md`.

## Questions for Epo

- **Q1. Load after 5 minutes.** Check first, then show (one batched request
  before the first picture; a trashed file never shows), or show the device
  copy at once and take it away if refused. Recommended: check first.
- **Q2. Recheck while shown.** Every 5 minutes, as room passes renew, or 10.
  Recommended: 5.
- **Q3. Offline.** Show any device copy, or only those confirmed in the last
  day. Recommended: any; note device copies have no age limit either.
- **Q4. Audio.** Clips go up to the plan's file cap (10 or 30 MB).
  Download whole and play from the device (the first play waits for the
  whole file), or stream from a fresh link each time with no device copy.
  Recommended: stream; play stays instant and audio is rarer than images.
- **Q5. Room on the device.** The asset store's budget, beside the file
  store's 200 MB. Recommended: 100 MB, oldest first out.
