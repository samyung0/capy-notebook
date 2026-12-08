# Opening a PPTX: the five changes, and Google Slides (2026-12-07)

Epo picked the five candidate changes from
[2026-12-07-pptx-open.md](2026-12-07-pptx-open.md) ("make the fixes you
named first", the loader reusing the existing non-blinking one, no mock). This
report covers what each change does, what the production builds show, whether
the prefetch reaches the frame on UAT, and how a cold Capy deep link compares
with Google Slides on the same link.

The end-to-end open on UAT, before and after the deploy, is the last section
([On UAT](#on-uat-before-and-after-2026-12-08)). This Mac has no compiled
BetterOffice engines, so a local build can't open a deck.

## The changes

1. **One loader from the click to the first slide.** In View, the app's
   "Loading preview" (`FileLoading`) stays over the frame
   (`OfficeStageLoading`, `src/features/files/FileStates.tsx`) until the
   frame reports its first paint. It replaces the pulsing skeleton under the
   transparent frame. It sits half a header higher, where the first loader
   stood before the header drew, so it doesn't jump (`loader-msw.jpg`, the
   MSW dev server with the frame unable to boot). DOCX, XLSX and PPTX alike.
2. **The file view without the note and quiz editors.** A material's body
   (`MaterialBody.tsx`: note, quiz and set bodies with Plate and the quiz
   editor) is its own chunk. `CenterContent` loads it only for a material,
   and the routes start it when the URL names one.
3. **The frame's files before the frame asks for them.** The build lists
   them in the app page (`#office-prefetch`, `vite-office-prefetch.ts`): the
   frame's boot, and a deck viewer's code, engine and the two faces every
   deck loads. The app fetches them into the HTTP cache
   (`src/features/files/officeRuntimePrefetch.ts`) at two moments:
   - once a workspace holding Office files is idle: the boot, plus the deck
     files when the workspace holds a deck;
   - when a file's route learns the file is Office.
4. **Latin faces for decks.** Liberation Sans cut to Latin, Greek and common
   symbols, hinting kept (`scripts/office-fonts/subset_pptx_faces.py`). The
   cut faces are renamed Capy Sans Latin, since Liberation's licence reserves
   its name. A viewer loads them unless the deck's text has a character only
   the full faces cover (Cyrillic, Hebrew, IPA, polytonic Greek;
   `latinExtras.json`). The editor keeps the full faces.
5. **The frame's boot without the app's icon set.** The frame imported
   `officeProtocol.ts` → `officeMenus.ts` → `Icon.tsx`, the whole Hugeicons
   map, for one check (`isIconName`) that only the app runs, on menus the
   frame sends. The app's checks of the frame's messages moved to
   `officeRuntimeChecks.ts`, which the frame never imports.

   The rest of the shared chunk is code the frame runs: React DOM,
   `tailwind-merge` (through `cn`) and React. So "the frame boots on its own
   code" comes down to the icon set. A separate runtime build would save
   little more, since the frame downloads its copy from its own origin
   either way.

## In the builds

Production builds of `main` (`640b8713c`) and the branch on the ingest host
(`builds/host-build.sh`), with the stats plugin (`builds/frame-boot.mjs`
breaks down the frame's boot). Brotli 11, as the Office Worker serves WASM
and fonts precompressed; scripts and styles go out at Cloudflare's level,
within a few percent of this.

| | main | branch |
| --- | --- | --- |
| Frame boot (the files `office-runtime.html` names) | 12 files, 479 KB raw, 120 KB br | 13 files, 327 KB raw, 88 KB br |
| …of it, the shared chunk | 380 KB raw, 94 KB br (Hugeicons 160 KB before minifying) | 227 KB raw, 61 KB br, no icon set |
| A session's first PPTX open past the workspace page (static closure of `CenterContent`, `PptxView` and the open's prefetch) | 135 files, 1909 KB raw, 539 KB br | 91 files, 1042 KB raw, 274 KB br, no Plate or quiz editor |
| `lecture.pptx`'s faces (4) | 674 KB | 371 KB |
| `lesson.pptx`'s faces (2) | 331 KB | 183 KB |

The first-open row counts every chunk past the entry and the workspace
route, so it overstates what a real open downloads. The page's Files view
has loaded some of those chunks already, which is why UAT measured 348 KB.
The cut is the same in kind.

Faces per style, br 11, cut against full: regular 91 against 165 KB, bold 92
against 166, italic 95 against 172, bold italic 93 against 170. Every test
deck, the Japanese and Chinese ones included (`jp_llm2`, `zh_TW_llm`), gets
the Latin faces: CJK text isn't in Liberation Sans either way. Dropping
hinting too would make a face about 57 KB instead of 98 KB. It is kept,
because the viewer draws text with canvas `fillText`, which hints on
Windows.

The prefetch list (`#office-prefetch` in the branch's `index.html`):

- the boot: 13 files, 88 KB br, the same files `office-runtime.html` names;
- a deck: 16 files, 227 KB br without the engine (the viewer's chunks, its
  stylesheet and the two Latin faces), plus the engine, 861 KB on UAT.

So a workspace holding a deck costs about 1.2 MB once per deploy per device.
A workspace with only DOCX or XLSX files costs 88 KB. The build that reached
UAT listed the XLSX editor's engine too (1.8 MB more), a defect fixed since
([On UAT](#on-uat-before-and-after-2026-12-08)).

## The prefetch reaches the frame (UAT)

The question was whether Chrome serves the frame what the app page fetched.
The frame is another origin, `uat-office.capynotebook.com`, but the same
site, which Chrome keys its cache by. Tested against the deployed
`9d78d0630` (`prefetch/cache.cjs`, `prefetch/wasm.cjs`, output in
`prefetch/results.txt`). The app page fetches a frame file, then the frame
opens.

| The app page's request | The frame's request |
| --- | --- |
| `<link rel=prefetch>` (no `crossorigin`) | from the prefetch cache |
| `fetch(…, {mode: 'no-cors', credentials: 'include'})`, body unread | from the disk cache |
| `<link rel=prefetch crossorigin>`, `<link rel=preload as=script crossorigin>`, `fetch(…, {mode: 'cors'})` | network again |
| nothing | network |

Only credentialed requests match: the frame's same-origin requests carry
credentials, and Chrome caches anonymous CORS requests apart. The 2.7 MB
engine, fetched no-cors with its body never read, reached the frame in
27 ms against 3.85 s from the network. The app uses the no-cors fetch: it
works where `rel=prefetch` doesn't (Safari), and it takes a priority (`low`
at idle).

## Against Google Slides

Three interleaved rounds, each a cold load in a fresh browser context, on the
same link (the Mac through a VPN to Osaka):

- Google: a public deck signed out, its editor's view (`google/gslides.cjs`).
- Capy: a deep link to `lecture.pptx` signed in, on UAT `9d78d0630`.

The raw runs are in `google/`; the filmstrips are `g1.jpg`, `g2.jpg`,
`g3.jpg` and `capy-deep-3.jpg`.

| ms | Google 1 | Google 2 | Google 3 | Capy 1 | Capy 2 | Capy 3 |
| --- | --- | --- | --- | --- | --- | --- |
| First paint | 3580 | 5920 | 1776 | 4734 | 5315 | 3472 |
| Slide text | 3896 | 6049 | 2021 | 13501 | 13457 | 11101 |
| Whole first slide | 9099 | 18400 | 8212 | 13501 | 13457 | 11101 |
| Downloaded | 8.7 MB | 8.6 MB | 8.6 MB | 4.4 MB | 4.4 MB | 4.4 MB |

Capy paints a slide whole, all at once. Google shows the slide's text first
and its pictures as they arrive, mostly from `docs.google.com` itself (8.4 of
its 8.6 MB). So Google's text arrives 7 to 9 s sooner, and its whole slide 2
to 5 s sooner, except on its slowest run.

**Why Google's text is early.** The deck's model comes inline in a 71 KB
HTML. The first paint waits for one 455 KB stylesheet and one 891 KB script
in parallel, and then the slide is drawn from data already in the page. It
needs no engine download and no API round trips before the first slide.

**Where Capy's 11 to 13.5 s go** (marks from the runs):

1. **0 to 3.5–5.3 s: a white page.** The HTML, the 514 KB entry and its
   stylesheet, then the boot loader. The cold-load reports cover this stage.
2. **To 5.6–7.2 s: signed in and in the workspace.** Clerk's script and
   session, `/api/me`, the workspace route's ~150 chunk requests, then its
   reads.
3. **To 7.7–9.3 s: the file pane.** The view's code (350 KB, the editors
   included), the file's row and link (about 1.5 s after the view opened),
   then the frame is added.
4. **About 2 s: the frame's boot.** A new connection to the Office origin,
   its HTML, then 135 KB of script.
5. **1.5 to 2 s: engine and faces.** 861 KB of WASM and 698 KB of faces on
   one link.
6. **About 0.1 s: layout and paint.**

What the five changes were expected to take off (measured in the next
section):

- Stage 3 loses the editors (about half its bytes).
- Stages 4 and 5 start once the file's row names a deck, early in stage 3,
  instead of after the frame exists. On a click from a settled workspace,
  the idle prefetch already put them in the cache.
- The faces halve and the frame's boot loses a quarter.

The click path (3.4 s on UAT) keeps only the frame's HTML, layout and the
app's own reads: an estimated 1 to 1.5 s, measured at 1.2 to 1.7 s. The deep link keeps stages 1 and
2, the app's cold start (5.6–7.2 s here), which is now most of what stands
between Capy and Google's first text. That is the cold-load work, not the
deck's.

## On UAT, before and after (2026-12-08)

The same probe as the first report (`scripts/pptx-open.cjs`): five rounds,
each a click and a deep link to `lecture.pptx` (four faces) and
`lesson.pptx` (two), each open in a fresh browser context, interleaved.

- Before: UAT at `5a622796b`, with the cold-load changes already on it.
- After: `b621b5751`, these five changes plus the `serde_json` bump.

Medians, the five runs' range in brackets. The raw runs are in `uat/`, with
the app's requests cut to their address, times and bytes.

| Ready, ms | Before | After |
| --- | --- | --- |
| Click, lecture | 4092 (2146–4259) | 1719 (1610–2493) |
| Click, lesson | 2270 (1948–3997) | 1239 (1157–1377) |
| Deep link, lecture | 4897 (4396–6311) | 5373 (4876–6597) |
| Deep link, lesson | 5131 (4736–7585) | 5119 (4102–6556) |

### The click path halves

- **From the cache.** The frame's script, its engine and the two faces
  came from the cache in every run, with 0 bytes over the network. The frame
  downloaded 1779 KB for `lecture.pptx` before; after, 215 KB, its two italic
  faces.
- **Earlier and steadier.** The frame's script runs 0.7 to 0.8 s after the
  click, against 1.5 to 2.9 s. The spread between runs falls from 2 s to
  under 1 s. Before, the slow runs waited 2.3 s between the frame being added
  and its script running.
- **Fewer bytes.** The app downloads 98 KB on the click instead of 345 KB,
  with no note or quiz editors.
- **One loader.** "Loading preview" stays in one place from the click until
  the slide (`uat/click-lecture-after.jpg`).

What the click path still waits for:

1. **The file's row and link** (`/api/files/<id>/open`): 0.35 s.
2. **The file's bytes:** 313 KB from the environment's R2 bucket, which is in
   the EU (`….eu.r2.cloudflarestorage.com`). It takes 0.85 to 1.0 s, and it
   is now the longest step.
3. **For `lecture.pptx` only, its italic faces:** 0.2 to 0.3 s. The viewer
   asks for them once it has read the deck.

The slide paints about 50 ms after the bytes for `lesson.pptx` and about
300 ms after for `lecture.pptx`.

### The deep link doesn't move

The first 2 to 3 s are the app's cold start: a white page, the boot loader,
then "Loading workspace" (`uat/deep-lecture-after.jpg`). When the file's
link comes back, at about 3.1 s, the link has to carry all of this at once
for the next 2 s:

- the deck's files, which the prefetch starts as the route learns the file
  is a deck;
- the file's 313 KB;
- the drawing board's 617 KB, from the shell's idle canvas prefetch
  (`prefetchCanvas`, which happens to fire then);
- the XLSX editor's 1.8 MB engine, through a defect in change 3.

The frame asks for its files while those fetches are still running. Chrome
answers it from the cache only once each fetch finishes. In the second
`lecture.pptx` run, the frame's script waited until 5.0 s, when the XLSX
engine and a face finished together.

**The defect.** The list took every WASM file the deck viewer imports
statically. `prewarm.ts`, which the viewer imports, names the XLSX editor's
engine (`?url`), so the list carried 1.8 MB that no deck fetches. A
workspace holding a deck cost about 3 MB per deploy per device on UAT, not
1.2 MB. Fixed in `6ebb19282`: the list names the deck's engine
(`pptx_view_wasm_bg`), as it names the faces. The test now puts the XLSX
engine in the viewer's imports. The next section measures it on UAT.

### After the fix (`6ebb19282`, 2026-12-08)

UAT's deck list has 16 files, with no XLSX engine (it had 17).

**A straight rerun can't be compared.** The same five rounds came out slower
everywhere, the click and the cold start included. The connection was slower
than the day before:

- `main.js` (165 KB): 0.59 → 1.0 s;
- Clerk's script: 1.2 → 2.0 s;
- the drawing board (617 KB): 0.66 → 2.1 s.

Each run made the same requests (387 and 388 a run). Those runs are in
`uat/fix-*.json`.

**So the fix was measured against the old list on the same connection.**
Five interleaved pairs of deep links per deck, alternating which went first:

- "old" adds the XLSX engine to the prefetch (`pptx-open.cjs --extra-fetch`).
  The page fetches it as the prefetch does (credentialed, no-cors), the
  moment the prefetch asks for the viewer's engine.
- "new" is UAT as deployed.

The cold start before the open varied from 2.3 to 9.3 s between runs, and
the fix doesn't touch it. The table counts from the start of the file's open
(the app's `open` mark) to the slide (`ready`). The runs are in
`uat/ab-*.json`.

| Open to slide, ms | Old list | New list |
| --- | --- | --- |
| Deep link, lecture | 5947 (4685–10844) | 4347 (3157–7304) |
| Deep link, lesson | 4602 (4130–7052) | 3243 (2957–6110) |

- **1.4 to 1.6 s sooner** at the median. Paired run by run, the new list was
  ahead in 8 of the 10 pairs, by a median of 0.9 s for `lecture.pptx` and
  1.4 s for `lesson.pptx`.
- **The viewer's engine arrives sooner.** From the open to the end of the
  viewer's engine: 4.2 → 2.7 s for `lecture.pptx`, 4.0 → 3.1 s for
  `lesson.pptx`. With 1.8 MB less on the link, its 861 KB finishes earlier.

**What the deep link still waits for.** The frame's script now runs as the
deck's prefetch finishes. In 15 of the 20 runs after the fix, it ran within
0.3 s of the viewer's engine (861 KB) finishing, before or after. That
prefetch shares the link with:

- the file's 313 KB, from the R2 bucket in the EU;
- the drawing board's 617 KB and the workspace page's 94 KB, from the idle
  canvas prefetch. It started within 0.25 s of the deck's prefetch in 17 of
  the 20 runs.

The board and the engine each took a median of about 1.9 s on this link.
