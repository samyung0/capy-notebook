# Benchmarks

Every performance, capacity, and model-quality measurement in the repository,
plus the Office parity reports. Only the editor, collaboration and shared page
suites run in CI (the `Performance` workflow, dispatched by hand), and CI checks
the parity checklists on every push; the rest are manual, and most need a VM or
a downloaded model runtime.

Each family uses the same three buckets:

| Bucket      | Holds                                                              |
| ----------- | ------------------------------------------------------------------ |
| `scripts/`  | Runnable code — runners, builders, analysers, Dockerfiles           |
| `fixtures/` | Seed and input data the scripts read                                |
| `reports/`  | Findings, plans, raw run records. Never executed                    |

Reports are named `YYYY-MM-DD-<topic>.md` by the date of the run they describe.
Raw run artifacts sit in a sibling `YYYY-MM-DD-<machine>/` directory. The one
exception is `parity/reports/PARITY-<FORMAT>.md`: living reports regenerated in
place (Epo 2026-10-10).

## Families

| Family                     | Measures                                                                                        | Run with                                    |
| -------------------------- | ----------------------------------------------------------------------------------------------- | ------------------------------------------- |
| [`collaboration/`](collaboration/) | Collaboration stress: many peers typing with reconnects in one Office and one Plate room, then in a near-limit note and a text source; convergence, lost updates, latency. Update rates one user's editing sends, scored against the server's allowance. A board's live Yjs state against its saved size, per kind of work | `pnpm bench:stress` (Docker), `pnpm bench:rates`, `pnpm bench:growth` |
| [`editor/`](editor/)       | Plate editor open cost, typing latency, save cycle, scroll FPS under CPU throttle; DOCX, XLSX and PPTX open, View to Edit, typing at both ends, co-editor update timings, heap (workers from the typing on) and downloads per open in the Office runtime; Office size-ladder fixtures; formula View/Edit parity; the drawing board's cold open, pan, zoom, pen and typing; a canvas's open at its size cap (by hand) | `pnpm bench:editor`, `pnpm bench:office`, `pnpm bench:formula`, `pnpm bench:canvas` |
| [`share-pages/`](share-pages/) | Shared workspace, quiz, flashcard and note pages on the deployed UAT site: Lighthouse FCP, LCP, CLS, TBT and bytes, cold and warm at the edge; Workers Cache hits | `pnpm bench:share-pages` (UAT) |
| [`gateway/`](gateway/)     | Go gateway capacity: signed-in browser sessions replayed against the API with their event streams, uploads and paged lists, per-route and per-page latency and errors, gateway and Postgres CPU, waits for a pooled connection | `bench/gateway/scripts/step.sh <users>` (bench host) |
| [`clone/`](clone/)         | A single file clone's two parts on a disposable pgvector database: the file row with its saved edits (as update rows and folded), and the index copy into the target's HNSW index | `bench/clone/scripts/run.sh` (Docker) |
| [`parity/`](parity/)       | Office feature parity per format against Google Docs, Sheets and Slides: hand-assigned view, edit, save and collab statuses, each Y backed by a test on the pin; ranked remaining work | `python3 bench/parity/scripts/parity.py` (CI: `--check`) |
| [`parsers/`](parsers/)     | Ingest-host parser accuracy and capacity: OCR modes, concurrency, worker memory, OOM behavior    | `python bench/parsers/scripts/…` (needs VM) |
| [`coding/`](coding/reports/2026-12-14-java.md) | Browser Java compilation, repeated edits, console output, case isolation and library support | `node bench/coding/scripts/java.mjs teavm` or `node bench/coding/scripts/java.mjs ristretto` |
| [`grading/`](grading/)     | Small local models against the production quiz-grading rubric, native and in-browser             | `python bench/grading/scripts/benchmark.py` |
| [`extraction/`](extraction/) | Make a quiz: questions read from HKDSE past papers' pages with keys worked out where none is printed, paired with their mark schemes, against hand-built gold; labels, parts, marks, printed option order, worked-out key accuracy, pairing, cost, time per model | `python bench/extraction/scripts/run.py --paper … --model …` |
| [`manim/`](manim/)         | ManimGX scenes as CMV films without Python: drawn (engine uploads, WebGPU player) or video (H.264 per second), the smaller kept; size, pixel fidelity, JavaScript decode, playback CPU and memory in Chrome against MP4 | `bench/manim/scripts/run_all.sh …`, `node bench/manim/scripts/player/playback_run.mjs …` |
| [`rag/`](rag/scripts/)     | Retrieval and chat-agent quality: live diagnostic plus six frozen experiments                    | see below                                   |

### editor

The only CI-wired suite, run manually via the `Performance` workflow
(`.github/workflows/perf.yml`, formerly `Editor perf`) and on
production promotion. `pnpm bench:editor` measures the Plate editor on a
production build (Vite's production mode) with MSW in the page, turned on by the
benches' switch `VITE_BENCH_MSW` that deploys pin off (`vite build` through
`editor/scripts/vite.cap.config.ts`, served by `vite preview`; the Vite dev server
until 2026-11-24). Budgets are
regression tripwires, not UX targets, and wait on recalibration from three CI
runs of that build; snapshot deltas stay warn-only and compare only snapshots of
the same build. Details: [editor-perf.md](../openwiki/editor-perf.md).
Results land in the gitignored `editor/.results/`; the family's committed
reports (`editor/reports/`) are from runs made by hand.

`pnpm bench:canvas` is the drawing board's spec (`editor/scripts/board.canvas.ts`):
a production build without MSW whose `/dev/drawing` route is kept by
`VITE_BENCH_ROUTES=true` (deploys pin it off). It gates a blank board's cold open
at 1x and a typical board's (a drawn answer) cold open, typing, pen stroke, pans
and zooms at 4x CPU, each input to its painted frame, and Draw as a drawing
question runs it at 4x: the typical board's hidden mount (its longest frame) and
showing it (to its first frame); warm opens and mounts, a large board and the bytes each open
downloads are report-only. `editor/scripts/board-stages.canvas.ts`,
report only, splits the cold open into stages and times the list preview and Draw with
the module already evaluated (`pnpm bench:canvas board-stages`). It runs as the `canvas` job of the `Performance` workflow, on dispatch
only. Details: [editor-perf.md](../openwiki/editor-perf.md#drawing-board-pnpm-benchcanvas).

`editor/scripts/board-open.cap.ts` measures how long a canvas at its size cap
takes to open, by hand and report only
(`node_modules/.bin/playwright test --config=bench/editor/scripts/playwright.cap.config.ts`;
no workflow runs it), on a production build with MSW. The board is one in
the mix of the growth bench's mixed hour (pen strokes of 41 points, typed
notes, labelled shapes; planes left out). Its first case writes ten minutes
of that mix on the Canvas page, through the board's own API and the mock
collaboration room, and reports what a stroke, a note and a shape cost
against the growth bench's figures from real input. Its second writes the
same mix into a Yjs document in the runner, from copies of what the board
wrote in the first, and keeps the state near 2 MiB and near
`CANVAS_BOARD_MAX`: written in a page, the mix slows as the board grows (the
cause was not found). A blank canvas
and each kept state are then opened three times each in fresh browser
contexts, through the mock room on the Canvas page and with no room on
`/dev/drawing`, and once through the room at 4x CPU: the first frame holding
every element, the end of the last long frame before 3 s with none, the JS
heap after a forced GC, and, on the settled board, wheel pans, a pen stroke
and one write under a sampling profile (the mock room's share of it apart).
Its build (`editor/scripts/vite.cap.config.ts`) is `bench:editor`'s: Vite's
production mode with the benches' switch `VITE_BENCH_MSW` since 2026-11-24
(its development mode before, as in the 2026-11-18 report), the benches' own
service worker for chunks, and any BetterOffice artifact that is not built
resolved to an empty module, so it runs in a checkout without `pnpm
office:prepare`. Results land in the
gitignored `editor/.results/board-cap/`. Findings:
[`editor/reports/2026-11-18-board-open-at-cap.md`](editor/reports/2026-11-18-board-open-at-cap.md),
its record in `editor/reports/2026-11-18-mac-m1/board-open-at-cap.json`.

`bench/editor/scripts/open-paint.mjs` measures a note's one way of opening on a
production build with MSW, by hand (its header has the build): click or navigation
to the note's text on screen, to an editable editor, its token's answer to that
and the long tasks' blocking, first open and reopen from the device copy. MSW adds
about 1.1 s to every `/api` call, so compare builds, not absolutes. Findings:
[`editor/reports/2026-11-04-open-paint.md`](editor/reports/2026-11-04-open-paint.md).

`pnpm bench:office` is the Office runtime's spec (`editor/scripts/runtime.office.ts`):
a production build with MSW, the runtime on a second port of `localhost` (another
origin on the same site, as in production), and a small and a large file per
format: DOCX `exchange-plan.docx` and the generated 62-page
`editor/fixtures/office/long-handbook.docx` (`editor/scripts/gen_long_docx.py`),
XLSX `course-guide.xlsx` and the generated 8-sheet, 16,000-row
`editor/fixtures/office/large-gradebook.xlsx` (`editor/scripts/gen_large_xlsx.py`),
PPTX `lecture.pptx` and the 84-slide `parsers/fixtures/docs/jp_llm2.pptx`. The
large files' checkpoints come from `scripts/dev/seed-scenario-office.ts`. A
third DOCX, the ~250-page `long-handbook-250.docx` (`gen_long_docx.py` at 96
sections, the Google gap round's file), is not committed: the bench's web
server generates it and seeds its checkpoint before the build, into the
gitignored `editor/.results/office-fixtures/`. It
reports open to first paint, View to Edit ready, keystroke to painted frame at
the start and at the end of the file, and the heap at each step: JS and the
frames' WASM per module, plus each worker's JS and WASM from the typing on
(the DOCX engine worker is the largest item; the budgeted open and View to
Edit steps skip the workers, whose read forces a GC). A co-editor case
applies ten remote edits from a second peer in the open editor and reports,
per edit, the wait before the frame handles it, the frame's synchronous apply
(DOCX: only the hand-off to its engine worker) and the time to the next
frame (a painted DOCX page; the next animation frame for XLSX and PPTX). For
PPTX it first applies one edit alone and reports the main thread's busy time
until it is idle again (`busyAfterOneEdit`, from a Chrome trace), which the
next frame misses. It also reports the heap over two full
view-mode passes and over five view-mode opens and closes, what the open and
View to Edit downloaded (`downloads`: requests and KiB by kind, from every
realm, at the size the browser reports each fetch crossing the wire from vite
preview (text, JS, CSS and JSON over 1 KB gzipped, the rest as built) with
the decoded size beside, and with WASM and TTF fonts at the brotli-11 size the
Office Worker stores; CJK slice indexes count as fonts), and records the runner's CPU model in every result. It
fails on unpainted keys, typing that reaches no edit, a remote edit that never
reaches its frame or errors, a fallback to the main-thread engine, a missed budget
(from CI runs: opens on the slow runner, keys on the production build's
runs), or scrolling a generated 50,000-row sheet
(`rows-50k.xlsx`) over a fixed ceiling (a paint gap over 100 ms or under 50
paints/s, slow or fast); the
end-of-file keys, the co-editor timings, the PPTX busy time, the downloads,
the heap figures and each run's delta against its own runner's medians are
report-only. Its web server (`editor/scripts/office-server.mjs`)
runs on Linux and Windows, with Python 3.12 or later (`python3`; `python` on
Windows) for the generated DOCX. It runs as
the `office` job of the same `Performance` workflow, on dispatch only.
The same fixtures against Google Docs, Sheets and Slides (open, editable,
memory, scrolling, typing, downloads; a one-off run by hand):
[`editor/reports/2026-11-21-google-gap.md`](editor/reports/2026-11-21-google-gap.md).

The Office size ladder (`editor/scripts/gen_office_ladder.py`) generates
fixtures of growing size per format and content shape into the gitignored
`editor/.results/ladder/`, with each file's size split into XML parts, media
and other parts (`editor/scripts/office_sizes.py`, `sizes.json`): DOCX text,
table and picture-heavy (`gen_long_docx.py`), XLSX formula, values and
style-heavy (`gen_large_xlsx.py`), PPTX text and picture-heavy
(`gen_large_pptx.py`). The generators' default output is the committed
fixture, byte for byte; the ladder's files are not committed.

`pnpm bench:formula` is an audit for MathLive upgrades, not a budget
(`editor/scripts/formula-parity.audit.ts`, no workflow runs it): every formula
Insert and matrix template, empty and filled, inline and block, must match in
View and Edit within 0.1px per glyph, with the same fonts and LaTeX. It uses the
editor e2e seed and writes captures and geometry JSON to
`editor/.results/formula-parity/`.

### collaboration

`bench/collaboration/scripts/stress.ts` starts the e2e Docker stack through
`e2e/global-setup.ts` (collaboration, server, Postgres, Redis) with
`docker-compose.stress.yml` layered on: the e2e stack's memory blob store gives
the collaboration service `memory://` URLs it cannot fetch, so a fake S3
(`fake-s3.mjs`, run in the collaboration image, TLS under a `*.backblazeb2.com`
name the server accepts) holds the uploaded DOCX; the client uploads as the app
does (reserve, PUT to the presigned URL on the fake's published port,
complete). STRESS_PEERS peers (20) type
markers into an Office room (`exchange-plan.docx`) and a Plate note for
STRESS_MINUTES (3), each dropping offline for 1-5 s now and then and typing on.
A second phase then puts STRESS_LIMIT_PEERS peers (5) in the near-limit rooms:
the ~2 MB load-test note and a 4 MiB text source, report-only. The server is
measured from outside (CPU and memory of the collaboration, API and database
containers through the Docker Engine API, and outside the budgeted phase the
answer time of an event-loop-only endpoint), and cost windows take one room
kind at a time for memory per room, CPU per update and CPU per save, so the
same scenarios can judge another server implementation
(`STRESS_COLLABORATION_IMAGE`). Report-only steps that cannot finish are
listed apart and fail nothing; `stress.json` is rewritten after each phase.
It fails when the peers and a late joiner do not converge, a typed marker is
missing or duplicated, or the collaboration service logs an error (exit 1),
and reports a missed p95 latency budget (first phase, from three CI runs)
with exit 2. The
`Performance` workflow's `stress` job runs it on dispatch only. Results land in
the gitignored `collaboration/.results/`. `STRESS_TARGET=uat` runs it against UAT with disposable
journey-style users and store-only, unindexed rooms (see
[editor-perf.md](../openwiki/editor-perf.md#collaboration-stress-pnpm-benchstress)).
The [canvas reconnect and note draw measurements](collaboration/reports/2026-12-12-room-capacity.md)
use `collaboration/scripts/room-capacity/run.sh` against disposable Postgres
and Redis and `node bench/collaboration/scripts/note-draw.mjs` with a release
binary. They cover offline batches, peer convergence, folds, live typing,
question pictures and refusal of a new room under memory pressure.

The [board asset and picture measurements](collaboration/reports/2026-12-13-picture-assets.md)
compare cold and warm gateway cache reads and release picture child draws at
10, 16 and 20 images. Run `bench/collaboration/scripts/picture-assets/run.sh`
and `node bench/collaboration/scripts/picture-assets/draw.mjs` with the
picture fonts, ImageMagick 7 and the built server. The
[UAT picture trial](collaboration/reports/2026-12-16-picture-trial.md)
adds real R2 downloads, gateway memory and repeated preview hits.

The [UAT collaboration run](collaboration/reports/2026-12-12-agent-edits-and-swap.md)
compares direct and live agent writes, including durable projections. Run
`bench/collaboration/scripts/room-capacity/run.sh agent_edits --release`.
Set `CAPY_IT_API_URL` to the matching disposable Go API to include its
projection checks. The same setting adds flashcard and quiz edits to
`capacity_mix`.

The [agent log and canvas history measurements](collaboration/reports/2026-12-12-agent-logs-and-canvas-history.md)
use the same script with `agent_log` for 1,200 small and 120 large
replacements, or `erased_canvas` for the state and index bytes left by
deleting 2,048 blocks on the server. Use `--release` for timings.

The [batch, fold and pen measurements](collaboration/reports/2026-12-12-batches-folds-and-ink.md)
use the same harness. `agent_batch` compares eight calls with eight commands
in one call. `dirty_note` samples a note's collection with and without a live
writer. `pen_room` sends one stroke per update and `pen_burst` sends 50.
The pen runs require local JS dependencies for the binary stroke generator
and the server host needs `ps` for RSS samples.

The [canvas trial comparison](collaboration/reports/2026-12-12-canvas-trials.md)
uses `pen_burst` and a Linux mix of idle boards, single strokes, reconnects
and fresh joins. For the mix, set `CAPY_BENCH_ROOMS` to a multiple of three,
set `CAPY_BENCH_SHARE_BYTES` to the server's memory share, and run
`bench/collaboration/scripts/room-capacity/run.sh ink_mix --release` with
the same disposable stack. The driver checks every saved board on a cold
reopen. Its synthetic strokes need no JS dependencies.

The [trial scheduling comparison](collaboration/reports/2026-12-12-trial-scheduling.md)
runs the writers on a second machine. Use the room driver with `ink_seed`
to create the boards, `ink_traffic` for independent live and reconnecting
writers, then `ink_check` on the stopped server's database to verify a cold
reopen. Only the seed and check phases require database access. Use a fresh
copy of the seeded database per run.

The [mixed room pressure test](collaboration/reports/2026-12-12-mixed-room-pressure.md)
keeps two writers in each of eight large notes and boards while adding idle
rooms. Run `pressure_seed`, `pressure_traffic` and `pressure_check` with the
same room driver. The traffic stage checks admission and saves at every
step. The last stage reopens the edited rooms in a fresh process.
The [clean board unload comparison](collaboration/reports/2026-12-13-clean-board-unload.md)
uses the same workload and times the folds and projections after all
clients disconnect together. The
[background release comparison](collaboration/reports/2026-12-13-background-release.md)
also tracks server responsiveness and memory while idle Yrs documents
are freed under swap pressure.
The [reconnect burst test](collaboration/reports/2026-12-13-reconnect-bursts.md)
runs `pressure_reconnect` in place of `pressure_traffic`. Set
`CAPY_BENCH_RECONNECT_MS` to the pause before clients start to return.
Use the final wave count for the cold check, including offline edits.

The [load scheduling experiment](collaboration/reports/2026-12-13-load-scheduling.md)
measures Linux process peaks with `pressure_load_peaks` and compares
`pressure_reconnect` on the ordinary server with a benchmark-only build
that bounds concurrent loads. To reproduce both variants use
`74f5b77e4`, which includes the benchmark patch and predates the
server's built-in queue. The [document heap test](collaboration/reports/2026-12-13-load-shapes.md)
breaks down the peak by load stage and document structure. The
[stored note comparison](collaboration/reports/2026-12-13-note-validation.md)
repeats it after switching to one top-level block at a time.
The [reservation comparison](collaboration/reports/2026-12-13-reservations.md)
adds nested notes, marked text, pending edits and counts of encoded Yrs
structs and delete ranges. The [combined UAT run](collaboration/reports/2026-12-13-combined-loads.md)
measures reconnects and the first refused batch on the server with both
changes. Its fixture-only patch belongs in a disposable benchmark checkout.
The [idle note experiment](collaboration/reports/2026-12-13-idle-notes.md)
uses `pressure_resume` and `pressure_resume_check` to time the first edits
from 16 existing sockets after an idle period and verify them after restart.
Apply `park-notes.patch` only to a disposable server build. The same driver
runs against the ordinary build.

Capacity reports live in `collaboration/reports/`: the
[2026-10-05 production-box run](collaboration/reports/2026-10-05-prod-capacity.md)
ladders Plate and Office rooms, concurrent large Office files and idle
connections with the collaboration service on 1 and 2 cores, and the
[replica run](collaboration/reports/2026-10-05-office-engine-replicas.md)
measures the Office engine worker keeping each XLSX room's workbook open. The
[2026-10-11 run](collaboration/reports/2026-10-11-prod-capacity-rust.md)
repeats the ladder for the Rust collaboration server against Node. The
[2026-10-17 allocator run](collaboration/reports/2026-10-17-collaboration-allocator.md)
measures the memory the server keeps after its peers leave, per glibc setting
and with mimalloc. The
[2026-10-17 Office room run](collaboration/reports/2026-10-17-office-room-memory.md)
measures one Office room in process (`collaboration/scripts/office-room-memory/`,
a standalone cargo crate; `run.sh <out-dir>`): memory held by the room's yrs
document, encoded state, whole-state encode time, folds and the XLSX replica,
after 1,000 and 10,000 edits made through docx-edit, pptx-edit and the XLSX
workbook.
The [2026-11-22 room memory run](collaboration/reports/2026-11-22-room-memory.md)
names everything a canvas room's yrs document holds, by kind of content, on
the Mac and on Linux glibc, and prototyped the cuts that landed after it (the
load into one document, board note sizes saved on a pause, the fork's yrs
decoding value lists without spare capacity). Its scratch crate builds on a
patched copy of yrs and is not in the repository. The
[2026-11-23 production-box run](collaboration/reports/2026-11-23-room-memory-prod.md)
measures the server itself before and after those cuts, and
[pass 2](collaboration/reports/2026-11-24-room-memory-prod-2.md) traces what
stays after a room unloads (pooled Postgres connections' buffers) and what
`malloc_trim` gives back, behind the trim after each unload and the closing of
large-message connections. Their scripts and raw records stay in the
side-session notes.
The [2026-11-24 binary pen points run](collaboration/reports/2026-11-24-binary-pen-points.md)
compares a 6,000-stroke pen board with its points as number arrays and as one
binary value: `collaboration/scripts/pen-points-heap.ts`
(`pnpm exec tsx bench/collaboration/scripts/pen-points-heap.ts [zoom]`) builds
the board both ways in yjs and prints the updates' and state's bytes and a
fresh Y.Doc's heap; the yrs heap figures came from the side bench.
The [2026-12-02 admission checks run](collaboration/reports/2026-12-02-admission-checks.md)
times what admission costs a room per update before its apply
(`collaboration/scripts/admission-latency/`, a standalone cargo crate;
`run.sh` in release): the note room's `heavy` and `Validator::admit`, an
item room's `applies_inline` and `Validator::admit`, a source room's
`applies_inline` and `ydoc::inspect`, typing to near-cap pastes. `run.sh
capacity` builds the Office engine too and prints which large honest edits
(replace-all, big pastes and deletions in notes, sets, text files and real
DOCX, XLSX and PPTX files) each room admits without a work cap, under the
canvas board's budget (`ydoc::inspect_bounded`) and under the other rooms'
cap (`ydoc::inspect`, `ydoc::ROOM_WORK`), with the nanoseconds a step of the
work count costs the trial and the apply (the cap's calibration), and the
deepest type each kind of document holds.
`collaboration/scripts/room-load-replay/` (`run.sh`, release, yrs alone)
times a room's load as `ydoc::Stored::replay` runs it: a base of 20,000 or
100,000 deleted runs, then 1,000 rows typing or deleting the base's units,
in one transaction or one per row. Its `Cargo.toml` names the yrs it builds
against, so the same source measures another yrs; the same report holds its
numbers on main's yrs and on the fork.

`bench/collaboration/scripts/update-rates.rates.ts` (`pnpm bench:rates`,
`playwright.rates.config.ts`) measures what one user's editing sends: the
Vite dev server with MSW and the perf seed, the real note and Office
editors, and a counter on the mock rooms, which see each update before the
room provider cuts it into pieces. Per scenario (typing at 15 keys a second,
keys held at 33 and 66 a second, undo and redo, pastes, photos, DOCX pastes
of 100 to 2,500 paragraphs with their undo, redo, Replace All and select all
with bold, a replayed session, and on a canvas pen strokes, the eraser, undo
and 200 shapes nudged, dragged, pasted and deleted) it
reports the most updates and bytes in any 1 s, the 99th percentile of 1 s
windows, the most in 100 ms, the largest update and how the server's
allowance as shipped scores it (unpaced, and the paced socket's longest
wait) and the smallest burst it needs, into the gitignored `collaboration/.results/rates.jsonl`. It sized the
collaboration server's per-user update allowance
([2026-10-18 report](collaboration/reports/2026-10-18-update-rates.md), its
record in `collaboration/reports/2026-10-18-windows-pc/rates.jsonl`; the canvas
and reconnects in the
[2026-12-29 report](collaboration/reports/2026-12-29-message-burst.md)).

`bench/collaboration/scripts/board-growth.growth.ts` (`pnpm bench:growth`,
`playwright.growth.config.ts`) measures how a board's Yjs state grows: the
Vite dev server with MSW, the Canvas page's board driven with the mouse and
keys as fast as the page takes them (keys 30 ms apart, since a note stores
more when its keys come apart). One test per kind of work on a fresh
board (pen strokes, shapes dragged and resized, plane points, lines and moved
points, notes typed, edited and deleted, labelled shapes, things added then
deleted) and a mixed hour, each measured three ways: the board's own document
with its undo history, a second document sent every update (what a room
holds), and the copy the save stores. It reports bytes per action, and per
minute at the pace assumed for each kind, into the gitignored
`collaboration/.results/board-growth.jsonl`; `GROWTH_BASE_URL` measures a dev
server already running on another checkout, and `GROWTH_MINUTES` shortens the
mixed hour for a quick run. It is the input for the canvas room's size cap
([2026-11-18 report](collaboration/reports/2026-11-18-board-live-growth.md), its
record in `collaboration/reports/2026-11-18-mac-m1/board-growth.jsonl`).

`bench/collaboration/scripts/chaos-peers.ts` (`pnpm chaos:peers`) is not a
measurement: it joins synthetic collaborators to one live room of the Rust
server over capy-sync 1 (Slate edits and cursors in a note, inserts in a text
source), each leaving after a session and coming back, so the real editor can
be watched under presence and concurrent edits. Its tokens are minted with
`COLLABORATION_SECRET` for `--user`, whom the server checks for access to the
room. Phase two's UAT collaboration load test is planned on top of it
(human/review-automation.md).

### gateway

The Go gateway under signed-in users, on a box shaped like production (the
2026-10-24 run used the production box, where nothing is deployed). The
stack (`gateway/scripts/docker-compose.yml`) is production's Postgres and
Redis images at their default settings, the gateway built with the
`loadtest` tag (`server/cmd/api/loadtest.go`) under `APP_ENV=e2e`, and the
collaboration stress test's fake S3 (`collaboration/scripts/fake-s3.mjs`) as
B2, under a `*.backblazeb2.com` name with the certificate `tls.sh` makes, so
uploads go through the gateway's B2 client and list rows get presigned
thumbnail links as in production. The loadtest build points the Clerk SDK at
the generator, which signs each user's session token and serves the JWKS
and profiles, so every request pays for the token check, the account read
and the rate limiter as in production; Sentry reports go to the generator
too. The gateway, Postgres with Redis, and the generator with the fake S3
each get their own cores (`*_CPUSET`), and the pool is `POOL_MAX_CONNS` (8).

`gateway/scripts/loadgen` is the generator (Go, standard library only).
`setup -users N` signs each user in once, which provisions the account and
its starter workspace through the Clerk path, then adds a second workspace,
three notes, a quiz and a flashcard set in each, and one attempt per quiz.
`seed-files` (with `RATE_LIMIT_DISABLED=true` on the gateway) uploads three
files to each workspace as the browser does (`gateway/fixtures`: a create, the
bytes PUT to the fake S3's presigned link, a complete), capturing each DOCX's
thumbnail through its editor route, and makes one user in a hundred heavy:
seven workspaces of 100 files and 50 more notes each, 150 quiz attempts, 40
finished review sessions, 150 images in a note and 120 items in the trash.
`seed-history` tops a heavy user up when that stopped part way. `thumbs.sh`
then gives the PDFs the thumbnail keys ingest would, which the bench does not
run. `run -users N` replays browser tabs: the requests the frontend sends per
page and action (root, shell, loaders and mounted queries, the pages that
fetch twice, react-query's five-minute staleness), one event stream per tab
that reconnects on every move into or out of a workspace and drives the
refetches the stream's open, `tree` and `notification` events cause, and
think time between actions, opening PDFs, and the Files page's tabs and
Learning's lists paged as far as the user scrolls (a heavy user to the end,
one Files visit in twenty a select all). Chat, uploads, Office and the
question bank's pages are left out: their cost is in other services. Users start over the
ramp, then the run measures for the duration and applies the pass rule
p95 < 500 ms, p99 < 1 s, errors < 1%.

`run -idle` holds tabs open on a workspace that send nothing after loading,
and `-skip "<METHOD> <route>"` leaves one route out of every tab, to see
what the rest costs without it. `pages` reads every list of each heavy user
to its end, one request at a time, so each page's time is its own cost;
`pages.py` tabulates it by list and page.

`gateway/scripts/step.sh <users> [ramp] [duration] [run args...]` runs one
step on the host with `sample.sh` beside it (each container's CPU and
memory, each core's busy share, Postgres backends by wait type, once a
second) and keeps the gateway's `db pool waits` lines and its warnings and
errors; `ladder.sh <users>... [-- run args]` runs steps until one fails, and
`analyze.py <step>...` summarizes them over the measured window. Steps write
to the gitignored `gateway/.results/<step>/`. For a diagnosis,
`docker-compose.statements.yml` loads `pg_stat_statements` (read with
`statements.sql`) and the loadtest build serves Go's profiles on `:6060`
inside the bench network. Reports live in `gateway/reports/`: the
[2026-10-24 production-box run](gateway/reports/2026-10-24-gateway-capacity.md)
and its [files and paging follow-up](gateway/reports/2026-10-25-files-and-paging.md)
of 2026-10-25.

`gateway/scripts/browser-rates/` counts what the browser sends instead: a
Playwright harness that drives the production build with MSW in the page
(`bench/editor/scripts/vite.cap.config.ts`, served by `vite preview`), records
every `/api/` request per page and phase, models the event stream, and scores
the timelines with the gateway's GCRA at candidate limits. `run.mjs` runs the
pages, `approve.mjs`, `bulk.mjs` and `images.mjs` (the 150-image note of a
`VITE_LOAD_TEST_SEED` build) the fan-outs, `model.mjs` the bursts the mock
cannot show, and `compact.mjs` and `pages-md.mjs` the tables. The
[2026-12-01 run](gateway/reports/2026-12-01-browser-request-rates.md) set the
general limit at 180 a minute.

#### Combined gateway and collaboration

Use the [mixed stack](gateway/scripts/mixed.yml) on an empty test host and
a separate Linux generator. The two share a private link or a pair of
loopback SSH forwards. No public ports, deployment secrets, real Clerk,
external bucket, provider calls or ingest workers are needed. Keep the
temporary key, raw results and mounts outside version control.

1. From the repo root build Linux binaries for the hosts. Place `api-bin`
   and `loadgen-bin` beside the compose files in a scratch copy of the
   benchmark layout on the app host. Put a second copy of `loadgen-bin`
   named `mixed`, the bundled peer and `mixed-step.sh` on the generator.

   ```sh
   out=$(mktemp -d)
   (cd server && CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -tags loadtest -o "$out/api-bin" ./cmd/api)
   (cd bench/gateway/scripts/loadgen && CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -o "$out/loadgen-bin" .)
   pnpm exec esbuild bench/gateway/scripts/peer.mjs --bundle --platform=node --format=esm --outfile="$out/peer.bundle.mjs"
   ```

2. On the app host, in `bench/gateway/scripts`, set `BENCH_IP` to the
   loopback or private bind address and `BENCH_COLLAB_IMAGE` to a matching
   local collaboration image including the picture fonts. Use a fresh
   Compose project. These CPU and pool settings are for the four-core host.
   The overlay uses production's collaboration memory settings as of
   2026-12-18. Record any override of `BENCH_SOCKETS` for a single generator
   above 500 simultaneous sockets. Leave per-user limits on.

   ```sh
   export COMPOSE_PROJECT_NAME=capy-mixed-bench COMPOSE_FILE=docker-compose.yml:mixed.yml
   export DB_CPUSET=0-3 LOADGEN_CPUSET=0-3 SERVER_CPUSET=0-3 POOL_MAX_CONNS=4
   export TEST_SIGNING_KEY=$(openssl rand -hex 32)
   export TEST_METRICS_KEY=$(openssl rand -hex 32)
   bash tls.sh
   docker compose up -d
   python3 mixed-sample.py >samples.jsonl &
   sampler=$!
   ```

3. Copy only the bench-created `../.results/clerk-key.pem` over SSH into
   the generator's private `results/`. Set `TARGET` and `MIXED_WS` to the
   private HTTP and WebSocket endpoints (ports 18088 and 11234). Provision
   once, check for zero setup errors and let the quiz burst allowance
   replenish before timing a run. Checking two six-part quizzes draws 12
   tokens from the slower bucket, which refills at one token per 18 seconds. Each tab has its own deterministic random
   choices, workspace stream and query cache. The companion fetches initial
   room state, checks ACKs and observes a subset of edits from a second
   connection. `MIXED_TYPING=continuous` sustains five updates per second
   per writer. Otherwise each writer sends six updates. Keep individual
   visits below token expiry. No cursor or token refresh traffic is modeled.

   ```sh
   export ORIGIN=https://app.loadtest.test
   docker run --rm --network host -v "$PWD/results:/results" -v "$PWD/mixed:/mixed:ro" \
     -e TARGET -e MIXED_WS -e ORIGIN node:22-bookworm-slim /mixed setup -users 500 -parallel 16
   sleep 220
   bash mixed-step.sh run500 500 30s 90s
   ```

4. Check that the application host's room count drains, then collect
   projected paragraphs from its disposable database. Copy `saved` and
   `samples.jsonl` beside the generator results. `mixed-report.py` expects the
   run name without an extension. It checks the stricter 0.1% HTTP error
   budget, latency, live results, sample coverage and saved markers. Inspect
   the generator log too, including ramp and transport failures. The older
   gateway-only PASS line does not check the collaboration side.

   ```sh
   docker compose exec -T db psql -U capy -Atc "SELECT id, regexp_matches(content::text, '[[]load-([a-f0-9-]+)[]]([.]*)', 'g') FROM materials WHERE kind='note' AND content::text LIKE '%[load-%'" >saved
   # After gathering all steps on the app host
   kill "$sampler"
   docker compose down -v
   # On the analysis host
   python3 bench/gateway/scripts/mixed-report.py results/run500
   ```

   Remove test mounts, the key on both hosts and any temporary forwards.

#### Browsing, ink and PostgreSQL

For the [database load study](gateway/reports/2026-12-18-database-load.md),
append `:docker-compose.statements.yml` to the mixed Compose file list before
startup. In the disposable database enable `CREATE EXTENSION pg_stat_statements`.
Start both sampling processes before the ramp. Use the same provisioned
accounts and gateway as above. For the full sequence, set up 3,000 users
and raise the disposable stack's single-address `BENCH_SOCKETS` to 4,096.

```sh
# App host, after setup. The upload fixtures must be mounted in loadgen.
docker compose exec -T loadgen /loadgen seed-library -from 4 -users 750 -parallel 4
docker compose exec -T db psql -U capy -XAt <database-sample.sql >db.jsonl &
docker compose exec -T db psql -U capy -XAt <database-cost.sql >library.start
# Generator with TARGET and ORIGIN, without MIXED_WS
docker run --rm --network host -v "$PWD/results:/results" -v "$PWD/mixed:/mixed:ro" \
  -e TARGET -e ORIGIN node:22-bookworm-slim /mixed run -library -users 1500 -ramp 75s -duration 80s -name library
# App host
docker compose exec -T db psql -U capy -XAt <database-cost.sql >library.end
```

Keep structured gateway logs throughout the step, including the ramp and
disconnects. Set the disposable log retention large enough to hold them.
Collect the samples and snapshots beside `library.json`. With `started`
set to the Unix time just before the ramp and `ended` just after drain,
run the following before recreating the gateway. The first script reads
the timed boundaries from `library.json` and writes `library.pool`.

```sh
docker compose logs --no-log-prefix --since "$started" --until "$ended" server 2>&1 |
  python3 database-logs.py results/library >results/library.stream
python3 database-report.py results/library
```

A canceled status means the gateway saw a canceled request context when
logging the response. Separate those from failures received by a client.
SQL costs include ramp-up. Host and database counters use the timed window.
Keep snapshots local as they contain statement text.

For the editing step, seed long notes with `docker compose exec -T loadgen
/loadgen seed-notes -users 500 -parallel 4`. Use `MIXED_INK=1 bash mixed-step.sh
boards 1500 70s 90s` on the generator. Repeat both SQL snapshots under the
new step name. For the upload burst, run `docker compose exec -T loadgen
/loadgen seed-library -from 760 -users 320 -parallel 1` on the app host
three seconds into the timed window. After persistence, collect the note
markers as above and run
the additional ink check before mixed-report.py.

```sh
docker compose exec -T db psql -U capy -XAt <database-ink.sql >canvases.jsonl
# On the analysis host, with the generator's boards.ink
node peer.bundle.mjs verify-ink boards.ink <canvases.jsonl >boards.inkcheck
```

#### Learning Overview traces

The [Overview breakdown](gateway/reports/2026-12-18-overview.md) separates
pool acquisition from query time. The [batch comparison](gateway/reports/2026-12-18-overview-batches.md) repeats it with bounded workspace reads. Use the Go overlay only for the disposable
stack. From the repo root, replace the gateway build step above with

```sh
out=$(mktemp -d)
python3 bench/gateway/scripts/overview-overlay.py "$out"
pnpm test:go -- -overlay="$out/overlay.json" ./internal/store -run '^TestOverviewTrace$' -v >"$out/fixture.log" 2>&1
(cd server && CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -overlay="$out/overlay.json" -tags loadtest -o "$out/api-bin" ./cmd/api)
```

Run the browsing step above as `trace`. Retain the entire gateway log
including stderr from just before ramp through drain. With `trace.json`
from the generator and `fixture.log` in the same scratch directory, run

```sh
awk '/^overview-trace / {print $2}' "$out/gateway.log" >"$out/overview.jsonl"
python3 bench/gateway/scripts/overview-report.py "$out"
```

The local fixture can also run alone. Optional `busy.jsonl` and `idle.jsonl`
contain the same filtered records from the smaller setup-pressure check.

The [Overview round-trip comparison](gateway/reports/2026-12-20-overview-round-trips.md)
uses this overlay on both builds and the [workspace journey setup](#comparing-workspace-journeys).
For the control, use the server files from `3adab6fbe`. Build and run the
fixture from each matching source tree, including its own generated overlay.
Keep the same updated `overview_trace.go` throughout. The tracer counts
queued SQL statements individually and measures each batch once, including
row scanning. A batch with three statements contributes one acquisition,
three queries and one call under `methods.batch`. Run `overview-report.py`
per trial and `browsing-phases.py` on all four directories. Keep the raw
gateway logs and SQL snapshots private.

#### Workspace arrivals

[Workspace arrivals](gateway/reports/2026-12-18-arrivals.md) compares
material visibility costs and counts the browser's requests on entry.
From the repository root, run the store comparison with Docker running.
The Go overlay adds the probe and two copies of the store methods with
the previous predicate to the disposable test build.

```sh
out="$PWD/bench/gateway/.results/arrivals"
python3 bench/gateway/scripts/visibility-overlay.py "$out"
pnpm test:go -- -overlay="$out/overlay.json" ./internal/store -run '^TestVisibilityCost$' -v
```

Each `visibility` row gives the workspace size, whether all but flashcards
are hidden, role, visible count, then the median microseconds for the list
(old, new) and presence checks (old, new). Every call checks its result.

For request counts, serve the MSW app locally with a fresh empty env
directory. Use production React to avoid development effect replays.
The benchmark config replaces the stream transport in memory and keeps
the app's own stream-open callback. It requires no gateway or credentials.

```sh
CAPY_ENV_DIR="$(mktemp -d)" NODE_ENV=production VITE_BENCH_MSW=true VITE_CLERK_PUBLISHABLE_KEY='' \
  pnpm exec vite --mode production --config bench/gateway/scripts/browser-rates/vite.arrivals.config.mjs \
  --host 127.0.0.1 --port 14631 --strictPort
```

With Playwright Chromium installed, run
`node bench/gateway/scripts/browser-rates/arrivals.mjs` in another terminal
and stop Vite afterwards. The JSON lines pair a stream that stays
connecting with one that opens after 250 ms. A click from home records
each stage separately. Direct visits record the whole page. Counts
exclude the simulated stream. Use these for route coverage only. Which
queries are active on open depends on module and response timing.

#### Files and study query plans

The [query comparison](gateway/reports/2026-12-19-query-plans.md) needs Docker.
From the repository root, use the Go harness to start a disposable PostgreSQL 16
instance with statement planning statistics. The overlay adds the benchmark to
the store package and enables the extension only in that container.

```sh
out="$PWD/bench/gateway/.results/plans"
python3 bench/gateway/scripts/plan-overlay.py "$out"
GOFLAGS="-overlay=$out/overlay.json" pnpm test:go -- ./internal/store -run '^TestGatewayPlans$' -v
```

Each `plan` line gives the query, fixture, mode, pass, calls, plans, cumulative
custom and generic plan uses on this connection, then mean planning and execution
milliseconds per call. Compare `auto` (former SQL) with `current` (updated SQL)
under automatic planning. The forced modes apply only to the former SQL on
dedicated connections. The probe resets statement counters between blocks.
Run it alone in the disposable harness.

#### Comparing workspace journeys

The [3,000-tab comparison](gateway/reports/2026-12-18-journeys.md) uses
`run -library`. Half the seeded tabs start at home. The others go directly
to a workspace, with half of those following the phone request pattern.
A direct tab discovers its target through the workspace list. It omits
home's tags, first stream and dwell. The router opens its dashboard,
recent, scoped Continue, to-do and tree requests. Class staff also load
pending assignments. A successful member visit marks the lists stale
and suppresses another visit write for five minutes per workspace.

The first stream open after a click chooses either the shell or the tree
with equal probability. Direct visits and workspace reconnects refresh
the tree. These are sensitivity-test weights based on the two browser
captures. They do not estimate the actual distribution of users.
Later actions retain the generator's scripted think times, paged lists
and study actions. See [scenario.go](gateway/scripts/loadgen/scenario.go).
Run `go test -race ./...` from `bench/gateway/scripts/loadgen` to
check arrivals, roles, visits and stream refetches.

1. Use the disposable [browsing setup](#browsing-ink-and-postgresql)
   with the [Overview overlay](#learning-overview-traces) and eight gateway
   connections. Start `docker compose up -d --wait server` and its
   dependencies only. Use `python3 mixed-sample.py --gateway-only` instead
   of starting collaboration. Enable statement tracking. Follow the
   [shared index procedure](parsers/reports/2026-12-18-index-mixed.md#reproduction)
   for its sentinel and separate index template before adding browser data.
2. Use `setup -from 4 -users 3000` and `seed-library -from 4 -users 750`.
   Apply [arrival-classes.sql](gateway/scripts/arrival-classes.sql) once
   through psql to the disposable database. Stop the gateway and clone
   that seed for every run. Give each run an empty benchmark Redis database.
   Keep the same generator binary and private link throughout.
3. Run `run -library -from 4 -users 3000 -ramp 134s -duration 94s`.
   On ingest, run `bash index-arm.sh 0 "$ramp" without "$name"` as in the
   [HNSW comparison](parsers/reports/2026-12-18-index-hnsw.md#reproduction).
   The original graph must exist on the isolated index template. The
   driver removes it in the clone and verifies the final rankings.
4. Keep the [browsing phase inputs](#gateway-connection-pool-and-disk-placement),
   `trace.start` and `trace.end` SQL snapshots, `trace.stream` status counts
   and `trace.pg` database report for each arm. Copy ingest's raw
   `results.jsonl` to `trial/results.jsonl` and run `browsing-phases.py`
   on all arm directories. Check the search start offset, compare input
   and ranking digests, and separate canceled requests from errors the
   client recorded.

When using SSH from one generator, monitor the forward's accept queue
(`ss -lnt`), the host's `TcpExtListenOverflows` delta and per-process
CPU. An overloaded connection can stall unrelated requests. Use independent
SSH processes with one reverse loopback forward per process. With `TARGET`
on port 18089, add `-forward-port 18090 -forward-port 18091 -forward-port 18092`
to `run -library`. Each port must reach the **same disposable gateway**.
The generator divides tabs round-robin and uses the assigned connection
for every request and stream of that tab. Keep file descriptor limits high
enough on both ends of each forward.

The [Files and study replay](gateway/reports/2026-12-20-query-replay.md)
uses the same four forwards and a fresh clone per trial. Build the current
gateway twice with the Overview overlay. For the control only, extend its
`Replace` map to point `items.go`, `listing.go`, `study_history.go` and
`assignment_todo.go` in `server/internal/store` at temporary copies from
`de5d31e7f` using absolute paths on both sides. Run the control, updated
build, updated build and control in that order.

For each query ID in `trace.end`, subtract its `trace.start` counters.
Sum calls, plans, planning time and execution time by the SQL prefixes
`SELECT u.type, u.id, u.key,`, `SELECT m.id, COALESCE(m.created_by,` and
`SELECT a.id, a.workspace_id, a.kind, a.title,`. Check the statements when
the underlying store queries change. Compare each family per call as
well as in total because faster responses change how many actions fit.

#### Gateway connection pool and disk placement

The [browsing phases](gateway/reports/2026-12-18-browsing-phases.md) compare
the first requests after ramp-up with later traffic for 3,000 tabs.
Follow the Overview trace procedure with a 134 s ramp and a 154 s hold,
changing `POOL_MAX_CONNS` on the disposable stack before recreating the
gateway. Restart the host sampler after each recreation. Keep a separate
folder per run with `trace.json`, `overview.jsonl`, `samples.jsonl`, one
`*.pool` file from `database-logs.py` and the non-stream API timing rows.
With one full gateway log per trial, run the following from the repo root.

```sh
python3 bench/parsers/scripts/index-traffic.py <"$run/gateway.log" >"$run/traffic.jsonl"
python3 bench/gateway/scripts/browsing-phases.py "$four" "$eight"
```

For the concurrent search comparison, also run the [search-only
driver](parsers/reports/2026-12-18-index-hnsw.md#reproduction) on the
same seeded template with the graph removed from each clone. Include
`trial/results.json` under each run directory. Compare the SHA-256 digests
of inputs and rankings within each group cloned from the same seed.

For [cache disk placement](gateway/reports/2026-12-18-cache-disk.md), run
`python3 bench/gateway/scripts/cache-disk.py "$first" "$second"` on an idle
Linux host with two different mounted filesystems supporting direct reads.
Use existing directories with at least 70 MiB available on each disk.
The script writes and removes private temporary files.

#### Shared study groups

See the [3,000-tab query comparison and shared study results](gateway/reports/2026-12-18-query-comparison.md).

Use the same disposable stack and `setup` with `MIXED_WS` enabled. Create a
sentinel table `public.bench_paths_1218(id int)` **only** in the new test
database. Each consecutive group of 30 accounts uses the first member's
Biology workspace. The other 29 are editors and each material type has a
single shared target. The fixture also makes the group's private quiz visible. Personal workspace roles allow all members to use
study actions. This does not model assessment permissions.

```sh
docker compose exec -T db psql -U capy -XqAt -v first=0 -v users=1500 <classrooms.sql >../.results/classes.json
```

To include eight small image assets per canvas, put the bundled peer at
`/peer.mjs` in the existing Node-based loadgen container. Run a separate
companion there during fixture creation. Start with new canvases and run
the image seed once. It uses the existing upload flow and fake bucket.

```sh
docker compose exec -d -e COLLAB_ORIGIN=https://app.loadtest.test loadgen \
  sh -c 'echo $$ >/peer.pid && exec node /peer.mjs'
docker compose exec -T -e MIXED_WS=ws://collaboration:1234 -e MIXED_CLASSROOMS=/results/classes.json \
  loadgen /loadgen seed-classroom-images -from 0 -users 1500
docker compose exec -T loadgen sh -c 'kill "$(cat /peer.pid)"'
```

Transfer `classes.json` to the generator's `results/` with the test key.
Use the same first account and number of users in both commands. Live
visits at shutdown disperse across the following twelve seconds. Allow
the documents to persist, then run the note and ink checks above.
The companion reports overlapping primary connections and distinct
participants by kind. Its additional observer sockets are excluded from
these counts.

```sh
MIXED_CLASSROOMS=/results/classes.json MIXED_INK=1 bash mixed-step.sh groups 1500 65s 210s
```

### parity

One checklist per Office format in `parity/fixtures/` (`docx.tsv`, `xlsx.tsv`,
`pptx.tsv`; the format is in each file's header): a row per feature a student or
teacher meets, compared with Google Docs, Sheets and Slides (Office for view and
save fidelity), with a status per aspect (view, edit, save, collab: Y, P, N, U
for believed but untested, or –), priority, impact, effort, notes and the
evidence: a fork or Capy test file plus part of a test name, a DOCX matrix
generator, or a code or doc path. Statuses are hand edits; every Office landing
updates the rows it changes. `parity/scripts/parity.py` resolves every reference
against the pinned `vendor/betteroffice` and Capy, refuses a Y without a test,
and writes `parity/reports/PARITY-DOCX.md`, `PARITY-XLSX.md` and
`PARITY-PPTX.md`: aspect counts and weighted parity, the fork's fidelity
numbers, feature tables, remaining work ranked by priority, impact and effort,
and the untested claims.

- `python3 bench/parity/scripts/parity.py --check` runs in CI's `office_pin` job
  (a depth-1 submodule fetch, no builds). It prints each problem and exits 1 on
  a malformed row, a reference that does not resolve on the pin, a Y without a
  test, or a committed report that differs from what the script would write
  (the output depends only on the checklists, the fork tree and
  `fixtures/fidelity.md`). It writes nothing. `--fork <worktree>` checks a fork
  branch before it is pinned.
- `python3 bench/parity/scripts/parity.py` regenerates the reports after a
  checklist edit.
- **Pin bump:** with `vendor/betteroffice` at the new pin, run
  `python3 bench/parity/scripts/parity.py`, fix any checklist row it names (a
  renamed or removed test), and commit the regenerated reports in the bump
  commit; then dispatch the fork's benchmark on capy-ci (below).
- Test names are read from source text, not from the runners (`cargo test --
  --list` needs the workspace built, `bun test` cannot list, vitest and
  Playwright list modes need installed dependencies): Rust `#[test]`-style
  functions, and `test()`/`it()` titles that are string literals, multi-line
  calls and `test.each` tables included. At pin 82f7d419 that is all 4,379 Rust
  test attributes; seven TS tests (five in the fork, two in Capy) have a
  computed title (`test(name, …)`) and are not seen, so cite such a test by its
  file or a literal part of its title.
- Fidelity: the fork's Benchmarks workflow (`visual-fidelity.yml`, upstream's
  real-file corpus scored against Office's own renders, next to upstream's
  latest release and LibreOffice; about 54 jobs, 50 minutes) runs by hand only,
  without the README commit or render publishing:
  `gh workflow run visual-fidelity.yml -R samyung0/betteroffice --ref capy-ci -f branch=capy-ci -f publish_renders=false`
  at each pin bump. When it succeeds,
  `gh run download <run> -R samyung0/betteroffice -n visual-fidelity`, copy its
  `section.md` to `parity/fixtures/fidelity.md` and regenerate; each report
  names the measured commit and says when it is not the pin.
- The generator's tests: `python3 -m unittest discover -s bench/parity/scripts -p 'test_*.py'`.

### parsers

See the [corrected isolated and shared database runs](parsers/reports/2026-12-18-batched-index.md)
for parser-to-search latency, stage costs and reproduction instructions.
The [concurrency comparison](parsers/reports/2026-12-18-index-concurrency.md)
measures four books with two and four writers alongside search.
The [mixed index test](parsers/reports/2026-12-18-index-mixed.md) repeats
with 3,000 browsing tabs and 20 hybrid searches per second. It includes
a single-writer trial and a search-only control.
The [HNSW comparison](parsers/reports/2026-12-18-index-hnsw.md) measures disk growth,
search rankings and browsing latency with and without the global workspace vector index.

Needs the dedicated ingest host. `scripts/accuracy_report.py` decides OCR mode
by rendering pages with bounding boxes for side-by-side review; the `bench_*`
and `run_*` scripts measure throughput, mixed lanes, and worker memory ceilings.
`fixtures/docs/` is tracked, so the load benchmarks run from a clean clone;
its files are generated stand-ins or public documents, and anything added there
must be safe to commit. Local output goes to `reports/local/`, gitignored.

Decision records: [parser accuracy](parsers/reports/2026-08-28-parser-accuracy.md),
[worker stress](parsers/reports/2026-08-31-worker-stress.md).

### grading

14,000 grading cases across 8 domains and 7 language groups, scored against the
retired generative quiz prompt (`grading/scripts/quiz_prompt.py`). AI-authored and
AI-reviewed labels, not human-certified — read
[the README](grading/README.md) on provenance before citing a number. Model
files and run artifacts live in the gitignored `data/grading-benchmark/`.
`scripts/typesafe_math.py` is a separate hosted-judge probe: typesafe.ai jev on
math step checking, final-answer and unit equivalence, algebraic form, and per-rubric
grading across subjects (essays plus the English seeds) and routing of
computational questions, findings in
[2026-09-19-typesafe-jev-judge.md](grading/reports/2026-09-19-typesafe-jev-judge.md).
The [Laya CPU comparison](grading/reports/2026-09-27-laya-cpu.md) replays those
archived requests on the ingest VM with `grading/scripts/laya_cpu.py`, measuring
marking-point agreement, latency, memory and input truncation.
The [Alibaba decision-model comparison](grading/reports/2026-09-27-alibaba-decision.md)
uses the same requests through the hosted System One API, with separate
format controls and server/client latency records.
[`online_batching.py` and `question_figures.py`](grading/reports/2026-11-23-online-batching-and-figures.md)
test the production grading prompt four parts to a call and with question figures as images.
The [production contract report](grading/reports/2026-10-02-jev-production-contract.md)
runs [`jev_contract.py`](grading/scripts/jev_contract.py) on new held-out fixtures
to choose the Jev request for open quiz parts (question type, batching, state
fields) and the author-side computation warning, with a small LaTeX check.
The [DeepSeek grading report](grading/reports/2026-11-03-deepseek-grading.md) runs
[`deepseek_grading.py`](grading/scripts/deepseek_grading.py) (DeepSeek Flash and the
0731 descriptor model, quote-checked JSON per marking item) against Jev on the contract
fixtures, held-out, injection and Traditional Chinese answers, HKDSE maths with
working, IELTS reading and HKDSE Chinese reading.

### extraction

`extraction/scripts/run.py` runs the production Make a quiz pipeline
(`pipeline/retrieval/extraction.py`, see
[agentic-retrieval.md](../openwiki/agentic-retrieval.md), Make a quiz) over one
past paper from the ignored `data/question-bank/references/hkdse-math-compulsory/`
(`--refs`), with the model calls going to the providers (`--env-file` names a
file with `DEEPSEEK_API_KEY` and `OPENROUTER_API_KEY`; nothing is printed) and
every recorded question through Go's `quizcheck`. Pages are rendered by the
capture renderer; each page's indexed text is its PDF text layer, or the
production VLM page read on the captioning pin for a scanned page, cached in the
gitignored `extraction/.results/text/` and not counted in the run's cost. The
answers come from the paper's marking-scheme PDF read the same way, or from an
answer list built from the gold keys. `fixtures/gold/` holds the hand-built gold
per paper: labels, parts, per-part marks, answer types, and for multiple choice
the key and the keyed option's signature (its numbers, signs, relations, roman
numerals and trig names, hand-read from the page), so the score checks that the
stored key points at the printed correct option. The model's own keys,
before the scheme replaces them, are scored too: multiple-choice keys it
worked out against the official ones, and its part marks against the gold.
Figures are located and cropped as production does it, the crops written
under `extraction/.results/crops/` and scored against hand-read gold boxes
(`figure_boxes`). A fidelity check compares each saved question's text and
each parsed scheme entry with the page's own text: the PDF text layer, else
both the refs folder's Tesseract OCR and the cached VLM read, since the HKDSE
scans have none. It counts numbers and units that neither reading has, or that
both have and the extraction lacks, KaTeX parse failures and stray `$`, and
scores 2022 Paper 1's gold tables cell by cell.
Results land in `extraction/.results/<paper>-<model>-<n>.json`;
[the first cut](extraction/reports/2026-11-03-first-cut.md) compares DeepSeek
Flash with GLM-5.3-Flash,
[keys in one prompt](extraction/reports/2026-11-03-keys-in-one-prompt.md)
measures the round-2 prompt that works keys out, and
[figures and fidelity](extraction/reports/2026-11-04-figures-and-fidelity.md)
measures figure crops and the content against the page, and
[window size](extraction/reports/2026-11-04-window-size.md) how many questions
one call records (run on the windows the route has since replaced; tables from
`scripts/window_table.py` and `scripts/window_crossing.py`), and
[answer files](extraction/reports/2026-11-05-answer-files.md) sends the mark scheme to
the model as page images or text in place of the parse; [layout first](extraction/reports/2026-11-04-layout-first-trial.md) runs the layout
service over HTTP through the real code (`scripts/layout_trial.py`; the service's
venv and model file are in that report).
`extraction/scripts/layout_detect.py` runs a document layout model
(PP-DocLayout under onnxruntime or PaddleOCR, Docling's Heron under
onnxruntime or transformers) over the gold pages in a container
(`layout_host.sh`, run on the ingest host), recording each region with its
CPU time and memory. `layout_score.py` scores its figure boxes against the
gold boxes as the box call's crops are scored, and `layout_match.py` has 1017
pick the boxes by number for each figure a window described;
[layout models](extraction/reports/2026-11-04-layout-models.md) compares them
with the box call. `layout_capacity.py` runs the chosen model beside a
production-shaped parser on the ingest host (`layout_burst.py`, one instance in
a stream of 40-page bursts; the passes are in `fixtures/layout-capacity/` on
`claude/bench-layout-figures`, since fixtures stay local), sampling
every container each second. `layout_crash.py` runs a throwaway service
(`layout_service.py`, `layout_health.py`) under simulated callers
(`layout_callers.py`) and injects faults;
[layout capacity](extraction/reports/2026-11-04-layout-capacity.md) has both
results. [Layout int8](extraction/reports/2026-11-10-layout-int8.md) measures the
service's model with int8 convolutions against the float export: CPU a page on
the ingest host, the gold crops through `layout_score.py`, and region agreement
on mixed and fresh pages (`layout_agree.py` compares two `layout_detect.py`
records). Its pages and raw records stayed local; the build that ships is
`layout/quantise.py`.

`extraction/scripts/long_selections.py` runs selections past the 40-page cap
through the production run: 110 pages of a committed CC BY textbook
(`parsers/fixtures/budget/waterworks-math.pdf`, units 1 to 4, gold from its
text layer, its own solutions as the answer file) as one map, in page windows,
and as one map over the pages' indexed text with copy threads of at most 30
question-page images; `--exams` runs the same arms on six scanned HKDSE papers
picked together, and `scan-maps` maps the scanned gold papers from images and
from their page reads.
[Long selections](extraction/reports/2026-11-21-long-selections.md) has the
results.

### rag

The [binary halfvec study](rag/reports/2026-12-18-halfvec-quality.md)
compares encoding cost, precision and rankings on frozen multilingual embeddings.

The pending-hints eval (`rag/scripts/hints_eval_*.py`, fixtures in
`rag/fixtures/hints-eval/`, findings in
[`rag/reports/2026-10-20-hints-eval.md`](rag/reports/2026-10-20-hints-eval.md))
measures the hints `pipeline/retrieval/pending_hints.py` attaches for unindexed
edits:
- `hints_eval_matcher.py` scores the matcher's precision, recall and noise on
  70 labelled messages without a model.
- `hints_eval_agent.py` runs chat turns through `lab/playground`'s Turn on GLM
  and DeepSeek, with real hints, injected junk hints and rule variants, and
  scores correctness, reads, junk quotes, tokens, latency and cost.
- `hints_eval_cjk.py` compares word rules for Chinese, Japanese and Korean
  messages (overlapping pairs, whole runs, the HSK word list, production's
  hand-picked lists) on 36 Chinese, 7 Japanese and 7 Korean messages; findings in
  [`rag/reports/2026-10-20-hints-cjk-rule.md`](rag/reports/2026-10-20-hints-cjk-rule.md).

The matcher and agent evals run against a scratch `pgvector/pgvector:pg16`
container that `hints_eval_db.py` migrates and loads with real embeddings;
`hints_eval_cjk.py` needs only an empty Postgres 16. Keys are read in memory
from the repository's `.env.local`.

`rag/scripts/summary_search_scale.py` compares four ways to match account
chat's summary search against 1.2 million synthetic summaries (a vector built
per call, a stored column searched within the user's reach, a global GIN
index, a per-workspace copy); it needs an empty, throwaway
`pgvector/pgvector:pg16` with `--shm-size=1g`. Findings and the pick in
[`rag/reports/2026-10-28-summary-search-scale.md`](rag/reports/2026-10-28-summary-search-scale.md).

`rag/scripts/rag_eval.py` is a live retrieval diagnostic that
runs the production `search()` against a real workspace inside the pipeline
image. Its question sets in `rag/fixtures/` are keyed to `CHUNKER_VERSION` and to
a corpus that is **not tracked in Git**: 16 real documents across six languages at
`/opt/capy-rag-lab/samples` on the ingest host. That corpus was gathered ad hoc
and has no fetch script.
[`rag/fixtures/samples-manifest.json`](rag/fixtures/samples-manifest.json)
records its checksums and which question set uses each file.

The September 9 ODL agentic evaluation has a verified inspection copy at
[`rag/fixtures/local/2026-09-09-odl-agentic/README.md`](rag/fixtures/local/2026-09-09-odl-agentic/README.md).
It includes all 29 evaluation PDFs, the two original PowerPoint files, and an
index mapping documents to questions. This covers the 16 legacy originals as
well as the additional parser sources. All 29 PDFs and both original PowerPoint
files are committed, despite the directory's historical `local` name.

The `expect` labels are `(file, chunk_idx)` pairs, so a `CHUNKER_VERSION` bump
moves every index. That is expected and cheap to absorb: the labels were written
by an LLM asked to prepare the dataset, and re-labelling after a re-chunk is the
same job run again. Re-chunk and re-embed first, then have a model redo the
labels against the new chunks — do not try to migrate old indices forward.

Nothing else about the old runs needs preserving. Their numbers, methodology and
source-check verdicts live in each experiment's `reports/`, and any new
comparison has to re-run both arms under current code anyway, or the delta is
confounded by everything that changed in between.

```sh
docker compose exec retrieval python bench/rag/scripts/rag_eval.py <workspace_id>
```

[`provider_latency.py`](rag/scripts/provider_latency.py) interleaves DeepInfra
and Alibaba embedding and rerank calls from the local machine, with no retries,
and splits each request into connect, first-byte wait and body time. Findings,
including why local builder runs time out, are in the
[September 25 report](rag/reports/2026-09-25-provider-latency.md). The same day's
embedding ([`qwen37/`](rag/qwen37/)) and reranker ([`rerank/`](rag/rerank/))
comparisons over the knowledge library have their own directories.

Past agent-loop and retrieval experiments ran once, recorded their decision in
a report and had their scripts deleted on 2026-10-05 (curate mode, Tencent and
the September lab runtimes they drove are gone; the scripts are in git
history). Reports in [`rag/reports/`](rag/reports/):
[GLM on Relace and Tencent](rag/reports/2026-09-26-glm-relace-tencent.md),
[library scope](rag/reports/2026-09-20-knowledge-scope-agent.md) and its
[follow-up](rag/reports/2026-09-21-knowledge-scope-implementation.md),
[Sol topic owner](rag/reports/2026-09-21-sol-topic-owner.md),
[Sol workflow](rag/reports/2026-09-21-sol-workflow-examples.md),
[deduplication strategy](rag/reports/2026-09-21-knowledge-duplicate-strategy.md),
[retrieval directions](rag/reports/2026-09-21-retrieval-improvement-directions.md),
[next moves](rag/reports/2026-09-21-retrieval-next-moves-review.md),
[workspace abstention](rag/reports/2026-09-21-workspace-agentic-retrieval.md),
[workspace opening](rag/reports/2026-09-21-workspace-opening-agentic.md),
[library breadth](rag/reports/2026-09-21-knowledge-agentic-breadth.md),
[compact previews](rag/reports/2026-09-21-knowledge-compact-finish.md) and
[on Tencent](rag/reports/2026-09-23-knowledge-compact-tencent.md),
[tools-off finish](rag/reports/2026-09-23-workspace-terminal-tencent.md),
[curate promotion](rag/reports/2026-09-22-curate-application-promotion.md),
[ODL agentic evaluation](rag/reports/2026-09-09-odl-agentic-evaluation.md) and
[bank search](rag/reports/2026-10-04-bank-search.md).
The [Qwen book review sample pack](rag/fixtures/knowledge-review-v2/README.md)
stays: `lab/knowledge` uses it.

The seven subdirectories are frozen experiments, each with its own README,
reproduction steps, and report. They describe completed runs on a preserved lab
image — the scripts will not run against a production deployment.

| Experiment                       | Question                                                    |
| -------------------------------- | ----------------------------------------------------------- |
| [`curated/`](rag/curated/)       | Does the chat agent follow references between documents?     |
| [`broad/`](rag/broad/)           | The same, on public MIRACL and BEIR data                     |
| [`embedding/`](rag/embedding/)   | Five embedding conditions over a frozen 360-query corpus     |
| [`qwen38/`](rag/qwen38/)         | Qwen3.8 Flash against the prior DeepSeek run                 |
| [`qwen37/`](rag/qwen37/)         | Embedding models over the knowledge library                  |
| [`rerank/`](rag/rerank/)         | Rerankers over the knowledge library                         |
| [`gemma2/`](rag/gemma2/)         | EmbeddingGemma 2 against Qwen3-Embedding-4B, dense and reranked |

## Not benchmarks

`pipeline/scripts/certify_agentic_loop_model.py` records and replays one
provider's agentic loop. It is a correctness harness, not a measurement, and
stays where it is.

Developer-PC tools that are not measurements live under [`lab/`](../lab/):
the agentic-loop playground (`lab/playground`) and the knowledge-base builder
(`lab/knowledge`). Both reuse bench fixtures and the pilot scripts here.
