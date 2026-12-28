# Thumbnails and list previews

List cards (Files, Create, Trash, the dashboard's recents, the empty viewer's
recent grid) show what an item
looks like without opening it. A source file gets a small image of page 1, or
for a text source its opening characters. A material (note, quiz, flashcards,
mindmap, diagram) gets a live preview drawn in the browser from a small JSON
summary of its content. Decisions: `human/authorization-permissions-lifecycles.md`
and `human/backend-storage-quota.md` (2026-10-11).

Ingest renders file thumbnails (phase 1). Edited Office files are captured in
the browser and posted to Go ([Browser captures](#browser-captures): PPTX and
XLSX in phase 2a, DOCX in phase 2b), and so is a file whose card is older than
its saved document when an editor opens it, which covers an agent's edits and
an Undo ([On open](#browser-captures)). An editor opening a file whose card is
missing or from before 480 px cards draws it in the viewer
([Viewer captures](#viewer-captures), Epo 2026-12-08), films included (their
first frame), and a canvas's card is its board as an editor draws it
([Canvas cards](#canvas-cards)). A text source's preview follows each save
([Text previews on save](#text-previews-on-save)).

Sizes (Epo 2026-12-08, "the one now is pretty blurry"): every card image is
480 px wide, cut at 960 px tall, WebP at quality 70 (editor images JPEG 70).
A Files card is about 243 CSS px wide at 1920 px and twice that in pixels on a
2x screen, so the 200 px images before were drawn 2.4 times their size. A
thumbnail from before (`thumbnail_bytes` 0) counts as needing a redraw.

No server draws Office pages after edits (Epo 2026-10-14): users open Office
files in the browser anyway, a server capture costs about as much as
reprocessing the file, and a deck the agent creates is a new file whose parse
job renders its page 1.

## Storage and lifecycle

Each file keeps one thumbnail, the latest capture, at a content-addressed key:

```
thumbs/{file id}/{sha256 of the WebP}.webp
```

- `files.thumbnail_key` names it (migration 0073). It is a counted blob
  reference like `blob_path`: the `files_blob_refs_after` trigger runs
  `account_blob_refs('blob_path', 'thumbnail_key')`, so a new key references
  the new object and releases the old one through `blob_unref` and the
  `pending_blob_deletions` outbox. Clearing the key, purging the file, deleting
  its workspace and purging the account release it the same way (the cascades
  fire the row trigger).
- A trashed file keeps its thumbnail until the 30-day purge.
- A key names its file, and a file id leads to the file's workspace (a link
  workspace's id is its share link), so the file id in a key's path is always
  a file of the same workspace as the row holding it:
  - A clone never shares a key: a workspace clone (the owner's own included; a
    link workspace cloned into a public one would show the source ids) or a
    single file clone (`POST /api/files/{id}/clone`, into the same workspace or
    another). The clone leaves `thumbnail_key` empty, and after it commits the gateway copies
    the object inside the bucket (`blob.Copy`, S3 CopyObject) to
    `thumbs/{clone file id}/{same hash}.webp` and records it
    (`SetCloneThumbnail`; a file gone or captured meanwhile takes nothing and
    the copy is queued for deletion). A failed copy leaves the file without a
    thumbnail until its next capture: logged, never retried. The copies run in
    the clone request, one CopyObject per thumbnail.
  - Only a reuse within one workspace shares a key (below); the reaper
    re-checks references before every delete, so the sharing file keeps the
    object alive after the original goes.
- An unchanged capture (same key) skips the upload and the update.
- Thumbnails are charged to their item's payer (Epo 2026-12-08, superseding
  the 2026-10-11 platform cost; migration 0212): `thumbnail_bytes` beside
  `size_bytes` on files, editor assets and materials, counted by each table's
  storage trigger and by the reconciliation recount. No reservation: a
  capture is refused while its payer is at the storage limit, and ingest
  writes its render after the fact. A key shared by a reuse or copied by a
  clone charges each file holding it; a clone's storage gate counts the cards
  it copies (files' and editor images'). A submission file's card is charged
  as the file is, to its `billed_to` (no one before the assignment is
  billed). Old thumbnails carry 0 and stay
  uncharged until redrawn. `size_bytes` stays the source or content alone.
- The monthly orphan sweep lists `thumbs/` too; live keys are known through the
  `blobs` table (`KnownObjectPaths`).
- A thumbnail change raises the workspace tree event (`files_tree_notify_after`
  now watches `thumbnail_key` and `preview`), so open lists refetch and show it.
  Material previews ride content writes, which stay silent by decision; lists
  see a new material preview on their next fetch.

Sources: [migration](../server/migrations/0073_thumbnails.sql),
[reference-count test](../server/internal/store/blobs_test.go)
(`TestThumbnailKeyIsACountedReference`),
[clone copies](../server/internal/httpapi/huma_share.go)
(`TestCloneCopiesThumbnails`, a security regression test).

## Links and access

List rows carry `thumbnailUrl`, an hour-stable presigned GET
(`blob.PresignStableGet`): the v4 signing time is truncated to the UTC hour and
the link lasts two hours from it (`StableLinkTTL`), so every list fetch within
an hour gets the byte-identical URL and the browser serves the image from its
cache. The signed GET asks for `Cache-Control: private, max-age=3600`,
including for older objects and cover images. New thumbnails and viewer
captures store the same policy. A new hour produces a new cache key. An
already fetched response may remain in that browser for an hour after the
fetch. The signature lifetime controls new requests.

- Signed in the handler for every row of the owned file list
  (`GET /api/files`), the workspace file list (`GET /api/workspaces/{id}/files`,
  members and link/public readers alike), the workspace recent grid
  (`GET /api/workspaces/{id}/recent`, the same readers), trash rows of kind `source_file`
  (`GET /api/trash`). A live film's single-file response also carries the link for
  embedded playback without WebGPU (Epo 2026-12-13) and for a flashcard film's
  still (Epo 2026-12-18); a shared page's film read
  (`/api/public/{notes|flashcards}/{token}/films/{fileId}`) carries it as
  `thumbnailUrl` under that read's own rule
  ([access](authorization-permissions-lifecycles.md)). Other single-file
  responses and global search use a kind icon and carry no link.
- The rule is that the link follows the file's read access. Handlers sign only
  rows their access-scoped queries already returned for the caller, so a link
  is never minted for a file the caller cannot read
  (`TestListThumbnailsFollowReadAccess`, a security regression test).
- Signing is local: one SHA-256 of the canonical request and one HMAC with the
  cached signing key, about 15 µs per row; no database call per row. It signs
  outside the S3 SDK's presign stack, which measured about 130 µs per URL.
  Memory and disk blob stores (E2E) return a constant URL per key.
- The anonymous workspace summary uses a separate path for visible files.
  A workspace-scoped digest of the thumbnail key identifies a small preview.
  The browser lazily requests `/p/workspaces/{token}/thumbnails/{ref}`. The
  Worker verifies the signature and caches the WebP for five minutes. On
  a miss, Go rechecks the signature, workspace privacy, owner lifecycle,
  visibility and trash state before signing a short-lived read of that
  thumbnail. Both the projection and Worker limit previews to 128 KiB.
  The file icon remains when the image is absent or fails. Original bytes
  and text previews stay behind sign-in.

Sources: [presign](../server/internal/blob/s3.go),
[handlers](../server/internal/httpapi/huma_content.go),
[access test](../server/internal/httpapi/thumbnails_test.go).

## Ingest render

A successful ingest captures before the local source is cleaned up, after the
job committed (`_capture_thumbnail` in the worker, `pipeline/ingest/thumbnail.py`):
the donor-reuse, content-reuse and indexed exits all reach it. The worker
decodes no pixels itself: both renders below run in its sandboxed decode
helper (`pipeline/ingest/decode.py`, see deployment-runbook §7.5), and a
helper that fails or runs out of its limits drops the thumbnail like any
other render failure.

| Route | Thumbnail |
| ----- | --------- |
| PDF and Office (`document_parse`) | the bundle's `page1.png`: the parse job renders page 1 of the PDF it holds, in its bounded child (the font-repaired bytes when there are any, an Office file's LibreOffice conversion, a PowerPoint file's hidden slides included since parser v20, so a hidden slide 1 is the card as the editor draws it; `odl.capture.page_thumbnail`, 480 px wide, cut at 960 px), and the decode helper encodes it as WebP after checking from its header that it is a PNG of at most 480 x 960. The worker takes the file the bundle's extraction already wrote, with no second copy of the bundle. It never renders a document (no PyMuPDF in it for thumbnails) and never calls `/capture_page` for them (chat keeps using it). Without the image (an older parser, a failed render) the file takes the key of a same-bytes file, as a reuse does, or none |
| Image (`image_caption`) | Pillow, in the decode helper: first frame, shrunk while it decodes once it is at least 960 px both ways (a JPEG at a reduced DCT scale, any other image by a whole factor, so one near Pillow's limit fits the helper's memory), EXIF orientation, then 480 px wide and cut at 960 px before it is converted and flattened on white; refused over `CAPY_IMAGE_MAX_PIXELS` or Pillow's decompression-bomb limit; SVG gets none (no rasterizer), HEIC only with a Pillow plugin |
| Text (`raw_text`) and CSV/TSV (`delimited_text`) | no image: `files.preview = {"text": ...}`, the first 600 characters of the source (a text-mode read, never cut mid-character; NUL removed), for an untouched upload; once the file has saved edits its saves write it ([Text previews on save](#text-previews-on-save)). Cards draw text and code as monospace lines, and a CSV or TSV (kind `sheet`) as a small table: its first 8 rows and 5 columns, the first row the header, tab-separated when the first line has a tab, quoted cells kept whole |
| Store-only, audio | none |

- The image is WebP, quality 70, 480 px wide (narrower images are not
  enlarged), cut at 960 px tall from the top: cards crop pages from the top
  and draw a slide whole (`object-contain`; a 16:9 slide is wider than the
  16:10 and 16:11 panels, so a centred crop cut its sides).
- The update is fenced to the bytes rendered: `UPDATE files SET thumbnail_key
  ... WHERE source_sha256 = <rendered bytes> AND trashed_at IS NULL`. A file
  replaced, trashed or deleted meanwhile takes nothing, and the new key is
  queued for deletion at once (`blob_enqueue_deletion`), as it is when the
  update fails after the B2 write.
- A source refresh of an edited Office source publishes and ingests again, so
  the new bytes replace the thumbnail, unless an editor's browser has captured
  the file ([Ingest after a capture](#browser-captures)). An edited text
  source's preview follows its saves instead
  ([Text previews on save](#text-previews-on-save)): its refresh leaves the
  preview alone.
- A PDF or Office file reused from identical indexed bytes (the donor path,
  `_reuse_donor` in `pipeline/ingest/worker.py`, from the parse job or the
  ingest continuation) extracts no bundle, so it takes the thumbnail key of a
  live file holding the same bytes in the same workspace
  (`db.share_file_thumbnail`). A file in any other workspace never lends its
  key, the same owner's included
  (`test_a_reuse_never_shares_a_key_from_another_workspace`, a security
  regression test). A standalone file only takes a key from the
  same owner's standalone files, never across that boundary. The shared key outlives the original while the copy
  references it. Text sources need no copy: their preview is read from the
  reused bytes, which are identical.
- The parser's page render is optional too: a failure prints `page thumbnail
  skipped` and the parse goes on without `page1.png`. Its time is the
  `thumbnail` phase of the parse receipt. The worker's bundle check refuses a
  `page1.png` over 1 MiB.
- Failure policy: any error is logged (`thumbnail capture failed`, structured,
  with the trace id) and dropped. No retry: the PUT is one attempt
  (`blobstore.put_object` uses an S3 client limited to one attempt, like Go's
  `PutObjectOnce`), the job is already committed, and the card keeps its icon
  or its previous thumbnail until the next capture.

Measured on the developer PC (2026-10-11, three runs, median): the parse-side
page render adds 3.4-37 ms to a PDF parse (a 27 MB textbook 21.5 ms) and
1.7-20 ms to an Office parse (the `thumbnail` phase of a real parse: 2-23 ms;
the LibreOffice conversion it reuses takes 2.2-28 s); the ingest's PNG to WebP
step takes 4-28 ms and a 12 MP JPEG photo 132 ms. A second conversion through
the parser's former `/capture_page` route (removed with Office page captures,
Q283), the first version of this, took 3.2-8 s per small Office document and
28.5 s for a 24 MB deck.

## Material previews

Every Go writer of `materials.content` stores `materials.preview` in the same
statement: `createMaterialTx`, `UpdateMaterial`, `ProjectMaterialContent` (the
Yjs projection) and the workspace and material clones (recomputed, since a
clone drops media it could not copy). `materialdoc.Preview` derives it; it is
answer-free and about 1 KB at most. `MaterialListItem` and trash rows return it
as `preview`; the client types the union by hand. Explore returns a quiz's
and a flashcard set's `preview` too, with `questionCount` and `cardCount` read
from it, never their content. The workspace tree's
`MaterialRef` carries none (nothing there draws it, and the tree refetches
often). The empty viewer's 2x2 grid reads `GET /api/workspaces/{id}/recent`
instead: the four newest live files (by added time, thumbnails signed) and
top-level materials (by created time, with `preview`), behind the workspace
read check, so link and public readers get it too; the client merges the two
and keeps four. Materials written before migration 0073 get theirs from the one-shot,
idempotent `previewbackfill` (rows still NULL, in batches, so an interrupted
run is simply rerun; run by hand, never at startup), or from their next
content write. The server image carries it:
`docker exec server-<resource-uuid> /app/previewbackfill` (the container
already has `DATABASE_URL`).

| Kind | Preview |
| ---- | ------- |
| `note` | `{kind, blocks}`: up to 8 blocks and 600 characters of text in total. Blocks: `{t:'h', text, level}`, `{t:'p', text}`, `{t:'ul', items}` (consecutive list items of any bullet style), `{t:'todo', items:[{done, text}]}`, `{t:'table', rows}` (4 x 4 at most; a row without cells is `[]`, never null), `{t:'math', tex}`, `{t:'code', text, lang?}` (6 lines at most), `{t:'quote', text}`, `{t:'image'}` (a marker). Callouts, columns and toggles are read through; dividers, tables of contents, media, embeds, diagrams, charts and study blocks are skipped. An empty note has `blocks: []`. |
| `quiz` | `{kind, questionCount, first?}` with `first = {type, stem, options?, prompts?, itemCount?, hasChart?}`: `type` is the first question's first part answer type; `stem` is that part's text, or the question stem when the part has none, cut to 200 characters (a gaps blank becomes `\u0001`); mcq `options` keep their stored order (they carry no key); `hasChart` when the stem or the part holds a chart or graph. Readers of a list never get quiz keys, so a matching question shows only its left-hand `prompts` (stored order) and an ordering question only its `itemCount`: the right-hand values with any pairing, and the items in any order, could be the answer. Epo approved this rule on 2026-10-11 (`TestPreviewHidesTheAnswerKey`, a security regression test). Options and prompts keep at most 4 entries of 60 characters. |
| `flashcards` | `{kind, cardCount, hasVisual?, first?: {front, hasImage}}`, the front whole (its cap is 200 characters). `hasVisual` is true for a picture or film on either face of any card. New canvas placements use this flag for height. Until a content write refreshes an older preview, only the first front's image is known. |
| `mindmap`, `diagram` | `{kind, source}`, the Mermaid source cut to 1 KB on a line boundary |

Material previews do not draw editor images (an image's small copy is for
the Files page's embed rows only, [Editor images](#editor-images)), so `{t:'image'}` and
`hasImage` are markers only:
cards draw a tinted frame with the image glyph where the image is (a note that
is only an image fills its page with it; under a long flashcard front the frame
shrinks and the front keeps at most three lines). Epo kept the marker over
small copies on 2026-10-11.

The Add file dialog's Create tab draws its template cards with the same
`ThumbnailPanel`, through the shared `PreviewCard` that the empty viewer's
Recent Files grid also uses. Nothing is stored or rendered for them: study
materials pass a fixed example preview in the shapes above (translated text),
and the blank DOCX and XLSX pass bundled SVG pages as `thumbnailUrl`
with their page kind, so dark mode dims them like real page images
([templatePreviews.ts](../src/features/workspace/templatePreviews.ts)). A
template with real content would get a page-1 image made once by the ingest
render and bundled the same way.

Sources: [extractor](../server/internal/materialdoc/preview.go),
[table test](../server/internal/materialdoc/preview_test.go),
[writers test](../server/internal/store/material_preview_test.go).

## Editor images

Each image in a note, quiz or flashcard set (an editor asset, `purpose =
'image'`) gets a small JPEG for its row on the Files page (Sam 2026-10-29),
which drew only icons before. Audio gets none.

- Made in Go from the bytes it already holds, never fetched back: an upload
  (`storeEditorAssetBytes`) after its asset is ready, and an agent's figures
  (`create_material` notes and `ensureFigureAssets` edits) once their rows
  are inserted. `assetthumb.Make` decodes PNG, JPEG, GIF (its first frame)
  and WebP within the editors' 2400 px side limit (no editor image is AVIF:
  the browser re-encodes one, Epo 2026-11-23); anything that does not decode
  gets none. A JPEG is turned the way its EXIF orientation says
  (phones store photos as taken), scaled small first so the turn is cheap.
  480 px wide (narrower images are not enlarged; 200 px before 2026-12-08),
  cut at 960 px tall from the top, flattened on white, JPEG quality 70. A 2400 x 2400
  photo took about 280 ms and came out at 9.5 KB (developer PC, 2026-10-29).
- Opaque PNGs and WebPs decoded as RGBA or NRGBA exactly 960 or 1440 px wide with a height that
  reduces evenly to at most 960 px use a 2 × 2 or 3 × 3 block average.
  Transparency, odd remainders and cropping use the general scaler.
  [Local costs and visual checks](../bench/editor/reports/2026-12-17-editor-thumbnails.md).
- A small room, after the response: at most two batches at once (an upload is
  one image, an agent write all its figures, made one after another), each
  image's put within 3 s (`assetthumb.PutWindow`). A batch that finds both
  slots taken is skipped. Nothing retries: a failure is logged (`editor image
  thumbnail failed`) and the card keeps its icon until the backfill. Within
  its batch each image is decoded in one of the process's two slots
  (`assetthumb.Open`, Epo 2026-12-28), which AI marking's question images and
  the MCP host's images share, so it may wait for one of those. Recording
  the key and queueing a key no row takes (after a failed put, which may still
  have written it, or a failed record) run without a deadline, so a slow put
  leaves no object behind. A process stopped between its put and its record
  can still leave one; the monthly orphan sweep reports it.
- Stored at `thumbs/{asset id}/{sha256}.jpg` (`Cache-Control: private,
  max-age=3600`), named in `editor_assets.thumbnail_key`
  (migration 0133), a counted blob reference beside `object_path`. It follows
  its row: kept while the image's node is gone from its note (the row is only
  trashed, so undo and redo find it), released when the row is purged a day
  later, deleted with its uploader, or deleted from the Files page. A row gone
  before its thumbnail lands takes nothing and the key is queued at once.
- Copies of a row (a pasted image, an embedded copy, a workspace or material
  clone) take its key with its `object_path`: both already name the source
  asset, so sharing the thumbnail shows nothing new. Unlike file thumbnails,
  no object is copied.
- A question canvas's pictures (the originals, not their thumbnails) are
  also kept on the app host's disk by object path, in the board asset cache
  the gateway reads them through for collab's picture renderer
  (`assetcache`; deployment-runbook.md, Board asset cache). The blob reaper
  drops a path's copy when it deletes the object, so a deleted image leaves
  that disk with its bucket object. The boards themselves are board JSON in
  their rows (Epo 2026-12-12), never in the bucket or this cache.
- Charged with its asset (`thumbnail_bytes`, migration 0212), to the asset's
  payer; copies of the row are charged it too. The backfill below also
  redraws the 200 px ones from before (their `thumbnail_bytes` is 0).
- `GET /api/items` signs it per embed row as `thumbnailUrl`, the same
  hour-stable link; every such row is one the caller pays for. The grid card
  draws it, the list row keeps the image or audio icon.
- Images stored before migration 0133 get theirs from the one-shot,
  idempotent `assetthumbbackfill` (ready images still without one, one attempt
  each, rerunnable; run by hand, never at startup):
  `docker exec <server container> /app/assetthumbbackfill` (the container has
  `DATABASE_URL` and the `B2_*` settings).

Sources: [maker](../server/internal/assetthumb/assetthumb.go),
[slots](../server/internal/assetthumb/open.go),
[room](../server/internal/httpapi/editor_asset_thumbnails.go),
[store test](../server/internal/store/editor_assets_test.go)
(`TestEditorAssetThumbnailFollowsItsAsset`),
[upload test](../server/internal/httpapi/editor_asset_thumbnails_test.go).

## Cover images

A workspace, an item bank, a note, a quiz or a flashcard set may carry cover
art (`cover`, package `cover`, Epo 2026-12-05; notes from 2026-12-08, migration
0213, where it is the banner over the note). Explore, Files and Recent files show the
chosen cover or a stable Abstract design based on the item ID. These cards
use the counts and leave the saved first question or flashcard out of the
design. Covers also appear as the banner on a note, quiz or set page.

- Style `image` shows an uploaded image: `{style: "image", color, asset, x,
  y}`. `asset` is the editor asset id the item's cover upload answered, `x`
  and `y` (0..1) the focal point a card's crop centres on, and `color` shows
  while the image loads. The stored cover never holds a URL.
- Reads fill `cover.imageUrl` with the same hour-stable link as list
  thumbnails (`signCovers`: one query for the page's images, then local
  signing). Every response that drives a card signs it: `GET /api/explore`
  (every kind), the bank list, get and patch answers, quiz and flashcard set
  reads, `GET /api/items` and `GET /api/materials` (quizzes and sets),
  `GET /api/workspaces/{id}/recent`, the recent opens, and workspace reads and
  lists. Handlers sign only covers of items the caller already reads, so the
  link follows the item's read rule: a stranger gets it for a public item.
- An image may go while its cover still names it: its payer deletes it from
  their Files page, or their account is purged. The item keeps the cover (its
  style, colour and focal point) and reads give it no link, so the card shows
  the cover's colour. A details save that resends that cover (the settings
  dialog does) still saves and touches no image; a clone or duplicate made
  then has no cover and shows its kind's default look, which stays readable
  where a bare colour would carry an image the copy cannot have.
- No small copy is made: the browser compresses the upload as it does editor
  images (WebP, JPEG on Safari), and cards show the image itself.
- In the browser (`src/api/covers.ts`, `src/lib/coverArt.ts`): `fitCoverImage`
  shrinks a picked image in the compression worker to a 1600px long side
  within the 1 MiB artwork cap, the picker samples its average colour for
  `color`, and `uploadCoverImage` sends it through the item's cover-uploads
  route at Use cover. `coverPaint` gives an image cover a `photo` (its link and
  `focalPosition(x, y)` as an object-position) and `CoverFill` draws it as an
  `object-fit: cover` image over its colour, so every card shape (Explore's
  16:10, a workspace banner, Files' 16:11) crops around the same point.
  `shownCover` drops an image cover without `imageUrl`, so the card falls back
  to its default look; writes strip `imageUrl` (`coverPatch`, `storedCover`).
  The picker is in [question-bank.md](question-bank.md) (Explore, Covers).

**Workspace icons** (Epo 2026-12-14, "Show it everywhere"). A workspace's
custom icon is one of its cover uploads (`icon_asset_id`, fitted to 256 px in
the browser by `fitWorkspaceIcon`, and an MCP icon past it shrunk to 256 px by
the MCP host, mcp.md Upload links). The reads a screen draws the workspace
icon from carry `icon_asset_id` beside `icon_id`, unexposed, and the handler
signs it into `iconImageUrl` (`workspaceIconImageUrl` where the icon is
`workspaceIconId`) with the page's covers in one read (`signIcons`): workspace
reads and lists, the public summary (`/api/public/workspaces/{token}/summary`,
drawn by `src/summary/render.ts`), Learning's Overview, To do and its Done tab,
History and Continue, a bank's shares, notifications, search and the canvas
list. These carry `icon_id` alone, as no screen draws their icon: Explore
cards (`store/explore.go`), the attempts list and an attempt's result
(`attemptCols`), review suggestions, an unfinished session and a past review
(`store/review_sessions.go`, `store/study.go`). A row whose workspace the
caller can no longer reach (History, the account's canvas list) blanks the
asset, so it shows the catalog icon. MCP's `get_study` and `list_attempts`
drop `iconImageUrl`, as MCP results carry no presigned links. Screens draw
`workspaceIconUrl` (`src/lib/icon-catalog.ts`): the signed link, else the
catalog icon, cropped with `object-fit: cover`; the workspace list's icon
also titles the one-column workspace page (`EmptyCenter`).

Lifecycle and charging are in `backend-storage-quota.md` (Cover images).

Sources: [store](../server/internal/store/covers.go),
[signing](../server/internal/httpapi/covers.go),
[store test](../server/internal/store/covers_test.go),
[route test](../server/internal/httpapi/covers_test.go).

## Browser captures

While files are view-only (Q853 A) there are no edit frames: captures come
from viewers ([Viewer captures](#viewer-captures)), which Go takes as any
capture.

An edit frame of a DOCX, PPTX or XLSX file redraws the file's thumbnail as it is
edited and Capy posts it to Go, which writes it to B2 itself (no upload
session), charged to the file's payer.

**Endpoint.** `POST /api/files/{id}/thumbnail`, raw body `image/webp`, `204` on
success ([handler](../server/internal/httpapi/huma_thumbnails.go)):

- Edit role only (`assertFileEditor`, or for a bank question's film its bank's
  editors, `EditsBankFilm`; anyone else gets `404`), and only for
  files that open in an Office editor (`store.SourceEditFormat` is docx, xlsx
  or pptx), PDFs, images and films (anything else `422`). Refused (`403`),
  as a canvas's card is, while the caller's or the payer's account is frozen
  or the payer is at its storage limit (`fileCaptureAllowed`); the file read
  then asks for no card (`thumbnailNeeded` false).
- At most 128 KB (`413` past it). The body must be one RIFF WebP whose RIFF size
  equals its length and whose chunks are one image and nothing else: a lone
  `VP8 ` or `VP8L` chunk, or `VP8X` with only its alpha flag, an optional
  `ALPH` and then the image chunk, which ends exactly at the RIFF end (no
  `JUNK`, metadata, ICC profile, animation, second image or stray bytes). The
  image is at most 480 x 960 by its header and must decode in full with
  `golang.org/x/image/webp` (pure Go; the header's size is checked first and
  x/image holds the frame to it). Otherwise `422`.
- The key is `thumbs/{file id}/{sha256}.webp`. The current key answers `204`
  and writes nothing.
- One accepted capture per file per 60 s: `files.thumbnail_captured_at`
  (migration 0074) is claimed by one conditional update, so racing captures
  cannot both pass; a capture inside the interval gets `429`
  (`thumbnail_too_soon`) before anything is written. Per user, 60 captures an
  hour through the Redis limiter (`ratelimit` class `thumbnail`, Epo's number).
- Without a bucket a capture is refused (`503`) before it claims the
  interval, so the next one, once storage is back, is not refused as too soon.
- Then the B2 put (`Cache-Control: private, max-age=3600`,
  `blob.Store.PutObjectOnce`) and `SetFileThumbnail`: the key change releases the
  old key through the phase 1 triggers; a file trashed or deleted meanwhile
  takes nothing and the new key is queued for deletion at once, as it is when
  the update fails (an enqueue that fails too leaves it to the orphan sweep).
- Nothing retries: the put is one request (`blob.Store.PutObjectOnce`, the S3
  client's retryer limited to one attempt for this call only; the shared
  client keeps its retries elsewhere), and a failed put is a `503`. A put that
  failed may still have written the object, so its key is queued for deletion
  too; these enqueues run past the request's cancellation
  (`EnqueueBlobDeletion`, `context.WithoutCancel`).

**Browser** ([scheduler](../src/features/files/thumbnailCapture.ts), wired in
`useOfficeRuntime`):

- Only in an edit frame, and only where a canvas encodes WebP
  (`OffscreenCanvas.convertToBlob` answers `image/webp`; Safari answers PNG and
  captures nothing).
- A local edit (the runtime's `update`) starts a cycle. 5 s after the last
  edit Capy asks the runtime for the capture (`render` {kind: 'thumbnail'},
  `rendered` with one WebP page, none when there is nothing to capture) and
  keeps the bytes. Nothing to capture ends the cycle quietly (an XLSX on
  another sheet), except for a DOCX, which always has a page: none there means
  its edit's layout had not landed, and the cycle stays for the upload's own
  drawing (`NOT_DRAWN_YET`). 60 s after the last edit, or 10 minutes after the cycle's
  first edit while editing goes on, it uploads them (drawing again first when
  edits came after the drawing). `pagehide`, or the page turning hidden,
  uploads what was drawn with `fetch(…, {keepalive: true})`, sent at once with
  the auth headers fetched when it was drawn (any other upload fetches fresh
  ones).
- A capture of 128 KiB or more is never sent (Go refuses it). Keepalive
  uploads share a 64 KiB budget, so a larger capture leaving goes as an
  ordinary request, which a closing page may cut; the next open draws it.
- An upload needs the room to have every edit (the session reads `saved`) and
  the user to be able to edit (not paused, handoff, recovery or offline at its
  bound). Remote edits start nothing: the peer who edits captures.
- An update from elsewhere (another editor, the agent, an Undo: any update to
  the room's document not from this frame) drops a capture drawn before it
  (`remote`), so the next upload draws again: leaving after it sends nothing,
  an update during a drawing discards that drawing, and a refused upload's
  drawing is kept for the next upload only while no update came after it.
  Without this, an open editor's drawing from before an agent's edit could
  land after it (review round 2 H1b).
- **On open.** The editor read of the source session
  (`GET /api/files/{id}/source-session`) carries
  `thumbnailStale` when the card is older than the saved document
  (`ThumbnailStale`, Epo 2026-10-14): a saved change (`source_documents` with
  a stored state or rows) whose `last_edited_at`, which every checkpoint sets
  (an editor's save, an agent's edit, an Undo), is newer than 5 s before
  `thumbnail_captured_at` (`ThumbnailStaleSlack`: a capture claimed just
  after a change may have been drawn before an agent's update reached that
  browser; the slack costs at most one extra capture on a later open), or any
  saved change while there is no capture yet (the card is ingest's render of
  the upload). Once the editor's replica holds the document
  (`collaboration-ready`), such an open counts as one change (`opened`): drawn
  and uploaded at once when the editor may, else by the cycle's idle upload or
  leaving, once per session read (`openedOn`: a frame restart, or closing for
  View and editing again on the same session, adds nothing). The editor-only rule,
  the WebP checks and the 60 s interval apply as to any capture, and nothing
  retries. When several editors open the file, one claim wins; a loser whose
  cycle holds only the stale open (no local edit) ends it on its `429`
  instead of sending again at 60 s or on leaving. This covers an agent's
  edits, an Undo from a chat card and edits whose browser closed before
  capturing.
- An upload due while the room is still saving (or editing is paused) waits:
  the 60-second upload stays pending when the 10-minute mark finds the room
  saving.
- Failures are logged once (`Thumbnail capture failed`) and never retried: a
  failed drawing ends its cycle. A refused upload (a `429` included) is not
  sent again by itself, but its edits stay uncaptured, so the next upload (the
  one still due 60 s after the last edit, the next edit's, leaving) carries
  them. The card keeps its image until then.
- Leaving the file inside the app (View, another file, another page) uploads
  what was drawn the same way, from the capture's effect cleanup.

**Drawing** ([runtime](../src/office-runtime/thumbnail.ts)): in the runtime
frame, when its main thread is next idle (`requestIdleCallback`), never on the
keystroke or save path, from what the engine holds (pending input is not
flushed). 480 px wide, cut at 960 px tall, on white, WebP at quality 70
(`OffscreenCanvas.convertToBlob`); the canvas is released after encoding.
Chrome writes an sRGB ICC profile before the image (`VP8X` with the ICC flag,
`ICCP`), which Go refuses and browsers assume anyway, so the runtime keeps the
image chunk alone (`imageOnlyWebP`; 464 bytes smaller).

- DOCX (phase 2b): page 1 whole, as ingest stores it (a Letter or A4 page is
  480 x 621 or 480 x 679), from Print's raster of it: the editor's
  `renderPages` draws the page at twice its CSS size on the main thread, where
  the document's fonts are, from the display list the frames keep current, and
  the capture draws it down to 480 px (`imageSmoothingQuality: 'high'`; the
  default smoothing aliases text badly). `renderPages` draws every page, so the
  capture ends its loop after page 1 (`pageThumbnail`): no later page is
  rastered. Right after an edit the display list can have no pages until the
  edit's layout lands; `renderPages` waits for the newest list with pages
  (fork `usePagedList`), which also keeps Print from printing nothing then.
  The layout worker, its `relayout` request and frame queue are untouched.
- PPTX: slide 1 (`layoutSlide(0)` and `paintSlide`, as Print, with its
  pictures decoded once for the drawing), on the main thread, where the
  slide's fonts are.
- XLSX: the first sheet's top-left 800 x 550 sheet px at 0.6 scale
  (480 x 330, the cards' 16:11 panel: cards crop pages from the top, and
  painting cells is the main cost). The workbook worker builds the display
  list and a thumbnail worker of its own (`thumbnail.worker.ts`, ended with the
  capture, or on an error, an unreadable message or 30 s) paints and encodes
  it, with the system fonts it falls back to (the same at that scale). The engine draws only the active sheet, so the request
  names the first sheet (`onSheet`).
- XLSX edits count only on the first sheet (Epo, 2026-10-11: the card is the
  first sheet, which is stable for the user's visual memory). The runtime's
  `update` message says whether the edit may change the capture
  (`capture`, from the host's `OfficeCaptureScope`; always true for DOCX
  and PPTX), and only those start a capture cycle. The engine draws only the
  active sheet, so a click on a sheet tab while first-sheet edits are not
  drawn yet draws them before the switch, and a capture on another sheet sends
  that drawing. Leaving the first sheet any other way within 5 s of an edit
  ends that cycle with nothing; formulas on the first sheet that change with
  other sheets wait for its next edit.

Main-thread cost of one capture (production build, developer PC, 2026-10-11,
three runs): XLSX at most about 1 ms in one task (the worker's own paint and
encode take about 350 ms of wall time); PPTX `lecture.pptx` 2-3 ms; slide 1 of
`jp_llm2.pptx` (Japanese text) one task of 19-23 ms, the canvas
rasterizing its glyphs at the new size when it is encoded. Painted on the main
thread, the XLSX cells were one 40-55 ms task. DOCX (phase 2b, the same
setup): page 1 of `exchange-plan.docx` (a title page) one task of 14-20 ms, of
`long-handbook.docx` (a full page of text) one of 37-39 ms: the page raster at
twice its size is most of it, the high-quality downscale about 10 ms (the
default smoothing took 10 and 29 ms, unreadable). Captures are 2.5 and 7.1 KB.

The new key raises the tree event like any thumbnail change, so open lists
refetch and show it.

**Ingest after a capture.** Once a file has a browser capture
(`thumbnail_captured_at` is set), the browser owns its thumbnail: an ingest
refresh neither writes its page-1 key (`set_file_thumbnail`) nor shares a
reused file's key (`share_file_thumbnail`), and the key it rendered is queued
for deletion like any capture no row takes (decided 2026-10-11, review T3 S4).

Sources: [endpoint test](../server/internal/httpapi/thumbnail_capture_test.go),
[store test](../server/internal/store/thumbnail_capture_test.go),
[scheduler test](../src/features/files/thumbnailCapture.test.ts),
[runtime test](../src/office-runtime/thumbnail.test.ts),
[e2e](../e2e/editor/thumbnail-capture.spec.ts).

## Viewer captures

Files are view-only, so an edit never redraws a card: a file whose card is
missing (uploaded before thumbnails, never ingested, a failed render, a film)
or from before 480 px cards would keep it forever. So an editor's viewer draws
it (Epo 2026-12-08, "a simple thumbnail check on opening the file, non
blocking").

- The single-file read (`GET /api/files/{id}`) carries `thumbnailNeeded` for
  a caller with the edit role on a ready file that takes captures, when the
  card is missing, has `thumbnail_bytes` 0, or is an Office card older than
  its saved document (`store.ThumbnailNeeded`, `ThumbnailStale`'s rule).
  Only editors set cards, as only they capture edits; a viewer, link or
  public reader never draws one.
- The viewer draws once per open when its page is next idle
  (`captureOnOpen` in [thumbnailCapture.ts](../src/features/files/thumbnailCapture.ts),
  `requestIdleCallback`, at most 5 s), posts it to the endpoint above with
  fresh headers and refetches the file's read. A failure is logged once and
  dropped; the next open tries again. Opening never waits on it.
- Office (DOCX, PPTX, XLSX) in View: the runtime's viewers register a
  thumbnailer as the editors do: DOCX page 1 from the view's own page layout
  (none in the phone reading layout), PPTX slide 1, XLSX the first sheet's
  top-left while the first sheet shows. `useOfficeRuntime` asks for it once
  the frame reports `ready`.
- PDF: page 1 from the document the viewer already opened (pdf.js), drawn at
  twice the card's width and shrunk; image: the file decoded already shrunk
  (`createImageBitmap`); film: its first frame as the player shows it (the
  `<video>` once its first frame is decoded, a drawn film's poster or WebGPU
  canvas), waited for up to about 15 s ([cardDrawing.ts](../src/features/files/cardDrawing.ts)).
  A film whose first frame is blank shows that.
- Ingest renders new uploads at 480 px, so this fills what ingest did not and
  redraws old cards; it never replaces a current card.

## Canvas cards

A canvas's list card is its board (Epo 2026-12-08), drawn in the browser by
whoever may edit it and stored as a file's capture is:
`thumbs/{material id}/{sha256}.webp`, `materials.thumbnail_key` (a counted
blob reference, migration 0212), charged to the canvas's payer.

- `POST /api/canvases/{id}/thumbnail`, the same body checks, 60 s interval
  (`materials.thumbnail_captured_at`) and rate class as files'; only a caller
  who may edit the board's content (`canEditMaterial`: not frozen, payer not
  at its limit).
- `GET /api/canvases` signs `thumbnailUrl` per row (the hour-stable link; every
  row is a canvas the caller holds). Files › Canvas cards show it.
- The canvas read carries `thumbnailNeeded` for an editor when the card is
  missing, from before charged cards, or older than the board's last saved
  projection (`updated_at`, with the files' 5 s slack).
- The board draws it with the Office scheduler but less often, since its draw
  (encoding the board and decoding its SVG) is a long task (`CANVAS_TIMING`,
  Epo 2026-12-08, as tldraw renders a board after 60 s quiet and at least
  every 5 minutes): drawn and uploaded a minute after the last local edit, at
  least every 5 minutes while edits go on, and when the canvas is left in the
  app (`flush`); a closed tab uploads nothing, so the next open draws it
  (`thumbnailNeeded`), as it does once on open when needed. Remote updates are the
  editing peer's. Each upload puts its card into the cached canvas lists at
  once as a local blob URL (no stream event names a card), so no list is read
  again for it. A later list read carries the stored card's presigned link. The drawing is `drawBoardPreview`'s:
  everything on a workspace canvas, centred in the 16:11 panel (480 x 330) on
  white. Question boards (a question's canvas, a drawn sample, an answer
  drawing) never draw live for a thumbnail: each shows its stored picture
  (Epo 2026-12-10, [question-bank.md](question-bank.md)), which publishing
  redraws in its request when the picture's file is gone (Epo 2026-12-12,
  [mcp.md](mcp.md), Question canvases).
- A clone of a canvas takes no card; its first open draws one.

## Text previews on save

`files.preview {text}` of a text, code, CSV or TSV source follows every save
of its room, not only the next ingest (a workspace with auto-process off kept
the upload's text). The save path owns it (Epo 2026-10-13): once the file has
saved edits (a stored state or rows), ingest writes no text preview, and fills
it only for an untouched upload. Ingest locks the file row first and checks in
a statement of its own after it: a save locks that row before it writes its
state, so an ingest that waited on a first save sees it and leaves the save's
preview. The collaboration server reads the opening 600 characters
as ingest reads them (a UTF-8-sig text-mode read: a leading BOM dropped,
`\r\n` and `\r` read as `\n`, NUL removed; `Preview` in
[`text.rs`](../collaboration-rs/crates/sources/src/text.rs)), walking the
room's text only as far as the preview needs, and sends them with every text
checkpoint (`preview`), a direct agent edit's included. `SaveSourceCheckpoint`
reads the stored preview with the row lock it already takes and writes the new
one in the checkpoint's transaction only when it changed: an unchanged preview
costs no statement and raises no tree event; a changed one refetches open
lists, at most once per save (5 to 30 s apart while someone types). An Office
save carries none, and a preview of more than 600 characters, with NUL or
invalid UTF-8 refuses the save. Deploy the API before the collaboration
server, or with it: an older API refuses `preview` (422), which the
collaboration server reads as permanent
([runbook](deployment-runbook.md#0-release-flow-and-branch-policy)).

Measured on the developer PC (2026-10-13, interleaved, three runs): the
preview adds 5-10 µs to a text save's effects from the change (0.01-0.03 ms
in all for a 1-30 MiB file); in Go an unchanged preview costs nothing
measurable and a changed one about 1 ms (the file row rewritten) on a 12-15 ms
local checkpoint.

Sources: [store test](../server/internal/store/source_documents_test.go)
(`TestTextSavesWriteTheFilePreview`),
[parity test](../collaboration-rs/crates/sources/src/text.rs),
[ingest tests](../pipeline/tests/test_thumbnail.py)
(`test_ingest_writes_a_text_preview_only_for_an_untouched_upload`,
`test_an_ingest_waiting_on_a_first_save_keeps_the_saves_preview`).
