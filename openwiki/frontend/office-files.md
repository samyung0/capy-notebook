---
type: Frontend
title: 'Office File Viewing and Editing'
description: 'BetterOffice collaboration, durable source checkpoints, private PDF annotations and published source refreshes.'
tags: [frontend, office, wasm, xlsx, pptx, uploads]
---

# Office files

Capy Notebook uses its BetterOffice fork for modern Word, spreadsheet, and
presentation files. PDF stays on the PDF viewer, while CSV and TSV keep a small table preview alongside raw-source editing. An uploaded legacy `.doc`, `.xls` or `.ppt`
file is converted by the server to DOCX, XLSX or PPTX and renamed, and then
opens here like any other file of its new format
([Legacy Office files](#legacy-office-files)). Unknown
formats may be uploaded within the plan byte limit, but remain store-only.

| Format | View | Edit | Engine |
| --- | --- | --- | --- |
| XLSX | yes | yes | BetterOffice XLSX viewer/editor WASM |
| PPTX | yes | yes | BetterOffice PPTX viewer/editor WASM |
| CSV / TSV | yes | yes | bounded table preview and shared raw Y.Text editor |
| DOCX | yes | yes | BetterOffice DOCX viewer/editor WASM |
| PDF | yes | private annotations | React PDF over PDF.js |

Create cards open `/materials/:id` and Files cards open `/files/:id` through SPA router Links, as do dashboard recent rows and workspace file/material rows. Each item remembers its own View/Edit mode in localStorage (`capy.document.mode.<kind>.<id>`); an explicit URL mode wins, followed by the saved mode, then View.
Both routes use the workspace's `CenterContent` header and renderers, with
the app sidebar and a back icon. They omit workspace navigation and Move to
topic; a file's payer still gets Move to…. `FileModeControl` portals the file View/Edit toggle (the note's
`MaterialModeToggle`, labelled from lg) into that shared header while each
runtime retains its save and collaboration lifecycle. Text files have no Save
button: the room saves edits after a second idle, and Ctrl+S or leaving Edit
saves at once. DOCX, XLSX and PPTX use the two-row Office header
described under [Browser loading model](#browser-loading-model).
New standalone notes request Edit explicitly; dedicated quiz/study actions retain their existing behavior.

## Repository boundary

The fork is a Git submodule at `vendor/betteroffice`, pinned to a reviewed
commit from `https://github.com/samyung0/betteroffice.git`. Capy Notebook imports
source entry points from that exact commit through Vite aliases. Do not depend
on a moving branch at build time. The fork does not need to be published to
npm for this application: the submodule commit is the package/version boundary
and the generated WASM is built during a cold install.

After cloning Capy Notebook, initialize the submodule:

```bash
git submodule update --init vendor/betteroffice
```

`prebuild`, `pretypecheck`, and `pretest` run
`scripts/prepare-betteroffice.mjs`; `pnpm dev` and Playwright's Vite servers do
not, so run `pnpm office:prepare` first (browser E2E CI does). It installs the fork's locked Bun workspace
and builds the scoped DOCX stylesheet plus DOCX/XLSX/PPTX viewer/editor WASM artifacts, the fonts package's `fontpack.wasm` decoder (the fork gitignores it and builds it only with its `scripts/build-fonts-decoder.ts`, which office:prepare runs as `bun run build:fonts-decoder`; without it every packed face fails) and the headless checkpoint bundle. The fork builder verifies source/output fingerprints before reusing WASM; the decoder script always runs and cargo decides what is stale. A cold build
requires Bun 1.4.3 (CI's), Rust, `wasm-pack` 0.15.0, and `wasm-opt` from Binaryen. Existing,
intact generated artifacts are reused.

Frontend CI, browser E2E CI, and SPA deployment restore
`vendor/betteroffice/target/wasm-pack` and the decoder's cargo target
`target/fonts-decoder` through
`.github/actions/cache-betteroffice`. The cache key uses the fork's
`scripts/wasm-cache-key.ts` fingerprint plus runner OS and architecture and
the hash of `scripts/build-fonts-decoder.ts`, which the fingerprint leaves out. It
covers Rust sources, Cargo configuration, compiler/optimizer versions, build
flags, and WASM build scripts, so a compiler change can invalidate the cache
even with an unchanged submodule pin. Preparation still validates cached output
hashes and copies intact builds into the generated package directories; a miss
rebuilds normally. CSS, the checkpoint bundle, and the environment-specific Vite
output are rebuilt on each run.

**Pin bump checklist.** Every pin bump (and every `OFFICE_PROTOCOL_VERSION`
bump) raises the client protocol of source rooms in the same commit:
`CLIENT_PROTOCOL` to N+1 and `MIN_SOURCE` to N+1 in
`collaboration-rs/crates/server/src/protocol.rs`, `CLIENT_PROTOCOL` in
`src/features/collaboration/protocol.ts` (Epo 2026-10-16). Stale Office and
text editors then reload instead of saving with an older engine; the deploy
request names the bump ([plate-editor "When to bump"](plate-editor.md#when-to-bump)).
The fork's `bun run test:golden` (the DOCX/PPTX golden
seeds and `shared/office-checkpoint.test.ts`, then the XLSX golden seeds in
`crates/betteroffice-xlsx/tests/storage.rs`) must pass on the new pin; frontend
CI runs it inside `vendor/betteroffice` after the office build. A golden seed
hash that differs between the old and the new pin means the seed output
changed, so the bump ships in a [maintenance window](#maintenance-window).
`collaboration-rs/crates/sources/tests/seed_parity.rs` holds the server's build
to the same golden hashes for all three formats: this workspace enables
serde_json's `preserve_order` and the browser's WASM does not, so docx-parse
writes text-box and SmartArt paragraph JSON with sorted keys and every build
seeds the same bytes (Epo 2026-10-17). A seed change also regenerates the mock
checkpoints in `src/mocks/fixtures/` (`pnpm exec tsx
scripts/dev/seed-scenario-office.ts`).
Golden seeds cover a few fixtures; stored Office changes depend on every stored
base seeding the same bytes. Before deploying a pin to an environment, run the
seed check there: `office-maintenance seed-manifest` in the gateway container
lists every base a stored change names (format, base SHA, seed SHA-256, file
count, a signed base link), and `pnpm office:seed-check <manifest>` re-seeds each
with the new pin's engine (the collaboration server's `seed-check` subcommand). The signed links last 5 minutes, so build the
new engine first and generate the manifest right before the check. It exits 1 when
any seed hash differs; the pin then ships in a maintenance window whose reset
covers the formats it lists.
The Office parity checklists must also resolve on the new pin
(`python3 bench/parity/scripts/parity.py --check`, run by CI's `office_pin` job);
the bump commit regenerates `bench/parity/reports/PARITY-<FORMAT>.md` with
`python3 bench/parity/scripts/parity.py` ([bench/README.md](../../bench/README.md#parity)).
`--check` also fails while a committed report is stale. The fork's own CI
(`ci.yml`, `e2e.yml`) runs on every push to capy-ci; upstream's Office benchmark
(`visual-fidelity.yml`, without the README commit or render publishing) is
dispatched on capy-ci at each pin bump.
Until parser-tolerant XLSX binding lands, any change under `crates/xlsx-parse`,
`crates/xlsx-model` or `crates/betteroffice-xlsx` counts as seed-changing for
XLSX: a room binds to a fingerprint of the whole parse, which four golden
workbooks cannot vouch for.
The pin bringing the fork's capy/parity-docx work is seed-changing for DOCX
bases that hold SmartArt or `w:ruby`: a phonetic guide becomes one unit
carrying its run's marks, a drawn SmartArt shape carries its source XML, and
a SmartArt frame the parser cannot draw becomes a raw unit. The goldens hold
neither, so the seed check on each environment decides whether DOCX joins the
reset.

**The zip 9.0.5 pin.** `ooxml-opc`, the fork's only zip user, moves to zip 9.0.5
with its `unreserved` feature, so a member holding an Info-ZIP extra field saves.
A member holding a Unicode Path field (0x7075) is re-deflated on save instead of
raw-copied, since the copied field could rename the part on the next read
(upstream #2138, ported ahead of the second sync, Q650). Seeds do not change.

**The 0.5.1 pin.** The fork carries upstream's 0.5.1 (4e982c3ae) on Capy's
engines, with deck schema 6.0 (every PPTX seed changes, so every PPTX room
resets at deploy) and XLSX and DOCX seed changes the seed check lists. What
changes for a reader of this page is in the sections below; what deliberately
stays Capy's:

- DOCX: upstream's style rebase (#1606) is out, since a mark keeps its own font
  size (2026-10-06); legacy comment reply threading (#1706) and the three speed
  ports wait; a peer's typing in a table another peer deleted is lost on Undo
  until Capy's own room fix (#1530, Q549).
- XLSX: the auto filter stays in place on a row or column edit, in both the
  standalone engine and rooms (Q554, #1653 reverted); a room keeps one hyperlink
  per cell, as Excel does (Q555); Capy's reader index stays (upstream's #1623 is
  20 to 200 times slower per typed edit); recalculation is 4-5% slower than
  before, from 0.5.1's own take layers (Q556).
- PPTX: slide backgrounds wait for their own deck format change (Q505); a joined
  paragraph's lost hyperlink on save (#1508) waits for the save-fidelity work;
  a peer's edits to a deleted shape are lost on Undo until the room fix (#1506,
  Q549).

## Browser loading model

`office-runtime.html` is a second Vite entry rendered from the separate origin
configured by `VITE_OFFICE_RUNTIME_ORIGIN` in production. The app origin
fetches the protected file URL and transfers its `ArrayBuffer` to the runtime
through the versioned protocol in `officeProtocol.ts`; the runtime origin never
receives a file URL, Clerk token, or app cookie. Local development may use the
same origin. The runtime's first message, `initialized`, carries its
`OFFICE_PROTOCOL_VERSION`. A different version means a deploy replaced the
runtime or the app while the tab stayed open, so the host shows "An update is
ready" with a Reload button (`FileUnavailable` kind `outdated`) instead of
waiting for a runtime that ignores its messages. A host from before this check
still waits on its first mismatch. This check stays inside one tab; across a
deploy the collaboration server refuses an older host's source-room JOIN as
`collaboration-outdated` once the source minimum was raised: the session
stops, the view stays read-only (`set-capabilities` with editing off) under
the `outdated` save strip, and its drafts stay for the reloaded page
([plate-editor "Client protocol"](plate-editor.md#client-protocol-and-the-release-nudge)).

**Open path.** An Office file opens without waiting on the page around it
(`src/features/files/sourceOpen.ts`, `prefetchOfficeFile.ts`):

- **Route.** The workspace and `/files/{id}` routes' loaders start the View
  read (the file's link, `GET /files/{id}/links`) beside `GET /files/{id}`,
  for any file they name (Q875 A, `prefetchSourceView`). The row then says
  what it is for (`EarlyRead`): for DOCX, XLSX or PPTX the bytes follow the
  link, and the route starts the view's code (`officeViewChunks`), the
  workspace read whose capability decides Edit and, for an editor (not from
  the Trash), the editing session and the room token, which join the started
  open whichever mode the view then shows (Q608 A); for another file with
  bytes the link alone waits for its view; a row naming no bytes drops the
  read (one wasted link read, accepted in Q875 A). The bytes start as soon as
  the link or the session names them, once per SHA-256 for both parts (the
  link's `sourceSHA256`, the session's base); that download stops only once
  both parts have. A hover's preload stops at the file row. Leaving the file
  stops an open no view took, its link read and download included (Q884 A):
  the routes' `onLeave` names the file left and `onStay` the file the route
  now names (none once the file closes), through `prefetchOffice.ts`'s
  `leaveOfficeFile`/`stayOnOfficeFile`. TanStack Router aborts a loader's
  signal only while that load is still pending (a navigation that replaces
  it), never once the loader has run: not on a search change, a file switch
  or leaving, so the signal alone could not stop it. One started open waits
  at a time: a quick switch to another file aborts the earlier one (its
  download included), and a part nobody takes within 30 s is dropped. A file a mounted view already shows starts nothing (the loader
  runs again on every search change); leaving it before Edit took its part
  drops that part, so their shared download stops at unmount and a quick
  reopen downloads the base once (Q818 A).
- **View.** `FileViewer` mounts an Office view without reading its link
  itself, once the workspace capability is known. The view takes the started
  open's part for the mode it shows (`takeSourceOpen`), or starts its own. A
  View take leaves the edit part for Edit pressed within the 30 s, so the
  file never downloads twice in parallel; an Edit take drops the View read
  made at open, so a later View (the room turning read-only, a reopen) reads
  afresh. Every other file view (PDF, image, text, CSV, film, audio, the
  unsupported and legacy screens) reads its link through `useFileLinks`,
  whose first read takes the route's (`readSourceLinks`) while that link is
  unexpired, else reads its own; a refetch (Retry, an expired PDF link, the
  ingest end's refresh) reads afresh, and the view holds the file
  (`holdSource`) so the loader's reruns read nothing. Download reads its own
  link and bytes (`readSourceBytes`, `fileLinksQuery`), never the route's
  (Q818 A, the own-bytes Download line).
- **No Suspense hold.** A lazy component suspends on its first render even
  when its chunk is in, and React then holds the reveal 300 ms after the
  fallback shows (its fallback throttle), with the main thread idle. So the
  host's Office view and the runtime's viewers and editors read their chunk
  through `useLoadedChunk` instead of `React.lazy`: the view renders at once
  when its chunk is in (the route starts the host's import with the row, the
  runtime's boot its own), and while it loads the host shows `FileLoading`
  and the runtime its `PaneLoading` screen, drawing as soon as the code
  arrives (Q875 A, Q883 A: about 0.3 s each). In View the host's loader
  then stays over the frame (`OfficeStageLoading`, the same "Loading
  preview") until the frame reports its first paint, so an open shows one
  loader from the click to the first page or slide, never the frame's own
  loader or its viewer drawn empty while its engine downloads (Epo
  2026-12-07). A failed import throws to the
  same error boundary as before; the chunk forgets the failure, so the
  boundary's Retry loads it again.
- **Frame.** The runtime frame's URL names the format and the mode it opened
  in (`runtimeFrameUrl`), fixed for the frame's life (a changed `src` would
  reload it; the maintenance pause's drop to View keeps the frame opened for
  Edit). At boot the runtime starts that viewer's or editor's module and its
  engine (`src/office-runtime/prewarm.ts`): the DOCX viewer's worker (which
  loads its WASM at once), the DOCX editor's, the XLSX and PPTX viewers' and
  the PPTX editor's WASM, and for the XLSX editor a fetch that puts its
  workbook worker's WASM in the HTTP cache (keeping none of it); a PPTX frame also starts the faces
  any deck needs (every face for the editor). The `load` message still
  decides what opens; a head start that does not match it is dropped.
- **Early start.** A direct `/files/{id}` or `/workspaces/{id}?file={id}`
  open may carry `office=docx|xlsx|pptx`, which Capy's own links add when the
  file name says the format (`officeLinkHint`). An inline script the build
  adds to `index.html` (`vite-office-prefetch.ts`) imports the small entry
  (`src/office-entry.ts`) on those routes while the app boots;
  `officeStartup.ts` then puts a hidden frame for the hinted format in the
  page, so the runtime's code and engine load beside sign-in. A link without
  the hint starts the frame once the file row names an Office format
  (`prepareOfficeFrame` from the route loader). The hint and the URL's
  `mode` only pick public viewer code: the row decides the viewer (a wrong
  hint's frame is replaced, a non-Office row removes it), and the host sends
  bytes only after its normal checks. A View frame starts at once; an Edit
  one waits until the route knows the person may edit, and starts as View
  for anyone who may not (the Trash, a frozen account, files view-only), as
  the host shows them View (Epo 2026-12-17). The viewer's `OfficeFrame`
  adopts a matching frame with `moveBefore`, which keeps its browsing
  context (no second navigation), and the frame's `initialized` message,
  which may arrive before React mounts, is kept for it (origin and sender
  window checked) and replayed through the host's normal checks. The first
  viewer mount takes the startup even with no frame to adopt, so none is
  started after it; a browser without `moveBefore` mounts the frame
  normally. An unadopted frame goes when the file is left or switched, on a
  non-Office row or an error, at first content, and after 30 s. The shell's
  speculative Canvas downloads (`prefetchCanvas`) wait for that open
  (`afterOfficeEntry`): the frame's first paint, `ready` or error, a settled
  host (a failed read, an unavailable or outdated viewer), leaving the file
  or the 30 s release them; navigating to Canvas does not wait.
- **Edit.** The room provider is created right after the session and token,
  while the base downloads: the room's sync, a refusal or a recovery shows
  the document once its base is in, and the draft recorder writes a whole
  state only once the base is there (it is stored beside the rows). A base
  that cannot be read ends the session with the file error, as before; a
  session that opens into recovery (drafts of another lineage) stops the
  download, since recovery draws the edits over their own base. The token's
  arrival also opens the tab's collaboration socket (`CollabSocket.warm`,
  held 10 s for the room).
- **Connections.** The app page's `index.html` carries `preconnect` hints
  for the runtime origin (with credentials, as the frame loads) and the
  environment bucket (`crossorigin`, as the source bytes are fetched),
  from the build's `VITE_OFFICE_RUNTIME_ORIGIN` and `B2_*` values.
- **Prefetch.** The build lists the frame's files in the app page
  (`#office-prefetch`, `vite-office-prefetch.ts`): its boot (the entry, its
  static imports and stylesheets) and a deck viewer's code, engine and the
  two faces every deck loads. The app fetches them into the HTTP cache
  (`prefetchOfficeRuntime`): the boot once a workspace holding Office files
  is idle, the deck's files too when it holds a deck, and both when a file's
  route learns the file is Office. The runtime origin is the app's site,
  which Chrome keys its cache by, so the frame's own requests are answered
  from it; only credentialed no-cors fetches are, since the frame's
  same-origin requests are credentialed (an anonymous CORS fetch is cached
  apart; bench/app-load 2026-12-07). Each file is fetched once per page.
- **Frame boot.** The host's checks of the frame's messages
  (`officeRuntimeChecks.ts`: `isOfficeRuntimeMessage` and the menu checks,
  which check icons against the app's icon set) are a module the frame never
  imports, so the frame's boot carries no icon set.

**Source bytes on the device** (`src/lib/sourceCache.ts`, Epo 2026-10-17).
The bytes of an opened Office source (View and Edit alike), a text source's
edit base and a downloaded Office or text file are kept in the browser's
Cache Storage (`capy-source-bytes`), keyed by the SHA-256 the read names (the
file's link, `sourceSHA256`, for View and Download; the session's base for
Edit), so a reopen skips the download and a changed file (a new base) is never
served stale. The server records an uploaded file's SHA-256 when its upload
completes ([backend-storage-quota](../backend-storage-quota.md#reservations-and-clones)),
so the link names it from the first open, before ingest or a save; bytes a
link names by no SHA-256 are only downloaded, the device copy neither read nor
kept. Bytes are hashed before
they are stored (a download that does not hash to the named SHA-256 is not
kept) and again when read (bytes that no longer match are deleted and
downloaded again). The store keeps about 200 MB, least recently opened first
out, with its index (sizes, last use, owner) as one entry beside the bytes.
It belongs to the account that filled it: signing out, or another account
signing in, deletes it before any route loads (`AuthProvider`), which also
drops an open started for the previous account (`dropSourceOpens`); only a
store an account claimed takes bytes, so a download landing after sign-out
stores nothing. Private mode
or a failing store reads as a miss and the open downloads, silently. Offline
drafts come first in the origin's storage quota (Epo 2026-10-17): a file is
cached only when `navigator.storage.estimate()` says storing it leaves at
least 100 MB free (no estimate, in a browser or context without one, caches
nothing, as private mode does), and a draft write the quota refuses deletes
copies here, least recently opened first, one at a time until the draft
lands ([plate-editor "Offline editing and drafts"](plate-editor.md#offline-editing-and-drafts)).
Text views without an open session still render from the published file's
link.

**Kept View pages** (Q792 A, Q876 A, Q885-Q888 A, Q890 B-Q895 A;
`src/office-runtime/keptPages.ts`). A warm DOCX View reopen draws what the
frame drew for the same bytes; XLSX and PPTX keep nothing (Q890 B, Q891 B). The
record is a `pages/<sha>` entry beside the bytes in the same store, under the
same rules and scope (signed-in opens, share-link opens included; the budget,
the drafts' reserve, the claim at sign-out and account switch; a failing store
or record reads as a miss and the file is laid out as before). A file's pages
and bytes share their last use, so they stay and go together. The host reads
the record only once the file's link named its SHA-256 (`SourceView.kept`),
beside the bytes, and hands it to the frame in `load` (`kept`); a reader who
lost access gets no link and sees nothing kept. `load` also says whether the
host keeps a new record (`keep`, Q894 A): only for the bytes this View read
itself, under the link's SHA-256, and only when those bytes came from the
device copy or passed the hash check before caching (`SourceView.checked`,
Q893 A); after Edit's export or for a caller's own loader nothing is kept. Only
then does the frame build a record after a layout of its own and send it back
(`keep`), which the host stores under that SHA-256 (never one the frame names);
one record per SHA-256, the next layout overwriting it. A record names the
release that drew it (`RELEASE_SHA`; another release's is a miss, and a
build without one keeps nothing) and holds every page of a finished layout,
packed as Q864 packs them, the whole faces it painted with by name (they load
again from the HTTP cache and decode with the fonts package's decoder, Q886 A)
and its sliced faces' outlines, for page layout or the reading column of its
width (Q888 A). A hit in the same layout runs no worker: View's text layer,
screen-reader mirror, links, footnote copy, citations and Print all read the
pages. A resize into another layout, or Page layout, lays the file out again as
before and keeps that layout. A kept page that fails to unpack, wherever it is
drawn (screen, Print, copy), reads as blank, the frame sends `drop-kept` (the
host deletes the record, `dropKeptPages`) and lays the file out again from its
bytes as a resize does, so a Retry never meets the same record (Q892 A).

The page marks `kept-read` (`bytes`) when a record was read, and the frame
`kept` when it drew one.

**Timing marks.** Each realm marks its stages as `capy:office:<stage>`
performance marks (`src/lib/officeMarks.ts`), for UAT's measure lane and
later RUM; no telemetry is sent. Capy's page clears its marks when an open
starts and marks `open`, `session`, `token`, `base` (`bytes`, `cached`),
`provider`, `synced`, `load-posted` (`bytes`, `checkpointBytes`,
`initialUpdateBytes`), `runtime-initialized`, `painted` (DOCX View's first
pages), `ready` and `collaboration-ready`. The frame marks `runtime-boot`,
`load-received` (`bytes`), `chunk:<format>-<mode>:start`/`:end`,
`wasm:<module>:start`/`:end` (`docx-edit`, `pptx-edit`, `pptx-view`,
`xlsx-view`, and `xlsx-edit-fetch` for the cache warm-up), `fonts:start`/`:end`
(DOCX view, the first pages' faces) and `fonts:faces` (PPTX view); the DOCX
viewer worker posts `wasm:docx-view:start`/`:end`, `worker:open-start`,
`worker:first-layout-end` (the first pages laid out, or every page when the
body is laid out whole first), `worker:first-pages` and `worker:open-end` back
with its last message, and the frame marks them at the worker's times.

The runtime starts with a format-specific viewer entry point. XLSX/PPTX viewer
WASM omits editing, collaboration, undo, and save machinery; the DOCX viewer
does not expose those operations but still shares its one-time OOXML lowering
bridge with the editor. The React editor and editor WASM are imported only after
the user presses Edit. DOCX lowering runs in a disposable worker that terminates
as soon as it transfers the immutable display list, so its parser, transient
Yrs projection, and viewer linear memory are absent during ordinary reading.
The DOCX viewer builds that list from the engine's typed state, parsing the
display extras once, with measured text as the editor's joined glyph runs, and
shows it progressively (C6, Q790 A; Q801 B). It first lays out only the
body's first pages, as Google Docs does: the engine measures the body in
growing prefixes, with the whole body's floating zones so each block measures
as in the whole pass, until a prefix paginates two pages past the pages the
frame shows at the top plus one, never ending inside a keep-with-next chain,
next to a section break or inside a section with columns, and keeps those
pages (`layout_document_with_regions_first_pages` in docx-edit, used only by
the viewer). Their page-count (NUMPAGES) fields show the file's saved count.
A short file, under 40,000 characters of body text (where the first pages
came no sooner, about 25 pages of the bench's mixed text; Q822 A), a body too
short for that cut, one in columns from where it would be cut to its end, or
one holding a section break inside a content control or a shape wrapped on
an inside or outside margin, is laid out whole first instead; so are a file
opened from a citation and the pages a reading layout prints, which wait for
every page anyway (Q823 A). The viewer builds and posts those pages, then
lays out the whole body and builds the rest eight at a time, each batch once
its sliced faces hold its outlines; a first page the whole layout draws otherwise (the
real page count in its page-count fields) is posted again. The frame draws
each batch as it comes, so the page count and the scroll height grow until
every page is in, the fit taking the widest page of the whole document from
the first paint, and the pages are windowed from the first paint while more
are to come (Q804 A), then from 12 pages. A batch's outline chunks load while
the next batch builds; batches still arrive in order. A later page's list
marker that names a sliced face after an earlier page's family re-sends that
earlier page, so the final pages equal a whole build's; the mirror keeps
that page's elements and updates the changed attributes in place (Q803 B).
The frame posts `painted` at the first paint and again as the page count
grows (the host marks the first and shows the count so far), and `ready`
once every page is in; print and a citation's highlight wait for every
page, and the host's minute for a Print clicked before then counts from
`ready` (Q804 A). A file
opened from a citation posts no `painted`: the host keeps its loader until
`ready` and the file opens at the quote (Q802 B). The worker frees its WASM
after the last batch and goes. Since a view lays out once and never saves,
its engine skips what only an editor reads (Q880 A): the passes fingerprint
no measured blocks for a later pass, the font requirements collect each
story's blocks where they are lowered instead of copying them first, and the
seed (`seed_parsed_docx_for_view`) skips the walk of the fonts the package
names and the source-JSON round trip that keeps fields', controls', shapes',
charts' and text boxes' JSON in wire order (their stored strings list keys
sorted; every reader parses them). `fontpack.wasm` is built for speed
(opt-level 3, `wasm-opt -O3`), decoding the open's faces in about half the
time for 26 KB more.
Once every page is in, the frame keeps each page packed (Q864 A,
`src/office-runtime/docxPages.ts`): it loads fflate then (nothing on the
open's path; if that load fails, the pages stay unpacked, Q872 A), and at
idle time, in slices of at most 8 ms or the idle time left, writes each
page's JSON and deflates it (fflate's fastest level), about 39 KB a page
against 187 KB of objects on the 481-page bench file, and lets the page go;
the opening itself is unchanged, the far pages building their plain-text
copies from the pages as they come. A packed page is decoded when
it is needed and dropped after: painting and the positioned mirror decode the
pages near the viewport through a cache of the 16 used last
(`NearDisplayPages`), which decodes the page next to enter the window at idle
time (in the direction the window moved), gives a page leaving the window its
plain-text copy from what it keeps, and lets a replaced layout's pages go. A
far page's plain-text copy, a copy over far pages, a print (a page at a time)
and the reader's place for Edit decode it afresh; a cited open reads each
page for its quote as it arrives, and an open without a citation reads none;
a citation changed in an open file is searched for at idle time, a page
decoded and read at a time (about 1-2 s at 481 pages), and highlighted once
every page is read, the quote still unique in the whole file; a newer or
cleared citation stops the search (Q868 A).
A compact page's mirror keeps no reference to it (its positions never
shift).
Every editor and viewer WASM module grows its linear memory in steps as large
as the memory already is, at most 64 MiB (`vendor/betteroffice/crates/wasm-alloc`):
Rust's allocator alone grows it by the 64 KiB a request needs, and each grow
costs the browser time that rises with the memory's size (0.1 ms at 16 MiB,
1.6 ms at 512 MiB in Chrome), so a 248-page DOCX took 69 s to open in View,
54 s of it growing memory, against 16 s with the steps (Chrome on Windows,
median of three, 2026-10-09). Memory can run ahead of what an engine holds by
one step. A DOCX engine keeps copies of measured paragraph extents only for a
document with floating content (wrapped pictures, text boxes, floating
tables): only layout passes that measure around floating zones re-measure
every block, so only they read and store that cache, and every other pass
reuses the engine's retained measurements. A document without floats keeps no
copies (about 56 MB per engine at 243 pages before); one with floats keeps the
cache, so typing beside a floating shape measures only the paragraphs the edit
moved.
Viewer analysis reuses the already-open handle, so sheet/slide metadata does not
trigger a second parse. Every viewer and editor sends `ready` once its first
pages, grid or slide (pictures included) are painted, with the runtime's own
`timings` (frame start to `load`, `load` to first paint) for
`pnpm bench:office`; the host's loader stays over the frame until then (DOCX View
sends `painted` at its first paint and `ready` once every page is in, see
above). The DOCX
editor's signal is `docx-pages-presented`, the XLSX and PPTX editors'
`onFirstPaint`, once per opened file. An edit frame's `ready` leaves the host's
error state alone.

The DOCX editor lays pages out in a resident engine worker. Since the Q813
and Q814 pin the worker does every layout: the page records each pass and
adopts the worker's layout for its own readers (page indicator, comment
anchors), which may lag through a long run of fast edits until a pause; a
table of contents, which reads its pages at once, and every pass after the
worker failed lay out on the page. A pass over an unchanged input, such as a
web-font load, is skipped, in the worker and in the page's engine (Q813 A,
Q814 A, Q824 A). A peer's update
reaches the worker as it arrives; after the page's next pass the
worker lays the updates out as it lays out a keystroke (changed paragraphs
re-measured, changed pages rebuilt) and answers with a delta of the changed
pages. Frame requests run one at a time and a burst costs one request in flight
plus one more; every reply is applied in place, only the newest is rendered,
and a page whose positions only shifted keeps its mirror and content-control
overlay nodes and rewrites their position attributes (`data-doc-start`,
`data-doc-end`, `data-sdt-pos`) in place; a page with new content rebuilds them.
Charts, shapes and text boxes are named by their embed's yrs item and block
content controls by their child story (inline ones by their embed's item), not
by their position, so text typed before them leaves their layout equal and the
layout settles after the edited page (Epo 2026-10-24, Q351). A block control's
widget finds its control by that story. The main thread's position projection
(display positions to stories and paragraphs) follows typed text in place: one
transaction that only inserted text into one story moves the positions after
it, and any other change reads the stories again. A request's timeout
starts when the worker begins it; a request the worker never starts gives up
after 60 s. Either way the main thread then takes over, and editing continues on
the main thread's frames rather than failing the editor. Range and caret queries
read only the pages a range touches, and a query object superseded by a newer
layout answers from its current shifted pages. The query facade keeps no
whole-list JSON once the layout module's store holds the parsed list (24 MB at
62 pages, 52 MB at 243); a query that falls back to JSON serializes the list
again. In documents over 12 pages the
screen-reader mirror under the canvas is positioned only for pages within two of
the viewport; the others get a plain-text copy (roles, links and language kept),
swapped in at idle, so screen readers reach the whole document while scrolling
stays cheap. That copy is built from the display list's joined glyph runs, one
text node and one link per run where the positioned mirror keeps one per
character, split per cluster only where a clip hides part of a run (a 62-page
document's far pages hold 1,426 text nodes instead of 101,763). It has no
`content-visibility`, so an accessibility client started after the document
opened still reads far pages; the check with a real screen reader and
find-in-page comes at the end of the rust round (Epo 2026-10-11). The positioned mirror follows the viewport only once the scroll
has held still for 300 ms, so pages that scroll past keep their plain text.

The XLSX editor keeps its workbook (the engine and its Yrs document) in a
dedicated worker, one per open file (`openWorkbookWorker` in
`@betteroffice/xlsx`, `packages/xlsx/src/worker/`); the runtime's main thread
holds no copy. The editor talks to it through an async proxy whose requests run
in the order they are posted, and the replica the runtime hands the host is
that proxy: peer updates are posted to the worker, its local updates come back
before the reply of the request that made them, and `encodeStateAsUpdate`
answers once every earlier request has run. The worker draws frames: the
display list of the scrolled window plus everything the chrome reads at once
(sheet info, the editable text of every non-empty drawn cell, read in blocks
under the engine's 100,000-cell range cap, the focus cell, the selection's
formatting and merges, read again only when the selection or the workbook
changes, history, proposals), one request in flight and a view change meanwhile
asked for again at the next animation frame. The main thread
paints the frame and places the selection, the open cell edit and the remote
cursors from that same frame in one commit, so a peer's frame never moves them
off the pixels. A committed cell input is drawn over its cell until the
worker's frame shows it. Every change the editor makes names the active sheet's
id and runs only while that sheet is still the active one, so a peer's sheet
removal or reorder that reaches the worker first drops it (a draft is dropped,
as above) rather than landing it elsewhere. Bold, italic and strikethrough flip
from the range's state when the worker reaches them. A display list reuses the
grid geometry the sheet info memoized: building one walks every cell for row
autofit (130 ms native on a 50,000-row sheet). A change the host makes through
the editor's `handle` repaints like the editor's own. Closing or swapping the
file while it opens ends its worker at once, and a browser without module
workers gets an explicit open error, with no main-thread fallback. Print pages
take one display-list request per band, so a change that lands while they are
drawn can show on some pages and not others.

DOCX view mode (`DocxDisplayListViewer`) makes that mirror its text layer, as a
PDF viewer's: there is no second copy of the text. The positioned mirror's text
is transparent and hit-testable (a text cursor over text) and is painted only
while a selection exists, so reading and scrolling paint nothing new; the
selection is the editor's blue, `rgba(66, 133, 244, 0.3)`, on the white page in
both themes. Far pages keep the invisible, pointer-inert plain-text mirror.
Headers, footers, chart labels, repeated table header rows and runs clipped out
of their row (a row split across pages repeats its cut line, which is not
painted, and an exact row height can hide text) are not selectable; the mirror
hides those clipped runs from screen readers too. Body, footnotes and endnotes
are separate stories, as in Word: a selection keeps to the story it starts in
(its anchor), so a body selection neither highlights nor copies note text and
one started in a footnote copies footnote text only. Cmd/Ctrl+A selects the
body (the document's pages, not the frame), or every footnote (endnote) when
the selection is in one. A press on empty page area clears the selection.

Each glyph cluster is its own positioned run, so
`packages/docx-react/src/components/textLayer.ts` rebuilds what the browser
would get wrong. Copy (Cmd/Ctrl+C and the context menu's Copy, through the
`copy` event) writes plain text as the editor copies it: paragraphs and line
breaks as newlines, tabs as tabs, fields as their shown text, list numbers and
bullets as shown followed by a tab (Symbol and Wingdings markers as the Unicode
character the fonts' tables map them to, such as ✓ or ➢, otherwise •), table
cells tab-separated and rows on their own lines. Tabs and line breaks come from
the display list (`tabsBefore`, `breaksBefore`, `tabsAfter` and `breaksAfter`
on runs, so a tab ending a line or paragraph is kept), not from gaps in the
runs' document positions, which hidden text and content-control edges also
leave; a tab leader's dots copy as the tab. Double and triple click select the
word (`Intl.Segmenter`) and the paragraph's part on that page. Far pages are
copied from a positioned mirror built off-DOM at the same text offsets. A page
holding a selection end (or the caret a drag starts from) keeps its positioned
mirror when it leaves the viewport until the selection lets go of it, and while
a mouse or pen drag is held the page window moves at once (no 300 ms settle),
so an auto-scrolling drag keeps extending the selection; a touch press pans, so
touch scrolling keeps the settle. A left click on a mirror link does nothing;
hovering shows its URL and right-click offers the browser's link menu (new tabs
are blocked by the frame's sandbox). Copied text is what the pages show: a
table row split across pages copies as two rows, rows set to an exact height
that hides their text copy nothing, and a vertically merged cell's continuation
adds no empty cell.

Viewing shows the file's own bytes (Epo 2026-11-30: saved edits are not
shown; the only ones were old UAT test data). View mode reads the file's link
(`GET /api/files/{id}/links`), as a PDF view does, for a live file and for one
opened from the Trash, and opens the bytes directly; no editor engine loads
and no source session is read. The view is not live: it reflects the file at
open, and a reopen or revision change reads again.

Text and CSV/TSV sources follow the same rule. With no open session (a fresh
open in view mode, or the drop to view after a storage or frozen refusal)
`SourceTextView` previews the link its file view already read; leaving Edit
keeps rendering the open session's shared text, whose edits the leave just
saved. Download saves the same bytes. Materials render their projected
content.

Workspace and standalone file pages read `?mode=view|edit` on entry and update it after accepted toggles. Leaving Edit updates the URL only after checkpoint/export succeeds; failed saves keep Edit, its URL and the saved mode. Text/CSV sources use the same URL contract. A PDF has no mode: its marks are private, so their tools are always on (Epo 2026-11-24).

View and edit use separate iframe lifetimes so the browser can reclaim each
WASM realm. Entering Edit replaces the viewer iframe. Leaving Edit keeps durable
shared changes and previews the exported current replica. The DOCX editor's
export (this preview and edit-mode Download) rebuilds every story (body,
headers, footers, notes) from the replica on each export, as the server's
export does, so co-editors' and earlier sessions' edits are always in it; the
replica's projection memo reuses the stories nothing changed since the last
export (`documentFromYrs` in the fork's `useYrsCoreSession.ts`). Saving requests a database
checkpoint receipt and keeps the editor mounted. The workspace keeps the viewer
under one parent at every breakpoint, since moving an iframe reloads it, so
resizing never reopens the document. Ordinary metadata refetches do
not recreate an active editor, and a publication leaves it alone (Deferred
publication below). Only a maintenance handoff (or a discard's epoch reset)
replaces its base, and a saved editor then swaps renderers instead of showing
a reload banner (Epo 2026-10-22, the [room swap](#room-swap) below); the new
epoch opens with empty Undo/Redo. Starting Edit from a PDF citation creates
the editor directly without warming the native Office viewer.

### Room swap

`OfficeSwap` (`FileViewer.tsx`) keys each view (`DocxView`, `SheetView`,
`PptxView`, each with its own frame and source session) by generation. When
the view on screen learns of a newer epoch while saved (`replaced` without the
maintenance pause: a handoff's `source-epoch-changed` or a token naming
another epoch), `useOfficeRuntime` reports it (`swap.onReplaced`) and it
stays as it is, paused (read-only and selectable, as any pause), reporting no
status any more; a second view opens the new epoch in a slot beside it,
`invisible absolute inset-0` and `inert`, out of the header but for its status
(`OfficeSlot` gives it no mode control, menu or header-action targets; the
replaced view leaves the avatar group and the floating bar's inset to it).
The header shows the building view's status as a first join's (Epo
2026-10-23): Reconnecting until it takes the screen (`swap.building`), with a
slowed open's line; Offline and an error as they come. Any answer settles the build: painted with its
replica ready, or the server's answer (refused, unavailable, outdated, an
error, recovery), which then shows in place of the paused view. When nothing
arrives it waits as a first join does. Every join, first or after a reload,
has 30 s from its start (Epo 2026-10-23; `RECONNECT_GRACE_MS`, one
`roomReconnector` watch from `started`, which `useSourceSession` arms before
its session request): a hung source-session request, a JOIN never answered
on the open socket, an Office view whose frame never reports its replica
ready (the join ends at `collaboration-ready`, a text view's at the room's
first sync), or a dropped connection errors at `onStuck`, which settles the
build and unmounts the paused view. Offline, and an open waiting on the open
budget, wait without a timeout, as a first join does. On settling, the host asks the replaced
frame where its reader is (`position-request`, answered by `position` within
a second, else nothing) and gives it to the new one (`set-position`, answered
by `position` once the editor is there, which the swap waits for): DOCX the
scroll offset, the first body paragraph showing at the top by `w14:paraId`
(its fragment by first line, from the page mirrors' `data-para-id`) with its
distance below the top edge, and the selection by paragraph id and offset;
XLSX the sheet by id and the selected cells; PPTX the slide. Every answer
carries the frame's zoom (Office protocol 15), which an editor's `set-position`
applies first (DOCX levels, not a fit; XLSX's listed levels; PPTX any), and
the next view opens at the zoom the view on screen was at, which `OfficeSwap`
keeps beside the ribbon tab (the 2026-10-06 zoom line). Viewers answer too,
for the editor after View (Q608 A): DOCX View with the same scroll offset and
top paragraph, its text-layer selection by body paragraph id and offset (View
lays out the editor engine's seeded state, so a run's positions are the
editor's: the offset counts from one past the paragraph's first fragment's
start; notes, headers, table cells and text boxes give no selection), XLSX
View the sheet by name (its sheet ids follow the opened file's order, not the
room's) and the selected cell, PPTX View the slide. Yrs positions are not
used, since the new epoch has new ones. BetterOffice going read-only and
a document's first frame never move the view (Epo 2026-10-22; fork
`layoutPassOrigin`, `shouldScrollCaretIntoView`): a layout pass nobody
scheduled is laid out as a peer's and a session's first caret pass never
scrolls, so the paused view (the maintenance pause's too) stays where its
reader is and answers from there. Reader actions keep the caret in view
(Epo 2026-10-23): a header or footer save and the hidden-text toggle lay out
as a local pass, and a resident edit's caret pass counts as local, so forward
Delete or a collapsed Ctrl+B still brings an off-screen caret into view. The
DOCX editor sets the selection first, waits two frames for the caret's own
scroll into view, then sets the scroll offset and, a frame later, puts that
paragraph back at its height. The new slot then loses its hidden classes (the
frame is never moved, which would reload it) and the replaced view unmounts. A
hidden tab or a phone (below sm, one frame) swaps at once: the position is read
first and given to the new view once it has painted; a tab hidden during the
build does the same (review L2). Only the maintenance
pause keeps the paused view under its banner (`SourceReplacedBanner`, Reload
reloads the page); text sources keep the newer-version banner.

The parent owns the room provider and Y.Doc. The isolated iframe exchanges
raw Yrs updates with that parent through a versioned message protocol, and waits
for provider sync before restoring its replica. The iframe receives base bytes
and shared state, never an authentication token or protected source URL. An
edit `load` names the session's Yjs client id (`collaboration.clientId`,
Office protocol 13), the one the room assigned the parent's Y.Doc, and the
replica writes under it; a DOCX load also names its resident layout worker's
(`collaboration.workerClientId`, Q219), which the worker writes under, and
a DOCX edit load without one fails explicitly (Q226 L4); the parent applies
the replica's updates as its own
(`applyOwnUpdate`), since the room admits a session's changes only under its
assigned id ([plate-editor](plate-editor.md#client-ids)).
Cursors cross the same way: the editor's own goes to the room's awareness and
the co-editors' come back under the names the room's presence gives them
([plate-editor](plate-editor.md#office-cursors)). Input in the frame reaches
Capy's idle close as an `activity` message ([plate-editor](plate-editor.md#idle-close)).
A DOCX or PPTX replica takes the room's updates as they arrived, not the
parent's Y.Doc events ([Undo of what a co-editor changed](#undo-of-what-a-co-editor-changed)).

The parent's Y.Doc runs no formatting cleanup, matching yrs in the DOCX and
PPTX editors (`docx-edit`, `pptx-edit`) and the room. Stock Yjs, after every remote update to a text with formatting,
deletes the redundant format markers it leaves in a new local transaction,
which the provider and the iframe relay would send on. Yjs 13.6.31 carries a
Capy pnpm patch (`patches/yjs@13.6.31.patch`) that skips that cleanup for a
doc built with `meta: { formattingCleanup: false }`. `sourceDocOptions`
(`src/features/files/sourceProvider.ts`) sets it for an Office session's
document, a recovered draft group of an Office file, and an Office room in the
mock collaboration service. The stress bench's Office peers and the UAT
journey that re-exports a stored Office state build theirs with the same
option. Text sources and notes keep the cleanup.

Each format accepts exactly one fork-owned state schema and rejects every
other; there are no migrations. Office editing state stores only what users
changed, over the fingerprinted source that every open requires:

- DOCX seeds under a fixed client id, so seeds and baselines are
  byte-identical. Source images are `media:<part>` references into the source
  package, resolved at lowering; an inserted image keeps its data URL until the
  next publication rebases it into a reference. Charts and drawings the model
  cannot draw (`w:pict`, `w:object`, `mc:AlternateContent`) travel as raw XML
  and export unchanged until edited, as do SmartArt frames (drawn from their
  diagram parts) and phonetic guides (`w:ruby`, shown as their base text in
  their run's formatting, one unit the caret steps over, the run's `w:rPr`
  saved with them). The bullet and number buttons write the two `w:num` ids
  after the source's, and the export defines each id a list paragraph uses
  that the numbering lacks as the kind the editor shows (`listIsBullet`), in
  the numbering part its relationship names (written afresh when missing or
  holding no element; a part in another encoding or with another root refuses
  the save rather than lose its definitions), and with either button id the
  other, so lists rebased across a publication keep their kind (Epo
  2026-10-13). A `w:num` with no abstract numbering draws no list.
  A comment range covers the same content
  from one publication to the next within the story it opened in: the seed
  gives each unit inside a range to every comment open there (another
  comment's reference mark only when the range goes on past it), and the
  export writes range and bookmark boundaries at those story units. Page and
  column breaks are units in every story, so boundaries beside them land
  exactly; a comment opening before a paragraph's leading break covers the
  break, and an editor comment starting exactly at a page break saves starting
  after it, as at a table. Where a range cannot be written exactly it settles
  after one publication:
  - Markers Word nests in a hyperlink, tracked insertion or deletion, inline
    content control, simple field or complex field result move to that
    container's edges at seed (start before, end after). Inside a field
    result they move to the field's edges. An editor boundary inside a
    hyperlink or field moves to its edge the same way, so the comment widens
    to hold it whole.
  - A range crossing into or out of a table or block content control covers
    only the story it opened in and closes at that story's end. It keeps a
    single reference mark: the export generates one only for a comment with
    none anywhere in the document.
  - An editor range starting or ending exactly at a table saves at the start
    of the next paragraph.

  Comments spanning several stories are unsupported, since the editor cannot
  create them. An editor save (download, view bytes) adds reply markers only
  to replies that have none of their own.
- XLSX (schema 8) keeps the sheet topology plus per-cell overrides keyed by
  stable identity; unedited cells come from the source. Pending effects are
  read off the overrides (`xlsxPendingEffects`: one per changed cell, per row
  or column insert or delete, per formatting range), so XLSX keeps no stored
  baseline. A publication rebases later edits as overrides over the export and
  fails explicitly when the result does not reproduce the latest workbook. An
  array formula keeps its `t="array"` range only while its anchor cell still
  holds its original content; otherwise it saves as a single-cell formula.
  A row or column insert or delete also moves note and threaded-comment
  references, note shapes (VML), picture anchors and protected ranges (whole
  rows and columns too); a note or thread on a deleted cell goes with it, and
  a protected range deleted whole is dropped. A note drawing that is not
  well-formed XML is written back unchanged while its notes move, so Excel
  may show a moved note's box at its old cell; a comments part that cannot
  be parsed fails the save.
- PPTX keeps no parsed package or media in Yjs: both come from the source
  package. Inserted pictures stay binary on their shape until a publication
  writes them into the package. Comments live in `pptx:comments`.
  Objects the editor does not model (charts, SmartArt, video, audio,
  equations) keep their markup, parts and relationships on an edited slide.
  Deleting an animated shape, a video or audio drops, in one linear pass, its
  time nodes, the triggers it was, what waited on them and orphaned build
  entries, and `p:timing` once nothing is left. An equation (math in
  `mc:Choice`, its picture in `mc:Fallback`) moves in both branches and
  refuses text edits with `EquationTextError`, which the runtime reports as
  the `equation-text` notice.

Every export is well-formed XML whatever the state holds: the DOCX, XLSX and
PPTX writers drop the characters XML 1.0 cannot carry (controls other than
tab, line feed and carriage return; U+FFFE, U+FFFF) from everything they
write, text, attribute values and shared strings alike. A typed or pasted
character of that kind, or one an import brought in, therefore stays in the
editing state and is missing from the saved file. Each writer has one place
for it: DOCX every XML part the save writes (`Package::set_text` in the
fork's `docx-parse/src/serializer/s13.rs`, which covers raw-XML replays too),
XLSX every part it generates (`xml_chars` in `xlsx-parse/src/xml.rs`) and its
chart rewrites (which refused such a character before; Epo 2026-10-15), PPTX
its one XML
escaper (`escape_into` in `pptx-parse/src/xml.rs`). Parts kept byte for byte
from the upload are not rewritten.

A publication rebases the edits saved after its capture onto seed(export) in
every format (`rebaseOffice` in `vendor/betteroffice/shared/office-checkpoint.ts`),
so the rebased state is stored as its change over that seed and its effects
come from the export's derived baseline. XLSX replays them as overrides. DOCX
and PPTX (`vendor/betteroffice/shared/office-rebase.ts`) apply the later edits
to the captured state, record the resulting Yjs changes and replay each at the
same place in the export's seed: texts are aligned unit by unit (UTF-16 code
units and embeds), entities are paired by place (DOCX stories, tables, rows,
cells and paragraph ids; PPTX slides, shapes, stories, paragraphs, and
comments by slide, author, text and time), DOCX comments by the numeric id the
export writes for them (`commentOoxmlIds`), and an entity created later whose
id the seed already uses is renamed. A DOCX comment anchor the later edits
wrote lands through the alignment of the latest story with the rebased one,
made once per story in a rebase. The reference field the export writes at the
end of a comment made in the editor is a seed unit the later edits never
held, so the alignment treats it as transparent: text typed or deleted beside
it lands beside it, a later delete that spans it deletes it too, and an
anchor may span it. A comment the later edits removed takes its reference
field with it, as removing it in the editor does (removeComment deletes the
comment's reference fields), since an export drops a field that names no
comment. Undo covers the comments root with the stories, so Ctrl+Z after
removing a comment restores it with its field. Such field units are also left
out of the DOCX effects baseline,
where the comment's own entry carries the change.
The rebase fails explicitly when a later edit or such an anchor touches
content the export wrote differently, when a restored slide, shape or
paragraph needs source XML the export dropped (Undo of a deletion made before
the capture), when the rebased text and image effects differ from the
saved ones (DOCX comments compared by author and visible text, since the
export adds the body's reference run), or when the editor's render bridge
refuses a rebased DOCX story (text or a field ahead of a table or content
control in one paragraph slot): the rebase runs the bridge over every story
of the result (`assertDocxRenders`). A DOCX rebase never re-pairs the projected
links and fields of a field result (a table of contents' entries, a REF field's
link): each child in the latest state must land in the rebased state in the
same field and result slot, one to one, or the rebase refuses. So text typed in
such a child after the capture lands only when the export's seed numbers its
field as the capture does (a bookmark hand-off renumbers the surviving
paragraph's fields as the seed does); text typed at a link's end stays in that
link, so a captured slot holding two links lands exactly. A DOCX rebase also
refuses when an edit after the capture touches a comment that would cover
other content than in the latest state (a range typing reversed covers what lies
between its ends), when a comment would lose both its range and its reference,
when a restored field would lose its separate or end in a later paragraph, and
when the capture's save wrote a new comment's reference ahead of breaks that
open the latest paragraph or a bookmark sits right before such a reference.
Comment boundaries meeting at one point save ends, then empty ranges, then
starts, so direct and rebased saves order them alike. A DOCX rebase also refuses when text
follows breaks that open a paragraph after another paragraph and the rebased
state reads those breaks as leading it while the latest state does not
(`assertBreaksLead`, aligning the two afresh; bookmarks at the breaks count
as the render bridge and the save count them): the capture's save can write a
comment's reference after such breaks, so landing there would differ from a
direct save (`bun run test:matrix` in BetterOffice classifies these
rebase outcomes across breaks, comments next to breaks, fields and Accept/Reject
all against a committed baseline; run it before landing Office changes). Any
failure while landing the later
edits is a refusal (`RebaseError`). A refusal (an error the engine raises
with the `Office rebase:` prefix, including XLSX's) is terminal and leaves the
file due again. A deferred publication rebases only in its rebuild, which
records the refusal and stops (see Rebuild below). A publication that rebases
at once (maintenance) is answered with 422, and the ingest worker
fails the job with the refusal (attempt error code `office_rebase_refused`)
without retrying it or sending the workspace a failed progress event. The saved edits stay on the old base and the file stays
due without a `refresh_error` (its desired checkpoint moves to the latest), so
a fresh publication captures them after the usual quiet period; the capture
holds every saved edit, so only edits saved during that publication can be
refused again. An export-only publication's refusal returns the file to the
scheduler the same way. Any other engine error (a trap, a timeout) answers 500
and the job retries. The check does not verify formatting, which is accepted: DOCX
visual effects are left out because an export writes some formatting its own
way, and PPTX visual effects (shape geometry, layout, text formatting) are
compared only by their count and operation, since they carry no values. UAT reproduces a refusal deterministically: with
`COLLABORATION_UAT_PUBLICATION_HOLD=true`, a publication (text or Office)
waits after its capture, before it reads the latest save, while its file's name
contains `[hold-publication]` (at most 60 s, then it fails with 503), so a
journey can save an edit in between; the deferred publication then completes and its rebuild refuses
that edit ([deployment runbook](../deployment-runbook.md) §12.2).

Every DOCX page and column break is a story unit in every story (body, block
content controls, table cells, headers, footers and notes), seeded and
exported in its place, so inserted breaks are saved, deleted ones stay deleted
and edits after a capture land beside them exactly. A break that opens its
paragraph's text is flagged `leading` (this replaced the `pageBreakBeforeRun`
paragraph attribute): the save writes it as the paragraph's first run, and the
editor keeps the paragraph's space-before after it only while text follows,
as the saved file does. A paragraph whose text ends in a page break (Enter
right after a mid-paragraph break, or deleting the text after one) keeps its
mark on the break's page, as Word does when the file does not set
`splitPgBreakAndParaMark`: the last text part runs to the mark
(`flush_paragraph_parts`), the next paragraph opens the next page, and a
caret at the mark sits after the text (`caret_rect` in
`docx-layout/src/hit.rs` places a position nothing paints after the text
before it). The parser does not read `splitPgBreakAndParaMark`, so a file
setting it still lays out Word's default way. Copy follows the units: after
Enter right after a mid-paragraph break, edit-mode copy writes the break's
newline and the paragraph mark's, an empty line the reopened file (break on
the next paragraph) does not copy (accepted, 2026-10-08). The seed moves a file's page
break after a paragraph's last text onto the next paragraph's slot, which
lays out the same, so the editor and the reopened file look alike while
their units differ (the toolbar's break opens the next slot and saves as the
previous paragraph's trailing break, so the seed keeps reading such breaks
that way). Other breaks that open a paragraph slot are written as trailing
breaks of the paragraph before it. A break with no paragraph
before it and no text to lead (a story's start, right before a table) saves
as a break-only paragraph of its own, and an insertion there after a capture
refuses the rebase; a text-less paragraph whose breaks end in a column break
keeps them, and once text follows they lead it, so the editor shows its
space-before at once. A column break that a comment boundary precedes stays in
its own paragraph instead of closing the one before it. Mid-paragraph breaks stay between their surrounding text after
typing, Enter, Accept/Reject all and publication, including breaks inside
links, inline content controls and tracked changes. The render bridge splits
an inline break into paragraph fragments while keeping one editable paragraph
and one list number. Each fragment after the first gets its own layout block id
(the paragraph's id plus `#n`; `n` steps from the part before by the page and
column breaks between them, at least one, so a gap holding only shapes or
charts steps by one), since layout, painting and the resident
display look measured blocks up by id; the text after the break starts at the
top of the next page or column at the paragraph's left indent, without
first-line or hanging indent, space-before or number, as Word continues the
paragraph there. The paragraph's space-after and a tracked paragraph mark's
pilcrow stay on its last part. A paragraph an in-flow chart splits gets the
same per-part ids. Copy puts a newline at each break in view and edit mode,
as at a soft line break, so two breaks in a row copy two and a soft break then
a page break copies as two soft breaks: the editor's `yrsSelectionText` writes
one at each break that text comes before in its paragraph (a break opening the
paragraph follows the previous mark's newline), view mode one for each step in
the part number (`textLayer.ts`), and the editor's copy stays not plain text,
so ⌘X over a break only copies. An inline chart paints on a line of its own:
a gap between two parts holding only charts copies one newline in both modes
(`yrsSelectionText` writes it before the text after the chart), and beside a
break it adds none; a chart opening a paragraph counts as no text before a
break. Other inline shapes copy nothing in edit mode, while view mode copies
one newline for a gap holding only them. Enter at the
start of a heading after a trailing column break puts the empty line after
that break, even if the preceding text changed.
A bookmark opening before a paragraph's leading breaks stays before them, and an empty
list item before a leading break keeps its number. Tracked breaks keep
`w:ins`/`w:del`. The toolbar offers a page break only outside table cells,
headers, footers and notes, as in Word; breaks the file has there are kept.
An AI `replace_text` treats the breaks a paragraph opens with as outside its
replaceable text: inspect lists the paragraph with the text after them, and
the replacement lands after them. A comment over a heading its break opens
keeps covering that break after the heading's text is deleted, in the direct,
rebased and publish-then-edit saves alike, and a comment ending before or at
a leading break keeps every break in place: when such a comment has no
reference mark yet, the save writes its reference after the breaks, so Word
anchors its note on the heading's page.

Word-authored reference marks before leading breaks leave those breaks at the
paragraph start. Draft exports place reply references after the leading breaks
too. Comments starting at the heading's text keep that start across captures,
and a source reference in the next paragraph does not move its range. Comments
added after a capture and ending before a trailing break keep excluding it in
both direct and rebased saves. Empty-comment behavior is the same in body text,
table cells, header cells and endnotes when tested with the same session ids.

BetterOffice builds with a patched yrs 0.27.3 (`third_party/yrs`, through
`[patch.crates-io]`) carrying fixes until a fixed yrs release exists; the
fork's `THIRD-PARTY-NOTICES.md` and the root `Cargo.toml` patch comment list
every patch. Its
`clean_format_gap` counts a map embed (a field, paragraph mark or break) as
content, as JS Yjs does, so a delete before a field no longer spreads the
deleted text's link and field marker onto the field. Without it, one Backspace
at the end of a table of contents' first entry removed the whole TOC field from
the saved file. Its `follow_redone` keeps the offset into an item Undo or Redo
restored, as Yjs's `followRedone` does, so a position inside restored text
stays on its unit and an Undo after delete, Undo, Redo removes only its own
step. One edit writes its format items in key order (the attribute map's hash
order differs per replica, so concurrent edits beside them integrated
differently), and a transaction's update and events read its insert set
instead of before and after state vectors, so applying a peer's keystroke
costs the same however many clients wrote the document. Placing an edit
(`find_position`) takes each item's length as its UTF-16 length instead of
counting its string again (speed round 2026-10-22). A decoded item of values
reserves its declared length only up to the bytes left in the input
(`Decoder::remaining`; a decoder that does not say reserves nothing), so its
`Vec` holds no spare slots: grown from empty, a map value's one entry kept
four, 2 to 15% of every room's heap ([room memory
report](../../bench/collaboration/reports/2026-11-22-room-memory.md) cut 3).
The native viewer,
Python bindings and fuzz workspaces use that same copy, including the native
viewer's UTF-8 validation in both update decoders. WASM fingerprints include
the vendored source so changes rebuild the engines.

The DOCX render bridge refuses paragraph text ahead of a table or block content
control in one paragraph slot. Page and column breaks can follow text within a
paragraph. Delete at the end of a paragraph just before a block-led slot,
or Backspace at the start of that slot's paragraph, does not merge
the two (`merge_paragraphs` in `crates/docx-edit`):

- before a page or column break it removes the break, unless the paragraph
  is empty: then Delete at its end, or Backspace at the start of the break's
  paragraph, removes the empty paragraph and hands its bookmarks to the
  paragraph that stays, so Enter at the start of a break's paragraph then
  Delete or Backspace restores the document. Deleting the text after a
  break that has text before it leaves the break ending its paragraph, the
  mark on the break's page; after a break that opens its paragraph it leaves
  the break before an empty paragraph;
- before a table or block content control it removes the paragraph when that
  is empty (nothing but its mark and comment reference fields, which show
  nothing; the table's paragraph keeps its own properties), and otherwise
  changes nothing. The paragraph between two tables belongs to the first
  table's slot, so it is never removed and two tables are never joined.
- an empty paragraph whose mark ends a section is not empty for either rule,
  so the section break stays.

Delete or Backspace right next to a table or block content control never
deletes it: the user selects it to delete it. Backspace at the start of a slot
that opens with a table moves the caret to the end of the table's last cell and
edits nothing (`delete_adjacent`; Q543, upstream #1680), so before a table the
empty-paragraph rule above is Delete's alone. Offset 0 (Home, Left from the
text's start, Right from the paragraph above, Ctrl+Home in a table-led document)
and offset 1 (a click) draw at the same place and act the same; a click reaches
the engine through the resident path's refusal and `deleteAt`. A break next to
the caret goes like any character. Backspace and Delete beside a field that shows nothing (a
table of contents' own marker, a REF over links only, the first half of a
split field, a comment reference) step over it and delete the visible
character past it, or join at the paragraph mark there; Delete before one that
ends a story does nothing. Only a selection covering such a field removes it.
A field that shows text (DATE, a TOC entry's page number) deletes as one unit,
Undo restoring it. One engine edit (`delete_at`, `deleteAt` in the session)
makes every Backspace and Delete, resident or not, so suggesting mode,
headers, footers and notes delete and place the caret as the resident path
does. Suggesting mode marks what it removes deleted; only the author's own
pending paragraph mark goes (Backspacing over one's own Enter, or removing an
own empty paragraph before a break). Enter at the start of a slot that opens
with a block inserts an
empty paragraph before the block, with the block paragraph's properties,
and leaves the block's paragraph (id and properties) as it was, so Delete in
the new paragraph restores the document; the editor's Enter then gives the
next style to neither paragraph. Every split keeps the paragraph's borders on
both halves, as Word copies the paragraph mark (mid-paragraph, at its start or
end and before a block), and leaves a section with the mark that ends it (the
new mark never takes `sectPr` or `sectionBreakType`). Enter at the end of a
paragraph gives the new empty paragraph the formatting of the run before the
caret, whichever host or paste asks (`split_at`, `mark_run_formatting` in
`seed.rs`; Q605, upstream #1453), and typing with inherited formatting into a
paragraph without content takes its mark's run formatting, so that text saves
with direct formatting. Reopened before anything is typed in it, such a
paragraph's mark has the source mark's `rPr` (known gap, as upstream). Shift+Enter
and `insertLineBreak` input put one line break inside the paragraph (#1488).
Enter at a paragraph's
end inserts the new mark after the existing one (`split_paragraph` in
`ops/paragraph.rs`): the text keeps its mark and id, so a peer's concurrent
paragraph change stays on the text and two peers' Enters at one end give each
new paragraph its own id. A section's last paragraph, and suggesting mode
(whose Backspace retracts the mark it deletes), keep inserting before the
existing mark. Mid-paragraph the new mark ends the first half with the
paragraph's id, so two peers splitting one paragraph mid-text both give their
first half that id. After applying a peer's update, every peer renames the
duplicates the same way (`applying_peer_update` and
`rename_duplicate_para_ids` in `ops/paragraph.rs`, run by the session's
`applyUpdate`): it looks only at the ids of paragraph marks the update
inserted or re-identified (a merge's survivor), in their stories, reading
past any garbage-collected run a catch-up update holds, so typing and other
updates cost nothing extra; the mark that owns the id (an earlier rename gave
it `{client}.{clock}` of its own item) keeps it, else the mark whose yrs item
has the lowest `(client, clock)` (a source mark, seeded under client 0), and
every other takes `{client}.{clock}` of its own item, as a system edit outside
Undo, so typing, clicks and AI edits reach both halves. When another mark
carries an owned id (a split's new mark takes it, and the split's Undo gives
it back), that mark is renamed once and peers settle; ranking by
`(client, clock)` alone renamed the owner to the id it had, and every
receiving peer renamed again without end. A client loading a stored state
renames once after the load (`seedYrsSession`), so a state stored before both
splitting peers exchanged does not keep the duplicate for a later session. If
the peer whose split kept the id undoes it after the rename, the survivor
keeps the other half's renamed id and no paragraph carries the source id any
more. An Undo or Redo that re-inserts marks duplicating an id renames them right
after the step by the same rule (Q550, upstream #1456). Exports
from a stored state that still holds the duplicate (office-checkpoint loads
without renaming) take the save's backstop: a source `w14:paraId` stays on
the first paragraph and each repeat gets a hex id, as for editor ids, in
both engines (`savedParaId` in `yrsToDocument.ts`, `saved_para_id` in
`office-service/src/docx/project.rs`).

A range delete (a selection delete or a cut) ending at the start of such a
slot keeps the paragraph mark before it (`kept_mark`), so the text left stays
in its own paragraph, unless the range starts at that paragraph's start: then
the whole paragraph goes. A replacement (type-over, paste) keeps the mark in
both cases, since its text needs the paragraph. Accepting a suggested deletion
of such a mark, or rejecting a suggested insertion of one (an Enter before a
table), keeps the mark while its paragraph still holds content, clearing only
its markers, so text typed into that paragraph stays out of the block's slot
(`ops/resolve.rs`). Text, tabs, breaks and inline objects,
images included, inserted at a location ahead of a slot's leading blocks land
after them, with the caret following (`inline_landing`). The editor ref
API's page break opens the next paragraph slot. The state still arises from
concurrent edits (one editor merges a paragraph while another opens the next
slot with a table), and it does not round trip: the export writes the text
after the table (a page break is kept in place), so the rebase lands edits to
the text but refuses an edit to that table or break, and refuses outright a
result the render bridge refuses.

DOCX field containers stay where Word wrote them across publications:
bookmarks inside `w:fldSimple`, a simple field inside a hyperlink or `w:ins`,
tracked changes and content controls inside `w:fldSimple` or a complex field's
result (one spanning paragraphs included), tracked changes and foreign markup
inside field code, and a complex field nested in field code (mail-merge
`IF { MERGEFIELD }`). Text beside a field character in its run is kept.
Single-paragraph fields stay balanced when a revision wraps only one of their
field characters. The editor shows a field's result with inserted and
content-control text and without deleted text. Projected children of a field
result (TOC entry links, a REF field's link) keep their field marker through
Clear formatting, and text typed over a range that removes their field takes
no field number, so the export never moves them into another field. Complex
fields inside links, links inside tracked changes, tracked changes and content
controls inside links, whole fields inside `w:ins` or `w:del`, and nested
`w:ins`/`w:del` pairs retain their content and wrappers. Block content controls
inside table cells retain their blocks on export. A table of contents keeps
its entry links' nested `PAGEREF` fields, its `fldChar w:dirty` flags, and
separate/end characters in their authored paragraphs, including characters
inside links, revisions and inline controls. Their anchors move with edits and
translate across publication, including paragraphs without source ids.
Nested fields keep distinct anchors when both cross a paragraph boundary.
Typing at a link's end keeps its history, frame and document-location
attributes; unbolding a field's first child does not restore its old bold.
Plain result runs after a projected simple field seed as that field's text.
A positional tab (`w:ptab`) round-trips with its alignment, `relativeTo`,
leader and run formatting. View and edit mode lay it out as ECMA-376
§17.3.3.23 and Word's alignment tab do: ignoring tab stops, the text up to the
next tab or line break is aligned left, centred or right at the margin
(`relativeTo="margin"`: the text area's edges or its middle) or between the
paragraph's indents (`indent`), the gap filled with the tab's own leader; a
position the line has already passed is taken on the next line. The text
never runs past the line's right edge (a margin tab in a paragraph with a
right indent stops at the indent), and a tab missing either attribute stays
an ordinary tab, painted with the leader of the stop it reaches. Text boxes
lay it out within the box; they have no indents, so `indent` acts as
`margin` there.

Enter inside a projected link or TOC entry, or after a projected simple
field's own result text, splits the field across the two paragraphs: its begin
stays in the first, the result after the split point moves into the second as
plain result runs, and the field ends after them. Undo restores the original
field. Backspace, Delete or a range delete back rejoins it when only the moved
runs sit there, in order (struck text only where Enter moved a tracked
deletion, so a deletion suggested on moved text survives the join); otherwise
the split stays, keeping every run and
typed character. A nested field after the split point that projects nothing
of its own moves into the second paragraph as its own field, inside the split
field's result, and goes back with the join; a tracked deletion of plain
text (text and tabs) there moves with it, keeping its text position (struck
text in the second paragraph), so Reject All while split restores it in
place. Accept or Reject All while a field is split resolves the field without
the content Enter moved out, which resolves where it now is (the moved runs
were duplicated before 2026-10-05), and once that content is resolved the
field reports no change left for Accept or Reject All. Enter racing a peer's
delete of the whole field may bring the field back (accepted with the
concurrent-join class); both peers pressing Enter in one link may duplicate
the field and the moved content (accepted 2026-10-06 with the concurrent-join
class, recorded in the matrix). A
field whose result holds a kept insertion, a tracked deletion holding more
than text (a simple field, a note reference, a bookmark, a break, a control
or a symbol), a content control, foreign markup or a nested field holding a
link after the split point keeps the old Enter: the link text before the
split leaves the field in the save, while the editor shows it in the field
until the join or a publication. Text typed at the end of a paragraph whose field
code continues into the next lands ahead of the field. Two peers joining a
just-split field at once can duplicate or revive text, and the join drops
formatting applied to the moved text (both accepted).

A split or joined field shows what the seed of its save shows: its own result
runs while a link or simple field stays projected (a nested field before the
link shows nothing), and its whole result, nested fields included, once
Backspace, a range delete, Accept All of a suggested deletion or a type-over
removes its last projected link. Only the shown text changes, so peers doing
so at once agree. A moved run that shows nothing (an empty or formatting-only
run) or holds a single line break or positional tab goes back with the join in
its place. Text left ending a continued result after its last link is deleted
stays in the field, which shows it, until the next publication reads it as
text after the field (no tail move, so concurrent deletes converge without
duplicates); until then Backspace at that paragraph's end deletes the whole
field. After a peer's delete that ends at a field projecting links or simple
fields, and after an Undo or Redo step or a peer's update that puts such a
field's content back (a REF field's link an Undo restores), the editor
applying it re-reads that field's shown text and writes it into the room as a
system edit (outside Undo; all peers compute the same value), so two peers
each deleting half of the last link both show what one peer deleting all of
it shows, and one or both peers' Undo of their halves shows the field with its
link again, as the save does (Epo 2026-10-10; with yrs's formatting cleanup
off the restored text keeps its link and child marks). The lookup steps right
from each deleted range's last item and from each item the update or step
inserts (a read-only `Store::next_live_item` added to the vendored yrs). A
walk stops where another range's or another inserted item's walk starts, so a
run of deleted items costs one step per item however it arrives, and an
insert re-reads only a field whose shown text is not empty, so typing at the
end of a cross-reference's link reads no story.

The plain runs (text, plain line breaks, comment references, and tabs or
positional tabs without their own formatting) that end the first paragraph's
part of a continued field's result seed as editable text after the field
marker, as the result in later paragraphs does: text typed at that
paragraph's end stays where it was typed in the editor and the save, and
Backspace there deletes one character. An untouched save may regroup those
runs and write a line break's `w:type="textWrapping"`, and a comment
reference's run loses its `CommentReference` style, as references elsewhere
do. A run holding a page or column break, a line break with its own
formatting or `w:clear`, or a formatted tab stays in the field with the runs
before it, so those save as before. After Enter in such a field's link, the
join stops at that text (or at a comment reference) while the field continues
past the joined paragraph. The same holds for moved runs a join leaves ending
the paragraph while the field continues past it (Enter, Enter again in the
moved text, then Backspace): they stay text after the field, unless the field
keeps content after them, when they go back in order. Text typed right after a comment reference ending
the tail is counted inside the comment once reopened, because the parser
hoists the comment's end out of the field (unstable, as before).

Bookmarks use zero-width positions in the shared `bookmarks` root, covered by
Undo and publication rebasing. Typing moves their boundaries, Enter leaves one
copy, and joins or accepted paragraph-mark deletions retain them. Markers in
links and inline controls survive export. Empty ranges remain together before
new text. Coincident bookmark and field markers keep their source order, every
bookmark start saves before its end (also when a join collapses several to one
point), and after Undo or Redo a bookmark, comment range or continued field
end whose own text the step restored is re-anchored onto it (one beside
restored text keeps its anchor until the Undo that restores its own), so the
editor, peers and the save agree. Undo links each original item to its
restored copy only on the restoring replica (yrs sends no redone links), so
that replica re-anchors every boundary whose item has a live copy, after each
Undo or Redo step and after a peer's update that writes a comment or bookmark:
a comment another peer removed and restored, or a bookmark start set again on
restored text, then resolves alike on every peer, and a marker whose text
stays deleted keeps its anchor. Generated comment paragraph ids reserve the ids already used by the
document, headers, footers and notes.

Seeds changed with the break and field-container rules, bookmark anchors,
formatting revisions, multi-paragraph fields, Word comment references
before leading breaks, result runs after projected simple fields, source
order for bookmarks in paragraphs holding continued field characters, the
plain tails of continued field results (line breaks and comment references
included) and positional tabs, so these pins ship in a
[maintenance window](#maintenance-window). UAT rooms of files holding a
continued result with a plain tail, or a `w:ptab`, are refused until
republished. No golden fixture holds either, so the golden seed hashes are
unchanged.

The DOCX toolbar has no Editing/Suggesting/Viewing dropdown: the editor always
edits directly, and Capy's View/Edit control is the only mode (the engine's
suggesting support stays unused). Tracked changes that come with a Word file
stay visible in the sidebar, which pins **Accept all** and **Reject all** above
its change list whenever the document holds changes, including those kept
inside fields, which stay out of the per-change list; when only those exist,
one line above the buttons says the changes are inside fields, such as a table
of contents. Each is one undo step and keeps the editor focused. They resolve
changes only: a field whose kept changes resolve becomes what the seed makes of
its export, a projected child the user edited keeps its edit and one the user
deleted stays deleted, and a child resolves only for the field that records it.
Run-formatting revisions (`w:rPrChange`) appear in the change list; Accept keeps
the current formatting and Reject restores the previous formatting. A tracked
deletion keeps what it holds through edits to its paragraph: deleted text inside
a simple field or a link reads as text (the field keeps its result, the link
its text), and a deleted note reference saves inside its `w:del`; every saved
note reference keeps its run formatting (its FootnoteReference style). Both also
resolve revisions in nested fields and controls and remove resolved move
wrappers and range markers. Deleting a break in a field result removes it from
the saved field too.

DOCX, XLSX and PPTX files have a two-row header in both modes once the file
is visible, inside the usual 56px (`CenterContentHeader` picks it by
extension, `officeFormatOf`): a 4px gap under the panel's top edge, two 24px
rows 2px apart, then the divider. Until the runtime's first menus arrive (the
file is visible) the header is one row (`data-rows`, `FileMenuShown`, Epo
2026-10-20), and it keeps both rows through the frame reload of a mode
switch. The top row holds back, the sidebar toggle, the workspace picker (a
24px pill with 6px padding, slimmer than elsewhere), the file name and its
save status beside it at every width, phones included (the icon, its label
in the tooltip; a slowed open's line holds that tooltip open, Epo
2026-10-20). The row under it is the ribbon's tab line in edit mode (below),
and File and the view controls in view mode. The avatar group (see
[plate-editor](plate-editor.md#room-presence)), the mode toggle, header actions
(PPTX Present) and ⋮ sit right, centred on both rows, or on the top row below
sm at the row's 24px, where the tab line takes the full width and scrolls
sideways with edge fades. There is no Save button: autosave, Ctrl/Cmd+S,
File › Save and leaving Edit save. Rename, Move, Properties and Delete stay in
⋮. The Office views render `OfficeHeader` (`OfficeMenuBar.tsx`), which portals
the runtime's menus and actions into the header and draws the menus as a Radix
menu bar (`Menubar.tsx`, in DropdownMenu's look): Arrow Left and Right move
between the menus, assistive technology announces a menu bar, shortcuts are in
`aria-keyshortcuts`, and the triggers keep their width so a narrow row scrolls.
A closing menu stays mounted for its exit animation, so it ignores focus and
clicks outside while closed, and a click reopening a menu does not dismiss it.
After a picked item focus goes to the runtime frame (Escape returns it to the
trigger). The editor inside the frame takes focus on load only when its
document already has it, so a menu opened during load stays open. Without a
file header (no portal target) a row of its own carries the label and the
toggle. Notes, PDFs and other files keep the one-row header.

### The ribbon

Edit mode is a classic ribbon, as desktop Excel and PowerPoint (Q562, Q596-Q603,
Q564, Q566, Q567, Q673-Q675, Q677; flat buttons are a signed exception to
AGENTS.md's bordered actions). A view-only reader, or anyone in View, sees no ribbon and no tabs:
File and the view controls in the menu bar, as Google Sheets and Slides' viewer
(Q666).

- **The tab line** (`RibbonTabs`, `HistoryButtons`) is in Capy's header: Undo and
  Redo, the File menu, Home, then the other menus as tabs (`office-tab-<id>`).
  Undo and Redo stay on every tab and at every width: the line has no width
  rule of its own, so it can't disagree with the frame. The tab's state is the
  frame's (`ribbonStore.ts`, one store per frame, so **Edit always opens on
  Home**, Q665): a click sends `menu-command` `ribbon.tab:<id>`, and the next
  `menus` message's `ribbon` field (`tabs`, `tab`, `collapsed`, `undo`, `redo`)
  redraws the line. Moving tabs rerenders no editor. The field is there only
  while the ribbon is on screen (`setMounted`). `isOfficeRibbon` holds what the
  frame may put on Capy's page: Undo and Redo only as the editors' own ids, never
  one of Capy's commands, tab ids of lower-case letters, labels of 40 characters.
- **The ribbon** (`OfficeRibbon.tsx`) is in the frame, about 78 px high, under the
  tab line: groups with names, two lines of 28 px controls or tall labelled
  buttons, scrolling sideways under a vertical wheel with edge fades. Each format
  has a layout table (`docxRibbon.ts`, `xlsxRibbon.ts`, `pptxRibbon.ts`) whose
  cells name either a control of the editor's toolbar or a menu entry by id. The
  fork's three `Toolbar`s take a `ribbon` render prop (`RibbonControls`) that
  receives their controls by name and keep their root (role, test ids), so
  pickers, selection state and commands are the ones they always had; an item
  becomes a button (`data-command=<id>`), a submenu a dropdown, and
  `src/office-runtime/ribbonLayout.test.ts` checks every menu command is in a
  tab. The fork's `singleRow` toolbar remains for its own callers; Capy always
  passes `ribbon`. Each fork `Toolbar` exports `RIBBON_CONTROL_NAMES`, so a renamed
  control fails to compile; `ribbonLayout.test.ts` reads the real `HostMenus`
  model and asserts every cell resolves, and the fork's `singleRowToolbar.test.tsx`
  fails on a new upstream control until it is named. Layout stays in Capy, one
  renderer and three tables (Q673).
- **What doesn't fit** (Q675): from 768 px of frame up the row doesn't scroll.
  Groups that don't fit move, from the tab's end, into one More button at the end
  of the row; earlier groups stay put, and their controls and commands keep their
  states there. `useRowFit` measures once before paint when the tab or its set of
  groups changes; after that a ResizeObserver reports sizes, so typing and
  selection read no layout. The collapse chevron is outside the row, and Undo and
  Redo are in Capy's header, so neither moves.
- **An open list owns the keyboard** (`useListKeys`). Opened by mouse, the focus
  stays in the document, because leaving would commit an XLSX cell being typed;
  a capture listener at the window takes every key, and the held text field is
  read-only so an IME can't start: Escape closes the list, arrows and Home and End
  walk a marked row (`data-active`), Enter runs it. Opened by keyboard, the list
  has real focus. A MutationObserver on `aria-expanded` installs all this, so
  nothing listens while no list is open.
- **A command settles input first.** The old menu's click took the focus away
  (`focus-left`, a flush); a press on the ribbon keeps it, so `runCommand` in
  `main.tsx` ends an open composition, flushes, runs the command in order under
  the pause, then hands the keys to the document (`returnKeys`) unless the command
  took them or a list stays open. A flush ends a held DOCX press rather than wait
  on it, and the wait has the host's own flush limit.
- **The keyboard's route**: Enter, Space, Down or Tab on a tab goes to the tab's
  first command (`ribbon.enter`); Left and Right walk the row; Escape, or Shift+Tab
  at the first command, goes back (`ribbon-focus`). A row or a button hands the
  keys to the document, as Office. No KeyTips.
- **Contextual tabs**: DOCX's Table and Picture come with the selection
  (`RIBBON_CONTEXTS`, on when their control draws) and fall back to Home when it
  leaves, as Office's. PowerPoint's big New slide split has its layout list.
- **Collapsing**: the chevron at the ribbon's right, or a double click on a tab,
  collapses it to the tab line, with no current tab. A click on a tab then opens
  that tab's ribbon over the page (`data-over`, absolutely placed) until a click
  elsewhere, Escape, a command or that tab again; its pin button keeps it. It
  is expanded on first use (Q564) and remembered on each device (Q674): Capy holds
  `officeRibbonCollapsed` in local storage, as the frame is sandboxed, and sends it
  on `load`, with no account setting. A room swap's new frame also gets the tab on
  screen (`load`'s `ribbon`, `OfficeSwap.ribbonTab`); entering Edit clears it, so
  Edit still opens on Home.
- **One row** (Q597, Q677): under 768 px of the frame's own width, whatever the
  window (`matchMedia` in the frame, so a crossing renders the ribbon and sends no
  message): a scrolling row under the tabs (`phoneHome` on Home, a tab's groups
  flattened elsewhere) and no collapse chevron. Page fit, pinch zoom, comments
  opening and hiding the font and size boxes stay on `compact`, Capy's window
  under 768 px.
- **Banners** draw under the ribbon, as Office's message bar (Q566). While the
  frame reports its ribbon on screen, `OfficeHeader` registers a `BannerOutlet` on `BannerStack`
  (`useBannerOutlet`): the strip that would draw is sent as `set-banner`, the frame
  draws it (`RibbonBanner`), and its clicks come back as `banner-action`
  {action, revision}, which run the strip's own handlers, only with the user's
  gesture (`navigator.userActivation` on the host: a click in the frame activates
  its parent, a frame's own timer doesn't). Until then, in view mode, and once a
  render error takes the ribbon, Capy draws it as before. Download draft survives
  that error in DOCX: the session is outside the fork's boundary, so `handleSave`
  exports from it when the view is gone, and `export` doesn't stop at a failed
  flush. XLSX and PPTX have no such boundary in the fork, so the runtime's
  `EditorCrash` catches their render errors (Q687): the editor goes, `error`
  carries `crashed`, and the strip says so with Reload (no Download draft, whose
  exporter left with the editor). Reload (`reopenEditor`) opens a new frame on
  the same session, so every edit the host already holds comes back.
- **Icons**: Tabler at the even 1.5 px line (Q603, stroke 36/size) in
  `tablerGlyphs.ts`, one export per glyph, so the build holds only the glyphs used
  (one chunk for the frame's editors; Capy's header takes its few from
  `tablerHeaderGlyphs.ts`). `TablerIcon` draws them; Capy's drawn merge and decimal
  icons and the colour swatches are in `capyGlyphs.ts`.
  `docxIcons.tsx`, `xlsxIcons.tsx` and `pptxIcons.tsx` map the editors' icon names
  to them, for the ribbon, right-click menus, link popups and overlays.

The menus come from the runtime as data (protocol v14, `officeMenus.ts`): a
`menus` message carries the header's menus (items with labels already in Capy's
locale, shortcuts, ticks, Capy icon names, submenus) and the header actions, and
is re-sent when either changes; in edit mode it waits for the editor's replica,
as the old Save button did, and carries only File, the rest of the tree staying
in the frame for the ribbon. A click in the header sends `menu-command` {id,
value?}; an item's parameter rides in its id after a colon ("zoom:125"), `value`
carries only the table grid's "<rows>x<cols>". Items marked `pick: 'image'` open
the file picker from the ribbon's click in the frame, and run with that file.
Every inserted image (that file, or a DOCX picture watermark) passes the editor's
`prepareImage` first: the runtime
compresses it within 2,400 px and the payer's plan image cap, which the edit
`load` carries as `imageMaxBytes` (protocol v10; an edit session without one
fails with the file error instead of loading), as JPEG or PNG
(`fitImage` with `office`;
[backend-storage-quota.md](../backend-storage-quota.md#image-compression-and-checks)).
The collaboration server refuses an edit that adds a picture past the plan
image cap or 2,400 px, or one that is not a PNG, JPEG or GIF by its bytes, so
only a client that skipped this meets it.
It also shrinks one
into the room's growth budget: the edit read's `growthBudgetBytes` (Go's
`SourceGrowthBudget`: the export cap (the largest plan source file) less the
base file, the 1 MiB margin (Office only), admission's 64 KiB reserve and the durable change
over the seed, its state and rows, so 0 means nothing would be admitted) less
what the
replica's state grew since it held the room's document, a DOCX picture
counting as its base64 data URL (4 bytes per 3; protocol v11, required on edit
loads like the cap; a 4 KiB slack covers the data URL's prefix, the picture's
Yjs items and unsaved growth already in the room at open). One it cannot fit
there is an `ImageBudgetError`. The
collaboration server's per-room state cap stays the backstop (Edit and save
lifecycle below). An image it cannot fit or decode reaches the runtime through the
editor's `onError` as an `ImageBudgetError`, `ImageTooLargeError` or
`ImageUnreadableError`; the runtime sends a `notice` (`image-budget`,
`image-too-large` or `image-type`, beside parity-px's `equation-text`)
instead of `error`, and Capy shows a toast for each pick, leaving the document
and the editor as they were (the PPTX editor treats a `prepareImage` refusal
as it does `EquationTextError`: no error box of its own). While it
prepares, DOCX reports pending input and ignores another pick, as PPTX reports
its pending insert; when the picture lands, an editor takes the focus back only
if its frame still has it, so a slow shrink leaves a Capy menu, the chat box or
a dialog the user moved to alone. Items marked `fullscreen` (and a header action
marked so) have Capy take the show's full screen from the click, and items marked
`popup: 'presenter'` have Capy open the PPTX presenter window first
(`officeCommandNeeds`, see PPTX Present below). A header action with `items` is a
split button: its main part runs the action, its arrow lists the items. Capy
performs its own commands without a round trip to the runtime's code:
`capy.save` takes the checkpoint, `capy.download` saves the bytes `export`
returns (in view mode the saved state the viewer opened), `capy.print` prints
the pages `render` {kind: 'print'} returns from a hidden frame on the app's own
document, and `capy.png` saves the image `render` {kind: 'png'} returns; the
runtime's sandbox stays without downloads, popups or modals. View mode offers
only what works, never disabled items: DOCX has File › Download and Print and
View › Zoom, XLSX File › Download, PNG and Print and View › Zoom (PPTX's are
under PPTX below). A print the
runtime cannot draw answers `render-failed`, not
`error`: the host shows a short toast instead of the "couldn't open" banner and
pending flushes are untouched. Edit-mode rendering flushes pending input first,
as export does. Pages are drawn, encoded and released one at a time (DOCX
`renderPages`/`rasterizeDisplayPage`, as PPTX), and a page whose canvas has no
2D context fails the print. Edit frames also answer
`render` {kind: 'thumbnail'}, the list-card capture Capy uploads after edits
settle: drawn when the frame is idle, without flushing pending input
(DOCX ends that print loop after page 1;
[thumbnails.md](../thumbnails.md#browser-captures)). The host drops a submenu longer than 80 entries
rather than the whole bar; DOCX's style list in the ribbon keeps every style.

While editing is paused (handoff, replaced, recovery, connecting before the
first sync, discarding: the host's narrowed `canEdit` in `set-capabilities`;
the room's first save receipt is not waited for), the editor turns read-only
in every state alike: once the runtime has flushed what was being typed, it
passes `readOnly` to the editor and lets pointer and keys through (Tab and
Escape included), so the content can be selected and copied (Select all, ⌘A,
⌘C, the right-click menu's Copy) while nothing edits; text typed into a field
of the frame, such as Find's, still reaches it, as the editor refuses text
itself. Until then its gates hold keys, pointer and text input, a composition
begun after the pause never counts, and Ctrl/Cmd+S saves nothing. When the
pause ends nothing moves the focus: it stays in Capy's field, Find, the
document input (read-only never blurs it) or wherever it was. A newly opened
DOCX or XLSX editor focuses the document only through its frame: when the
replica is ready (`collaboration-ready`) Capy focuses the frame unless its own
focus is in a field taking typing (the chat box, say, also one behind a shadow
root such as MathLive's) or anywhere in an open dialog, alert dialog or menu
(`keepsFocus`), and the editor takes the focus once the frame has it: the DOCX
document input, or the XLSX grid once its workbook opened and only while
nothing else in the frame (the name box, the formula bar) has it
(`takeKeyboard.ts`, Q690), so typing right after Edit reaches the active cell.
Keys and clicks on the blank XLSX grid before its workbook opens are still
dropped (Q689 holds them, which waits for a fork change). Closing or
removing a header or footer from its Options menu, or Escape out of it, gives
the document input the focus back. Each menu
item says whether it edits (`edits`), declared where it is defined: DOCX's in
docx-react's `hostMenus.tsx`, XLSX's and PPTX's from xlsx-react's
`xlsxCommandEdits` and pptx-react's `PPTX_COMMAND_EDITS` (XLSX freezing panes
edits; Capy's own Save edits, Download, PNG and Print do not). The runtime
re-sends its menus with every editing item disabled and a submenu with nothing
left to run disabled too, the table grid counting as an edit (`pausedMenus`),
keeps the read-only items (Select all, Find and replace, View, Download,
Print) and the header actions usable, and drops any other `menu-command`
(`runsWhilePaused`); the ribbon's cells run under the same gate. The read-only editors refuse edits themselves
too: DOCX keeps its ribbon, disabled,
opens Find and replace with Find working and Replace and Replace all disabled,
offers only Copy and Select all on right-click, ignores Ctrl/Cmd+K, Delete on
a selected table, a header or footer double-click, Tab out of a table's last
cell and every structural command, and its comment and tracked-change cards
show the thread without reply, resolve, accept or reject (a reply being typed
is hidden, not dropped, and comes back with its draft when editing resumes,
and so is a new comment being written; neither takes the focus back); XLSX's
`run` refuses editing commands and its Select all hands the grid the keys, so
Ctrl/Cmd+C copies the sheet (in the grid Tab moves between cells, as when
editing). All three keep their ribbon visible and disabled, and XLSX its
formula bar visible and read-only (its text still selects and copies), so
nothing moves when a pause starts or ends. The toolbar's zoom control and the
XLSX name box are the exceptions and stay usable, as the View tab's zoom does: zooming
and going to a cell edit nothing. Only an editor pauses: in view mode
a `canEdit` of false (a view-only user's) changes nothing, and the viewer
still selects and copies. The DOCX menu model refuses a disabled item's id
too.

Zoom is kept while a file stays open and carried across View and Edit in all
three formats, with nothing stored (as decided 2026-10-06). Every viewer and
editor reports its zoom as it opens and when it changes (protocol `zoom`
{zoom}: 1 = 100%, or `'fit'` for PPTX and DOCX; the protocol takes 25–400%,
the widest any editor takes), from the toolbar's control or View ›
Zoom; the host keeps the last one in memory (`useOfficeRuntime`'s `zoomRef`)
and the next frame's `load` carries it (`zoom`), whether that frame is the
other mode or the same one after a runtime reload. The runtime hands it to the
viewer or editor as its starting level: `DocxViewer`, `XlsxViewer` and
`PptxViewer`, and the fork editors' `initialZoom`; the DOCX editor reports its
zoom in its menu model (`DocxMenuModel.zoom`), XLSX and PPTX in their command
state. Closing the file, opening another one or reloading the page starts at
the format's default (100%, PPTX fitted to the window, DOCX fitted to the pane
below md); the scroll position is not carried.

DOCX View in a frame narrower than 768 px (a phone, or a centre panel squeezed
by the side panels) opens a reading layout instead of pages (Epo 2026-10-26,
mock 3oTJBkXfKvxcF161vu3CrT option B): `DocxViewer.tsx` follows the frame's
width (settled 200 ms after a resize) and lays the document out again in a
fresh viewer worker with `openDocumentViewer(bytes, { reading: { width,
padding: 16 } })`. The fork's `viewer.ts` rewrites the layout request: each
section one column the frame's width with 16 px side margins, no top or bottom
margin, 2400 px pages, no headers, footers, page borders, line numbers or
vertical centring, `options.continuousFlow` and `renderEnv.reading` (the
document's body size, which the view engine reports as `bodyFontSize`, read at
12 pt, the column's content width). Lowering then eases sizes above the body by
the square root of their ratio (a 35 pt title in a 12 pt body reads at about
27 px), keeps smaller ones at least 7/8 of the reading size, halves indents and
tab stops, drops section columns, fits tables wider than the column to it
(their grid scaled, not scrolled: a canvas page cannot scroll part of itself)
and pictures to its width, and puts floating pictures in line (one in front of
or behind the text stays). `continuousFlow` makes page breaks, page break
before and new-page section breaks start no page, and ends each page at its
flowed content unless it holds footnotes, which sit at its foot. The viewer's
`flush` mode stacks the pages with no gap, padding or shadow on a white pane
(`.docx-runtime-viewer[data-reading]`, 16 px above the first line and below
the last), at 100% with no pinch. View › Page layout (shown while the frame is
narrow, remembered per browser as `docxPageLayout`) returns to pages; print
always lays out pages. Edit keeps pages.

Below md (768 px, the viewport, sent as `set-appearance`'s `compact`) a DOCX
opens fitted: the runtime's `load` turns a missing `zoom` into `'fit'`, and
`DocxDisplayListViewer` and `DocxEditor` (`initialZoom: 'fit'`) scale the
widest page and the page column's 24 px padding each side to the scroll
pane's client width, at most 100% (`fitZoom` in docx-react's `pageZoom.ts`),
following the pane through resizes and rotation; a pane collapsed past that
padding keeps the last fit. A picked level ends the fit
until the file is reopened: View › Zoom, the toolbar's zoom, a pinch, or the
ref's `setZoom`. While fitted the editor's menu model and the viewer report
`'fit'`, so View and Edit hand the fit to each other; afterwards they report the
level. md and up open at 100% as before; a phone in landscape (844 px) is md.
Below md a two-finger pinch over the pages zooms the document instead of the
browser page (`pinchZoom`, `usePinchZoom`): the pane takes `touch-action:
pan-x pan-y`, the pages preview the scale as a transform about the fingers, and
the release commits the level (whole percent, 25–200%) with the page point that
was between the fingers kept under them; a cancelled gesture (the system took
it) commits nothing and keeps the fit. In View the whole scroll pane, gutters
included, takes the pinch. The listeners are passive, so a
one-finger scroll never waits on them. Before this the frame had no pinch
handling and set no `touch-action`, so a pinch zoomed all of Capy's page
(header and menus included) and left the document's zoom alone. A trackpad
pinch (Ctrl+wheel) still zooms the browser page. The editor's minimum layout
width scales with the zoom, so a fitted page leaves no sideways scroll and a
page zoomed past the pane scrolls from its left edge in Edit as in View.

Edit keeps the point at the pane's top across a zoom change (a re-fit, View ›
Zoom; a pinch then keeps the point between the fingers instead), as View's
browser scroll anchoring does: it rescales the last scroll position seen
through the pages' heights (`rescaleScrollTop`), so a fling or a scroll just
before needs no captured anchor. A citation highlight in View sits in percent
of its page, so it follows every zoom, re-fit and pinch, and its passage is
centred once the pages present at their level. Below md the comments sidebar
opens only from View › Show comments or a new comment (`autoOpenComments`): a
document with comments or tracked changes, its first card or the caret in a
commented range leave it closed, since a phone has no room beside the page;
the comment markers stay inside the fitted column. A web-font
load lays out again as a peer's update does: the viewport stays and the caret
is not scrolled to. A rotation loads faces for the wider toolbar, and before
this that relayout counted as a local edit, so Edit jumped back to the caret's
page on every resize at any zoom.

In edit mode the DOCX editor shows the ribbon (above). Home holds Font (font
box, size box, bold, italic, underline, strikethrough, text colour, highlight,
clear formatting; each colour picker ticks the selection's colour when the whole
selection shares one and it is one of the palette's colours; the highlight is
read from the editor as the text colour is, however the document stores it, so a
highlight picked in Capy ticks while a file's Word highlight such as yellow,
which the palette lacks, does not), Paragraph (lists and indent, alignment, line
spacing), Styles (Word's gallery: Normal, Title, Heading 1 and the selection's,
with every style behind its arrow) and Insert (image, table, link, comment).
The Table and Picture tabs come with the selection. Below md the font picker, the
size box and the zoom control are hidden. The DOCX
menus (`hostMenus.tsx` in the fork, Capy's File icons and File › Download and Print
added in `docxMenus.ts`) are File (Save, Download ▸ Word document, Print),
Edit (Undo, Redo, Select all, Delete, Find and replace), View (Show
ruler ✓, Show document outline ✓, Show comments ✓, Zoom ▸), Insert (Image, Table ▸, Link,
Comment, Break ▸, Table of contents, and Update table of contents
while the document has one) and Format (Text ▸, Paragraph styles ▸, Align &
indent ▸, Line spacing ▸, Bullets & numbering ▸, Text direction ▸, Table ▸
and Image options in context, Clear formatting). Placeholders that do nothing
stay hidden: Line spacing's empty Paragraph spacing heading. Cut, Copy and
Paste are left out of the menus (a host click cannot reach the frame's
clipboard). Find and replace works in edit mode only (Ctrl/Cmd+F and H too),
over body paragraphs only (not tables, headers, footers or notes). The fork's
Page setup and Watermark commands are left out of the menus (Epo 2026-10-13):
they change only the open editor's document model, outside the Yjs state Capy
saves, so neither would reach the saved file or co-editors. For the same
reason the rulers' margins do not drag and a header or footer's Options menu
offers no Remove (Epo 2026-10-20): the host passes the fork's
`finalSectionEditable={false}`, and each margin zone and marker carries
`data-draggable`. Shared final-section settings, which would let all of these
save, come after the security todo.

Format › Table ▸ (Google Docs' place) has Vertical alignment ▸
Top/Middle/Bottom and Table alignment ▸ Left/Center/Right (radio items ticked
for the caret's cell and table), then Pin header row ✓, Wrap text ✓,
Distribute columns, Auto-fit to contents and Table properties. The toolbar's
table ⋮ menu follows Google Docs' table menu: insert, delete, merge and split,
Distribute columns, Auto-fit to contents, Pin header row, Wrap text, Select
table and Table properties (the alignments stay in Format › Table, as Google
keeps them in Table properties). Each item is one engine op
(`crates/docx-edit/src/ops/table.rs`), one transaction and one Undo step, and
edits (paused or read-only editors refuse it). Defaults come from Word and
Google Docs
(`capy-docx-review-harnesses/2026-10-05-office-batch/docx-table-menu/GAP.md`):
vertical alignment and Wrap text apply to the selected cells (`w:vAlign`,
`w:noWrap`); table alignment writes only `w:jc` (`w:tblInd` applies again on
Left); Pin header row makes every row down to the selection's last a
`w:tblHeader` row, repeated on each page the table spans, and unticking
unpins them all; Distribute columns evens the selected columns (every column
when one is selected), keeping their total, and writes `w:gridCol` and dxa
`w:tcW`; Auto-fit to contents is Word's AutoFit Contents: the table and every
cell get `w:w="0" w:type="auto"` widths and lose a fixed layout. A table of
that shape (no table width, every `w:tcW` explicitly auto, no fixed layout,
cells holding only paragraphs) is sized from content as Word does: each
column takes its widest unwrapped line plus the cell margins, so it shrinks to
content (an empty column to its margins) and grows as text is typed; a table
with a nested table or another block in a cell keeps its grid. The saved
`w:gridCol` keeps the old widths (Word recomputes them); a column drag starts
from the drawn widths (`columnWidths` on the layout's table fragment) and
writes every column, so none snaps back. A no-wrap cell without a dxa width
keeps its text on one line by widening its column into the other columns'
empty room and the page's (ECMA-376 §17.4.30); with a dxa width, in a fixed
table (`w:tblLayout`, which the bridge passes to the layout) or holding other
blocks it changes nothing. A new table gets Word's Normal Table cell margins
(108 twips left and right, saved as `w:tblCellMar`) and the document's
compatibility mode (`compatibilityModeFromDocument`, stamped as the seed
stamps every table), so it draws where it will after a reopen: in a Word
2013+ document (mode 15) its border sits at the margin, in older modes it
hangs into the margin by its cell margin, as Word draws them. A floating
picture in a cell keeps an auto-fitted table on its grid, as a nested table
does. Table ops write `tblPr` only when it changed and `grid` with `rows`
together, so table alignment survives a peer's row insert, while a row change
(alignment in cells, header rows, widths, wrap, shading, borders) racing a
peer's row or column insert or delete keeps one of the two (Auto-fit's
table-width part can survive on its own); tables stay consistent and both
peers converge.

Insert › Table of contents writes Word's field (`TOC \o "1-3" \h \z \u`,
`ops/toc.rs` in docx-edit) at the caret in the body: one paragraph per body
heading of outline level 1–3 (its own level, else its style's, as the saved
file has them; an empty heading is skipped), each a link to a `_Toc` bookmark
the command puts around the heading's text (one the heading already has is
reused), then a dot-leader right tab at the text width less 10 twips and a
`PAGEREF \h` field with the page the heading starts on, as that page shows its
number. Entries take the document's `toc 1`–`toc 3` styles; a document without
them gets `TOC1`–`TOC3` with Word's built-in spacing (after 5pt) and indents
(0, 11pt, 22pt) written directly, since the save cannot add a style. The field
begins with the first entry and ends after the last; text before the caret is
split off into its own paragraph above, and the caret's paragraph follows the
table. With no heading the result is Word's "No table of contents entries
found." The entries are written as markup, read by docx-parse and seeded with
the document's styles (`seed::fragment_ops`), so the editor holds exactly what
the saved file seeds to. Page
numbers come from the editor's layout: after inserting, the editor lays the
document out again and, when a heading moved page, rebuilds the table once
more, all in one Undo step (manual undo capture), so the numbers count the
table's own pages. Insert with the caret inside a table of contents updates
that table instead (Word asks to replace it; Yes is its default). Update table
of contents rebuilds the table holding the caret, else the body's first, from
the current headings and layout, keeping its field code (`\o` levels, quoted or
not, `\h` links, `\n` without page numbers): Word's "Update entire table", so text typed
inside the table is replaced. It writes the new entries in front of the old
table, then removes the old one; a paragraph the old field's end opens (Word's
shape, often the one breaking a roman-numbered section) stays, with its
section. Only a table built from headings is updated or counted for the menu:
a field code with switches beyond `\o \h \z \u \n \w \x \p` (a Table of
Figures' `\c`, or `\t`, `\f`, `\l`, `\b`) is left as it is, Update does
nothing with the caret in one, and Insert there puts the new table in front of
it. Two peers updating at once each leave a whole table, so the document then
holds two (the concurrent-join class); a further Update rebuilds the one at the
caret, or the first, and leaves the other for the user to delete (Undo of one
peer's Update brings the old table back beside the other peer's). Text a peer
types in the old entries during an Update ends up after the new table (the
concurrent-join class). A peer's heading change made during an update shows at
the next update. A paragraph inside a table of contents is never listed as a
heading, as in Word (Update reads the headings before it removes the old
table). Neither
command runs in suggesting mode, and heading list numbers are not copied into
the entries. Not yet seen: a table inside a block content control (Word's
References › Table of Contents gallery wraps the field in one), so Update is
not offered for it and Insert adds a second table; and headings inside table
cells and content controls are not listed (a follow-up in the central todo list).

View › Show ruler (`show-ruler`, a checkbox item that does not edit, so it
stays usable while paused) shows docx-react's rulers as Google Docs does: the
horizontal one sticky under the toolbar row, drawing the document's last
section (page width and margins, `finalSectionProperties`) centred like the
pages and never shrunk, so it lines up with pages of that size at every width;
and the vertical one at the editor's left edge from the first page's top,
drawing the first section (`initialSectionProperties`; it covers the first
page only and scrolls with it; where the editor leaves less than its 20px
beside the page, about 1280px wide with the side panel open, it overlaps the
page's left edge). A document whose sections differ in page size or margins
(portrait pages and a final landscape section) shows the last section's
horizontal ruler over every page; following the section at the cursor is a
fork follow-up in the central todo list. A read-only editor keeps them, not draggable, as it keeps
the toolbar. Margin drags and the indent markers work as before; the margin
zones take `--doc-ruler-margin` (Capy's divider tint) with the ticks drawn
over them. Rulers start hidden; the choice is one per person for every DOCX
file, kept in the runtime origin's `localStorage` under `capy.docx.ruler`
(`viewToggles.ts`, as the PPTX speaker notes; `DocxEditor`'s `showRuler` with
`onShowRulerChange`). View mode draws no ruler and offers no toggle, as its
View menu holds only what the viewer does (Zoom); the next edit opens with the
remembered choice.

The XLSX editor's ribbon follows desktop Excel (`xlsxRibbon.ts`): Home holds
Clipboard (big Format Painter), Font (font box, size box, bold, italic,
strikethrough, text colour, fill, borders), Alignment with merge and wrap text,
Number (formats and decimals) and Cells; below md the font picker, size box and
zoom are hidden. Capy hides the fork's Search menus
button (it does nothing), its agent proposals button (Capy stages no proposals)
and the custom number format item (it only reapplies the current pattern)
through `showSearchMenus`, `showProposals` and `showCustomNumberFormat`. Its
dropdowns and pickers are drawn as the note toolbar's popovers: xlsx-react
reads the shared `--office-menu-*` variables (the panel, rows, popover buttons,
section labels and swatches; see the shared menu style below), the alignment
popovers stack one icon button per alignment, and the text, fill and border
colours open the same palette as the note editor's (Default clears the colour,
Custom color takes any). The formula bar is its own row under the toolbar,
40px high (36px in a frame under 640px), and the sheet
tabs sit under the grid. The viewer draws the same formula
bar, read-only, in the same place: a click selects a cell (widened to its merged
range, outlined in the editor's Excel green) and shows its address and full
text, so the two modes differ only by the ribbon. xlsx-react reads its
other chrome colours, font and control sizes from `--xlsx-*` variables too; the
grid stays white in dark themes, as pages do. Its icons come through
`XlsxEditor`'s `icons` prop: `src/office-runtime/xlsxIcons.tsx` maps every
toolbar icon and the border and alignment glyphs the fork otherwise draws
(`TOOLBAR_ICON_NAMES`, `DRAWN_ICON_NAMES`) to Capy's Hugeicons.

XLSX keyboard moves (arrows, Home/End, Page Up/Down, Enter and Tab commits
from the cell, Enter from the formula bar) and opening the in-cell editor
(typing, F2, double click) scroll the active cell fully into view, moving as
little as possible and clear of frozen panes; Ctrl/Cmd+A keeps the view, as
the menu's Select all does. Arrows, Page Up/Down, Enter and Tab reach any cell
of the sheet, as in Excel (Tab and Shift+Tab stop at columns A and XFD), and a
click, drag or Shift+click selects the cells under the pointer anywhere, while
Ctrl/Cmd+arrow, End, Ctrl/Cmd+End and Select all stop at the used range, which
the engine reports with the sheet info (Ctrl/Cmd+End lands on the last used
cell). Moves step over hidden rows and columns (#1511), End goes to the row's
last data cell (#1580), a merged range counts as one cell: a move leaves it from
its far edge and lands on its top-left cell (#1665). A jump past the drawn window
asks the engine, and keys pressed meanwhile queue and act where it lands (#1539).
A value typed as a date, time, percentage or accounting negative is stored as a
number, and a General cell takes the implied format in the same undo step
(#1491). A formula copied in the editor and pasted shifts its relative references
from the cell it came from, in one undo step, and text from elsewhere pastes as
typed (#1520); a cut pastes its formulas as they were, since a cut clears at cut
time. Clear and cut act on the selection's part inside the used range
(inputs committed but not drawn yet count) and resolve in the engine
(`clearContents`) to edits for only the cells that hold a value or a formula,
so their cost is bounded by the cells that hold content. Any edit (a clear,
cut or paste) whose update could pass the engine's 64 MiB cap
(`MAX_COLLABORATION_BYTES`, one action's most: about 500,000 filled cells,
counted at 160 bytes per value cell plus its input and 512 per formula plus 128
per input byte) changes nothing and shows the `edit-too-large` notice. The
check covers batches of cell inputs only; Undo, Redo, row and column deletes
and resyncs are left to the server's limits, and the formula bound may
overestimate (a paste of more than about 37,000-50,000 simple formulas is
refused). While the tab holds back its collaboration messages (pacing, an
update's pieces, a timeout), `XlsxEditorHost` passes `sending` to the editor:
the grid and formula bar show a loading cursor (`aria-busy` on the grid) and
every edit is refused as in read-only; an open cell edit or formula-bar draft
stays open, read-only, on its cell (a press elsewhere, a sheet switch, the name
box and the host's `selectCells` and `clearSelection` are refused while it is
open), while an armed paint brush, a chart drag or an arrow burst is dropped;
selection, scrolling and copy still work. A gesture that resumes after a wait
(a cut's read, a row/column op or host clear waiting on a commit, an unmerge's
merged-range read) does not edit if the pause began meanwhile: the cut ends as
a copy. Enter in an open edit stays refused, the value left in its cell, but
File › Save or Ctrl/Cmd+S waits for the hold to end (Q688): the runtime's
`flush` waits until the editor has drawn without `sending`, then commits the
open cell and the save goes on, and the host's 30 s limit on a frame request
starts over while the tab is held (`frameRequestLimit`). Other flushes (a
ribbon command, focus moving into Capy, a pause, Download, print) do not wait.
Copy keeps the selection's own top-left corner, leading blanks included as in
Excel, and trims only past the used range's last row and column; it reads that
area in pieces of at most 100,000 cells (the engine's read cap) without
skipping empty cells, up to the fork's `XLSX_COPY_MAX_CELLS` ceiling (5,000,000 cells), past
which it shows the `copy-too-large` notice, and stops with the same notice
once its text passes 64 MiB (`XLSX_COPY_MAX_BYTES`, UTF-8 counted as the
pieces arrive); a selection wholly past the used range sends nothing. The
clipboard write starts in the key press, as a `ClipboardItem` whose text is
a promise filled once the pieces are read (`writeText` after the read where
the browser has no `ClipboardItem`), so a long read keeps the browser's
permission; a write the browser still refuses shows the `copy-failed`
notice. Only headless Chromium is measured; Firefox and Safari wait for a
measurement. A cut shows the same loading cursor and refuses edits
while it reads, then clears the range it copied; past either ceiling, or when
the write fails, it clears nothing. Before reading, a cut asks the engine
(`checkClearContents`, from the count of the clear's filled cells) whether
its clear fits the 64 MiB update cap: over it nothing is read, copied or
cleared and the `edit-too-large` notice shows. Once its read finishes a cut
always clears its range, even when another person changed a cell inside it
during the read (that change is lost; the read takes up to about 8 s at the
5,000,000-cell ceiling). A copy reads, and a cut checks and clears, on its
own sheet by id (the proxy's `inSheet`), so a sheet switch during the read
changes nothing; a sheet removed meanwhile clears nothing, without a notice.
A copy accepts the rare row a concurrent row insert or delete duplicates or
skips. The latest copy or cut
owns the clipboard: one still reading when a newer copy or cut starts stops
reading and writes nothing, and such a cut clears nothing. A cell the keyboard reaches past the used range grows the scroll area
to it, never past 15,000,000 CSS px (the fork's `MAX_SCROLL_EXTENT_PX`, under
Firefox's element size limit of about 17.9M px and Chrome's of about 16.7M at
200% page zoom), so cells past it are selected but not scrolled to, as in
Google Sheets' bounded grid; Capy's View caps its scroll area the same way. The
name box
takes a cell address (`B7`, `$B$7`, `'Sheet 2'!B7`; a range goes to its first
cell) and Enter selects and reveals that cell, opening the other sheet when it
names one; text that names no cell stays in the box and Escape restores the
address. Capy's own View (`XlsxViewer`) reads the address with the fork's
parser (`parseHyperlinkLocation` from `@betteroffice/xlsx/viewer`), switches
the sheet and grows its scroll area to scroll to the cell (`xlsxNameBox.ts`).
The pressed cell is the active cell, as in Excel and Sheets: a drag, Shift+click
or Shift+arrows move only the selection's far end, the next bare move steps
from the active cell, a press inside a merged block selects its top-left cell,
Select all keeps the active cell where it was, or moves it to A1 when it lies
outside the used range it selects, so the selection always holds it, and
Shift+click extends from the active cell, after Select all too (the fork's
`Selection` anchor, or its `active` cell after select all). A typed formula that leaves
parentheses open is closed by the engine when that makes it parse
(`=SUM(B2:B5` stores `=SUM(B2:B5)`, `=TODAY(` stores `=TODAY()`, `=SUM(B3,`
stores `=SUM(B3,)`; `=SUM(` is not); in the cell editor and the formula bar a formula that still fails to
parse, or text over 32,767 characters, is refused with a translated line under
the formula bar while the draft stays open on its cell (its arrows then move the
caret, as Excel's Edit mode). Such an edit closes only once the browser's engine
took it: keys typed meanwhile are dropped, a press elsewhere (from the cell
editor or the formula bar), a sheet switch, a name box Enter or a row/column op
waits for it and does nothing after a refusal, and the grid takes the focus back only if it
stayed in the edit; a refusal that lands after the focus left the edit leaves
the focus there. A formula-bar draft commits to the cell it started on,
whatever moved the selection since (the menu's Select all, a press while
sending), and while it is open a key that reaches the grid gives the focus back
to the formula bar and does nothing else. Paste and agent writes store such a formula as text. Point mode (v1): while a formula waits for an operand, a click or
drag writes the cell or range reference (pointing again replaces it, typing
ends it), arrows point from the edited cell in an edit opened by typing (Shift
extends, F2 or a click in the edit switches to caret movement) and commit and move where no
reference fits, merged cells are named by their top-left cell and a range
cutting a merge grows over it, the pointed range has a dashed outline, and the
formula bar points by mouse too. The cell editor and the text awaiting its
frame use the active cell's own font, size, bold, italic and colour as the
grid paints them, whatever fonts the rest of the selection uses (Calibri 11 pt
black until the frame describes the cell), over a white fill. An open cell edit keeps its input mounted and
focused while its cell scrolls away, so the next key that types, composition
included, is typed into the edit and scrolls the cell back whole, as in Excel
and Sheets; modifier keys and Ctrl/Cmd shortcuts leave the view alone. An edit
ends on blur without taking focus back, so a click on the formula bar commits
it and leaves the formula bar focused; a press on nothing focusable commits it
and gives the grid the keys, and a window or tab switch keeps it open for the
next key on return. Focus moving from the runtime to another part of Capy
(chat, sidebar, header) commits it too: Capy's window gets a `focus` event when
focus comes back to its document from the frame, and `useOfficeRuntime` then
sends the runtime `focus-left` once the frame has loaded, which flushes pending
input (an app or tab switch, and the return from one, leave focus in the frame
and send nothing). A failure of that flush stays the editor's own message: no
file error and no failed Save, since nobody asked to save. A formula-bar draft
stays open over an app or tab switch too. A draft whose sheet a peer removes,
or whose sheet stops being the active one in a peer's update, is dropped, not
committed; otherwise a draft commits to its own sheet even when a peer's update
shifted that sheet's index, and so does every sheet call the worker runs for
the editor (clear and its pre-check included): it takes the active sheet's
current index, not the one the editor last drew. Once a draft is dropped neither the grid nor the
formula bar keeps the focus, so the keys still being typed do nothing until a
click. Clicking a sheet
tab gives the grid the keys. A cell wider
or taller than the view stays put while it spans it. The editor only asks the worker where
the cell is (`cellPosition`, from the geometry `sheet_info` memoized) when the
painted frame, if it is the live view and newer than the last change, does not
show it whole; an Enter that commits and scrolls draws the commit's frame and
the scrolled one. Firefox caps an element's height near 17.9M px, so its
scroll area stops short of the last ~150k rows; keys there still land in the
edit.

The XLSX menus come from `src/office-runtime/xlsxMenus.ts`, labelled from
xlsx-i18n (zh-CN for zh): File (Save, Download ▸ Microsoft Excel and PNG image,
Print), Edit (Undo, Redo, Select all, Delete ▸ values, rows, columns), View
(Freeze ▸ rows and columns, Zoom ▸), Insert (rows above and below, columns left
and right, Sheet) and Format (Number, Text, Alignment, Wrapping, Merge cells,
Clear formatting), with counts in the labels ("3 rows above") and items enabled
and ticked from the editor's `onCommandStateChange` state. A runtime item's id
is an `XLSX_COMMANDS` id that `XlsxEditorApi.run` performs, the engine-only ones
included (insert and delete rows and columns, delete values, freeze, add sheet,
clear formatting). For PNG and Print `src/office-runtime/xlsxRender.ts` paints
the sheet's display list: the part on screen for PNG, and for Print the active
sheet on A4 portrait pages fit to width as Google Sheets prints (the columns up
to the rightmost text scale to the page width; rows run down the pages, each
ending at a row edge, frozen rows repeat as titles, trailing pages without text
are left out). Print stops at 50 pages: the width scan covers the rows those
pages print, and when text goes on past them `rendered` says `truncated` and
the host shows "Printed the first 50 pages". View mode offers File with
Download, PNG and Print, and View › Zoom.

XLSX zoom follows Google Sheets: 50, 75, 90, 100, 125, 150 and 200% from the
toolbar's zoom box and View › Zoom in edit mode, and from View › Zoom in view
mode, which has no toolbar. The box also takes a typed zoom as Sheets does: a
whole percent from 50 to 200 (120.6 is 121%), anything above as 200% and
below as 50% (300 is 200%, 20 is 50%); text that is no number changes
nothing. The grid, its
frozen panes, the selection and the in-cell editor scale; the chrome does not.
Both modes build the display list for the sheet area the scroll box shows at the
zoom (`zoomedViewport` in `@betteroffice/xlsx`), paint it at
`devicePixelRatio × zoom` and divide pointer positions by the zoom, and a change
keeps the sheet point at the grid's top-left corner where it was, as Sheets
does (`XlsxEditor`'s `changeZoom`, `XlsxViewer`). The level lasts while the
file stays open, across View and Edit, as in DOCX and PPTX (see Zoom below).
Both modes open a sheet at its saved scroll
(its frozen pane's top-left cell) once the scroll area has that sheet's size.
Ctrl/Cmd with the wheel and a trackpad pinch
are left to the browser, as in Sheets. Zoom edits nothing, so View › Zoom runs
while editing is paused; PNG saves the part on screen drawn at the same scale at
every zoom.

Below lg, while a DOCX, XLSX or PPTX file is open, the workspace's chat stays
a round button at the bottom right, above the sheet tabs and the slide strip,
at every width; it opens the same one-line field as other files
(`ChatDock`, `WorkspaceOpen`).

The runtime is its own document, so `office-runtime.css` brings Capy's look
itself. It imports Tailwind's preflight (in a lower layer) and Capy's theme
token files, and maps the tokens onto docx-react's `--doc-*` variables, its
toolbar variables and its shadcn variables. The shadcn ones are HSL triplets
and take relative colour syntax (`from var(--token) h s l`); on Chrome and Edge
111–118, which lack it, an `@supports` fallback gives every docx-react rule
that reads them (menus, dropdowns, buttons, tooltips, focus rings) Capy's
tokens directly, repeating the compiled selectors so the `dark:` ones keep
their weight. The host sends `set-appearance` (`style`, `radius`, `theme`,
`narrow` below lg, `compact` below md, `locale`) before `load`, on every change and again after
every runtime boot; the runtime sets `data-style`/`data-radius`/`data-theme` and `lang` on
its root, sets its own locale, passes `colorMode` and the editor's zh-CN
strings for `zh` to `DocxEditor`, and hides the narrow controls. The host
sends `set-capabilities` after every boot and whenever editing pauses or
resumes, but a boot's `load` (which carries the raw `canEdit`) waits for the
source, so a runtime that boots before the source loads gets
`set-capabilities` first: the runtime keeps the last `canEdit` it was sent and
applies it on `load`. A runtime that reloads during a handoff, a replacement,
recovery, a discard or while connecting therefore opens paused (read-only and
selectable) whichever message comes first. While the tab holds back its
collaboration messages (frames waiting for the update allowance, an
update's pieces over 2 MiB waiting for the room's acknowledgement, or the
user in a timeout; see
[plate-editor](plate-editor.md#connection-lifetime-and-refusals)) a DOCX or
PPTX editor is paused the same way (`canEdit: false`, Epo 2026-10-18). In
edit mode the host also sends that state as `sending` (`pending`), whenever
it changes and after every boot: the runtime keeps it in state and passes it
to `XlsxEditorHost`, which hands it to the fork's `XlsxEditor` (its `sending`
prop, from the XLSX pieces round): the XLSX editor marks its grid busy
(`aria-busy`) and refuses edits instead of pausing (`held-back.spec.ts`). It
shipped with the rate-limit landing's Office protocol 12; a runtime without
it drops a message it does not know, and the host and runtime ship together. Pages stay white in
dark themes, as PDF pages do. The chrome uses Capy's Fustat (latin 400, 500
and 600 from `@fontsource/fustat` 5.3.0, self-hosted in
`src/office-runtime/fonts/` because the runtime's CSP allows no font host; the
files carry their copyright and licence link, and the OFL text stays in the
repo beside them). Fustat has no CJK glyphs, so Chinese labels fall back to
the system's face, which the browser picks by the page's `lang`: the runtime
sets it from `set-appearance` and Capy's own page from its locale at startup
(`src/main.tsx`), so a Chinese UI gets one Chinese face (PingFang SC on macOS,
Microsoft YaHei on Windows) at the chrome's weights instead of a mix of a
Japanese face and Hiragino Sans GB's W3/W6 under `lang="en"`.

The toolbars' popovers and what is left of their rows take the note toolbar's scale (`--toolbar-button`,
`--toolbar-icon`, `Toolbar` and `ToolbarGroup`; see plate-editor.md "Toolbar
icons"). `office-runtime.css` defines it once as `--toolbar-height`,
`--toolbar-padding`, `--toolbar-button`, `--toolbar-icon`,
`--toolbar-divider-height` and `--toolbar-divider-margin`: 36px rows, 4px
padding, 30px buttons, 18px icons and 20px dividers with 4px margins in a
frame under 640px, and 40/8/32/18/28/6px from 640px up. The breakpoint is the
frame's own width, not the page's, so a viewer narrower than 640px at a
desktop width also gets the compact row. Each runtime reads the scale through
its own variables: DOCX's `--doc-toolbar-height`, `--doc-toolbar-button-size`
and `--doc-toolbar-icon-size`, plus padding, end cluster and group divider
rules that override the fork's single-row rules in `editor.css`; XLSX's
`--xlsx-toolbar-height` (the formula bar row too, in both modes),
`--xlsx-toolbar-padding`, `--xlsx-divider-*`, `--xlsx-group-gap` and
`--xlsx-button-size`; PPTX's `--pptx-toolbar-height`,
`--pptx-toolbar-padding`, `--pptx-divider-*`, `--pptx-group-gap` and
`--pptx-button-size` (the Notes button too). The DOCX list buttons and colour
split buttons follow through `--doc-list-*` and `--doc-color-split-*`, the
list buttons pressed in ToolbarButton's tint, and take its 12px radius and
full text colour through `--doc-toolbar-control-radius` and
`--doc-toolbar-control-fg` (the alignment button too, by a host rule); the
size boxes take it too (DOCX by a host rule, XLSX's size box and font picker
through `--xlsx-input-radius`, PPTX's through `--pptx-input-radius`). Disabled
controls fade to ToolbarButton's 0.4 (`--toolbar-disabled-opacity`): DOCX by a
host rule on the row's disabled buttons and inputs plus
`--doc-toolbar-disabled-opacity` for the list and colour buttons, XLSX and
PPTX through `--xlsx-disabled-opacity` and `--pptx-disabled-opacity`. Below
640px of frame the XLSX name box is 56px wide (`--xlsx-name-box-width`, 64px
from 640px) and the sheet-tab row 34px (tab padding 6/4px, 8/6px from 640px),
in both modes. Those fork variables fall back to the fork's own values. Every
icon the three icon sets draw is 18px whatever size the editor asks for
(`officeIconSize`), except chevrons, check marks and the table edge's +, which
keep the smaller size requested; Office menu icons are 18px in 30px rows
(`--office-menu-icon-size`, `--office-menu-item-height`). The rows keep their edge fades as
overlays rather than `scroll-fade-x`: the toolbar dropdowns are fixed panels
inside the scroll row, and a mask on the row clips them.

Every Office menu, dropdown and picker looks like the note toolbar's popovers
(`ToolbarPopover.tsx`). The header menus (`OfficeMenuBar.tsx`) restyle Capy's
dropdown menu with the same classes: a rounded-lg panel with px-1 py-1.5,
28px rows with px-2 and gap-2, hover in surface-hover-bg/80, the ✓ for a
checked item at the end of the row, shortcuts in muted text-xs, inset
separators. Inside the frame, `office-runtime.css` defines the shared
`--office-menu-*` variables (panel, rows, toolbar buttons, section labels,
swatches) for the DOCX, XLSX and PPTX runtimes, and `office-runtime.html` sets
`data-office-menus="host"` on its root. docx-react then draws its style, font,
size, zoom, line spacing, colour, alignment, table and image dropdowns and its
right-click menus from those variables (the rules in the fork's shared
`editor.css`, keyed on `docx-popover*` classes, with `!important` because the
pickers style themselves inline); without the attribute it keeps its own
look. The style list shows plain names at row height instead of previews,
Word's built-in styles under Word's names (`heading 4` shows as Heading 4; the
document keeps its names), the size list is the note toolbar's narrow centred
list, alignment stacks its buttons, and a dropdown near the window edge moves
back inside it. Capy's sentence case replaces the editor's title case in these
popovers (`docxMenus.ts` passes it over the built-in English, and under zh-CN
for any string it lacks): Text color, Highlight color, Custom color, No
color, Paste as plain text, Select all; Word's Automatic colour and table
style names keep theirs. The text, highlight and table colour
pickers take Capy's 40 document colours (`DocxEditor`'s `colorPalette`, from
`DOCUMENT_COLORS`) in place of Word's theme and standard colours, with the
clear button beside the label and a custom colour from the browser's picker
(the row shows only Custom color and its swatch, no hex code), as the note
toolbar and PPTX pick colours; a picked colour is a plain RGB
value, not a theme colour.

The editor draws Capy's icons through one hook: `DocxEditor`'s `icons` prop
takes an `IconSet` that names every Material icon the editor uses and the icons
it otherwise draws inline (`DRAWN_ICON_NAMES`: the right-click menu, the link
popup, the table insert overlay, the find and link dialogs, the error toasts
and the empty-document and error placeholders; without a set the fork's own
drawings stay). `src/office-runtime/docxIcons.tsx` maps every name to Capy's
Hugeicons through `HugeIcon`, and its `Record<keyof IconSet, …>` type fails
the build if a name is missing; icons draw at 16px at most, except the
placeholders, which keep the size the editor asks for. The fork's print
button and keyboard shortcut dialog keep their own SVGs: the editor never
mounts them (Capy prints itself).

PPTX view and edit share one layout: the slide strip at the left (thumbnails
at their slide's aspect ratio), the slide fitted with 20px around it, and the
speaker notes below when shown (read-only in view). The viewer (`PptxViewer.tsx`) copies
the editor's strip and notes geometry in `pptx-runtime.css`, which also maps
Capy's tokens onto pptx-react's `--pptx-*` variables (their fallbacks are the
fork's own colours); slides keep their own colours. The viewer's thumbnails
take the width their button leaves (126px, less beside the strip's
scrollbar), so a thumbnail never covers its selection border. View mode has
no count row, so the strip and the notes start right under the file header;
edit mode adds the ribbon above the same layout. Below desktop (Capy's window
under 1024px, the `narrow` flag in the frame's style message, so tablets and
phones) or in a frame under 640px, the strip is a row of 96px thumbnails
under the slide in both modes. Neither mode has a pager (Epo 2026-10-30): the
strip and the row are the slide navigation. The editor takes the flag as
pptx-react's `stripBelow` prop; the viewer as its `pptx-viewer-narrow` class.

The PPTX ribbon follows desktop PowerPoint (`pptxRibbon.ts`): Home holds Slides
(the big New slide split with its layout list, Delete), Font, Paragraph (lists,
indent, alignment with the box's top, middle and bottom, line and paragraph
spacing, clear formatting), Drawing (text box, image, shape, fill, border colour,
border weight and its adjustment) and Arrange. Select is on the Insert tab, zoom on
View. Below md zoom, font and size are hidden. Collaborators' chips float at the
ribbon's right end (`ribbonPresence`).
`src/office-runtime/pptxIcons.tsx` maps every toolbar icon name and the
show's and presenter window's controls (exit, previous, next, Full screen, ⋮,
pause, resume, reset, notes size) to Capy's Hugeicons
(`PptxEditor`'s `icons`; the viewer provides the same set to
`PresentationOverlay` through pptx-react's `IconSetContext`). Capy hides
the editor's agent proposals (`showProposals`) and its Present button
(`showPresentButton`);
save, PNG export, arrange and the slide operations without other UI (delete
slide, move slide, delete object) are host menu commands that
`PptxEditorApi.runCommand` runs by id (`PPTX_COMMAND_IDS`), with
`onCommandState` reporting what each can do and `PPTX_COMMAND_EDITS` saying
which edit. Delete or Backspace deletes a selected object unless its text is
being edited. A corner drag on a picture whose source locks its aspect
(`a:picLocks@noChangeAspect`) scales continuously along the frame's diagonal
(#1510, #1537), and a click in a second text column finds its line (#1533).

A deck's run `kern` is read from the source, kept through edits and written on
save (0-4000 pt; clear formatting removes it). It made deck schema 6.0, the one
version the engine reads (2026-10-17). An added text box saves as `txBox="1"`
(#1507). A save from the browser's renderer refits normal autofit for typed text
and leaves out a refit equal to what the layout or master gives (#1526, #1701);
server and checkpoint exports keep the stored scale, as upstream's do (Q558).

PPTX lists, levels and paragraph spacing are written as PowerPoint writes them
(`crates/pptx-edit/src/story.rs`): a bulleted item gets `a:buChar` with
`a:buFont` Arial, a numbered one `a:buAutoNum` with `a:buFontTx`. A plain
paragraph becoming a list item takes the `marL`/`indent` the selection's first
list item at its level lays out with: an edit's value, else the file's, else
what it inherits, resolved by the rules the renderer uses
(`crates/pptx-parse/src/cascade.rs`). Nothing is written where the paragraph
already inherits the same value. Otherwise the value is written explicitly:
over PowerPoint's `marL="0" indent="0"` on a plain paragraph, since saving
cannot drop a file attribute, or where the layout's paragraphs, looked up by
position, give the two different values. A written value is clamped to the
schema's range and no longer follows a later layout or master change. With no
item at its level the default is a hanging indent of 0.375 in plus 0.5 in per
level. An item already in a list (its own marker, or one it inherits, which
the editor passes by paragraph id) only changes its marker and `a:buFont`,
keeping its indents, so a new style or a switch between numbers and bullets
never moves its text. Removing a list writes `a:buNone` and no hanging indent.
A list style (`BULLET_PRESETS`, `NUMBER_PRESETS` in
`pptx-react/src/paragraphFormatting.ts`: five bullet and four number styles,
three markers each, repeating by level) gives each level its marker, and
indenting moves `lvl` one step, shifting an explicit `marL` (the paragraph's
own or its file paragraph's) by 0.5 in and switching a style's marker to the
new level's. Line spacing and space before/after are
`a:lnSpc`/`a:spcBef`/`a:spcAft`, a text box's vertical alignment
`a:bodyPr@anchor`, strikethrough `a:rPr@strike` (`dblStrike` drawn as two
lines) and highlight `a:highlight` (painted at the text's height, so wide line
spacing leaves gaps); clear formatting removes every run attribute an edit
sets. The paragraph and shape keys are written only by edits, but strike and
highlight runs are seeded from the file, so a deck with highlight or any
strike attribute reseeds (LibreOffice writes `noStrike` on every run); strike
and underline values outside the schema's lists are not modelled. Every client
refuses a peer's update carrying an out-of-range paragraph value or an invalid
strike, underline, colour or highlight value (the collaboration service checks
which containers an update touches, not their values). An empty list item
shows its marker only while the caret is in it (`layoutSlide(index, caret)`),
as PowerPoint and Google Slides draw it while typing.

Keys follow Google Slides: Enter in an empty list item leaves the list (a
nested one steps out a level first), Backspace at the start of a list item
removes its marker before it joins anything, Tab at a list item's start or over
several paragraphs indents (Shift+Tab outdents) and types a tab elsewhere
(except in a table cell, where Tab still leaves the editor until cells get
their own navigation), and Esc while typing selects the text box, so Tab
leaves the editor again. Letter shortcuts match the typed key on a Latin
layout (so AZERTY's A selects all) and the physical key otherwise (so a Russian
Ctrl+A does too).
Shortcuts: ⌘⇧8/⌘⇧7 lists, ⌘]/⌘[ indent, ⌘⇧X or Alt+Shift+5 strikethrough, ⌘./⌘,
superscript and subscript, ⌘⇧./⌘⇧, font size, ⌘\ clear formatting, ⌘A Select
all. Select all takes the text box's whole text while typing, else every object
on the slide: outlined together, dragged, deleted (one undo step) and copied
(their text, one shape per line) together, and aligned, distributed and
centred by Arrange.

Both modes hide the speaker notes until View › Show speaker notes (the
`view.speakerNotes` id, a checkbox item) or the Notes button at the bottom
right of the slide area, 72px in from the edge so the Files page's floating
chat button leaves it clear (`--pptx-notes-toggle-right`; bottom left, over
the first thumbnail, when the strip is under the slide) shows them; the two
flip one state. In edit mode that
is pptx-react's (`pptx-notes-toggle`, labelled Notes in both layouts); the
viewer draws the same button in `pptx-runtime.css`. The choice is one per
person for every PPTX file and both modes, kept in the runtime origin's
`localStorage` under `capy.pptx.speakerNotes` (`viewToggles.ts`; the
editor takes it as `defaultSpeakerNotes` and reports changes through
`onSpeakerNotesChange`); when storage is blocked the notes start hidden. In
production the runtime is a separate origin inside Capy's page, so browsers
keep that storage partitioned under Capy's site, and Safari may clear it after
some days without a visit, after which the notes start hidden again.

A person's speaker notes hold at most 4,000 characters a slide (Epo
2026-10-22), counted in Unicode code points as the collaboration server
counts them (an emoji is one, though it is two UTF-16 units). The notes panel
(`NotesPanel` and `fitNotes` in pptx-react's `PptxEditor.tsx`,
`MAX_NOTES_CHARS`) cuts what an input would insert past the cap, found as
the text between what the notes and the input share at the start and the
end: typing at the cap changes nothing and keeps the caret, and a paste, drop
or autocorrect keeps what fits with the caret after it. The label's row then
shows "Speaker notes hold at most 4,000 characters per slide." (`notes.tooLong`
in pptx-i18n, English and Chinese; role `alert`, in the error colour of the
XLSX refusal line) until an input fits again. From 3,600 code points (90% of
the cap) the same row ends in an x/4,000 counter (`NOTES_COUNT_FROM`; Epo
2026-10-22), copied from Capy's `CharCount` in `src/components/ui/Input.tsx`:
muted, in the error colour at or over the cap (`data-full`). Both sit on the
label's row, one fixed 16px line at 11px (notes-cap review r2 M1): the panel's
height sets the slide's fit, so neither may grow it. The label and the
counter never shrink and the limit line ends in an ellipsis where the row is
too narrow (its full text stays in its title and the alert); a headless
Chromium test at 360px checks the slide's box stays the same when a cut paste
brings both. An
IME composition that would pass the cap is shown but not sent until it ends,
then cut the same way (cutting it while the IME holds it would break the
composition); one that fits is sent as it goes. Notes already over the cap,
from an uploaded deck (uploads get no special handling, Epo 2026-10-22), may
shrink or be retyped to the same length, never grow, and an Undo that would
bring such notes back is refused like any growth (the editor goes to
recovery). The server refuses an update that
grows a slide's notes past the cap (see the root rule below), so no client
gets around the panel.

Below lg the workspace's chat button sits at the frame's bottom right, 8px
above its bottom chrome; the open chat field sits at the same 16px gap from
the viewer's bottom as on every other file, over that chrome. The runtime reports that chrome's height
as `bottom-inset` (protocol v9) whenever it changes: the frame's height minus
the bottom of the area the document scrolls in (`bottomInset.ts`: the XLSX
grid, the PPTX slide stage, in both modes), watched with a ResizeObserver on
the area and the boxes beside its ancestors (a MutationObserver looks for the
area only until it is there), so the sheet tabs, a narrow slide strip and the
speaker notes box count and a slide list in a side column does not; DOCX
reports nothing. `useOfficeRuntime` passes it, clamped to the frame's height
so a hostile document cannot push the button off the page, to `WorkspaceOpen`
through `OfficeInsetContext`, which writes it as `--office-inset` on the
viewer's box (no re-render while a resize moves it) and back to 0 when the
file closes. The chat button floats over the frame: nothing in the frame
keeps room for it.

PPTX's header menus follow Google Slides: File (Save, which Capy performs as
`capy.save`, Download ▸ PowerPoint or PNG of the current slide, Print), Edit
(Undo, Redo, Select all, Delete), View (Present ▸, Zoom, Show speaker notes),
Insert, Format (Text ▸ bold to subscript and Size ▸; Align & indent ▸ with the
vertical alignment and indent; Line & paragraph spacing ▸; Bullets & numbering
▸ Numbered list ▸ and Bulleted list ▸ styles, ticked for the selection's;
Borders & lines ▸; Clear formatting), Slide (new, delete, move) and Arrange
(Order ▸, Align ▸ left to bottom, Distribute ▸ and Center on page ▸, one
object to the slide and several to the box around them, distributing three or
more) (`pptxEditorMenus.ts`, labels from `pptx-i18n` for the locale and Capy
messages for the rest). A menu id carries
its command's value after a colon (`view.zoom:1.5`, `insert.shape:ellipse`,
`slide.newWithLayout:<layout part>`). Insert › Image is a `pick` item: the
ribbon's picker hands the file to `PptxEditorApi.insertImage`. View mode offers File ›
Download and Print and View › Present ▸, Zoom ▸ (the same Fit and levels as
edit mode, `zoomMenu`) and Show speaker notes (`pptxMenus.ts`); a level above
the fit scrolls the slide from its edges in an inner scroller
(`.pptx-viewer-scroll`, as the editor's canvas host), so the Notes button
keeps its corner; a new citation highlight is centred in that scroller once
it is painted, unless it is already in view. Present is a header
split button in both modes; the viewer presents through pptx-react's
`PresentationOverlay`, exported alone (with the notes window store and
`PRESENT_ITEMS`) as `@betteroffice/pptx-react/presentation` so the viewer loads
no editor code. Print and PNG pages are the slides painted
at twice their size from the open deck (`pptxRender.ts`).

Present in the header is a split button in both modes, as Google Slides'
Slideshow ▾ (`presentAction`, `presentItems` in `pptxMenus.ts`; below 640px
its main part shows only the icon, the arrow stays). The main part presents
from the current slide in full screen in the Capy tab, with no second window;
the arrow lists From this slide, From the start and Presenter view, which
View › Present repeats. None of them edits (`PRESENT_ITEMS` in pptx-react,
`edits: false`), so they run while editing is paused. A show draws the slides
over the page with previous, the slide counter, next, ⋮ and an exit button;
clicking the slide goes next.

Full screen is Capy's (2026-11-30, so a slide's film can play over the show,
[films](../films.md#on-slides)): `PptxView`'s box around the frame takes it,
from the Present click in Capy's header, or, for a show the frame started
(its ribbon, a key), when the runtime reports `presenting` (a click or key in
the frame activates Capy's window too). The frame has no `fullscreen`
permission; the show gets pptx-react's `fullscreen` prop (`{active,
request}`): Capy's `fullscreen` message says whether it holds it, and the
show's Full screen button sends `request-fullscreen`. A refused request leaves
the show windowed over the page (Capy lets the frame cover it while
`presenting`). Esc, or leaving full screen any other way, ends the show, and
the file returns at the slide it ended on.

Presenter view follows Google Slides: the tab shows the slides (the audience
view) and a pop-up shows the speaker notes and controls, which the presenter
keeps on the laptop while the tab goes to the projector. One click buys either
full screen or a pop-up (each consumes the click's activation), and Chrome
drops a tab's full screen when it opens a window on the same screen, so
Presenter view spends the click on the pop-up: the tab shows the slides
windowed over the page, and Full screen there is the second click, after the
tab is on the projector (on one screen, full screen hides the notes window, as
Google Slides warns). Capy sends the command with a fresh token, then opens
`office-runtime.html#presenter=<token>` on the runtime origin in a new 860×640
pop-up every time (`openPresenterWindow`; a named window would be reused with
only its hash changed and never hand itself over); that page only finds the
runtime frame among its opener's frames, hands itself over and drops its
`opener` (`handOverPresenterWindow` in `presenterWindow.ts`, which every
runtime loads without pptx-react), and the PPTX viewer or editor, which owns
the window's store (`notesWindow.ts`), renders pptx-react's presenter window
into it through a React portal, painting the slides with the same
`paintSlide`, so the deck is loaded once. A
window nobody expects (reloaded, or the show ended first) closes itself; the
runtime closes it with a message, since it did not open it, also when the
frame goes away (its `pagehide`: Back, another file, a runtime reload, a new
revision), and the window closes itself if its frame is gone without one. The frame's sandbox stays `allow-same-origin allow-scripts`, without
`allow-popups`: Capy opens every window.

The presenter window is always dark (Capy's mocha colours), in Capy's font
(the runtime gives it its `data-style` and language), and lays out notes
first, as Google Slides' presenter window: a top bar with the elapsed time
(from the start of the show, ticking in the notes window, which stays
visible while the slides' window may be throttled, with pause and reset and
no keys), whether the
slides are in full screen, the notes text size (16, 20, 24, 32 or 40 px, 24 at
first, remembered under `capy.pptx.presenterNotesSize` in `viewToggles.ts`)
and End (in edit mode the next show starts at the size last picked); the
current and next slide small below it ("End of slides" after the
last), with previous, "Slide n of m" and next under the current one (clicking
it goes next); and the notes across the full width ("No speaker notes" when
the slide has none). Icons beside its text sit 1px up to meet Fustat's cap band.

Both windows drive one slide and take the same keys: → ↓ Space PageDown next,
← ↑ PageUp previous, Home and End the first and last slide, Esc ends the show (a
focused size dropdown keeps its own arrows). End in either window ends the
show: the notes window closes and the file returns at the current slide.
Closing the notes window keeps the show running; ⋮ › Open speaker notes in the
tab opens it again (in a plain Present show too, as Google Slides' slideshow
menu does). That click is in the frame, and its activation reaches Capy, so
the runtime asks Capy (`open-presenter`) and Capy opens the window as above;
from full screen the show leaves full screen first (Chrome would drop it) and
keeps running windowed. When the browser blocks the pop-up Capy sends the
command again with an empty token: the show keeps running and shows a notice
with Open speaker notes, which tries again from that click.

Not built yet: placing the windows on screens (Window Management API), a
one-screen notes mode, audience tools, pen, laser pointer, black screen and
typing a slide number. iPhone pages cannot go full screen (the show stays
windowed), and on iPad and phones the notes window opens as a tab.

PPTX's dropdowns inside the runtime take the note toolbar's popover look
through the shared `--office-menu-*` variables in `office-runtime.css`, which
pptx-react reads directly (its fallbacks are its own look). Colour buttons
open Capy's 40-colour palette under Document colors, with the clear item and
a Custom color row; the shape picker is a labelled grid of popover buttons
and alignment a column of them.
Strip thumbnails paint off screen and show only their latest paint. They
paint at 126px and take the width their button leaves (126px, 111px beside
the strip's scrollbar on Windows), so a thumbnail stays inside its selection
border (Q588).

The collaboration service refuses a client update that writes outside the
engine's document roots (the fork's document roots, the contributor
map included) or, in PPTX, writes or deletes anything in `pptx:meta` other
than `commentFlavor`, or leaves a slide's speaker notes over 4,000 code points
and longer than before (`notes_violation`, `MAX_SLIDE_NOTES_CHARS`; Epo
2026-10-22). Notes are a string at a slide map's `notes` key, written whole,
so that check reads only the update's own string entries over 4,000 bytes
that it does not delete itself (bytes bound code points), each placed where
yrs places it (`slot_of`, notes-cap review H1): its left is its origin, or the
last unit the room holds of its client when the room holds its first units
already (yrs splits those off), and its right is its right origin; its map is
the one it names, else its left's, else its right's, and its key is its
left's, else its right's, else its own, so an entry naming another key or none
still counts where it lands. The update's entries it refers to are placed
first, each once, without recursion. A `notes` entry of a nested map (only
slides have one) is held to the value that map has now, or to none for a slide
the update creates. An
entry that loses to a concurrent write is held too, since only a client past
the notes panel's cap writes one. So typing elsewhere costs one content match
per struct, an over-cap note from an upload may shrink or keep its length,
other slides stay editable beside it, and an Undo bringing back an upload's
over-cap notes (of a cut, or of the slide's deletion) is refused like any
growth. The refusal is
the unrecoverable `source-checkpoint-failed` message, like an oversized
update. An update the
room cannot integrate yet is dropped instead, and that connection gets the
room's sync step 1: its step 2 reply carries everything the room lacks, the
dropped update included, with no disconnect (`crates/sources/src/admit.rs`,
`resync` in the server's `room.rs`).
That covers an update that refers to content the room does not hold (the room
reloaded without a client's last unsaved typing, and the client typed before
its sync step 2), and one that starts past the clocks the room holds of its
client, skips a range, or deletes a range neither side holds (a reconnecting
client typing anywhere before its sync step 2). Yjs would keep such an update
pending, and a pending Office room cannot be saved. Text rooms resync such
updates the same way (they have no root rule), and so do note rooms
(see [Plate editor](plate-editor.md#document-limits-and-rejection)). A sync step 2 the room cannot
place means the client itself holds content out of order; after two in a row
the connection closes (it reconnects with backoff, its edits unsent; logged
once as `source_step2_unplaced`, `note_step2_unplaced` in a note room, with
room, user_id and socket_id) instead of resyncing forever. A save that still finds pending content is reported once
per room load: an Office room fails it as transient (the clients hear a
recoverable `source-checkpoint-failed` for its ids, the room counts as unsaved
for handoff, pause and eviction, and the next change saves it), and a text
room saves its whole state with it, as before. Pending content is never
refused by itself, but it counts toward the slow-save cap like any failed
save: no successful save for `SLOW_SAVE_LIMIT_MS` (5 minutes) sends the room
to recovery whatever the cause (see
[error handling](error-handling.md#collaborative-source-failures)).

DOCX and PPTX measure and paint with the fork's bundled metric-compatible
fonts (`@betteroffice/fonts`: Carlito for Calibri, Caladea for Cambria,
Liberation for Arial, Times New Roman and Courier New). `DocxEditorHost`
configures them at module scope and the DOCX viewer worker configures them
before layout. The faces ship packed (`@betteroffice/fonts-latin`,
`@betteroffice/fonts-intl` and `@betteroffice/fonts-cjk`: woff2 transform plus
zstd, `.ttf.zst` and `.otf.zst`, emitted as same-origin assets) and decode
with the engine's own decoder: the DOCX editor's edit WASM, while the DOCX
viewer worker, whose view WASM links none, uses the fonts package's
`fontpack.wasm` (`officeViewerFonts`). Font bytes stay only in the engines'
WASM: the bundled-font loader (`retain: false`) shares a load in flight and
keeps nothing once it settles, the DOCX
editing session keeps registration ids rather than bytes, a layout-worker
bootstrap or restart reads each face back out of the main-thread engine (one
copy, transferred and dropped once the worker registers it), and the DOCX
measurement store gives bytes identical to an earlier registration that
registration's id instead of keeping a second copy. Each face the engine loads is also registered as a `FontFace`
under the Office family it stands in for, in the runtime iframe, so the page
paints what was measured (the viewer worker reports its faces with the display
list). The DOCX viewer worker posts, with its display list, the bytes of
the faces whose family a run's font shorthand names (`paintedFamilies`; the
browser draws a run only with faces of the families it names, so a slot's
East Asian face loaded for Latin text is left out), one face per family,
weight and style (the first loaded, the rule the frame's registration always
had: two FontFaces with the same descriptors paint with the later one), and
the frame registers those from the bytes, never fetching a face a second
time and adding each family, weight and style once per frame. The first
pages' faces load from the bytes, which load soonest; once those pages show,
later batches register theirs from a blob URL per face, so the browser parses
them off the main thread (Q880 A). Kept View pages (above) name their whole
faces instead, which the frame loads again from the HTTP cache (Q886 A). The runtime's own
interface names only Fustat and generic families
(`office-runtime.css`), so a document's family never repaints it. PPTX loads
the Liberation Sans faces as `Arial` and Caladea as `Cambria`. A viewer's
Arial is Liberation Sans cut to Latin, Greek and common symbols
(`src/office-runtime/fonts/CapySansLatin-*.ttf`, about half the bytes,
hinting kept; `scripts/office-fonts/subset_pptx_faces.py`), renamed Capy
Sans Latin as Liberation's Reserved Font Name requires; a deck whose text
(text runs and bullet characters) has a character only the full faces cover
(`latinExtras.json`: Cyrillic, Hebrew, IPA, polytonic Greek and the like)
loads the full faces instead (Epo 2026-12-07). A PPTX viewer
loads only what the deck can ask for, read from its XML parts
(`pptxDeckFaces`): Arial regular, the fallback for every family without a
face, and Arial bold (tables and chart titles are bold without saying so)
always; the italics only when some part sets `i`; Cambria only when some part
names it. The PPTX editor loads every face, since an edit can ask for any
style or for Cambria; it still loads the raw TTFs the fork keeps in
`packages/fonts/assets/` (Q652's per-family faces come later). The CJK add-on
(`@betteroffice/fonts-cjk`: Noto Sans TC, SC, JP, KR and Noto Serif SC, 3.4
to 8.7 MB each packed) loads only when a document's text or fonts need that
script, so the engine measures CJK text with the face the page paints; without
them CJK text overlapped in view and vanished in edit. A DOCX loads each CJK
face as Unicode-range slices (Epo 2026-10-17): Capy's loaders carry the face's
`slices` (`bundledFontSlices`), so the layout opens the face from its skeleton
(every table but the outlines: metrics and page breaks equal the whole face's)
and loads only the outline chunks the pages draw (exchange-plan's View about
1.8 MB of CJK instead of 17.5 MB). The face is picked by each run's resolved
East Asian language, then the document defaults', then `w:themeFontLang`'s
(Q751 B), else by the script (kana Japanese, Hangul Korean, Han Simplified
Chinese). The viewer worker posts each sliced face's bytes (every outline its
pages draw) with the Office families the layout resolved it for and the
private family (`BetterOffice Sliced <open>.<n>`) its list markers and
watermarks name it by; the frame registers them as `FontFace`s for that
layout only, deleting them when the layout goes. View and Edit run in
separate frames, so Edit opens its sliced faces again and decodes the
chunks its pages draw once more, from the immutable HTTP cache (no network
after the View); within Edit the page hands its decoded files to the engine
worker (the fork's `SliceLocation.files`, checked against the index by
length and SHA-256), and the fork registers its own faces in whichever
thread paints. A slice that fails while the DOCX opens fails the open naming the
file; in Edit that error stays when the room reports Saved later, since the
runtime clears on Saved only the errors of an editor that reported ready
(`frameOpen` in `useOfficeRuntime`, Q781 A). One that fails while the document is edited (offline, say) keeps the
editor running with its characters drawn blank (Q752 B):
`DocxEditorHost`'s `onError` takes the fork's `FontSliceUnavailableError`
(`fontSliceErrors`), sends the `font-slice-unavailable` notice once until
the browser's `online` event, which calls `retryFontSlices()` (no other
retry), and reports a server's failure through `font-failed` by its face
(`reportOfficeFontFailure`, tag `office-font`); every other `onError` stays
fatal. The notice is a warning toast that closes on its timer: the fork
signals no repaint that drew the missing glyphs. Print and the list-card
thumbnail wait for every outline the page draws (the fork's `renderPages`)
and fail when a slice fails: Print shows its failure toast, and a thumbnail
draw that fails ends its capture cycle like any other, so the next edit or
open captures again. A typed character whose slice is still loading paints after at most
300 ms, blank until it lands (Q750 B). Whole CJK faces now load only for
XLSX's family lookups. The editor's
Google Fonts lookup is off (`setGoogleFontsEnabled(false)`), so a document
font with no bundled face paints with its CSS fallback stack. Characters a
document's face and Liberation lack (unstyled Greek or Cyrillic, general
punctuation, arrows, shapes, dingbats) measure and paint with the engine's
backstop, BetterOffice Base Latin, which Capy's provider loads like any other
face (`resolveBaseLatin`): the viewer worker decodes it with `fontpack.wasm`
and sends it to the frame. A face that fails to load
shows an explicit error instead of the fallback layout
(`src/office-runtime/officeFonts.ts`, `pptxFonts.ts`).

XLSX paints workbook families with the same bundled faces once they land
(upstream #2064), decoded by `fontpack.wasm`: the fork's `XlsxEditor` loads
them itself, and Capy's `XlsxViewer` paints its frames through the fork's
`useDefaultFonts`. A face that fails keeps the sheet drawing with the
browser's font and shows nothing, since no layout depends on it (Epo
2026-11-09, Q710 C); the runtime sends `font-failed` with the family and the
host reports it to Sentry (`reportOfficeFontFailure`, tag `office-font`).
Thumbnails and page renders (`thumbnail.worker.ts`, `xlsxRender.ts`) still
paint with the browser's fonts.

A PPTX deck's own fonts (`p:embeddedFontLst`, parts in `ppt/fonts/`, as
Google Slides and PowerPoint save them) are measured and painted too. Google
Slides writes each face as Embedded OpenType with MicroType Express
compression; the fork's `ooxml_text::decode_embedded_font` turns that, a plain
sfnt, an XOR-encrypted EOT or a GUID-obfuscated `.odttf` into TrueType (the
`hdmx` and `VDMX` device tables are dropped). The deck's renderer decodes the
faces at its first layout (every slide shares them; the export worker, which
lays nothing out, never decodes them), each part once however many slots name
it, and registers each slot's typeface and style ahead of a bundled face of
the same name (a deck embedding Arial measures with it, not Liberation Sans);
a family with some styles embedded draws the others in its nearest embedded
face, as the browser does. Display lists name an embedded face by a per-deck
alias, `bo-embedded-<hash of its bytes>`, and the viewer and editor hand the
decoded bytes to the page as `FontFace`s under that alias before the first
paint (`installEmbeddedFonts`), deleting them when the deck closes. So the
canvas, print and PNG paint the measured glyphs, a deck embedding Fustat or
Lato styles nothing in the runtime frame but its own text, and two decks
cannot collide; the presenter window paints in the frame's document, so it
gets the same faces; the native rasterizer uses them too. The decoder checks a
part's tables before copying any (at most 256, none twice, 32 MiB in all) and
keeps 16-bit coordinates; one part's blocks, rebuilt glyphs and font are
bounded by 32 MiB. A deck's embedded fonts may cost 64 MiB: each part's size
and declared blocks are charged before they are decoded, what the run-length
stage expands as it grows, and the font kept after, whether a decode succeeds
or not; at most 64 parts register. A part that
is missing, cannot be decoded or does not fit is skipped, and a face the
browser refuses is dropped from layout as well (console warning); that text
keeps the bundled face or the CSS fallback as before, with no error. Saving
and export copy `ppt/fonts/` and the list untouched
(`src/office-runtime/PptxViewer.tsx`,
`vendor/betteroffice/crates/ooxml-text/src/embedded_font/`,
`vendor/betteroffice/crates/pptx-render/src/layout.rs`).

The iframe sandbox allows scripts and its own origin, but the runtime origin is
cross-origin from the app, cookie-less, and restricted to the app by CSP
`frame-ancestors`. Host and runtime validate exact origins and the message
source; production refuses to create an Office runtime on the app origin. This
contains a compromised document engine without relying on the sandbox's
same-origin escape-prone combination on the application origin. The engines
are single-threaded; an iframe alone does not enable `SharedArrayBuffer`. If
threaded WASM is introduced later, configure isolation headers on this runtime
origin without isolating the SPA. The iframes also get
`allow="clipboard-read; clipboard-write; fullscreen"` (`officeRuntimeConfig.ts`,
next to `sandbox`) so the editors' right-click Cut, Copy and Paste reach the
clipboard (Paste shows the browser's permission prompt once) and PPTX Present
can go full screen from the separate runtime origin with the full-screen
permission Capy hands over (without `fullscreen` in `allow` the request is
refused); the sandbox flags are unchanged: the PPTX presenter window is one
Capy opens, and Capy opens it only for a command its menus mark
`popup: 'presenter'` (an `open-presenter` naming anything else is ignored).
While the runtime reports a PPTX show (`presenting`) its frame covers the
whole page at the top z-index, so a compromised runtime could draw over Capy
for as long as it claims a show; the frame stays sandboxed and cross-origin.

PDF is not loaded into the Office iframe. `react-pdf` is the only PDF viewer
surface and `pdfjs-dist` is its engine. Both the viewer and upload-analysis
worker use the bundled same-origin PDF.js worker, so neither depends on a CDN.
The viewer preserves every page wrapper for stable scroll geometry but mounts
PDF.js canvas and text layers only near the viewport, plus the first and cited
pages. This bounds renderer memory on long documents without weakening exact
citation scrolling.

## Upload and import analysis

**The Upload tab is board T4** (Epo 2026-11-03): under the drop area, a Files
list with one row per file (icon, name, size, remove), then one Topic dropdown
for the whole upload (the open item's topic, else Other files; topics in order
with Other files last and no New topic), then Cancel and Upload. There is no
parse-mode choice, File Details heading or cost summary: each file goes with
`defaultParseMode`, or with no parsing when the browser's analysis below
refuses fast parsing (the row says it is added without processing) or the
uploader is out of AI credits (`outOfCredits` in `features/billing/credits.ts`:
nothing available and auto-reload off), when one line says files won't be
processed and every file goes store-only. A row still shows what stops it (a
name over the limit, an audio length past the cap, analysis still running)
and Upload waits for it. The Import tab keeps the per-row topic and parse-mode
pickers and the cost summary described below.

Local selection and Google Drive/OneDrive selection both lead to the same
details dialog. Files above the uploader's 10 MiB/30 MiB cap are
rejected before they enter the list, except DOCX, PPTX, XLSX and raster
images, whose cap is checked after the compression below; unknown formats
remain eligible for store-only upload. Cloud metadata comes
from `sources/import-inspect`; the analysis worker reads provider bytes through
a bounded, authenticated same-origin proxy, so provider tokens never enter the
browser. The proxy accepts only editor access, bounds response bytes, validates
redirect destinations against public IPs, strips cross-origin credentials, and
serves opaque attachment bytes with `nosniff` and `no-store` headers.

One dedicated worker analyzes one parse-enabled file at a time. Removing a row
or switching it to no parsing cancels queued work and terminates the active
worker for that row. A completed result stays cached when parsing is toggled off
and back on. Each row owns its progress bar; there is no separate queue panel.

PDF.js reports an exact PDF page count and estimates the text-less pages
from the text layer with the parser's own rule: a page with fewer than 40
text-layer characters is text-less and will be read by the ingest worker's VLM
(`TEXTLESS_CHARS` in `sourceAnalysisCore.ts`). It reads
text only (no operator list) and loads the packed pdf.js CMaps, which Vite
emits as same-origin assets fetched on demand, so non-embedded CJK fonts read
as text rather than scans. The OOXML probe reads ZIP/XML parts:
PPTX slide count is exact, while DOCX pagination (the larger of Word's saved
page count and the body's page breaks), XLSX rendered pages, and every Office
text-less classification are explicitly estimates. XLSX estimates printed
pages from each worksheet's used row/column extent because its eventual
LibreOffice print layout is not available in the browser. Every format stops
at the upload policy's fast-parse `maxPages`. Each PDF.js open, page load and
text read has 5 seconds, since a malformed stream can leave a PDF.js promise
unsettled; there is no whole-document time or memory budget. OOXML extraction
is limited to 4,096 archive entries and 128 MiB of selected expanded XML;
media payloads and unrelated package parts are never inflated by the probe.

The estimate feeds the dialog summary and the page limits, both from
`source-upload-policy` (`parseModes[fast].maxPages` 1,400 and `maxOcrPages`
500, the parser's own env values `CAPY_PARSE_MAX_PAGES` and
`CAPY_PARSE_OCR_PAGE_CAP`; the OCR names predate the VLM read). Every reserved fast-parse source carries
an estimate, except a legacy Office file
([Legacy Office files](#legacy-office-files)), so a failed analysis keeps Add
disabled until the row is removed or switched to no parsing. The row names
the failure: a damaged file, more
pages than `maxPages` (fast parsing is also disabled in the row's mode menu),
or the generic message for a transport error or a browser safety limit. A PDF
that needs a password to open (an owner-password-only PDF opens and passes) is
not a failure: its row switches to no parsing, fast parsing is disabled in its
mode menu, and a muted notice says it is added without parsing; the parser
refuses one that arrives anyway as `parse_unreadable`. A PDF whose
text-less count is above 105% of `maxOcrPages` is refused; from 95% up to that
it warns and uploads, since the count can be off by a few pages and the parser
refuses the file if it really is over. Office text-less estimates miss
slide-master text, so they warn from 95% and never block. The upload sends the
page count, and the gateway refuses a fast-parse reservation above `maxPages`. Images and audio do not enter the
browser page analysis queue: the ingest worker captions images (a cost
deliberately absent from the page-based estimate) and transcribes audio. A
local audio row reads its length from the file's metadata instead: it shows
"reading", the minutes and expected credits at `audioSecondCreditMicros`, or
"unreadable" (the worker checks it), and blocks submit while reading or past
`audioMaxDurationSeconds` (two hours). The upload sends the whole seconds as
`durationSeconds`, which the gateway refuses past the same limit.
The server-owned page rates (0.4 credits per page with a text layer,
`digitalParsePageCreditMicros`, and 1.0 credit per page the VLM reads,
`vlmIngestPageCreditMicros`) are returned by `source-upload-policy`; the
estimate charges each text-less page the VLM rate instead of the digital one.
Parser receipts and the VLM reads remain authoritative for settlement.

**Compression before the upload** (Epo 2026-10-24,
[backend-storage-quota.md](../backend-storage-quota.md#image-compression-and-checks)).
When a local DOCX, PPTX or XLSX row starts its transfer, a worker
(`src/features/workspace/sourceCompress.ts`) compresses the pictures inside it
and removes its EMF and WMF pictures with the drawings or objects that show
them; an image row is shrunk to 5 megapixels the same way, HEIC/HEIF, TIFF and
JPEG 2000 through decoders loaded only for them. The row reads "Compressing
images…" meanwhile, then uploads the result, which is what is stored, charged,
downloaded and opened: its SHA-256 is the base the edit session names. A
picture whose format changes is renamed inside the package (`image1.png` to
`image1.jpeg`), its relationships and content types following; an image source
that changes format is stored as `<stem>.jpg` or `<stem>.png`. The per-file
cap applies to the result. A file still over it or an image source that
cannot be decoded fails in its row before anything is sent; a picture the
worker could not read or fit stays as it is, and the gateway's header check
refuses the file if it is still past the limits. Every such failure shows its
reason in the row and is final. A warning toast after the upload names how many EMF or WMF pictures
were removed. Cloud imports get the same treatment in the import worker before
the file is stored, and the import status carries the same count.

The same dialog submits each cloud row with its own topic and parse mode;
there is no caption toggle, because embedded figure captioning was retired.
Browser analysis is advisory and does not replace ingest or decide whether a
source is searchable.

### Legacy Office files

A `.doc`, `.xls` or `.ppt` is converted on the ingest host to `.docx`, `.xlsx`
or `.pptx`; the converted file replaces the uploaded bytes and the file is
renamed (decisions 2026-11-11,
[agentic-retrieval.md](../agentic-retrieval.md#legacy-office-conversion)). The
browser reads OOXML only, so it does less for these files:

- The upload policy lists the three formats under fast parsing, so
  `defaultParseMode` gives them `fast`, but no analysis runs: the row starts
  idle with no page count (`initialAnalysisStatus`), nothing holds its submit
  (`sourceAnalysisBlocksSubmit`), and the upload carries no estimate. The
  server parses the file once it is converted.
- The pictures are not compressed before the upload (`sourceCompression`
  returns null). The file goes as picked, within the plain per-file cap, and
  the server applies the picture rule to the converted file.
- With parsing off the upload takes no ingest slot (`needsIngestJob` is
  false); it is still converted.

The conversion is told from the name alone, with no API field
(`legacyOfficeTarget` in `features/files/fileUtils.ts`): a file still named
`.doc`, `.xls` or `.ppt` is waiting for its conversion, in it, or failed in
it. One that is `ready` under a legacy name was stored without a conversion
(a hand-in's file, or a paper's whose uploader had no credits) and reads as
any file without an index. Such a file has no Office session; its failure
message is in [error-handling.md](error-handling.md). Once renamed it is an
ordinary DOCX, XLSX or PPTX: it opens in the Office runtime and is `pending`
again for its parse, or `ready` when it was uploaded with parsing off.

What the open file shows under a legacy name (`FileViewerContent`, mock A,
Epo 2026-11-11):

- `pending` or `processing`: the pane's loader with "Converting to a new
  Office format…" (`FileLoading`, `files_converting`), for every reader,
  until the rename.
- `ready` or `failed`, opened by someone who may reprocess the file
  (`canConvertLegacy`): the download-only screen in its conversion form
  (`UnsupportedPreview` with `convertTo`). Its title is "Old Office format"
  (`files_legacy_title`), its body "{ext} files can't be opened here. Convert
  this file to {target} to view and edit it." (`files_legacy_body`), and a
  dark button, "Convert to new Office format" (`files_legacy_convert`, the
  default `Button` variant), sits over the unchanged Download original.
- `ready` or `failed`, opened by anyone else: the plain download-only screen
  (`files_preview_unavailable`, Download original).

`canConvertLegacy` follows who is offered the file's ⋮ Retry processing: the
workspace's owner while the workspace is not read-only (`isWorkspaceReadOnly`
on its capabilities), or, for a file outside a workspace, its payer
(`isPayer`) unless the account is frozen. A workspace file waits on the
loader until the workspace has loaded. Convert is the file's Retry
processing (`useRetryFileProcessing`, `fast` sent, the started toast of the
⋮ Retry); the server reruns the upload's own pipeline whatever mode is sent
([agentic-retrieval.md](../agentic-retrieval.md#legacy-office-conversion)).
The button stays disabled while the file's retry is pending
(`useRetryingFileIds`), and the mutation's settle rereads the open file's
detail, so the screen turns to the converting pane. On a failed file the
same button tries again.

A file row carries no hand-in field, so the viewer cannot tell a hand-in's
file. The submission surfaces open a hand-in with its assignment
(`SubmissionItem`, `PaperPane`) and never mount this viewer; a hand-in
opened by a typed `/files/<id>` address shows the button to someone
`canConvertLegacy` admits, and the server refuses the press (409
`revision_conflict`, the default mutation error toast).

No event names the rename, so an open file learns it from a reread:

- In a workspace the swap sends the tree event, which refetches the files
  list. `filesQuery` then invalidates the cached detail of any file that is
  still named as legacy there while the list row has another name, once (the
  parse that follows changes no name), without cancelling a reread already
  under way.
- A standalone file has no tree event. The worker publishes one ingest event
  after the swap (`pending` when a parse follows, `ready` and not indexed
  with parsing off), and `applyIngestEvent` rereads the owned-files list and
  the detail while a cached copy is still named as legacy. Once renamed, the
  parse's own progress events reread nothing.

The upload panel's row shows the stored name once the file exists, so it
follows the rename too.

Under MSW the mock worker converts a legacy upload after its two seconds
(`convertMockLegacyFile` in `src/mocks/officeFixtures.ts`): the file takes the
new ending, a revision and the Biology fixture of that format as its bytes,
and opens in the runtime. The mock then sends the worker's event after the
swap (`mockConvertedEvent`), named by its workspace or as the owner's
`ingest` notification for a standalone file, and with parsing on ends the
parse two seconds later with a done event. The mock policy lists the legacy
formats under fast parsing as the server's does. The mock's Retry processing
converts a legacy file that is failed or `ready` under its legacy name the
same way, with parsing off (`convertMockLegacyUpload`), and a converted
dialog fixture stops answering with its broken link and session
(`isDialogFile`). Conversion fidelity is
LibreOffice's; what was measured, and on which files, is in the
[report](../../bench/parsers/reports/2026-11-11-legacy-office-conversion.md).

## Citation geometry

PDF regions use 1-based pages and normalized `[x0,y0,x1,y1]` coordinates in
`page-1000-topleft` space. PDF sources retain their normal read-only overlay.
Office PDF coordinates do not map directly to the native editor layout.

Office citation clicks pass the quoted passage through protocol v4 to the existing
native viewer. DOCX searches current paragraph text (grouped by `w14:paraId`, so a
quote can span a page or column break inside its paragraph; the layout block
key when the file has none) and overlays its current run geometry. PPTX searches native text boxes and draws their current line rectangles.
XLSX enumerates defined cell addresses in the current OOXML package, matches the
viewer's displayed cell text, and uses its current viewport geometry. Matching
requires a complete unique quote of at least 12 non-whitespace characters; short,
ambiguous, unsupported and off-page matches open without a highlight. Workbooks
are bounded to 20 MiB of relevant XML and 20,000 cells; decks to 200 slides.
No editing engine is loaded just for citation matching. Reopening resolves
against the saved state.

The editors take the same citation, in the `load` and in `set-citation`, with
the same rule (`citations.ts`), the same `CITATION_FILL` and the same scroll
(Q667, landing before the handover per Q799 so a highlight carries through it):

| Format | Match | Mark | Jump |
| --- | --- | --- | --- |
| DOCX | the rule over the paragraphs the engine's `searchText` finds with the quote's longest piece (`quoteProbe`), picked once outside render; a body paragraph (table cells included) marked | `DocxEditorRef.showCitation`: the paragraph's live range over the canvas pages | centred once the pages are presented, again if the fitted zoom settles before the reader moves (Q811 A) |
| XLSX | `liveXlsxCitation`: the workbook search for `quoteProbe`, then the rule over those current cells | `markedCell` fills the cell | the editor scrolls to it with View's 100 px of context, selecting nothing (Q810 B) |
| PPTX | every slide laid out (`layoutSlide`) through `slideCitationItems` | `textMark` fills the text box's lines | `goToSlide` without taking the focus, then centred if a zoomed slide hides it |

Highlights are display only in both modes: nothing reaches the document, its
undo history or saved state, and the mark is drawn over the editor, not in it.
DOCX and XLSX leave the user's selection, presence and any open cell draft as
they were; PPTX moves to the cited slide, which co-editors see. A cell on
another sheet switches the editor to that sheet as a tab click does (Q812 B:
presence moves there, an open cell draft commits, the sheet's own selection),
then the cell is marked and scrolled to, unselected. A highlight
stays until the next citation replaces it or none clears it, as in View, and
only while the paragraph, cell or text box it marks still holds the quote
(Q809 A): checked with the same rule on every change to it (DOCX each layout,
XLSX each drawn frame, PPTX each slide frame), never moved to follow the text,
so a row inserted above, a sort, a replaced or joined paragraph or a deleted
sheet takes it away. Q802 B (the skeleton until every page is in) is View's.

Google Docs, Sheets and Slides imports export DOCX, XLSX and PPTX respectively;
Drawings still export PDF. Acquire rejects a source whose current export format
differs from the reserved content type. Source bytes count
toward the owner's quota, so switching export formats can increase or decrease
storage. Export-size checks still enforce the provider and owner upload limits.

The parser converts Office sources to a temporary PDF for OpenDataLoader. Bundle
v4 retains structured blocks, images, furniture and compact page-text/heading
evidence, with no Office PDF. `CAPY_OFFICE_PREVIEW_MAX_BYTES` still bounds the
temporary LibreOffice output. Native PDFs alone may include a repaired `parsed.pdf`.
Migration 0016 removes the obsolete preview schema. No legacy data migration is
needed: production has no data and UAT data was cleared.

`GET /api/files/{id}/links` signs source downloads and PDF preview links (an
Office view never reads it: it opens from its source session). Each
consumer reads its link on mount; links are dropped on unmount. Unsupported-file
download signs on click, and audio retry signs a fresh link. Read links use
`B2_LINK_TTL`.

## Edit and save lifecycle

DOCX, XLSX and PPTX edits share an authenticated `source:<fileId>:epoch:<n>`
room. `source_documents` stores the current state, trimmed net effects and
durable checkpoint. A NULL state means seed(base) until the first edit:
opening, viewing and agent inspect persist nothing, and every instance loads
the same deterministic seed (text seeds under a fixed client too). A writer's
sync writes its contributor marker even when it brings nothing new, so a save
whose room adds nothing to the durable state but markers stores nothing and
answers with the current checkpoint: Saved shows, and a NULL state stays NULL.
The first save with an edit binds the session's base SHA (equal to the one the
upload recorded, when there is one) and, for text, records its seed's size
(`seed_bytes`); it never writes the file's own SHA, which the upload's
completion and ingest write (Epo 2026-10-17). An Office state that grew
from seed(base) is stored as its Yjs change over that seed (the update past the
seed's state vector, plus the whole delete set), with the seed's SHA-256 in
`state_seed_sha256`: a one-edit DOCX or PPTX row is under 1 KB instead of the
whole document model. Every write checks that seed plus the change rebuilds the
exact state. A save takes the change from the merged document it already holds
and compares the rebuild with that document's encoding; only when the two
differ (a layout a fresh document merges) does it re-encode a fresh copy, so
the stored bytes are the same either way. Every read re-seeds the base, refuses a change whose seed hash
differs (the engine now seeds that base differently: publish it on the
previous engine) and requires that nothing stays pending. Text states are
stored whole; every Office state names its seed (a CHECK since migration
0043). No row stores a baseline: the indexed baseline always derives from the
base, as the decoded text or the engine baseline of seed(base), and the service
keeps seeds and derived baselines by base SHA next to the bases in its disk
store (see below). A publication without later edits returns the state to NULL. The Go API
rechecks current source access, epoch and account state through a small
access-only endpoint for incoming edits, at most every 30 s per connection. That
check is a lock-free read (no file advisory lock, workspace or account row
lock) on one snapshot; the checkpoint that saves the edits rechecks every
contributor's locked account under `sourceLockTx`, while the role, frozen and the
storage limit stay admission-only (the 30 s recheck window, Q634; an agent edit
with no room to admit it has its actor's role checked by its own checkpoint, and
one in an open room has it checked again after the engine's call, just before the
room admits it). Checkpoint writes do not
check storage: a save only updates the ledger (see [storage quota](../backend-storage-quota.md)). The checkpoint answers with the new
checkpoint and an agent edit's receipt only. The browser's editing session read
carries neither the baseline nor pending effects, and a text state only: an
Office editor takes its document from the room's sync. Saved means the
server has acknowledged the requested checkpoint; Ctrl/Cmd+S flushes that same
path. The browser asks for a checkpoint 1 s after typing pauses. Like a
material room, that request only registers its receipt for the room's next
debounced store (source rooms: 5 s idle, 30 s at most,
`COLLABORATION_SOURCE_DEBOUNCE_MS` and `COLLABORATION_SOURCE_MAX_DEBOUNCE_MS`;
material rooms keep 2 s and 10 s), unless no store is waiting to carry it. An
explicit save (Ctrl/Cmd+S, the editors' save buttons, leaving Edit, and the
first sync) sends `flush` and persists at once, as do the publication handoff
and the maintenance pause. A save starts from the instance's last durable copy
of the room while the row still names its checkpoint and base, reading only those
two columns; a conflict reads
the session and state again. Shutdown flushes every room's pending store, and
the collaboration container has a 60 s stop grace period for it. File › Save in the Office header is Capy's own command
(`capy.save`) and takes the checkpoint directly, as Ctrl/Cmd+S in the runtime does through its `checkpoint` message, with
nothing serialized. The XLSX save
button has no such hook: it serializes the workbook, and the runtime discards
the bytes and requests the checkpoint. Flushing pending input awaits each editor's own
flush (`flushPendingInput` in DOCX and PPTX; XLSX `flush`, which settles or
throws), and exports use the editors' save APIs, which flush first. Each room
runs one save at a time with at most one queued behind it;
callers arriving while one is queued for the same document share it and
receive its outcome, and a reloaded room's new document queues its own save.
Credits gate parsing and AI work, independently of durable saving.

DOCX typing is never dropped around a press, as in Google Docs. A press that cannot
be placed yet, before the page geometry is ready (right after opening) or while
earlier input is landing, is held (`usePagesPointer`, `InputOperationQueue.hold`):
what was accepted before it, a composition included, lands at the old caret in
order, the caret goes where the press was on its page once both are done, and what
is typed meanwhile waits behind it and lands there, in the story the press opened.
The press keeps its place as fractions of its page, so scrolling, zoom or a sidebar
do not move it. The last press wins and starts no drag, it leaves focus where the
reader has it by then, and a double click in that time opens no band and selects no
word. A wait for the geometry ends after 10 s (its engine can fail to load) or on a
flush, a pause or a click outside the frame included: the press is dropped and what
was typed lands at the old caret and saves. Destroying the session lands it first
too. A closing or reloading frame loses it, as any input still in the frame.
A press that places no caret (a band on a single click, a note area no note claims,
a position that resolves to nothing) leaves typing where the caret was. The input
exposes placement state and selection for browser checks.
Run language metadata survives the native seed, Yjs projection and OOXML export,
and so does a run's font hint (`w:rFonts w:hint`), held in its own `fontHint`
mark so typing in the run and picking a font keep it. Picking a font sets each
run's Latin and complex-script fonts (`w:ascii`, `w:hAnsi`, `w:cs`, dropping
those slots' theme fonts, which would win over it) and keeps its East Asian
font, as Word's font box does (`picked_font`, one pass over the range with one
retain per stretch of equal fonts); an East Asian face (SimSun, Microsoft
YaHei, MS Mincho, Noto Sans CJK, the faces Word's metrics table lists and
their weights and variants, the ST, FZ and Nanum faces, or a name in CJK, kana
or Hangul script; `is_east_asian_family` in ooxml-text) also sets the East
Asian font. A select-all pick in a file whose runs alternate East
Asian fonts takes about 24 ms against 7 ms before and stores about 1.4 MB of
room update against 0.5 MB, since each stretch keeps its own font. The save
writes the fonts the editor holds and adds none (no `w:cs` copied from
`w:ascii`, no name the seed resolved for a slot that has a theme font).
A DOCX save writes each paragraph's source properties back as they were and
writes over them every paragraph property the editor holds differently from
what the seed gave it (direct formatting, else the list level, else the style,
with a table style's paragraph formatting in cells; `seededParagraphProperties`,
shared by the projector and the save). Style, list and table values are never
copied into a paragraph, so an untouched paragraph saves with the paragraph
properties its source had. Runs and cells follow the same rule (2026-10-21,
export-only; seeds and live state are unchanged). A paragraph whose text and
runs are still as its source had them saves its source runs as they were,
each with its own rPr (its run style and direct formatting), so a style
changed in Word later restyles them and runs the seed resolves alike (an
explicit automatic colour under a coloured heading, character shading,
`w:snapToGrid w:val="0"`, `w:cs`) are neither merged nor given each other's
properties, while adjacent runs with the same rPr (Word's rsid splits) save
as one. In any other paragraph a run whose formatting is what the seed
resolved for its source paragraph's runs saves their rPr when they all have
the same one and that rPr writes nothing the seed did not resolve (a pattern
`w:shd`, `w:color auto` under a coloured style or a lone `w:cs` would spread
to text that never had it; an explicit off such as `w:b w:val="0"` counts as
resolved, since the seed holds only what is on), and resolved values
otherwise; a run the session
reformatted saves resolved values. What the seed resolved is computed under the
paragraph's current style, so a paragraph restyled in the session saves the
look the editor shows (its runs keep the old style's values; making them
follow the new style is the seed-side todo). A source table cell saves its
own tcPr plus only the border and margin sides that differ from what the
seed resolved from its table and table style (a cell made in the session
saves them all). Both save ports ask their own seed what it resolved
(docx-edit `SeedResolution`, documentToYrs `seededRunAttrs` and
`seededCellFrames`) and are held to one case file
(`crates/office-service/tests/fixtures/source-formatting-cases.json`). An
unedited save's document.xml is about the source's size: 5.6 MB for the
1,400-page handbook whose source has 6.4 MB, 12.1 MB before. The native x40
handbook export takes about 16 s against 13.3 s before; the TS projection
of the x10 handbook 1.6 s against 1.36 s and of the 96-table ladder 6.9 s
against 6.1 s. A paragraph made in the session still saves resolved values
(a follow-up in the central todo list).
The pPr children the model has no field for
(`w:kinsoku`, `w:wordWrap`, `w:overflowPunct`, `w:topLinePunct`,
`w:adjustRightInd`, `w:mirrorIndents`, `w:suppressOverlap`, `w:textDirection`,
`w:textAlignment`, `w:textboxTightWrap`, `w:divId`, `w:cnfStyle`) ride the
source formatting (`extraChildren`), so they stay on a paragraph the editor
changed and on both halves of a split, and `w:framePr` keeps its drop-cap,
lines, spacing, height-rule and anchor-lock attributes; the writer puts pPr
children in schema order. A vertically merged continuation cell, which the
seed folds into its restart cell, saves with its source paragraphs' properties
and no text (`continuationContent`: the source row is the one a seeded cell of
the same row names, within the restart cell's own merge, and a cell counts as
seeded only while its story holds one of its source paragraphs, so a new table
in a deleted table's slot takes nothing); a continuation in a row with no
seeded cell, as in a row the session added, saves an empty paragraph. A row's
skipped grid columns (`w:gridBefore`, `w:gridAfter`, `w:wBefore`, `w:wAfter`)
save while the row's cells and skipped columns fill the grid; the editor lays
every row out from the first column, so a row it adds next to such a row, or
one a column deletion leaves too wide, drops them. A cell paragraph made by
inserting a row, column or table or splitting a cell holds no alignment of its
own, and the editor gives it its style's values in its cell (`styleNewCells`,
one style read per cell), so a new header-row cell shows centred as the file
and Word do; the insert and that styling undo in one step (`inOneUndoStep`). A property the
editor holds nothing for is removed. Line
spacing and its rule, and the first-line indent and its hanging flag, save
together; a changed indent drops its character-unit twin (`w:leftChars` and the
like), which Word would otherwise prefer.

Editor operations store explicit values so Word shows what the editor does: an
indent the ruler or Decrease indent clears that the paragraph's style or list
level sets is stored as 0 (`explicitParagraphAttrs`), so the drag sticks, and a
style tab stop the ruler removes as a `clear` stop. A first-line or hanging
indent set on a numbered paragraph, zero included, wins over its list level's
in both seeders, as in Word. Applying a style (the
picker, Enter's next style, the toolbar, the ref API; `applyStyleValues`) keeps
direct paragraph formatting as Word does: each key a style controls
(`STYLE_CONTROLLED_PARA_ATTRS`: alignment, spacing before and after with their
line units and auto spacing, line spacing and its rule, contextual spacing, the
indents and hanging flag, keep with next, keep lines, widow control, page break
before, outline level, borders, shading, tabs, right-to-left, snap to grid, East
Asian auto spacing) that the paragraph holds nothing for, or holds as its old
style gives it, takes the new style's value (`styleParagraphValues`, what a
fresh paragraph with that style seeds as), and every other value stays. A value
equal to the old style's counts as the style's, unless the paragraph's own
source pPr set it and it still holds that value. The paragraph mark's run
defaults become the new style's with the mark's own run properties over them,
so its size stays; a character style on the mark (`w:rStyle` in the mark's
run properties) is not resolved into those defaults. Where the paragraph's
numbering came from its old style (or
it has none), the style's numbering and list rendering replace it
(`STYLE_NUMBERING_ATTRS`; the editor reads the package's numbering from the
materialized source, as the held host document carries none); numbering set on
the paragraph itself stays, with its level's indents. The save reads where a
paragraph's numbering came from off the paragraph (`numPrFromStyle`, recorded
by the op) and renders a list no source paragraph had with that style from the
style's numbering or else the paragraph's own level, so a style's list applied
in the session saves no indents, taking the style away leaves none, and a
directly numbered paragraph given another style writes no `w:ind` for its
level. A key the new style
leaves out is written as an explicit null, so two peers applying different
styles converge on one style's values (about twice the Yjs growth of removing
it, accepted). Run formatting stays the host's to apply. In a table cell the
values, and the save's comparison, take the table-style paragraph formatting of
the cell (`cellParagraphFormatting` in the editor, `cellContext` in
`yrsToDocument.ts`, one helper behind both). A cell the table had at open (its
story still holds one of its source paragraphs, by paraId from the materialized
source: the editor keeps its first materialize as `sourceDocument` and passes it
to every export as `yrsToDocument`'s `source`, since each later export's base is
the previous projection; a failed materialize fails the export) keeps
the look the seed gave it, also after its row or column moves; the editor shows
that look until the file reopens. Any other cell, a row or table made in the
session (by a peer too) and a reused cell id included, takes its current table
and position. So an untouched moved cell writes no stale header, last-row or
last-column look as direct formatting, a style picked in it writes only the
style, and Word shows its new place's look. Paragraphs a merge brings into a
cell compare against that cell's seeded look, so when the merge changes it (it
reaches the last column with that look on) they save their old cell's look as
direct formatting. Current positions read only the parent story's table
payloads (`storyTables`), once per style per toolbar or ruler command, and
Enter's next style passes the current paragraph's style values without listing
the story. Ops store tab stops in the seed's shape (`position`, `alignment`,
reading the older `pos`/`val` too) and the hanging first-line flag as a boolean.
Enter at the end of a paragraph (comment references after the caret aside,
so the reference stays with the text; a field ending the paragraph counts, as
the engine's split receipt reports it with `atEnd`, which the editor's Enter
reads) gives the new paragraph a copy of all its properties, as Word copies
the paragraph mark (`split_paragraph`): style and
list (so a list goes on whether the paragraph or its style gives it),
alignment, indents, spacing, borders, shading, tabs, keep with next, keep
lines, widow control, page break before, the mark's run properties and the
source formatting, so the save writes the source pPr, unmodeled children
included, for both paragraphs. The tracked mark insertion or deletion and the
source runs stay with the text's paragraph, the copy's `w:pPrChange` takes new
revision ids, and a section the paragraph ends stays with the mark that ends
it, the new paragraph's. Where the paragraph's style names another next style,
the new paragraph takes that style clean (`applyNextStyle` first clears what
the split copied, tracked in suggesting mode so Reject all keeps the heading),
so body text after a numbered heading has neither its list nor its direct
formatting. A peer's paragraph property change made while another peer presses
Enter at that paragraph's end lands on the new paragraph, which ends with the
source's mark (a fork item moves the new mark after it).
Enter in a list item that was empty before it (one holding a field, picture or
break is not) works as in Word (`endEmptyListItem`): a nested item moves up one
level, and a first-level item leaves the list, numbering set on the paragraph
going and a style's list turned off with `numId` 0 whenever the style gives
one, the indents becoming the style's without its list.
A split in the middle of a paragraph or before a block
leaves the source mark's tracked insertion or deletion (`pPrIns`, `pPrDel`) on
the source mark, and the new mark's copy of a tracked property change
(`w:pPrChange`) takes a new revision id. A revision id the editor makes saves as
2^30 + a 30-bit hash of the editor id, so it keeps its number in every save,
incremental ones too, on every peer and across publications, and stays within
int32 above the small ids Word writes; two editor ids, or one and an id from an
earlier publication, colliding is possible but unlikely. The engine's suggesting-mode
paragraph property changes (unused in Capy) save, but with the editor's
resolved values as the previous pPr rather than the paragraph's own.
PPTX uses a native textarea for typing, clipboard copy and paste, and IME composition. Copy puts the selected text on the clipboard as plain text and HTML (bold, italic and underline set on the run); a selected shape copies its whole text, one story per line. Read-only allows selecting and copying text, with typing, paste and cut refused; there is no cut. Keystrokes in one text box less than 500 ms apart form one undo step (the browser engine reads `Date.now`); a caret move (a click or an arrow key), a paste or any other edit (slide, shape, image, formatting) starts a new step (IME composition stays part of typing), and Undo/Redo end the run. Edits over a selection that crosses paragraphs (typing, paste, IME, Enter, Backspace, Delete) replace it in one transaction and one undo step, joining the paragraphs under the first one's id and properties; a split (Enter or a newline) keeps the original paragraph's id on the first half and its properties on both halves, as PowerPoint continues a list, so Enter then Backspace restores the paragraph exactly (in a list item Backspace first removes the new item's marker, then joins); a refused edit changes nothing and no longer blocks later saves. Read-only speaker notes are `readOnly`, so they can be selected and copied.
Save waits for composition to commit, and refuses an unmounted presentation or
an interrupted composition instead of claiming it was saved.
DOCX's accepted input queue and PPTX image decoding report pending work to the
host immediately. That pending state keeps Saving and the close warning active
until native updates reach the shared document, whose durable receipt then
controls Saved. A failed DOCX input queue stays pending until the session ends.

Each incoming source update is checked without copying the room: contributor
markers against the decoded update, and size against an estimate kept from the
room's applied update bytes, less the payload bytes each update's deletes free
(Epo 2026-10-19, `ydoc::apply_freeing`): counted after the apply and before
the commit over the transaction's own delete set, so the cost follows the
deleted structs; a string's bytes, a binary's length and a value's strings and
buffers, never the item headers or the deleted markers, and only items that
existed before the update, that the commit collected, and (Office) newer than
the seed, whose content a delete only marks in the stored change. Overwrites,
deletes and replaced pictures no longer drift the estimate toward refusals.
The estimate is not an upper bound of the state: it undercounts scattered
deletes (about 13 B each) and formatting such as bold (about 10 B), whose
headers and markers it leaves out, and overcounts typing (about 26 B a key), so
the save's exact check below stays the last word (office-cap investigation,
2026-11-22). The writer's access is revalidated at most every
30 s per connection (Epo 2026-11-24). A narrowing membership, role or share change closes the
connections of those it took the file from, through the collaboration eviction
outbox's `revoke`, and a user's own account lock closes theirs. The recheck closes
a lost role the same way if it comes first (4403, no notice, the access check's
code `role_lost`); anything else (such as the owner's account state for a
collaborator, which the read-only strip answers) takes effect within those 30 s,
and every checkpoint rechecks each writer's account. Each room has its own state cap (`sources::state_cap`, Epo
2026-10-17): its seed plus the export cap (the largest plan source file,
`max(plan_limits.source_file_max_bytes)`, or in a text room the flat
`text_file_max_bytes`, Q629, Q630; read with the room's stored rows)
less the base file and, for Office, a 1 MiB margin (a text file's export is the
text its state holds, so it has none, Epo 2026-11-06), within the 100 MiB ceiling every room
shares (WebSocket frames, downloads, offline drafts).
Pictures that came with the file are references in the seed but bytes in the
export, and an inserted image is in the state at least as large as in the
export (a DOCX picture is a base64 data URL there, 4 bytes per 3; a PPTX one
its bytes), so a room's edits keep its export under the plan limit. An
export over it still publishes (Epo 2026-10-19; `FinalizeSourceRefresh`
refuses only past the source ceiling, Go's `sourceCeilingBytes`, KEEP IN SYNC
with `MAX_SOURCE_STATE_BYTES`, which also stays the Rust export's hard stop),
since its base and saved edits are already stored; after the rebuild its base
leaves no growth budget, so the file opens at its size limit. A
second use of an original picture binds the same package part
(`bind_media_reference`), and DOCX paste carries text runs only, so no export
writes an original twice. Admission keeps `STATE_WRITE_RESERVE_BYTES` (64 KiB)
free under the cap, so the contributor marker written after an update fits and
the save's check against the cap stays exact; an agent edit is held to the
same reserve and counts toward the room's running size. An agent edit (its
Undo and Redo too) goes through the room's admission like a writer's update:
an open room's on its snapshot (Q402), and one computed with no room open
looks again right before it commits and goes to a room that opened meanwhile
(Q826 A, `edits::source_request`), so at the cap the agent is refused (413,
which Go words for the model) and no room resets for size. A room loading
while such a commit is in flight waits for it (`sources::edit::Commits`), so
it loads the committed row before any writer's update. A person opening Edit
then waits that long before the room answers the join (View needs no room):
one Go checkpoint, usually tens to hundreds of milliseconds, at most the
gateway's 60 s timeout if Go hangs (Q831 A). A room that is loaded but does not
hand over its snapshot within 10 s, or rooms that keep opening and unloading
for three rounds, refuse the edit before anything applied instead of the edit
writing past them (Q829 A): the authority answers 503, which the agent's tool
retries and then reports as "might have been saved, re-read before further
editing", so the agent redoes the edit. A file with no
growth budget left reads as not editable (Epo 2026-10-20) once Edit is
pressed. View reads no session, so the mode control stays on until then: the
up-front check that disabled it in View went with the view read (2026-11-30),
and it matters only once editing is back (files are view-only for now, Q853
A). An edit
open whose read says `growthBudgetBytes` 0 stops before it joins the room
(`opensAtSizeLimit`) and drops to view with a size-limit notice, the control
disabled from then on (`useSizeLimitView`), unless it holds drafts (recovery,
or restored drafts being sent), which still open so they can be seen, copied
out or discarded. Text follows the same rule. The budget's growth is the
durable state's over seed(base) as the room's estimate counts it
(`sourceGrowthSQL`): an Office state and its rows are the change, and a text
state, the whole text with its history, less its seed (`seed_bytes`). A base
within the margin and the reserve of the export cap leaves no growth, so a
Pro upload between about 28.94 and 30 MiB opens view-only from the start,
and so does a text file within the 64 KiB reserve of 2 MiB, about 1.94 MiB and
up. An
image picked once the replica exists waits for its first measure; one picked
before is refused with the budget notice. A
save's whole state and an agent edit's are held to the same cap. Only when
the estimate passes the room's cap is the exact size computed, at most once per
1,000 updates (`MEASURE_EVERY` in `collaboration-rs/crates/sources/src/admit.rs`,
about 13 ms per MB of state) or sooner once the estimate grew 8 MiB since the
last measure (`MEASURE_GROWTH`, the allowance's byte burst: a large action's
pieces over existing cells near the cap are measured, not refused; at most one
measure per 4 s per writer); an update past the estimate otherwise is refused
by it alone, with the update's apply to the measured copy limited to
`ydoc::MAX_WORK` steps (Epo 2026-10-19), and taken only after the update's
inspection (its clocks, delete ranges, depth, roots and work), so nothing
applies an update the inspection would refuse. Its work is counted as a
canvas board counts it (what each split copies and walks, which yrs's own
steps miss) and held to `ydoc::ROOM_WORK`, 17,000,000 steps, about 2 s on
the host ("Cap at 2 s", Epo 2026-12-02; calibration in
[plate-editor](plate-editor.md)): past it the update is refused before any
copy applies it, in a text room as in an Office one, as `Refusal::Costly`
(an unrecoverable `source-checkpoint-failed`, incident
`save_refused/costly_update`; a text room had refused it as malformed, which
closed the channel and let the tab resend it). The measure answers its own
work limit the same way (`fits_room`, which had answered it as malformed).
A replace-all of 1,000
places in a 1 MB text is refused so (0.9 s on an M1 before). Near the size
cap an update the inspection tried on a copy is applied a third time by
this measure, at most the trial's work again. An update over the cap gets an
unrecoverable
`source-checkpoint-failed` message, so the client resets to the last saved
version instead of reconnecting and resending. The exact limit at save still
applies and is final too (a 413 `SourceRequestError`, never retried): the room
resets with an unrecoverable `source-checkpoint-failed`, then
`authorization-revoked`. Both size messages carry `reason: "source_state_bytes"`
(Q827 A), and the tab's recovery banner then says the file reached its size
limit (`source_edit_recovery_size`, the `refused-size` strip); a fully saved
tab reloads silently, as before. Source tabs also act on `authorization-revoked`
naming their room, as on `room-read-only`: a tab with unsaved edits goes to
recovery (`refuse()`), which covers a reset after a server error (a panic's
discard sends that message alone).

The browser retains unacknowledged edits in IndexedDB, in the draft store notes
share (`src/lib/editDrafts.ts`, database `capy-edit-drafts`; the old
`capy-source-drafts` rows are copied over once, with a `migrated` marker in
the same transaction so a database an old tab recreates is never copied
again, and that database is deleted best effort).
A session (one editor mount) writes each local update as one row as it
happens, through the same drafts worker as notes (see
[plate-editor.md](plate-editor.md#offline-editing-and-drafts)), and its whole
state only once per offline episode, at unmount and `pagehide`, on entering
newer-version recovery, and after a failed write (retried at most every 5 s
while storage keeps failing; text sources follow the same rule): the host
page holds the room's Y.Doc on the runtime frame's
renderer thread, where a whole-state write took 48–65 ms of encoding at 62–248
DOCX pages plus a copy of the 1.2–5 MiB state every 250 ms of typing. A
receipt deletes the rows it covers, so a saved draft never returns as a
recovery prompt. A group of update rows with no whole state (a tab killed or
crashed online before the file moved on; a closed tab writes its state at
`pagehide`) cannot be drawn in another lineage and is dropped with "Some
unsaved edits from your last session couldn't be restored." (accepted
2026-10-07) Each row names its lineage, the room and base it
grew from (`source:<id>:epoch:<n>@<baseSHA>`; text drafts stay compatible
across the base hashes of one epoch). The source base is stored once per file
and SHA beside the rows and removed with the last row that uses it. Reopening
merges the rows of the current lineage; a receipt removes only the exact rows
it covers, and another tab's newer row remains. Rows of the current epoch also
go from any open Capy page without the file open, an Office file's only over
the room's base (see
[plate-editor.md](plate-editor.md#sending-drafts-without-the-editor-open)). Save, export and handoff first
commit open spreadsheet inputs and wait for active composition or gestures.
Pending input counts as unsaved even before it reaches the shared document; a
held pointer is a gesture, not input, so a press with no edit leaves the header
at Saved and the View/Edit switch enabled.
Draft storage that fails (private mode, a full disk, a draft whose base is
gone) is skipped, never an editing error; a reopened draft whose base is gone
is dropped with "Some unsaved edits from your last session couldn't be
restored." A save refused for good keeps the session's state as one refused
row (never merged back) and enters recovery; one refused for lost access or a
missing file (403/404) deletes every row of the file, other tabs' included
(not for a 403 about the account itself, which keeps them); a refusal with
nothing unsaved deletes only this session's rows, and a 401 (the gateway
rejecting the collaboration service's own secret) is a slow failure that
keeps the room editable and the drafts (see
[error handling](error-handling.md#collaborative-source-failures)).
Network and recoverable save failures leave drafts available. Before sending
buffered updates after reconnect, the token request verifies the current
epoch. An old epoch with unsaved changes enters recovery instead of merging
incompatible updates, under "This file changed while your edits were waiting
to sync."; rows of another lineage on reopen do the same. Each such draft
entering recovery is recorded as an `other_epoch_draft` editing incident, as
are the service's refusals, discards and epoch moves (see
[observability](../observability-metering.md#editing-incidents)). Recovery shows the
group read-only for copying (see
[error handling](error-handling.md#collaborative-source-failures)); its Reload
removes only those exact rows and advances to the next retained group, then
the current file. A client whose changes were all saved when it learns about a
completed handoff (from the room or on reconnect) swaps to the new epoch
(Office, [room swap](#room-swap)) or shows the newer-version banner (text);
a client with unsaved changes enters recovery.

A text source edits its `source` Y.Text through a plain textarea
(`bindSourceTextarea` in `src/features/files/sourceTextBinding.ts`). Typing,
paste, Enter and deletions go in as one edit placed from the selection at
`beforeinput` and the caret after `input`, so the JavaScript per key does not
rebuild or rescan the text: the median key's handlers take 0.5 ms at 1 MiB,
7–8 ms at 10 MiB and 24 ms at 30 MiB, where they took 15, 160 and 554 ms.
Most of what is left is the browser computing the selection offsets (handlers
that only read `selectionStart` and `selectionEnd` take 0.3–0.4, 4–8 and 14 ms
on the same textarea), and the textarea itself takes about 0.45 s per key at
10 MiB and 1.9 s at 30 MiB, which decides how large an editable text can be. Offsets are mapped only when the source holds a `\r`;
anything the binding cannot place (undo from a menu, a drop, autocorrect) is
diffed against the whole text. An input-method composition is applied at its
end: without a co-editor's edit meanwhile it replaces the range it started on;
after one it is made on the document as the composition began and merged, so
it replaces only the characters that existed then and keeps what the co-editor
typed inside the range (2026-10-07), and the caret lands after the composed
text.

A source editor keeps editing while its room cannot be reached, as a note
does (see [plate-editor.md](plate-editor.md#offline-editing-and-drafts)): the
`offline` banner, the header's Offline, and its rows written as it edits. Past
the source state ceiling (`SOURCE_STATE_MAX_BYTES`, 100 MB, the service's
`MAX_SOURCE_STATE_BYTES`; a room's own cap is lower, below) of unsaved state
while offline (the last whole state
written plus the update rows after it that no receipt covered, so saved edits
never count) the editor stops
taking edits (`offlineLimit`: Office `canEdit: false`, a paused textarea)
until it reconnects. When the collaboration service discards a source room
that held unsaved state (a save refused for good, the 5-minute slow-save
limit, a read-only refusal, an outbox discard), it asks the
gateway to move the file to its next editing epoch before the room opens
again (`POST /internal/collaboration/files/{id}/epoch-reset`, an epoch that
already moved on is left alone). A client that missed the discard then sees
a new epoch and opens recovery instead of resyncing the thrown-away state;
a fully saved one swaps to the new epoch (Office) or sees the newer-version
banner (text). A refresh captured under the
old epoch could never be claimed or published again, so the reset cancels it
as superseded in the same transaction (`ResetSourceEpoch`, before the epoch
moves): its job, candidate, provider session and reserved credits close, no
`refresh_error` is recorded and the saved edits are due again. An exporter
still running finds its candidate gone at its next step, and its failure report
parks nothing. A restore from the trash (a new epoch too) does the same for a
refresh the trash's cancellation skipped or a maintenance one, and clears the
`refresh_error` the trash's cancellation left (`source deleted`), so the
restored file's saved edits queue again without another edit; any other error
stays (Epo 2026-10-14). Office and text alike. The collaboration service
reports a refused claim (409) to Sentry (`source_refresh_claim`) instead of
dropping it: nothing else records it, and a job left claimable would hold one
of the export pass's two slots.

Office automatic refresh starts only after a prior successful parse, at least
3,000 trimmed net-change tokens or saved changes left unedited for 7 days, and
60 seconds without a server-observed edit. Every edit resets that idle
interval. A text effect keeps the changed span plus 40 characters on each
side; a move (text that only changed position, as every later paragraph does
when one is inserted) carries no text and counts 0 tokens, so a pure reorder
publishes through the 7-day rule. Manual processing bypasses the threshold. A
store-only Office file (never processed) publishes export-only under the same
trigger, whatever the workspace's auto-process setting: the saved state
becomes the file's bytes with no parser or provider call and no charge (see
Maintenance window below). The owner's Process stays the opt-in first parse;
pressed while such an export runs, it turns that job into the owner-paid parse
of the same capture. Editing continues during processing. A file with no
workspace edits through the same room, owner-only, and always auto-processes
(Epo 2026-10-27; authorization-permissions-lifecycles.md, Standalone files).

**Deferred publication.** An Office publication of the owner's, automatic or
drain work (every one but a system publication while editing is paused) never
touches open editors: it
swaps the file's bytes and index, and editing stays on the old base and epoch
(`rebuild_pending`, `published_state`: the published capture as its change over
seed(base), migration 0046). Edits saved after the capture stay pending,
measured against that capture on the old base (the engine's `compare`, XLSX
included), which gives the same text effects the rebuild later reports. That
holds for saves made while the capture is still parsing too: the pipeline's
attach fence (`_lock_source_candidate`) accepts a saved checkpoint past the
capture's, like the heartbeat's, so a save before the attach keeps the parse. A
save carries the base revision its effects were measured under, so one
measured before a publication is refused and retried. A view reads the
published file meanwhile, like any other. Nothing is
charged for the kept capture or the old base, and the state is charged only
beyond the capture, which the published file already holds (migration 0054).

**Rebuild.** Once nobody has the room open, the collaboration service moves
editing onto the published file (`SourceHandoff.rebuild`): it rebases the edits
saved after the capture onto seed(published) first (nothing saved since: the
state is seed(published)), then locks the room, asks every instance whether
the room is in use (the document still loaded, so a connection or a store
before it unloads; a store running or waiting for its retry; a document
loading; a socket still authenticating from before the lock check; during the
maintenance pause only writers count, since the pause saved the room), and on
all idle sends the gateway
a compare-and-swap (`POST /internal/collaboration/files/{id}/rebuild`: epoch,
latest checkpoint and published bytes unchanged, no refresh in flight) that
opens a new epoch on the published base and releases the old one. The lock
(30 s) covers only the probe (2 s) and the swap, so a connect in that moment
waits one silent 3-second retry. Every locked step runs against the lock's
expiry: a probe answer read after the 2 s window counts for nothing, the swap
is sent only while its 15 s request plus a 3 s margin still fit, the service
abandons it after 15 s and the gateway ends its transaction after 10 s. So a
swap never commits after the lock lapses, when a writer could have joined the
old epoch; a late step gives up and a later attempt retries. For the same
reason the rebuild keeps Huma's 5 s body read deadline, while the other large
source bodies (checkpoint, publish, refresh candidate; up to 150 MiB) may
take 60 s to arrive, the service's own timeout for those calls
(`sourceBodyDeadline` in `huma_source_documents.go`): at 5 s an 11 MB text
checkpoint was answered 408 on a loaded host. A room in
use, a save or a publication in between leaves it for later. It runs when a
room unloads on an instance and from a sweep every minute (never for a
trashed file) (a room found in use
waits five minutes, an error ten). A room that never empties keeps the old
base, and the kept capture, until it does. A rebase the engine refuses
(`RebaseError`; any other error retries as above) is an expected outcome:
logged once (`office_rebuild_refused`, with its room), never sent to Sentry,
and recorded through the gateway (`POST
/internal/collaboration/files/{id}/rebuild-refusal`, the row's
`rebuild_refusal`, migration 0047), and no instance tries that rebuild again.
The file is due again whatever its edits weigh, as after a refused
publication: the next automatic publication (paid as usual, after the usual
quiet period; with auto-process off, the owner's Process) captures the room's
latest state on the old base, every edit since the refused capture included.
Its job payload carries the refusal (`rebuildRefusal`), its publication clears
the refusal, and its own rebuild lands, since nothing follows its capture, once
the room is empty on every instance. The service never rebuilds a
trashed file; a restore returns it to the sweep, and maintenance `publish-all`
performs the swap for a trashed file with nothing saved since its publication
(nobody can open or save it, and the rebuilt state is the published file), so
readiness does not wait on it until the trash purge.

The immediate handoff remains for a system publication while the pause is on
(the window), where editing is paused anyway; the drain's system publications
before the window are deferred. A started handoff always completes. Each connected writer goes
read-only, flushes pending input into the document, waits until its provider
has nothing unsent, and reports ready; one whose channel ends or joins again
first does not (its edits wait for the next sync). It does not wait for its own
checkpoint receipt. After 10 seconds the service disconnects writers that have
not answered (they reconnect into the new epoch, where unsaved changes go to
recovery); a writer that disconnects is no longer waited for. The service then
persists the room once. The publishing coordinator waits up to 60 seconds for
every instance's acknowledgement, since that persist can queue behind a running
save, and then publishes the source, index and rebased current state (its
change over seed(export)) atomically. The room lock covers that wait plus one
Office engine call (3 minutes), and each instance's recovery watchdog outlasts
the lock. While the room is locked, a reconnecting editor's authentication is
refused with the distinct reason `source-publishing`; the editor reconnects
once after 3 seconds without showing an error, and only a second refusal before
it authenticates shows one. Other authentication failures show at once. The
current checkpoint can remain ahead of the indexed checkpoint, with later edits
retained as pending effects. A concurrent save retries only the local rebase
against the same parsed candidate. A connected editor that answered ready
counts as saved and swaps to the new epoch ([room swap](#room-swap)); a disconnect
clears that, so an editor that loses its connection before the completion goes
to recovery. The new epoch starts with empty Undo/Redo, as it does after a
rebuild.

Export finalization compares the B2 object's size and unquoted ETag with the
gateway's HEAD result. Rejected exports send a complete failure receipt so the
job closes without waiting for its lease to expire.

Text, JSON, Markdown, CSV and TSV use a raw UTF-8 Y.Text editor with local undo,
selection tracking and IME composition support. The editable document is exposed
only after its first collaboration sync supplies the authoritative seed. It stays
available across ordinary disconnects so mounted offline edits retain their drafts.
Newlines and BOM are retained;
invalid UTF-8 fails explicitly. A text source refreshes once its saves have
paused 30 seconds (the note projection's idle; Epo 2026-10-14), not while
typing continues. Its published checkpoint may lag the current document,
with exact residual edits retained in the same Y.Text lineage and Undo history.
The text preview follows that current shared text after Done, including remote
edits; publication metadata does not replace a mounted editor's newer state.
Opened in view mode without a session, the preview shows the file's own bytes
from its link (see "Viewing shows the file's own bytes" above).
The CSV/TSV table preview parses in a Web Worker with Capy's own RFC 4180
reader (`src/features/files/csvPreviewCore.ts`): an Excel `sep=` first line
names the delimiter, otherwise the most frequent of comma, tab, semicolon and
pipe outside quotes in the first KiB (ties in that order); the first 500 rows and
50 columns, ragged rows padded, cells as written. SheetJS is a test-only
dependency (journeys and benches that read XLSX), from its pinned CDN tarball.

The published file remains readable and cloneable while a candidate is being
exported or processed. Clones (a workspace clone, or one file through
`POST /api/files/{id}/clone`) carry the saved edits (Epo 2026-10-11): the
published source, index and caption associations, plus a new
`source_documents` row on the copy at epoch 1 with the same base blob (a
counted reference), state, seed, pending effects, net tokens, checkpoints and
rebuild capture, and `base_revision` equal to the copy's `files.revision`. Job,
refresh and notice columns start empty and no refresh candidate is copied, so
edits saved since the last publication publish through the copy's own normal
refresh. Unsaved state still in a room is not copied. Deleting a source fences its old
room and cancels dependent work. Candidate sources live
in B2; job-local downloads are temporary. Source base bytes, their seeds and
derived baselines live in the collaboration server's disk store, not in
process memory (Epo 2026-10-17, `collaboration-rs/crates/sources/src/disk.rs`):
one folder (`COLLABORATION_SOURCE_DISK_DIR`, a disk-backed named volume, see
the [deployment runbook](../deployment-runbook.md)) with each as a file keyed
by content SHA-256 (seeds by format and base SHA, baselines by base SHA and,
while a rebuild is pending, the published capture's SHA). A room load takes
its base and seed, downloading or seeding on a miss, and holds them until the
room unloads; rooms of the same file share one copy, and a file no loaded room
holds is deleted 3 minutes after the last unload unless a room takes it again.
Every call reads the file into memory for that call only and checks its
SHA-256; a file that fails is deleted and downloaded again (a base) or rebuilt
(a seed or baseline). The folder is capped (`COLLABORATION_SOURCE_DISK_BYTES`:
production 10 GiB, UAT 5 GiB): a write first deletes idle files, oldest
first, and a room load is refused only when the files loaded rooms hold leave
no room. Edit then shows Cloud unavailable and retries; View needs no
room. The refusal is logged at warn (`source room refused: disk store full`),
not captured, and counted in `capy_collaboration_source_disk_refusals_total`.
A loaded room's save that misses a file (its first DOCX or PPTX baseline, say)
writes it when the folder has room, and otherwise uses it for that call only,
with one warn line (`source file kept for this call only`) per file while
rooms hold it, not one per save.
Roomless jobs (folds, exports, inspection, rebuilds, rebases, refreshes, agent
edits) read what is on disk, else download or seed into memory for the job,
and write nothing. The server wipes the folder at start and deletes its files
on a graceful stop once the rooms stored (a crash leaves them for the next
start). A seed's state vector
is derived per use (a fold, capture or rebase decodes the seed). A refresh candidate is copy-on-write:
admission stores no state, the save that first replaces the captured state
copies it into the candidate, and readers take the row's state while no save
has landed since the capture. The Office engines (the fork's native
`office-service`) run in child processes of the collaboration server's own
binary (`capy-collaboration engine`, `collaboration-rs/crates/sources/src/engine/`),
in two lanes so exports and agent work never queue behind saves: `save`
(save effects, seeds for a load) and `background` (exports, rebases,
inspection, agent commands, locating targets, assets). With files editable
production runs 2 save and 1 background process, UAT 1 and 1; while files are
view-only both hosts run none, 0 and 0 (Epo 2026-12-11): a lane of 0 starts no
process and refuses its calls as `the Office engine is off`
(`COLLABORATION_ENGINE_*`, rendered by `scripts/env/config.py`). Within a lane a room's calls go to one process; each
process runs one call at a time, with its own data cap
(`COLLABORATION_ENGINE_MEMORY_LIMIT_BYTES`, 4 GiB production, 3 GiB UAT) and
`oom_score_adj` 1000. Engines run sandboxed under the shared decoder policy
(Epo 2026-10-20, `collaboration-rs/crates/sources/src/engine/sandbox.rs`): an
engine starts with an empty environment plus `CAPY_ENGINE_*`, `MALLOC_*`,
`APP_ENV` and `LOG_FORMAT` (no database URL, secrets or `SENTRY_DSN`, so no
Sentry in the engine), in its own process group, from a pool thread that
outlives it so its parent-death signal kills it when the pool goes; the
server that runs the pool is not dumpable, so an engine of the same uid
cannot read the server's environment or memory through `/proc`; a panic on
that spawner thread aborts the server, which restarts. Before its engine
thread starts, an engine closes any descriptor it inherited above stderr,
keeps 64 descriptors and no core file (no file-size cap: its stderr may be
a file), sets no_new_privs, takes Landlock
(reads only under its own `/proc/self`, no TCP, and with its signal and
abstract Unix-socket scoping no signal or abstract socket reaches outside
its own sandbox) and seccomp filters that
refuse non-Unix sockets and exec (EACCES), cross-process calls
(`ptrace`, `process_vm_*`, `pidfd_getfd` and the like), `setsid`/`setpgid`,
new processes and `prctl` changes to its parent-death signal or dumpability
(EPERM), io_uring and `clone3` (ENOSYS, so glibc starts threads with
`clone`, which the filter lets through only with `CLONE_THREAD`), and on
x86_64 every x32 call (EPERM; the other filters match x86_64 numbers only).
An engine that cannot take its sandbox does not serve. A
production server (`APP_ENV=production`, UAT included) on a host without
Landlock's scoping (ABI 6, Linux 6.12) does not start; elsewhere it logs the
gap once (`office engine sandbox incomplete`) and engines run with seccomp,
their limits and whatever Landlock the kernel has, and off Linux (Windows
development) with the cleared environment only. The engine
sandbox has no CPU limit: the per-call timeout bounds it. A call running past
120 s kills its process group; a process
that dies (a crash, an abort at its cap) fails its call as transient and the
next call starts a new process, and the same call crashing a fresh process
again is refused at once (Epo, 2026-10-07). Engine refusals such as
`stale_target` are ordinary results. A save the engine refuses is not
retried: the room is discarded and reopens at the last good save, while
clients with unsaved edits enter recovery with them. An engine timeout or a
lost process is a slow failure, retried with backoff while the room stays
editable, until five minutes pass without a successful save (see
[error handling](error-handling.md#collaborative-source-failures)).

The chat agent reads Office files with `inspect_office_document` and edits
them with `edit_office_document` (since agent contract v32, 2026-10-20; see
[agentic retrieval](../agentic-retrieval.md), Office tools); while files are
view-only it is offered neither and reads them through their index (Epo
2026-12-11). Go turns its
commands into the engine's (`normalizeOfficeCommands`): `replace_text`,
`insert_paragraph` and `delete_paragraph` for DOCX and PPTX (the fork's
`crates/office-service/src/docx/agent.rs` and `pptx.rs`, since contract v35,
2026-10-21), for DOCX also `set_list`, `insert_table`, `delete_table`,
`format_text` and `set_alignment` (contract v36), and for XLSX `set_range`,
`format_cells`, `add_sheet`,
`rename_sheet`, row and column inserts and deletes and `delete_sheet`, which
the engine applies in one session per call (the fork's
`crates/office-service/src/xlsx.rs`: one `edit_cells` per `set_range`, a
format without a full recalculation). Go no longer sends `set_cell`, which the
engine keeps. The collaboration server's inspect route answers an XLSX
`office` query with the engine's scoped read (the sheet list, or at most
2,000 cells), and a DOCX one (`start`, `count`) with a page of the body's
paragraphs, then the headers', footers' and notes' (id, the style unless it
is the default, list or the style's list, table cell, content control, text
without tracked deletions, and why the text commands refuse it as
`locked`), the first page with the file's shown paragraph styles (at most
50, no hidden or semi-hidden ones; `stylesMore` counts the rest);
`/internal/documents/create` builds a new XLSX or DOCX from the committed
starter (`crates/office-service/starters/blank.xlsx`, or `blank.docx`,
python-docx's default template with its core properties emptied; MIT,
`starters/NOTICE.md`); the PPTX scoped read is phase 3. Every command's edit, structural ones
included, gets the durable Undo, its room loaded or not
([agentic retrieval](../agentic-retrieval.md), Undo chain).

A paragraph insert or delete leaves the paragraphs around it as they were,
ids and properties included: an insert after a paragraph is split off its
end (Enter there; at a section's end the section mark goes to the new
paragraph, as in Word), one before a paragraph is the engines'
`insert_paragraph_before` (a new mark copying that paragraph's under a fresh
id, its DOCX section left out: docx-edit's split before a block, pptx-edit's
new pilcrow with the paragraph's level, bullet and alignment), and a delete
is `remove_paragraph`, which removes the paragraph's content and mark where a
delete across a mark would join two paragraphs and the survivor adopt the
first mark. A DOCX paragraph's leading blocks (a page or column break, a
table) stay, opening the next paragraph. A new DOCX paragraph keeps its id
and the section its neighbour ended; without a style it then takes its
anchor's properties and next style (Enter), with one that style in place
of the next (Epo 2026-10-22). DOCX commands set paragraph style ids and
direct formatting only, never the resolved style values the seed still
copies onto paragraphs; the empty paragraph an inserted table opens is
plain.

An agent's `replace_text` on a DOCX or PPTX paragraph matches `expected_text`
as a substring that occurs exactly once in the paragraph, counted as note
edits count it (Epo, 2026-10-14; an empty one matches only an empty
paragraph), and rewrites only the part of that occurrence the replacement
changes, so the runs around it keep their formatting (a PPTX insertion takes
the style of the character before it). An absent one is refused as
`stale_target`; several occurrences, or an empty one in a paragraph with text,
as `invalid_input`. Each refusal carries the paragraph as it reads now in
`details.block` (`id`, `type: "paragraph"`, `text`), which crosses the engine
process (`Failure.details`) and reaches the agent as a note block's does
([agentic retrieval](../agentic-retrieval.md)). The rule is `check_replacement` in the fork's
`crates/office-service/src/common.rs` (`shared/office-checkpoint.ts`
`checkReplacement` mirrors it). XLSX `set_cell` still compares the whole cell
(its input or its shown value); refused as `stale_target`, it carries the cell
as inspect lists it in `details.block` (the entry's `id`, `type: "cell"`, its
`value` as `text`; Epo, 2026-10-14). An empty cell is not listed, so its
refusal carries nothing.

Both commands drop the characters no Office file can store (the writers'
set above) from a replacement or value before the engine applies it, and
the edit lands without them (Epo 2026-10-15; `storable_command` in the
fork's `crates/office-service/src/common.rs`, `storableCommand` in the TS
mirror). The command result's `notice` names them ("Removed 2 characters
Office files cannot store (U+0001, U+FFFE)."); the collaboration server adds
it to the receipt it returns, Go passes it on (`store.DocumentEdit`) and the
pipeline puts it in the edit's tool result (`_receipt_result` in
`retrieval/tools.py`). A replayed receipt has no note. Its Undo reverts the
edit's own Yjs items, so the paragraph or cell comes back as the room held
it. What an engine itself
refuses about the agent's input is an edit refusal too, `invalid_input` with
the engine's sentence and no details: a DOCX line break inside a paragraph
(CR, U+2028, U+2029), text in a PPTX equation, an XLSX cell outside the grid
or a value over Excel's limits (text, formula length, a non-finite number, a
sheet that is not a worksheet). So the
gateway answers 409 and the agent can correct the call; only a lost or killed
engine process, a panic or another engine failure stays a 503
`outcome_unknown`. The TS mirror throws those engine refusals as plain
errors.

The collaboration server's documents run no yrs formatting cleanup: every
room and every working document (folds, captures, saves, rebuilds, the size
check) takes its options from `ydoc::doc_options` in
`collaboration-rs/crates/ydoc`. For Office rooms this is Epo's decision
(2026-10-09): with the cleanup on, each replica deletes the format markers an
update left redundant for itself only, and peers read differently. Note rooms
use the same options; the server has run no cleanup in them since the Rust
rooms began, while browser peers still run Yjs's cleanup and send it, as
before, and the room relays and stores what they send.

A save process keeps a replica per XLSX room: the room's source opened only to
read pending effects (the fork's `XlsxReplicas`), without the dependency
graph or the recalculation an editor needs. Pending effects are read when the
agent reads the file, never at a save (Q405, see
[agentic-retrieval](../agentic-retrieval.md)); a read passes
the room; the engine checks the state exactly as an apply would and
reads the effects off it beside the source, without applying it or
recalculating the workbook (only a state whose projection holds array
formulas is recalculated, since spilled values reach the effects). The
replica therefore never holds a state and serves any state of its base, an
older one included; another base replaces it. A state that is not a whole
workbook document is applied to a fresh session as before. Only
`xlsxPendingEffects` takes a room: agent edits, inspection, exports and
rebases open their own session. A call on the replica that fails drops it;
a fresh fallback session that fails leaves it, since the replica took no
part. The room's unload drops it too, and a replaced process loses them all.
Replicas stay within 1 GiB (`OFFICE_REPLICA_BUDGET_BYTES` in
`crates/sources/src/engine/mod.rs`, split evenly over the save processes) of
estimated memory, least recently used first, and a new replica pushes out
only replicas idle for 2 minutes; a workbook whose estimate exceeds the whole
budget is never kept. DOCX and PPTX keep none: a DOCX open is a small part of its
baseline, and a PPTX replica saves little (about 0.3 s per save of a 24 MB
deck on the production box) for its memory (about 90 MB).
`collab_health`'s `office` object reports them
([observability](../observability-metering.md)).

Agent inspection and edits read XLSX cells through `checkpointCellsJson`
(ids, addresses, values and formulas, streamed without formats); the full
`checkpointProjectionJson` (formats, layout, images) serves baselines and is
streamed too. Building it as one JSON value per cell grew the XLSX engine's
linear memory to about 1.9 GiB on the 16,000-row gradebook, which WASM never
returns; it now stays near the opened workbook (338 MiB). Measurements:
[2026-10-05 replica report](../bench/collaboration/reports/2026-10-05-office-engine-replicas.md),
[2026-10-05 effects reader report](../bench/collaboration/reports/2026-10-05-office-engine-effects.md).

### Undo of what a co-editor changed

One person deletes a DOCX table or a PPTX slide or shape, another types or moves
something inside it, and the first presses Undo: the content comes back with the
other's edit, for both of them and for whoever joins after (Epo 2026-11-04, Q549 A;
landed 2026-11-05, Q623). Room state, seeds, joiner payloads and readers are
unchanged: before the Undo the room holds nothing of the kept text, and the Undo's
update is ordinary growth under the room's cap.

- **Engine.** `UndoManager::adopt_concurrent_edits` in the vendored yrs, opt-in, on
  for the DOCX and PPTX engines only. What a peer's update lands in content a step
  deleted joins the step and is kept; a map value replaces the key's earlier value
  in the step; what the update names as deleted inside that content, without naming
  the content and with no later value for the key, leaves the step as the peer's
  deliberate delete. While restoring, a value its writer's collection emptied does
  not block the one before it (Q625). `forward_concurrent_edits` copies what lands
  after an Undo into the restored copy, as a system edit outside Undo. The server's
  own `ydoc::undo` (agent edits) does not opt in.
- **Room.** Yrs collects an item landing in deleted content in the commit that
  brought it, so the room's own update would not carry it. `ydoc::apply_freeing`
  reports it (`Lost`), and `Room::apply_update` then relays the writer's bytes in
  yrs's own encoding (`yrs::merge_updates_v1`), as it does for a delete of what the
  room already holds deleted; a reconnect's step 2 names its whole delete set, so
  there only what landed counts. Frames the commit lost nothing of keep the room's
  encoding.
- **Host.** `RoomProvider.onFrame` hands the frame over before the parent's Y.Doc
  applies it, since Yjs reports an update after collecting it; `deliverToEngine`
  (`useOfficeRuntime.ts`) gives DOCX and PPTX engines those frames and keeps XLSX on
  the document's update event. Host documents keep garbage collection (Q431).

The other person's caret in a deleted DOCX table no longer resolves, so the
session's `selection()` reads null and the editor places it again at the start of
the body's first paragraph (`ensureSelection`); it stays there after the Undo.

Limits the developer accepted (Q623, Q626):

- The undoer's socket is down while the typing passes: the Undo restores without
  it, and everyone reads alike.
- The undoer's tab closed or reloaded: its Undo stack is gone anyway.
- The other person's own Undo after the restore does nothing; the text stays.
- An agent's delete undone from its payload does not carry a person's edit made
  meanwhile.
- The other person heard the delete before their typing left the browser: their
  own collection took the text.
- Another person's slide reorder or z-order move of deleted content is not kept.
- A co-editor's delete arriving after the Undo is not forwarded to the restored copy.
- Undoing further back, past the restore, overrides the other person's value.
- Restored text is written under the undoer's client id.

**A cell with no stored content (Epo 2026-11-05, Q624).** A table's `rows` value can
name a story nobody holds: two people insert rows and the first undoes, or a kept
`rows` value names a story a third person deleted. The cell reads as empty and the
document keeps working, with no error, as Sheets and Excel treat a cell with no
content. `lower_table` gives it one empty paragraph with no positions, so the row
keeps a line's height and no caret lands in it; the position projection, the
sidebar's index, Find and `yrsCellStory` pass over it; the save writes the `<w:p/>`
every `w:tc` needs. A click in the cell lands on the nearest paragraph someone
holds, and Tab stops before it. Merging a selection that holds such a cell is refused
as an operation error.

Older and queued apart (Q626): Undo of concurrent row operations can lose a table's
`grid`, and when both people delete a DOCX table and both undo, the body holds it
twice.

### Before files are editable again

Files are view-only (`sourceupload.FilesEditable`, Q853 A). Before that is
turned on, revisit the message burst (Epo 2026-12-29): a user may send 1,000
collaboration messages at once, then 200 a second
([plate-editor](plate-editor.md#connection-lifetime-and-refusals)), a value
picked while no Office file can be edited. Two Word actions send far more
([2026-10-18 report](../../bench/collaboration/reports/2026-10-18-update-rates.md)):

- a paste sends two updates a paragraph: 4,999 for 2,500 lines, the last of
  them about 20 s late at this burst;
- Replace All sends one update a replacement: 2,500 for 2,500, about 8 s.

Nothing is lost meanwhile (the tab waits), but others see the change arrive
slowly. Either make each one update, or raise the burst on the server (`COLLABORATION_UPDATE_BURST`'s
default in `config.rs`) and in the tab (`allowance.ts`, 100 under it)
together, then measure again with `pnpm bench:rates`.

## Maintenance window

An engine upgrade that changes seed output runs in a maintenance window; the
steps and the `office-maintenance` commands are in the
[deployment runbook](../deployment-runbook.md#office-maintenance-window).

**Announcement and drain.** Every active account hears about the window seven
days ahead (in-app notification and a service email sent whatever the email
preferences) and again one day ahead (notification only), from `announce`.
After the reminder, `drain` republishes pending edits at platform cost while
editing is still live, oldest first and `--limit` at a time, so the window only
publishes the last day's edits; export-only files wait for the window.

**Pause.** While the `office_editing_pause` row exists, the gateway refuses
Office edit sessions (`source-session` for editing and `collaboration-token`
answer `423 office_editing_paused` after authorization), and agent edits and
their Undo (tool error `office_editing_paused`, also at the checkpoint that
commits them). Agent inspect reads a NULL state's seed in memory, as always.
The collaboration service refuses writable
connections to Office rooms at authentication with the reason
`office-editing-paused`. Within 5 seconds of the row appearing, each instance
runs the handoff flush on every loaded Office room (up to 10 seconds more),
persists it once, sends `source-editing-paused` and closes the writers; a room
that loads later is flushed on a later tick, a room mid-publication after its
handoff, and a flushed room refuses updates from any writer that slipped
through. Saves of rooms that were already open still land, so the flush and
failed-store retries persist. After `resume`, the next writer's authentication
clears a room's refusal at once. A client whose changes were all saved keeps its
view read-only under the paused banner (`SourceReplacedBanner`), saying editing
is paused and its changes were saved (no swap: the pause opens no new epoch);
one with unsaved changes goes to recovery.
A client refused on reconnect (a token request answered 423, or the
authentication reason) takes the same path; opening Edit during the pause shows
the paused error. Viewing (the file's link) and text sources are
unaffected.

**Publish all.** It refuses to run unless the pause is on. Every Office source
with unpublished edits publishes before the deploy: a system-paid republish (`paid_by='system'`, no credit, storage or
owner-state check) for files of active or blocked owners, export-only for files
never parsed successfully (store-only uploads and failed first parses, so
maintenance never runs a first parse), trashed files, files of suspended or
deletion-pending owners and files whose system republish of the same checkpoint
failed.

**Export-only publication.** The candidate exports and uploads like any
refresh, and the same saved state always exports the same bytes. A maintenance
export-only publication (system payer) publishes in finalize
(`publishExportTx` in `server/internal/store/office_maintenance.go`), since
editing is paused: it makes the export the file's bytes, bumps the epoch,
returns the state to NULL (seed(export), whose baseline derives from the
export), empties pending effects, drops the file's index and caption
associations and evicts the old room. A save after the capture supersedes the
job and a later run exports again. The automatic export of a store-only file
instead keeps the finalized candidate and publishes it deferred, like a
refresh after its parse: open editors keep their document, saves made after
the capture stay pending against it, and the rebuild moves editing onto the
export once the room is empty. Its storage is gated on the net change at
publication, and finalize renews its job lease for the publication. A publication refused for
any reason but a superseded candidate (409) or a refused rebase (422
`Office rebase:`) parks the file until its next save.
Unless the file never parsed successfully (then its owner's Process, charged as
the first parse, stays the way to index it) it is marked (`reprocess_at`): the refresh
scheduler then parses and indexes the file's bytes as a plain system-paid parse
job (no page fee), whatever auto-process says, once the owner is active and the
file is out of the trash, never while another parse or ingest job is queued for
it. A failed attempt waits a day; a refused one (owner over quota) an hour. The
first reprocess regenerates the descriptor, since none is published.

**Readiness.** `office-maintenance status` fails until the pause is on and no
Office source is unpublished and no Office publication or reprocess work
(source refresh jobs, the parse and ingest jobs they became, system-paid
reprocess jobs) is in flight.

**Reset.** The deploy's reset migration, from
`server/migrations/templates/office_window_reset.sql`, refuses to run unless the
pause is on and nothing of those formats is unpublished or in flight, under a
lock on `source_documents`; that guard is the only protection, since no dropped
state is kept. It then bumps the epoch, drops the state (with its seed hash),
empties pending effects and deletes refresh candidates, so rooms reseed on the
new engine. A file that cannot publish keeps the pause on until an operator
fixes it on the old engine, so no engine ever holds another engine's state.

Migration `0036_docx_language_seed_reset.sql` applies this guarded reset to DOCX
for language-preserving seeds. The four DOCX golden hashes change; XLSX and PPTX
seeds remain unchanged. Run the maintenance window before deploying to an
environment with existing DOCX editing state. An empty environment needs no
backfill.

The run font hint mark (`fontHint`) changes the seed of every DOCX holding a
run-level `w:rFonts w:hint` (most CJK text Word wrote). Capy's DOCX test
fixtures hold none, so their hashes stay; the golden fixture
`wordprocessingml-comprehensive.docx` holds some and pins the new seed. An
explicit zero first-line or hanging indent on a numbered paragraph also seeds
differently now. PPTX decks with a run highlight or any strike attribute
reseed too (`lecture.pptx` pins it). Migration
`0058_docx_pptx_seed_reset.sql` applies the guarded reset to `'docx','pptx'`,
so that pin deploys inside the maintenance window.
Keeping paragraph properties the model doesn't hold (`w:kinsoku`,
`w:cnfStyle` and the like), more `w:framePr` attributes and deleted text inside
fields and links changes the seed of every DOCX holding them (the e2e sample
`bo-corpus-1`; a golden test pins a file with unmodeled pPr children), so
migration `0059_docx_kept_properties_seed_reset.sql` resets `'docx'` again.
The DOCX engine round (export memory fixes, bookmarks anchored in one walk,
yrs compacting its block list once per commit) also starts each seeded story
without a placeholder paragraph mark, which changes every DOCX seed and the
DOCX golden hashes. While Capy has no users such a pin deploys without the
window (2026-10-18), so migration `0103_docx_engine_round_reset.sql` (and for
BetterOffice 0.5.1, all three formats, `0150_office_051_reset.sql`) is the
template's reset for `'docx'` without its guard: unpublished DOCX edits are
dropped and the files end published, a DOCX refresh in flight is superseded as
an epoch reset supersedes it, and a deferred publication's pending rebuild ends
on the published bytes, releasing the old base's cached artifacts. The old
collaboration server must be stopped before it runs (deployment runbook,
"Seed-changing pins without a window").

## Private PDF annotations

Native PDFs take private marks (PDF marks round 1, Epo 2026-11-24, mock
https://claude.ai/artifact/4xwRDnrehUHCvk24LQmgCN): highlight and underline on
the text, a freehand marker, pen, text boxes, notes, rectangles, ellipses and
arrows, an eraser, and a comment on any mark. They belong to the actor and the
exact source identity, and never alter downloads, retrieval evidence or
material collaboration. There is no View/Edit: the marks are the viewer's own,
so a PDF opens with the marks toolbar on, and only a trashed or view-only file
draws them read-only.

**Units.** A mark sits in page units on the page as shown, its longer side 1000
on both axes, so ink, text and circles keep their shape at any zoom. A page's
rotation is part of the bytes the marks are saved on, so the page as shown is
the page. Highlights and underlines hold one band per line (browser text runs
merge, so overlaps never darken) and the text they cover; text boxes, notes and
shapes one rect; pens and markers strokes; an arrow one stroke of its two ends.
Stroke kinds keep a width, a text box its size. Every saved mark passes
`normalizeMark`: corners and points on the hundredth, inside 0..1000; the
server allows a hundredth over, where rounded corners sum past the edge.

**Toolbar.** One row under the header, on the shared `Toolbar`, `ToolbarGroup`
and `ToolbarButton` a note's toolbar uses: Select (V), Highlight (H), Pen (P),
Text (T), Note (N), Shapes (S: rectangle, ellipse, arrow), Eraser (E), colour
(keys 1 to 6; marks start yellow and a note purple), width, and Undo/Redo from `sm` (phones go
without, Epo 2026-11-04). The keys show in the tooltips only. The tools scroll
with `scroll-fade-x` and `useHorizontalWheelScroll`, from the left below `md`
and centred from it; Marks and Comments stay pinned at the end, as a note's
comments are (Epo 2026-11-24).

**Drawing.** Ink draws on one SVG path per page set straight on the element,
from every coalesced pointer sample, through midpoint curves; it is simplified
on release and never re-renders the pages while drawn. Each page's layer
(`PdfMarkLayer`) is memoised, so a change redraws only its page. Highlight on
the text selects and lands on release; on empty space it draws a marker band,
straightened when nearly level. Pen strokes within a second and near the last
one join its mark. The eraser cuts pen ink where it crosses and removes any
other mark it touches whole. A finger or pen draws instead of scrolling while a
tool other than Select is picked. Once a pen has drawn, touches on the page are
palms and draw nothing; a pen landing during a touch's stroke drops that stroke.
The text layer's spans take the tool's cursor and keep their stand-in glyphs
hidden when selected or found by the browser's find in page (`::search-text`,
Chrome; its yellow and current orange set again), under solid tints with the
layer multiplied onto the page, so overlapping spans (italics, touching lines)
never darken them: browsers otherwise paint such text in their own colours (Tailwind variants on `.textLayer`, since `_`
in a variant reads as a space, and the cursor important over react-pdf's
unlayered stylesheet).

**Selecting.** Select hits a mark on its ink (a shape on its outline, so the
text inside stays selectable); Shift adds. A selection drags, nudges with the
arrows (Shift for more) and deletes with Delete; one shape or ink mark shows
corner handles on its frame (ink scales evenly, a shape stretches, the frame's
corner following the pointer), a text box a width handle; bands on the text
keep their place. Double-clicking a text box types in it again; its height
refits its text (measured on a hidden copy in the page) when it closes, rewraps
or changes size. A floating bar over the selection recolours it, sets
its width or text size (three buttons drawn as a line or a letter at each
weight, `WeightIcon`, which the toolbar's Width menu draws too), turns a
highlight into an underline and back, opens its comment (not on a note, which
is one) and deletes it. Selected PDF text takes a bar of its own: highlight
in a colour, underline, or highlight with a comment. A placed shape opens selected
with its bar and the tool goes back to Select; placed text switches to Select
and is typed with no frame, then shows selected with its bar once Escape closes
it, while a click elsewhere leaves it unselected (Epo 2026-11-24). An empty
text box goes when it closes. The selection frame is square. A note is a pinned comment:
it opens its comment as it lands, and one left empty goes; with Select a click
opens its comment and a drag moves it.

**Comments.** With room (a pane of 720px and more) comments sit in a margin
beside the pages, each card at its mark's height and pushed below the one
above; the pages narrow to make room. The toolbar's Comments collapses them to
icons at the same height and back (Word's Simple Markup). With no room the
marks carry a comment icon and Comments lists the comments; Marks lists every
mark in page order, and a row scrolls to its mark and selects it.

**Saving.** Marks draw and change at once and save behind (`usePdfMarks`):
edits queue for 400 ms and go in one `PATCH /api/files/{id}/annotations`
(save and remove, split at 200 marks or 3 MB), one request in flight. Mark IDs
are the viewer's, so nothing waits for the server to name a mark. The header
shows Syncing until the queue empties. What is queued saves at once when the
viewer closes or the tab hides. A failed save drops the queue and history, the
marks go back to the saved ones and the strip under the toolbar says so; a
frozen account or full storage speaks through the workspace status instead.
Session undo/redo records each edit's marks before and after and resets when
the viewer unmounts. The store caps a mark at 4096 points across its strokes,
text at 2000 characters and a comment at 3000.

The marks load beside the document rather than after it: `FileViewer` starts the
annotation read as soon as it knows the file is a PDF, alongside the presigned
link. The overlay mounts with the viewer, so the toolbar is there at once,
dimmed until the pages exist. The document never waits on its marks. pdf.js loads with its defaults, which stream the whole
file into its worker; reading only the needed byte ranges is not on, because
read links live five minutes and a range read after expiry would fail. The
source-file limit (10 MiB Free, 30 MiB Pro) bounds the bytes held, and pages
mount only near the viewport, so rendered canvases stay bounded too.

## Verification

Focused tests cover source protocol/checkpoint receipts, raw-text selection and
undo, private PDF geometry, pending counts/settings, Go lifecycle and quota
fences, candidate processing and scoped caption reuse. The fork's tests cover
Office CRDT convergence, structural operations, comments, headless restore and
OOXML export. See [the test catalog](../test-catalog.md) for entry points.

The source comparison baseline is separate from the editable Yjs state. It holds
text and stable positions, image hashes and references, and hashes of visual
metadata and is derived from the base, never stored (while a rebuild is
pending, from the published capture on the old base). A rebuild, or a
maintenance handoff, stores the rebased saved state as its change over
seed(export); only the handoff moves open editors (a swap to the new epoch). The maintenance window's reset migration
(`0034_office_window_reset.sql`, from the template) drops every Office state
of the old engine so rooms reseed on the new one.
