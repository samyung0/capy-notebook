# Question canvas pictures drawn in Rust (plan, 2026-12-10)

**Status: building (Epo, 2026-12-10, "sure").** Scope settled by Epo on 2026-12-10
(server only, a one-to-one port), and every pick and question answered the
same day (§11). The whole plan lands together, board-render's removal
included. Pictures:
https://claude.ai/artifact/Soo1Shicghd7kjQPTZeasC

Asked by Epo through the coordinator "Canvas geometry: angles, arcs and 3D
solids" after he rejected the board-render service (headless Chromium on the
app host) that `save_questions`' `draw` uses today
(todo-canvas-question-mcp.md). The findings and the formula trial behind this
plan are in the coordinator's notes
(`side-session-notes/local_e47ebfae-…/canvas-picture-renderer/README.md`).
Facts below were checked against the code on `claude/epic-robinson-d80644`
(4ff1caea4); estimates are marked as such.

## Decided (Epo, 2026-12-09/10)

- No board-render service and no headless Chromium on any server
  ("we have been avoiding headless chromium on the servers at all cost").
  It is removed from this branch (§8).
- A Rust renderer draws the picture only for canvases an agent wrote. A
  person's edits keep the picture the browser draws at Done, as BetterOffice's
  thumbnails are drawn live. Every agent write redraws on the server, since
  the grader reads the picture.
- Previews show the stored WebP instead of drawing live ("no live drawing for
  thumbnails, much lighter").
- Formulas are drawn as math, never raw LaTeX.
- Formula engine: katex-rs 0.4.0 plus a walker we write in Rust. The app's
  `katex` version is coupled to the version katex-rs tracks, so neither is
  upgraded alone.
- Two renderers (BlockSuite live, Rust for agent pictures) are fine if the
  gap is small. The vendored BlockSuite may be changed freely.
- **Server only** (2026-12-10): the browser keeps drawing Done's picture with
  BlockSuite and html2canvas as today ("loading a wasm just for capturing
  makes no sense"); no WebAssembly build.
- **A one-to-one port of the editor's drawing** (2026-12-10), no cheaper
  variants: the connector router, the seeded hand-drawn outlines and laid-out
  notes are requirements.
- **Every canvas thumbnail is a stored picture** (2026-12-10, "dont load the
  whole canvas board code just for a thumbnail"): §6.
- **Server fonts live on the server**: the Noto faces and colour emoji are in
  the collab image only; browsers get nothing new (§4).
- **No "picture pending" state**: every agent write redraws, and publishing
  an assignment draws any canvas still missing its picture, holding the
  request until done or timed out (§7).
- **Every canvas takes pictures under one rule** (P8, 2026-12-10): question
  canvases accept pictures as answer boards do, so the only differences
  between canvases stay their sizes ("in case i want to allow something like
  select existing canvas for this question"). Go sends a board's pictures with
  the draw, through a disk cache of about 15–20 GB, and the same path will
  carry GIFs and other embeds later (§2).
- **The publish wait** is set from the measured draw time; Epo expects under
  10 s with pictures (§7).
- **No fallbacks** (2026-12-10): whatever the renderer could not draw is
  refused when it is written, by the same rule in the browser and in collab
  (§5a): the app's KaTeX gets katex-rs's 32-level guard, right-to-left and
  Indic scripts are refused, and the browser says so in a toast.
- **Everything lands together** (2026-12-10): board-render goes in the same
  landing as the renderer, so `draw` is never paused. This branch's other work
  (the bank canvases, the MCP `draw`) lands with it.

## 1. What is there today

**Done's picture** (`DrawingBoardScreen.tsx:404` → `toImage`,
`drawingBoard.ts:1477`): the light palette (`lightImage`), the frame exactly
the answer area (`prop:area`, 1920 × 1200 at (0, 0) when none is stored),
scale `min(2, 1568 / longest side)` so 1568 × 980 on white, every layer in z
order that touches the frame. Canvas elements go through BlockSuite's canvas
renderer; notes through html2canvas; formula cards wait for KaTeX laid out in
the DOM; locked items are drawn together as one sheet at 0.25 alpha under all
the board's other work (`drawingBoard.ts:1255-1265`; on a teacher's question
board nothing is locked unless an agent op sets `locked`). Pictures are
drawn from their blobs. The PNG is encoded as WebP at quality 0.75 (JPEG
where the browser has no WebP encoder), stepping down to 0.4 to fit 300 KiB;
past that it fails rather than shrink (`fitImage.ts:300-311`).

**An agent's drawing** (`server/internal/mcpserver/drawn.go`):
`save_questions` takes `draw` (edit_canvas's ops) on a canvas block. Go asks
collab to apply the ops under the question board's rules
(`EditQuestionBoard` → `POST /internal/boards/question`), then asks
board-render for the picture (`boardrender.Client`, Chromium running the
app's `mountDrawingBoard(...).toImage()`), then stores both as the quiz's or
bank question's assets. A refused op or a failed picture saves nothing. At
most 6 drawn canvases a call, 60 s budget.

**Previews drawn live** with `drawBoardPreview` (`boardPreview.ts`), a
deliberate sketch: connectors centre to centre, notes as plain lines,
formulas as LaTeX text, one stroke width (pictures: page §11).

| Where | Today |
|---|---|
| Question canvas while taking, reviewing, in results, shared quizzes, the quiz editor's open card (`CanvasFrame.tsx:89`) | Live, though the question's `image` is stored |
| A student's answer drawing in the same places | Live |
| Drawn sample answers (`DrawnSample.tsx:138`, `:180`) | Live, though the sample's `image` is stored |
| Files › Canvas, marked answer drawings (`CanvasTab.tsx:406`, `:447`) | Live |
| Static question views, the closed editor card, the board's pinned card (`QuestionView.tsx` `CanvasPicture`) | Stored `image` |
| Files › Canvas, workspace canvases | Stored card (`useCanvasCardCapture`) |

**In collab already:** BetterOffice's `ooxml-text` (rustybuzz 0.20, skrifa
0.44: shaping and glyph outlines) through office-service. No tiny-skia,
image, PNG or WebP crate. The only V8 is the Markdown import
(`crates/notes/src/markdown.rs`); this plan adds nothing to it.

## 2. Where the renderer lives and its shape

A crate of its own in collab's workspace, `crates/picture`, with one entry
point, called by the server crate:

```rust
pub fn draw(board: &yrs::Doc, images: &dyn ImageSource, fonts: &Fonts) -> Result<Picture, Refusal>
// Picture { webp: Vec<u8>, width: u32, height: u32 }
```

It reads the board's Yjs document directly, as the editor does, so it needs
nothing from the server crate, and its tests build without the server's
dependencies (V8 among them).

It runs in four steps, as BetterOffice's raster crates do:

1. **Read** the board's stored props from its Yjs document, as BlockSuite
   does (the surface block's elements and the note blocks), with the same
   defaults the board catalog gives; the agent-facing records of
   `board_agent` are not used, as they drop seeds and stroke points.
2. **Lay out** what the editor computes and never saves (§3): connector routes,
   stroke outlines, Scribbled outlines, text wraps, note blocks, formula boxes,
   plane grids and labels.
3. **Build a display list**, our own type for boards (BetterOffice keeps one per
   format; its drawing list, `vsdx-render`, is the closest model): `Path`
   (move/line/quad/cubic/close, fill, stroke width, dash, cap, join),
   `Glyphs` (face, size, colour, positioned glyph ids), `Image` (decoded
   pixels, rect, transform), `Clip`, and `Layer` (alpha, for the locked
   items' 0.25).
4. **Paint** it with tiny-skia at Done's scale and frame, then encode WebP.

It reuses, as path dependencies into `vendor/betteroffice`: `ooxml-text`'s
`FontStore`, `shape` and glyph outlines (already in collab's lock), and
`ooxml-raster`'s path builder, glyph fill and glyph cache (adds tiny-skia and
png). Not the format crates, and not `pptx-raster`, which pulls in resvg.

**The encoder** is the one new choice: BetterOffice encodes PNG only. Epo
decided it on 2026-12-11 ("no refuse when larger than 1MB, and if larger than
lets say 500kB or 400kB start compressing"): the pure-Rust `image-webp` writes
lossless WebP while the picture is at most 400 KiB; past that libwebp writes
it lossy at Done's quality 0.75 (`libwebp-sys`, which builds libwebp 1.6.0
from its own copy of the sources, statically, so the image needs no system
package); past 1 MiB (`DRAWN_PICTURE_MAX`, Go's `fieldlimits.DrawnPictureBytes`)
it is refused naming the size, with no further step. Done's own picture in the
browser keeps its 300 KiB rule.

- **State (2026-12-11)**: built (`crates/picture/src/encode.rs`). Measured
  sizes (lossless / lossy 0.75): the 17 fixtures are 5–133 KB lossless
  (`scribbled` the largest; lossy would be 5–35 KB), so every one is stored
  lossless; a board covered by a photograph (an aerial photo filling the
  1568 × 980 frame) is 2.2 MB lossless and 111 KB lossy, stored lossy; the same
  photo over a quarter of the frame beside lines is 589 KB / 38 KB, stored
  lossy. libwebp-sys built in collab's build stage (`rust:1.98-bookworm`,
  arm64) and the result ran in the runtime image with no WebP package.

**Where it is called:** inside collab's `POST /internal/boards/question`,
which answers the board and its picture together. Go keeps storing both and
loses the `Renderer` interface and the board-render client; one request
instead of two. A picture is estimated at well under 100 ms (resvg drew the
sample board's preview SVG in 55–65 ms on the Mac with fonts loaded once; to
measure). Fonts load once at start.

No WebAssembly build (decided): the browser's picture stays BlockSuite's.

**Pictures** (P8). Today a question canvas holds none (the board refuses a
paste, "A canvas can't hold pictures", `DrawingBoardScreen.tsx:181`,
`:279-283`; collab refuses image ops on question boards,
`board_agent/write.rs:440-444`), while a student's answer board holds up to
10 (each at most 1 MiB after the browser fits it, checked in Go,
`drawings.go` `checkedPictures`). Epo wants one rule on every canvas, with
only sizes differing:

- **Question canvases accept pictures** under the answer board's rule: PNG,
  JPEG, GIF (animated ones too) or WebP, at most 10, each at most 1 MiB
  (`BOARD_IMAGES_MAX`, `BOARD_IMAGE_MAX`; the paste fits larger ones down,
  `fitImage.ts`), so at most 10 MiB a board. They are kept with the question
  as its board is (editor assets the quiz or bank question owns, adopted,
  copied and charged with it; an object is never overwritten and a copy shares
  its source's path). Agent writes follow the workspace canvas's rule for
  pictures. The workspace canvas keeps its own sizes (2 MiB a picture, the
  plan cap).
- **Go sends a board's pictures with the draw**, as collab has no bucket
  client: it reads each picture's size from its row and refuses a board past
  the limits, naming the picture, before reading any.
- **A disk cache in Go** (the API container) keyed by object path, dropping
  the least recently used past a byte cap: a volume and a required
  `BOARD_ASSET_CACHE_BYTES` with no default (Epo: about 15–20 GB), set like
  collab's source store. Disk to check before it is set: the prod host had
  31 GB free on 2026-11-01 (and 21 GB of Docker build cache that can go);
  UAT's disk is not checked yet.
- **Later embeds** take the same path when question canvases get them: the
  animated emoji (our own files). Not KLIPY's GIFs and stickers: KLIPY's
  integration rules (docs.klipy.com/integration-requirements, read
  2026-12-10) forbid storing, caching or proxying its media and require media
  to load from the user's device ("API requests and media loads must originate
  from the user's mobile app, desktop app, or web browser") unless KLIPY
  approves otherwise in writing, and they say nothing about a frame kept in a
  stored picture or sent to the grader. KLIPY cards stay on workspace canvases
  only (board catalog), where neither the list card (their row's `card` is
  `nothing`) nor the MCP viewer draws them (Epo 2026-12-10).

## 3. Element kinds and how close each gets to Done

The question board holds these kinds (`board-catalog`): canvas elements
`brush`, `highlighter`, `shape` (General or Scribbled; rect, ellipse,
diamond, triangle, right triangle, parallelogram, trapezium, pentagon,
hexagon, polygon of 3–12 corners; marks), `connector`, `text`, `group`, and
the cards `plane`, `chart` (bar, pie), `formula` and `solid`; blocks
`affine:note` with `affine:paragraph` (text, quote, h1–h6) and `affine:list`
(bulleted, numbered, todo, toggle), and `affine:image` (on the board and in
notes, once question canvases accept pictures, §2). An agent may change a
board a person drew, so the renderer draws everything on it, not only what the
agent wrote. Hidden elements and notes in
`displayMode: 'doc'` are skipped, as the browser skips them.

Lines are TypeScript today; Rust sizes are estimates.

| Kind | Saved in the board | Computed by the editor, not saved | Port | Match with Done |
|---|---|---|---|---|
| Colours | any string, `{light, dark}` | the light palette (`getColorValue`) | palette table (~270 TS lines) | exact |
| Locked items | `lockedBySelf`, groups | drawn together as one sheet at 0.25 alpha under the rest | small | exact |
| Brush, highlighter | points (Float32 relative to `xywh`), colour, width | the outline (perfect-freehand, ~820 lines) | ~500 Rust | same outline |
| Shape, General | type, `xywh`, rotate, fill, stroke, dash, text runs | geometry (~740), renderers (~900) | ~900 Rust | exact |
| Shape, Scribbled | the same plus `seed`, `roughness` | the hand-drawn outline (seeded rough, ~2,150 lines; seed 0 falls back to `Math.random`) | ~1,200 Rust | stroke for stroke, given a seed |
| Shape marks | `marks`, `marksFrame` | ticks, arcs, labels (`shapeMarks.ts` 503, part of `graph/marks.ts`) | ~600 Rust | exact |
| Connector | ends, mode, endpoint styles, stroke, label, `rough`, `roughness`, `seed` | **the route** (`path` is `@local`): straight, curve, orthogonal through A* (~1,250 + 299 lines, geometry ~1,500); hand-drawn when `rough` is set | ~1,800 Rust | the same route, given the same end shapes |
| Text, text in shapes and connectors | runs, font, size, `hasMaxWidth` | **wraps** (canvas `measureText`, line height measured in the DOM, ~650 lines) | ~600 Rust | same breaks with the same font files (line height is a constant to read off the app) |
| Group | children, title | nothing drawn | none | exact |
| Picture | the asset | decode (PNG, JPEG, GIF's first frame, WebP) | `image` decoders | exact |
| Note | xywh, background, style, paragraph and list children | **the whole layout** (Lit blocks in the DOM, html2canvas), and so its height | headings, quotes, bullets, numbers, checkboxes, toggles, inline bold, italic, underline, strike, code and colour, footnotes and inline formulas (§5's walker in the node's line), with the same fonts and spacing (~1,000 Rust) | close; line breaks may differ slightly |
| Formula card | `latex` | **KaTeX layout** in the DOM | katex-rs + walker, §5 | 45/49/52 of 58 trial formulas within 0.2/0.5/1 px; everyday 17/17 within 0.2 px |
| Plane card | elements, `ppu`, origin, fit, polar | grid, ticks, axis labels, curves (`graph/draw.ts` 893 + fit/view/model ~700); formulas in it need §5 | ~1,600 Rust | exact geometry; labels in Liberation Sans for Arial |
| Chart card | kind, bars, spokes, labels, axis max and step | axes, labels (`boardChart.ts` 491, `boardData.ts` 175) | ~500 Rust | exact; labels in Liberation Sans |
| Solid card | form, marks, yaw, pitch, hidden edges | the projected figure (`solid/` ~1,650 lines); collab already checks the form (`board_agent/solid.rs`) | ~1,200 Rust | exact |

The ones the editor computes and never saves are the work: connector routes,
note layout, stroke outlines, Scribbled outlines, text wraps, plane grids and
formula layout. Everything else is geometry that is saved and matches by
construction.

- **State (2026-12-12), a plane's formula rows**: drawn as the browser draws
  them (Epo 2026-12-12): `graphSyntax.ts`'s `readExpression` (tokens, parser,
  `CALLS`, restrictions, its refusals by message key) and `curves.ts`'s
  sampling are ported one to one (`kinds/plane/expression.rs`, `curves.rs`,
  ~1,630 Rust lines and ~210 of tests), numbers as JavaScript's (f64, `**`,
  `Math.max`/`min`, `toPrecision`). A row the browser can't read draws
  nothing, as in the browser and as the agent guides say; no new refusal or
  text. The parity corpus (`fixtures/rows/results.jsonl`, 379 rows,
  `gen:row-parity`) agrees on every refusal and on every point within
  8.5e-13 px; `expressions.json` is within its budget against Done (954
  pixels: label glyphs and the polar grid's vertical spoke on a pixel
  boundary, none on a curve). Cost (release, the Mac): 4–40 µs a function row
  and 0.1–0.9 ms an implicit curve at the fixture's 640 × 480 (3.3 ms for its
  18 rows); at the caps, a 1,000-character function at 4,000 samples about
  19 ms, and a 1,000-character implicit curve on the 600 × 600 grid (a plane
  4,800 units each way) 0.6 s smooth to 8.2 s noisy (most coarse cells split,
  490,000 points), so 100 such rows take minutes: the bounds and the draw's
  time limit decide. The reader nests per bracket (at most 2,000 deep) on
  the caller's stack: the deepest row within 1,000 characters reads in
  1.2 MiB of a release build's stack and the depth limit in 2.4 MiB, so the
  child reads rows on its main thread (2026-12-12).

Two things that look like vendored BlockSuite changes are not needed:

- **Note height.** The editor already writes a note's measured height back
  (local change 75, `note-size.ts`). But no browser measures an agent's note
  before the server draws it (the guide tells agents "Capy does not measure
  the words"), so the height comes from the renderer's own layout, and
  connector ends follow it.
- **Connector routes are not saved, and need not be.** With the router ported,
  Rust routes from the same inputs.

## 3a. Where one-to-one cannot be exact

Most of the port matches Done by construction: the same saved geometry, the
same algorithms, the same font files. Four places cannot, and the plan says
what it does about each.

- **Faces the viewer's computer supplies.** Done's picture itself differs from
  one person's computer to the next here, so there is no single picture to
  match and the server has to pick a face: Chinese, Japanese and Korean
  (Noto Sans TC first), emoji (Noto Color Emoji), inline code in notes (Liberation Mono, which
  is in the browser's own list) and plane, chart and solid labels (Liberation
  Sans and Serif: Arial's and Times's widths, so every label sits in the same
  place; the letters differ slightly). The page shows each.
- **Line breaks in notes.** Chrome breaks lines by ICU's rules; BetterOffice's
  text crate uses `unicode-linebreak` (Unicode's default rules). They agree on
  Latin text and can differ around Chinese and Japanese punctuation and some
  symbols. The port closes this by breaking note and text lines with ICU4X's
  `icu_segmenter` (pure Rust, the rules Chrome uses; a small dependency, no
  dictionaries needed for these scripts). No pick.
- **Text widths.** Chrome shapes with HarfBuzz; the port uses its Rust port,
  rustybuzz, on the same files, so widths agree to a fraction of a pixel. A
  wrap can still land differently when a word ends within that fraction of
  the box edge. Nothing closes this short of a browser; the compare test (§9)
  shows how often it happens.
- **Notes in Done go through html2canvas**, which copies the page's layout
  into the picture but draws some things its own way. The port matches Done's
  picture, which is what the grader reads. Where the compare test finds
  html2canvas drawing something differently from the editor, that case comes
  to Epo with a picture rather than being copied or fixed silently.

## 4. Fonts

The server needs TrueType or OpenType files; the app loads woff2 (Fontsource
packages). Each face is converted from the exact woff2 the browser loads
(fontTools, a checked-in script) so both draw the same glyphs, Latin subset
included, and the Rust font crate embeds them (`include_bytes!`).

| Board font (catalog name) | Browser face | Server face |
|---|---|---|
| Inter, Poppins, Satoshi, BebasNeue, OrelegaOne | Fustat variable, declared at 300, 400 and 600, normal only (`drawingBoard.css:1-7`): 500 and 700 fall to 400 and 600, italic is a synthetic slant | the same faces at those three weights, the same CSS matching, the same slant |
| Kalam, ComicNeue | Comic Neue 300/400/700, normal and italic | the same 6 faces |
| Lora | Lora variable, normal and italic | the same |
| JetBrainsMono | JetBrains Mono variable, normal and italic | the same |
| Note text | the picture's light mode drops the note font mapping (`chrome.css:7`, `drawingBoard.ts:1275`), leaving AFFiNE's stack, whose first family, Inter, the board maps to Fustat; in the editor the notion style uses the system stack | Fustat (to confirm against the references, §9) |
| Inline code in notes | the stack `"SFMono-Regular", Menlo, Consolas, "PT Mono", "Liberation Mono", …` (`attribute-renderer.ts:21`): the viewer's system monospace | Liberation Mono, the open face in that same stack (§3a) |
| Plane, chart and solid labels | the viewer's system Arial and Times New Roman | Liberation Sans and Serif, which share their metrics (§3a) |
| KaTeX | `katex/dist/fonts`, 20 faces (TTF ships with the package) | the same TTFs, each registered with explicit family, weight and style (their files all say regular/upright, which drew "sin" in italic in the trial) |
| CJK | system fonts (only Latin subsets are declared) | Noto Sans TC, then SC, JP, KR, loaded on first use |
| Emoji | the viewer's colour emoji (Apple Color Emoji, Segoe UI Emoji) | Noto Color Emoji (COLRv1) |

Latin faces come to about 4 MB (estimate). `ooxml-text`'s `FontStore` picks
the face for each character by cmap coverage but always uses a variable font's default instance
(`font_store.rs:866`), so it needs an extension to pass the weight to rustybuzz
and skrifa. Every server face lives in the collab image only; browsers load
nothing new. Painting COLRv1 colour glyphs is about 500 lines (skrifa reads
them; tiny-skia has linear and radial gradients but no sweep gradient, which
needs a small fill of its own). The Liberation faces are copied in as plain TTF files rather than
through BetterOffice's font packs, whose files are zstd-compressed and bring
in a C library.

## 5. Formulas

katex-rs 0.4.0 parses and builds KaTeX's box tree (heights, depths, margins,
vlists, font classes); our walker turns it into positioned glyph runs, rules
and stretched-sign paths (the Rust form of `formula.ts`'s `Drawn`/`Step`,
~500–700 lines; the JS prototype `walker.cjs` is 226). Trial on the ingest
host (2026-12-10): 58 formulas gave HTML identical to JS KaTeX 0.19.0 (35
byte for byte, 23 attribute order only), the same 4 refused, 0 panics on
3,011 hostile inputs, 39 µs a formula, +2.0 MB, 26 crates, clean build 14.6 s.

- **No fallback**: a formula the renderer cannot draw never reaches a board
  (§5a).
- **Known misses** to finish in the walker (drawing, not refusals): array `|`
  separators, top-level `\\`, CJK in `\text` (the CJK face), `\char` outside
  the KaTeX fonts (drawn from the board's faces, under §5a's character rule).
- **Today's browser path** draws no `\boxed` sides, array verticals,
  `\colorbox` fills or `\cancel` strokes (`formula.ts:129-148`, `:172`): a
  separate fix in TypeScript, so both renderers draw them.
- **Version coupling**: katex-rs 0.4.0 tracks KaTeX 0.19.1; the repo has
  KaTeX 0.19.0 in four places: the app (`^0.19.0`), the pnpm override
  `katex@<0.18.2: 0.19.0` (`pnpm-workspace.yaml:106`), exact pins in the
  vendored BlockSuite's latex blocks and inlines, and collab's Markdown bundle
  (`crates/notes/markdown`). The formula change moves all four to 0.19.1, and a
  test that reads `pnpm-lock.yaml` and `collaboration-rs/Cargo.lock` fails
  unless every KaTeX entry is the version a checked-in table pairs with the
  katex-rs in the lock (`katex-rs 0.4.x ↔ katex 0.19.1`). Upgrading either
  alone then fails CI until the table and the other side move with it.
- **katex-rs is vendored** (`collaboration-rs/vendor/katex-rs`): its package has
  no licence file (metadata says MIT) and no repository link, and the parity
  fixes of §5a go into it.

## 5a. What a board may hold: one rule on both sides (no fallbacks)

Epo, 2026-12-10: no fallbacks. Anything the renderer could not draw is refused
when it is written: in the browser when a person saves (Done, the formula
card, the plane editor), in collab when an agent writes. Both sides apply the
same rule, so a board that was saved can always be drawn, and an agent's later
edit of a person's board never meets something it cannot draw.

| What | The rule | Browser | Collab (agent writes) |
|---|---|---|---|
| LaTeX (formula cards, plane rows and labels) | at most 2,000 characters; KaTeX parses it with the board's options (`KATEX_OPTIONS`); groups nest at most 32 deep, counted as katex-rs counts them | the formula card already refuses a parse error and the length (`boardFormula.ts:262-275`); plane rows and labels draw a parse error in red today (`formula.ts:92`) and refuse it instead; the 32-level guard is added to the app's KaTeX (below) | parse with katex-rs at write; today only the length is checked (`upTo:LATEX_MAX`) |
| Characters | only characters a server face covers, from a coverage table generated from the font files as `board.generated.ts` is | Done and the editors refuse, naming the character | the op is refused, naming it |
| Pictures | PNG, JPEG, GIF or WebP, at most 10, each at most 1 MiB (§2); not checked against the renderer's decoders (Epo 2026-12-11, "oh just drop that check its fine"): one they cannot read draws the missing-picture box, as an unresolvable one does | as today: the upload's own checks | the same box |
| GIFs | the first frame is drawn | Done's `toImage` draws the first frame (vendored BlockSuite; the page may be showing a later one) | the first frame |
| The finished picture | Done's at most 300 KiB; the server's at most 1 MiB (Epo 2026-12-11) | Done fails past quality 0.4, as today | lossless up to 400 KiB, lossy 0.75 past it (§2), refused past 1 MiB, naming the size; the one refusal that cannot be checked ahead, as the encoders differ |
| Element kinds, counts, sizes, geometry | the shared board catalog, unchanged | as today | as today |

- **State (2026-12-11)**: the upload decode check is gone (collab's
  `/internal/pictures/check`, Go's `CheckBoardPicture` and its call at an
  editor asset's complete). In the renderer a file the decoders can't read is
  a picture with no file: the picture (`kinds/image.rs`) and a note's picture
  (`kinds/note/layout.rs`, each decoded once) draw the box, and
  `Refusal::Image` is gone; tested in `compare.rs`
  (`an_unreadable_picture_draws_as_a_missing_one`) and through collab's route
  (`a_kept_question_board_is_drawn_with_its_pictures`).

**The 32-level guard** (Epo: yes, in all of the app's KaTeX). katex-rs refuses a formula whose groups nest past 32
(`MAX_GROUP_DEPTH` in its `nesting.rs`: one level for each `parse_expression`
and each function's argument parse, so brace groups, `\left…\right` and
environment bodies, sub- and superscripts, `\frac` and `\sqrt` arguments, and
stacked accents count). JS KaTeX has no such limit and draws most of those.
katex-rs is a function-for-function port of KaTeX's parser, so the same guard
added to the app's KaTeX as a pnpm patch on the same functions refuses exactly
the same formulas. The patch applies to all KaTeX in the app (notes, chat),
where it only touches formulas nested past 32 levels.

**Parity.** In the trial's 3,011 hostile inputs the two refused the same ones
except the 32-level guard (95 inputs) and nine garbage inputs: seven katex-rs
draws and KaTeX refuses (such as `\expandafter\Braket`, `a \char\\+c`), one
the reverse (a malformed `\rule`), one drawn differently. These are fixed in
the vendored katex-rs. A CI test runs the corpus through both (KaTeX in Node,
patched, against a checked-in result file; katex-rs in a Rust test) and fails
on any difference in what is refused; new cases join the corpus.

**Characters.** The board's own faces cover Latin only (Fustat's Latin subset
is the one declared), so Greek letters such as α and θ are drawn today in
whatever face the viewer's computer has. The plan declares Noto Sans's Greek,
Cyrillic and symbol subsets as board faces in the browser too (small woff2
files fetched only when a board uses those characters), so both draw them in
the same face. Chinese, Japanese and Korean and emoji stay server faces
(Epo, P5). Scripts that need right-to-left or complex line layout (Arabic,
Hebrew, the Indic scripts, Thai) are refused on both sides until the layout
handles them (Epo, 2026-12-10).

**Where the browser checks.** Once, over the whole board, when it is saved
(Done), in our board code around BlockSuite, so typing, paste, duplicate,
undo and anything else that put the text there are covered without a check
of their own; the formula card and the plane editor check their own field at
their Save, as the formula card does today. A refusal is a toast with the
character, "Capy can't draw ء on a canvas yet" (Epo's wording), and the board
stays open.

## 6. Every canvas thumbnail shows a stored picture

Epo picked P1 b: wherever a canvas thumbnail is shown, it is a stored picture,
never the board drawn live.

| Where | Picture to show | Cost |
|---|---|---|
| Question canvas in `CanvasFrame` (taking, review, results, shared quizzes, editor's open card) | the question's stored `image` | none; drops a board fetch |
| Drawn sample answers (`DrawnSample`) | the sample's stored `image` | none |
| A student's answer drawing (`CanvasAnswer`, results, Approve, the report) | the picture made at their Done: in the tab before it uploads, then the stored marking image | the marking image fades the question's items to 0.25, so the thumbnail does too |
| Files › Canvas, marked drawings (`CanvasTab`) | the stored marking image | assignments keep it already (Epo 2026-12-02, charged to no one); a practice check now keeps it for good instead of only while it waits on marking, charged to the person attempting as their practice drawing is (`drawings_storage_after`), reversing "no picture of a drawing is shown" (Epo 2026-11-06) |

`DrawingPreview.tsx` then goes, and with it the board fetch and Yjs decode
behind each thumbnail. `drawBoardPreview` (the light sketch, not BlockSuite)
stays where workspace canvas cards are captured (`useCanvasCardCapture`), on
the dev page, in the mocks, and in the MCP viewer: the viewer has no stored
picture to show, since `view_canvas` returns only the board, the viewer may
load nothing from R2, and a workspace canvas's card is drawn only by a person
editing it, so after an agent's edit it is missing or out of date. Giving the
viewer a picture waits for Rust-drawn workspace cards (later). The question
and sample switches cost nothing; the answer and practice ones change what is
kept (docs and the storage tests with them).

## 7. Pictures always exist: `draw` until the renderer lands, and publishing

There is no "picture pending" state (Epo, P7): every agent write draws its
picture in the same request, as a person's Done does.

**Publishing an assignment** also draws any canvas still missing its picture
(Epo 2026-12-10). Assignments are published in more than one place:
`freezeAssignment` (publish and republish, which the MCP's
`set_assignment_state` reaches too) and every graded quiz made published at
creation (`makeGradedQuizTx` → `publishAssignmentTx`: quiz create, generate,
extraction, bank to graded quiz, copy to graded quiz, and the MCP's
`save_assignment`, which makes it published unless `draft` is set). One Go
helper runs before each of them, outside the transaction, and redraws each
canvas part whose picture is missing inside the request (Epo 2026-12-12,
§13.6, which replaced the background draw, its wait and its "still drawing"
refusals): its board read from Postgres and the picture's upload are each
tried once within 5 s, the draws beside them under collab's limits, and a
picture it cannot draw again fails the publish (`canvas_picture_failed`).
Every save path already requires a canvas's
board and picture together (`questions.go:669-685`, the live quiz room, and
copies), so "missing" means the picture's file is gone from the bucket, which
nothing checks today; the helper checks that the file is there.

**Drawn sample answers too** (Epo 2026-12-11, "i think redraw the sample
answer as well, its important"). A canvas part's drawn sample answer is
`answer.sample: {board, image}` on the part, both the quiz's or bank
question's editor assets. Its board is the part's canvas copied with every
element and block locked (`questionCopy`, the question's parts) and the
teacher's answer over it, so the renderer's own locked sheet draws the parts
at `QUESTION_FADE` under the answer, as Done draws it: no new route or
parameter, publishing asks the question route to draw it (`picture: true`) as
it does a canvas, sending the pictures of the canvas the part answers in.

- **State (2026-12-11)**: built. `questions.DrawnBoards` lists a question's
  drawn canvases, then its drawn sample answers with their answer canvas's
  pictures; `boardpictures.DrawMissing` draws both in the same wait and
  failure (`CanvasPictureError` names "question N's drawn sample answer").
  Every read of a stored canvas or sample picture takes 1 MiB
  (`fieldlimits.DrawnPictureBytes`): the grader's `sampleImage` (300 KiB
  before) and the pipeline's `sampleImage` / paper `sample` caps
  (`DRAWN_PICTURE_MAX` in base64), and `fetch`'s picture of a question board
  (20 MiB before). A drawn sample answer's board is not checked against §5a in
  the browser (Done checks canvases only), so a sample holding what the
  renderer refuses fails the publish once its picture file is gone.

**Until the renderer lands** nothing changes for `draw`: board-render is
removed in the same landing as the renderer (Epo, 2026-12-10), so `draw` is
never paused and needs no interim MCP texts. The MCP texts change only where
the renderer changes what `draw` does (pictures on question canvases, the
refusals of §5a), told to Epo before they change.

## 8. Removing board-render

From this branch, in the landing that brings the renderer (§10 step 7):

- `board-render/` (Dockerfile, `server.mjs`), `board-render.html`,
  `src/boardRender/main.ts`, its input in `vite.config.ts`.
- `server/internal/boardrender/` (client and test); in `mcpserver`:
  `config.go`, `server.go`, `tools.go` (the `render` field), `drawn.go` (the
  `Renderer` interface and its call), `drawn_test.go`, `mcpserver_test.go`
  (`BOARD_RENDER_URL`); `server/cmd/api/main.go`.
- `deploy/docker-compose.yml` (local profile `board-render`),
  `deploy/docker-compose.prod.yml` (service and network), `deploy/.env.example`,
  `.dockerignore`, `.gitignore`.
- `.github/workflows/deploy-environment.yml` and `audit.yml` (the image),
  `scripts/deploy/app-host-deploy.sh`, `test_app_host_deploy.py`,
  `test_app_host_release.py`, `pipeline/tests/test_prod_compose.py`.
- Docs: `openwiki/mcp.md` (Question canvases), `openwiki/deployment-runbook.md`
  (Board render service, the first-rollout note), `openwiki/test-catalog.md`
  rows, `human/mcp.md` (a new entry for the rejection), and the status of
  `todo-canvas-question-mcp.md`.

Nothing of it has reached main or UAT, so no host needs cleaning.

## 9. Tests against the browser's picture

- **Reference pictures**: a corpus of question boards under
  `collaboration-rs/crates/server/fixtures/pictures/`, one or more per kind and
  style, the coordinator's sample board, a person-drawn board with an image,
  and the edge cases (rotated shapes, dashed strokes, every connector mode and
  endpoint, notes with every block kind). A Playwright script
  (local tooling and CI only, never a server) opens each in the app and saves
  Done's PNG beside it. They are regenerated by hand when the board's look
  changes on purpose.
- **Compare**: a Rust test draws each board and compares it with its reference,
  pixel by pixel after a 1 px tolerance for anti-aliasing, against a budget per
  kind (0 for geometry, small for text and formulas); a failure writes a diff
  image. This is the measure of "the gap is small".
- **State (2026-12-11)**: built (`crates/picture/fixtures/*.done.png` by `gen:picture-references`, device scale 2); all 17 fixtures within budget, `picture` at 0. A note's inline formulas draw on both sides (`note-latex`, 565 of a 600 budget: thin horizontal strokes of `=`, `−` and `±`, which CoreText draws darker; positions best at no shift): the board defines BlockSuite's latex node once it holds one (local change 95) and the renderer places it as the page's inline-block (`kinds/note/inline.rs`). Closed: images through Chrome's drawImage sampler (`bitmap.rs`: 16-step bilinear weights, floored, Skia's span chunks and edge rounding); notes drawn at 2× into their own copy and shrunk by the same sampler (html2canvas's copy); a dashed line or rect's sides each start their dashes (`dash.rs`, Skia's `cull_path`); shape text at the face's own line spacing in the browser (local change 94, the body's `line-height` had leaked into `measureTextInDOM`); text measured again once faces load (93); a `doc` note left out of Done. What is left is glyph rasterisation, Liberation for Arial and the notes' monospace, and the device's CJK and emoji faces (`scripts`).
- **Formulas**: the walker's positions against the 62-formula browser truth
  from the trial, within 0.5 px; the hostile corpus with no panic; and the
  parity test of §5a (the same formulas refused on both sides).
- **Coverage**: the generated character table matches the font files, and
  every character it admits draws a real glyph.
- **Budgets**: a picture under 1 MiB (lossless under 400 KiB) and under a
  time limit on the corpus;
  the katex version pair test (§5).

## 10. Order of work

Built in this order on this branch, and landed together (Epo, 2026-12-10):
board-render leaves in the same landing that brings the renderer.

1. **Thumbnails to stored pictures** (§6): questions and samples, then answers
   and practice drawings with what is kept. **Done** (3d4ff7ded); the
   `list_attempts` description still says a practice drawing has no picture
   (an MCP text, for Epo).
2. **The browser side of §5a**: the KaTeX nesting patch, plane rows and labels
   refusing parse errors, the character table with the Noto Sans board faces
   and the toast at Done, GIFs' first frame in `toImage`; the formula fixes:
   `\boxed`, array verticals, `\colorbox`, `\cancel`.
3. **Pictures on question canvases** (§2): the board takes a paste, collab's
   rules and Go's validators admit them, the assets are kept, copied and
   charged with the question (the upload's decode check was dropped,
   Epo 2026-12-11).
4. **The renderer's frame**: display list, tiny-skia painter, fonts (the woff2
   conversion script, Liberation, KaTeX faces, Noto, the `FontStore` weight
   extension), palette, locked sheet, WebP with the size refusal, General
   shapes, brush and highlighter, text and wraps, groups, pictures; the
   reference corpus and the compare test.
5. **The rest of the kinds**, one change each: shape marks, charts, solids,
   planes, connectors (the router), hand-drawn shapes and connectors, notes.
6. **Formulas**: the vendored katex-rs with its parity fixes, the walker,
   every KaTeX pin to 0.19.1, the version pair test and the parity test.
7. **Wire it up and remove board-render** (§8): `POST /internal/boards/question`
   answers the picture, Go sends the pictures through its disk cache and stores
   the result, the publish helper with its measured limit, the MCP texts that
   change (told to Epo first), docs, a check on UAT with real agent drawings.

Rough size (estimate): 9,000–11,000 lines of Rust with tests for steps 4–6,
most of it ports of code that exists in TypeScript.

## 11. Picks for Epo

All answered on 2026-12-10:

- **P1 b**: every canvas thumbnail is a stored picture (§6).
- **P2, P3, P4**: the one-to-one ports (router, hand-drawn outlines, note
  layout).
- **P5**: Noto Sans TC, then SC, JP and KR; Noto Color Emoji; all on the server
  only (§4).
- **P6**: no WebAssembly build.
- **P7**: no pending state; publishing draws missing pictures, waiting up to a
  limit measured from real draws, expected under 10 s (§7).
- **P8**: question canvases take pictures under the answer board's rule; Go
  sends them through a 15–20 GB disk cache (§2).
- **§5a**: the 32-level guard in all of the app's KaTeX; right-to-left and
  Indic scripts refused; the toast says "Capy can't draw ء on a canvas yet".
- **Order**: as §10, all landing together, board-render's removal included.

Pictures: https://claude.ai/artifact/Soo1Shicghd7kjQPTZeasC (private to the
account; sources and crops in `artifacts/2026-12-10-canvas-renderer-plan/` of
the epic-robinson worktree, not committed).

## 12. Canvas embed policy and films on question canvases (Epo, 2026-12-10)

**Update, 2026-12-13.** Epo superseded this section's planned question
film support and combined wording. Films remain live links in notes and
workspace canvases only. A drawn film can show a stored first frame without
WebGPU. Question and answer boards count pictures only. The picker now
lists omitted items before a teacher adds a copy. The original design follows.

Decided (human/question-bank.md, 2026-12-10): teachers may place ManimGX films
on question canvases (quiz and bank questions) and workspace canvases, never on
answer boards; a film counts as one of a board's 10 pictures; every stored
picture and thumbnail draws a film as its first frame; a film on a question
canvas is the question's own asset over the same stored file (kept, copied and
charged with the question); a KLIPY GIF draws nothing on any stored picture.

**One policy per kind, in the board catalog.** `boardcatalog.go` already says
which boards take each kind and is generated into TS and Rust. Each element and
block gains what today is scattered over the browser's capture, the list card
(`drawBoardPreview`), the renderer, collab's write rules and Go's save checks:

- `assets`: what it pulls in (none, a picture file, a film) and whether it
  counts toward the board's 10;
- `picture`: how Done's picture and the server draw it (itself, its stored first
  frame, nothing);
- `card`: how a workspace canvas's list card draws it (its sketch, its stored
  first frame, a titled card, nothing).

Each layer reads its row instead of a case of its own; a new embed is a row and
its drawing.

**Server-drawn boards: one rule set, one place per side** (Epo 2026-12-11,
human/question-bank.md). A board the server may draw is checked as such:
today a question's canvas and a drawn sample answer (both teachers'), never a
student's answer or a workspace canvas. What only such boards must hold (the
kinds they take, the character table, formulas KaTeX reads, the picture
count and sizes, later films) and every refusal and warning that says so live
in one module per side, read from the catalog rows above: the browser's Done,
formula and plane saves call one check, collab's agent writes call its twin,
and the messages sit together in `messages/en.json` and one Rust table. A
later "pick an existing canvas as the question's or the sample's canvas"
(Epo: "a check is needed to make sure that certain asset like
quiz/flashcards need to be removed ... with proper warning message that some
things are removed") runs the same check in a mode that removes what the
board may not hold and lists it in one warning. Built (2026-12-11): Done
checks a drawn sample as a question canvas (`DrawingBoardScreen` `sample`),
and the catalog rows and the module per side below.

**Films.**

- The film card (`affine:embed-capy-material`, kind `film`) joins question
  boards; quizzes and flashcards stay workspace-only. On a question board it
  names the question's own film asset, listed with the question's assets
  (`questions.AssetIDs`) so it is adopted, copied, charged and frozen with it.
- Its first frame is the film's stored card image (`thumbs/`, made today only
  when an editor opens the film, [thumbnails.md](openwiki/thumbnails.md)
  Viewer captures). Done and the server both draw that image, so they match.
  Placing a film on a board, where its player already runs, posts the card if
  the film has none. Still missing: the placeholder, and a warning to whatever
  added the film (an MCP edit's response, a toast at the teacher's Done).
- The workspace canvas's list card draws a film's first frame instead of its
  titled card.
- MCP: agents may place films on question canvases; the texts change, told to
  Epo first.
- **Needs a mock first:** where a teacher picks a film on a question canvas
  (Misc's "From the workspace" group shows only Film there) and which films a
  bank question, which has no workspace, can pick from.

**The rules module (built 2026-12-11).** Every board accepted or refused
before it still is, except where Epo decided otherwise (below).

- **Catalog rows** (`boardcatalog.go`, generated to `board.generated.ts` and
  `board-catalog`). Every element and block gains:
  - `assets {file, counts}`: `file` is `none`, `picture` (a file it names by
    `sourceId`), `film` (no row yet), `material` (a workspace quiz, set or
    film by id) or `outside` (an emoji of the app's, a KLIPY GIF, a link's
    page: never kept with the board); `counts` says it is one of a board's
    10 pictures and films. Today only `affine:image` counts.
  - `picture`: how Done and the renderer draw it: `itself`, `frame` (no row
    yet), `nothing` (a group, the page and surface), or `refused` (no board
    the server draws holds it, so the renderer refuses it).
  - `card`: how the workspace list card draws it: `sketch` (a note's
    paragraphs and lists too, drawn inside their note), `frame` (no row
    yet), `titled` (a material card), or `nothing` (a group, a mind map, the
    page and surface, a link card, a picture card; the MCP viewer still
    places link and picture cards).

  `TestRowsSayWhatTheyBringAndHowTheyDraw` holds the vocabularies, `counts`
  only on a picture or film, and `refused` exactly on the kinds the question
  board lacks.
- **Browser: `src/features/blocksuite/serverDrawn.ts`.** It holds every rule
  and reads the rows.
  - `isServerDrawn({canvas, sample})`; the screen passes it to the board
    (`serverDrawn`), which keeps it per editor (`markBoard`,
    `serverDrawnBoard`) for the formula card's and the plane's Save.
  - Characters: `drawable`, `refusedIn`, `refusedValue`.
  - `formulaRefusal(latex, {characters, read})`: past `LATEX_MAX` UTF-16
    units, a character (when asked), or what `read` refuses.
  - Pictures: `PICTURES_MAX`, `PICTURE_BYTES_MAX`, `PICTURE_KINDS`,
    `pictureAddRefusal(held, {canvas, sample})`, `picturesRefusal(count,
    {canvas, sample})` and `tooManyPictures(drawn)`; the board counts its
    picture blocks (`pictureCount()`).
  - `boardItems(own, blocks, formulas)`: a board's own items as Done checks
    them; `findings(items)`: an async generator of `{id, message}`, every
    character first, then every inline formula; `refusal(items)`: the first.
  - `cardOf(kind)`.

  Its messages stay `m.*` keys. Its callers: Done's paste, count and
  `refused()` (`DrawingBoardScreen`, `drawingBoard.ts`), the formula card's
  Save (`boardFormula.ts`), the plane's and a shape's marks' formula card
  (`GraphEditor.tsx` `FormulaCard`, through `PlaneEditing.drawn`), the
  question validator's canvas picture count (`validation.ts`) and the list
  card (`drawBoardPreview`, reading `card`). A source scan in
  `serverDrawn.test.ts` holds that no other file says these messages or reads
  the character table, that each caller imports the module, and the formula
  cards' flags.
- **Collab: one table, `crates/notes/src/server_drawn.rs`** (the lowest crate
  the question validators and the server share). `Refused::message` with
  `Kind`, `Character`, `Pictures` and `PictureBytes`, plus `pictures(count)`
  and `picture_bytes(id, bytes)`. Its callers:
  - `crates/server/src/board_agent/server_drawn.rs`, which re-exports it and
    adds what reads a board: `drawn(board)`, `characters(ops)` (the first op
    writing a character `picture::refused` names) and `counts(flavour)` from
    the rows. Through it: `write.rs` (`not_held`, the image count in
    `images_within`, `images`' kinds) and `mod.rs` (`question_images`).
  - The question validator (`questions::canvas_pictures`) and the live quiz
    room's drawn value (`items::quiz` `drawn_value`), which count the files
    a canvas names, as Go's save does.

  The renderer reads the `picture` row in its dispatch (`kinds::element` and
  `block`) and the catalog's `LATEX_MAX`. Its own refusals stay
  `picture::Refusal`'s; the route passes them on as `picture_refused`.
  `callers_say_them_through_the_table` holds that `write.rs` and `mod.rs`
  keep none of the table's words.
- **Go: `server/internal/boardcatalog/drawn.go`.** `PicturesMax`,
  `PictureBytesMax`, `PictureType` and every wording Go uses for them. Its
  callers: `questions.canvas`, `boardpictures.Files`,
  `store.checkCanvasPicturesTx` and `mcpserver.opPictures`.
  `TestCallersSayThemThroughDrawnGo` holds that none of the four keeps the
  words. A student's answer upload (`httpapi.checkedPictures`) is not a board
  the server draws and stays as it is.
- **Not server-drawn rules, left where they are** (review, 2026-12-11): the
  MCP ops' ownership refusals (`mcpserver/drawn.go`'s "not an image uploaded
  to this quiz", `bank.go`'s), which check who may use an asset, not what a
  drawn board holds; `MAX_QUESTION_BODY` (`board_agent/mod.rs`), the
  request's size bound; and the answer area (`area.rs`, `outside()`).
- **"Pick an existing canvas" later.** `findings` grows one pass before the
  characters: every item whose kind the question board lacks (a quiz or set
  card, a mind map, a link or picture card), from the catalog rows. Then
  picture blocks past the 10th in z-order, then films missing a first frame.
  A `removeRefused()` beside `refused()` on the board deletes every finding's
  item, and one toast lists them, with one new message (wording to Epo
  then). Collab needs nothing until agents can pick a canvas.
- **Epo's decisions on where the layers disagreed** (2026-12-11,
  human/question-bank.md):
  1. Formula characters are checked only on boards the server draws, as
     Done does: the formula card's and the plane's Save no longer check a
     student's answer board. It follows that a shape's marks' formula card
     on a workspace canvas, which checked every board before, no longer
     checks either.
  2. A formula's length counts UTF-16 units everywhere, as the renderer
     does: a formula card, a note's inline formula, a plane's formula card,
     the graph element checks (browser `graphLatex`, collab `questions.rs`
     `latex` and its merge caps, which `figure_map` reads, Go `questions`) and
     the browser's plane drawing (`graph/formula.ts`, already so). The
     shared fixture `graph-formula-latex-utf16-rejected.json` holds it.
     A graph's expression rows (`y=0.5x^{2}-3`, their own cap
     `QUESTION_GRAPH_EXPRESSION_MAX`) keep counting characters (Epo
     2026-12-11, "Yes, your picks"): KaTeX never lays them out, so no
     renderer count applies (the renderer reads them as the browser's row
     reader does, §3).
  3. No KaTeX check at an agent's write: the redraw in the same request
     refuses an unreadable formula with nothing saved, and stays the one
     place (Epo: the server may later export the board itself).
  4. The character message keeps its code point for agents only, unchanged.
  5. The browser and collab count a board's pictures by its blocks (two
     blocks showing one file count twice); Go and the question validators
     count the files a canvas names.
  6. The count reads "A drawing can hold at most 10 pictures and films.
     Remove one to add another." for people on a board the server draws
     (`drawing_pictures_and_films_too_many`); a student's answer, which never
     holds a film, keeps "A drawing can hold at most 10 pictures. Remove one
     to add another." (`drawing_pictures_too_many`). Every agent path reads
     "a question's canvas holds at most 10 pictures and films together", Go's
     draw as "picture X is one too many; a question's canvas holds at most 10
     pictures and films together" (Epo approved both).
  7. Agents' size refusal reads "picture X is N bytes; a canvas picture is
     at most 1 MiB: upload a smaller one" on every agent path (Go's draw,
     save and MCP op, collab's route); the browser keeps fitting a paste.
  8. Picture types stay checked at save (Go's MCP op and a question's save)
     only; collab draws an unreadable one as missing.
  9. The answer area stays refused for agents and asked of people.

## 13. Boards as JSON in Postgres (plan, 2026-12-12)

**Status: built (phase 2, 2026-12-12), not committed; Epo's picks are in
§13.9.** Epo's decisions
(human/question-bank.md, 2026-12-12): every board saved today as a gzipped
Yjs file in the bucket (a question's canvas, a drawn sample answer, a
student's drawing answer, a bank question's canvas) is stored as JSON in
Postgres before the handoff; publishing redraws a missing picture inside the
request (§13.6). Nothing here touches `crates/picture`,
`crates/server/src/pictures.rs`, the server-drawn rules modules or the board
catalog: the renderer keeps drawing the `yrs::Doc` the question route builds.

### 13.1 The format

What there is today:

- A board file is BlockSuite's whole Yjs document with one root, `blocks`
  (collab refuses any other, `board_agent/mod.rs:834-887`): block id to a map
  of `sys:id`, `sys:flavour`, `sys:version`, `sys:children` (a Y.Array of
  ids) and `prop:*`; the surface's `prop:elements` is BlockSuite's boxed map
  `{type: "$blocksuite:internal:native$", value: element id → element map}`
  (`records.rs:6-11`).
- The workspace canvas's `base_projection` (migration 0200) is not its board:
  it is the `canvas_board` block `{version, images}`, the image ids alone
  (openwiki/frontend/plate-editor.md, "Projection"). The board is Yjs in
  `material_yjs_documents`, and its full JSON was left for later ("Full JSON
  later", plate-editor.md:7612). There is no workspace JSON shape to copy:
  this section defines it.
- `fetch`'s records (`records.rs` `element_record`, `block_record`) are the
  agent's view and drop `index`, `seed`, `comments`, the points (a count) and
  text formatting. They cannot be what is stored.

**Board JSON** is the `blocks` root as it is, nothing dropped:

```json
{"blocks": {
  "page": {"sys:id": "page", "sys:flavour": "affine:page", "sys:version": 2,
           "sys:children": {"$array": ["surface", "n1"]}, "prop:title": {"$text": []}},
  "surface": {"sys:id": "surface", "sys:flavour": "affine:surface", "sys:version": 5,
    "sys:children": {"$array": []},
    "prop:elements": {"$map": {"type": "$blocksuite:internal:native$", "value": {"$map": {
      "e1": {"$map": {"id": "e1", "type": "brush", "index": "a1", "seed": 7,
                      "xywh": "[0,0,40,30]", "color": {"light": "#000", "dark": "#fff"},
                      "lineWidth": 4, "points": {"$bytes": "AgAAAAAA…"}}}}}}}},
  "p1": {"sys:id": "p1", "sys:flavour": "affine:paragraph", "…": "…",
         "prop:text": {"$text": [{"insert": "Hi "}, {"insert": "there", "attributes": {"bold": true}}]}}}}
```

The rules are the picture fixtures' own (`crates/picture/tests/compare.rs:22-40`)
made exact: each value of `blocks` is a block's map; inside it
`{"$map": {…}}` is a Y.Map, `{"$array": […]}` a Y.Array, `{"$text": delta}` a
Y.Text (Yjs's delta, formats as attributes, an inline formula's `latex`
included), `{"$bytes": "<base64>"}` a binary value (a stroke's points, vendor
local change 79; as numbers, exact Float32s are 3× the bytes), and any other
object or array is a plain value, as BlockSuite stores a colour, a connector's
ends or a padding; a plain object whose only key is a tag's name, `$plain`
included, sits inside `{"$plain": …}` so it reads back as itself. Keys come
in JavaScript's order (array indices first by number, then by UTF-8 bytes)
and numbers as JavaScript writes them, so both converters write a board as
the same text (collab's `board_json::text` and the answer's `question_text`,
the browser's `JSON.stringify`; `keys-and-numbers.json` and the corpus hold
both to it). Both build in time linear in the board's size: collab builds
an array from its end, each item at its front (yrs walks an array from its
start for any other index, so a 450 KiB list of zeros took 92 s), plain runs
as one insert, under the question route's work admission; the browser
pushes a long list onto a new Y.Array in parts (one push of 268,000 items
overflowed the call stack). A board at the cap of one long list converts in
24 ms (zeros) and 86 ms (maps) in collab's debug build, 24 ms and 50 ms in
the browser's converter.

Both sides convert it mechanically, knowing no flavour: Rust
`board_agent/board_json.rs` (`json_of` a document, `doc_from_json`,
`update_of` its Yjs update; `records.rs`'s `Held` already reads exactly these
kinds) and TypeScript `src/features/blocksuite/boardJson.ts`
(`docToBoardJson`, `boardToJson` an update, `boardJsonToDoc`,
`boardFromJson` its update, `boardJsonBytes` the compact size; Yjs only). A
board is built under client id 1 in key order, so one JSON is one document,
with the same records and `version` at every read. A tag inside a plain value
is refused, and collab bounds the nesting at 64 Yjs levels. One corpus
(`crates/server/fixtures/board-json/`) round-trips on both sides to the same
JSON; the browser builds `every-kind.json` to its saved `every-kind.ydoc` byte
for byte, and collab reads that update, and the browser's first state, back to
the corpus.

Not BlockSuite's snapshot (`Transformer.docToSnapshot`): its import is async
and goes through block models (defaults written, an unknown flavour fails),
its surface transformer writes points as a list of byte numbers
(`surface-transformer.ts:59-63`, about 4× their size), and collab would mirror
every transformer in Rust. Not the agent's records: lossy. Board JSON is
BlockSuite's own stored layout, so the board code still takes a Yjs document:
the mount, `questionCopy`, `checkSavedBoard`, `savedCopy` and the drafts stay.

**The browser converts at the server's edge only.** A board fetched as JSON
becomes the Yjs update the board mounts from today (`boardFromJson`); a board
leaving for the server (Done's store, Check, a canvas's or sample's upload)
becomes JSON from `save()`'s copy (`boardToJson`). In memory and on the device
it stays the editor's Yjs update: the device drafts (`localDb.ts:58-64`,
rewritten whole at every pause in drawing, where a JSON build would cost a
phone more), a practice answer held until Check, a signed-out visitor's local
attempt, `rememberBoardAsset`. Offline is as today: a board drawn offline waits
as its draft until Done or Check reaches the server.

**Workspace canvases** stay Yjs rooms (they need the CRDT) with no stored
JSON. A later feature that needs one (the "pick an existing canvas") converts
it on demand with the same converter and keeps the result with the stored
version it came from (§13.9 P1). Nothing is built for them.

### 13.2 Where it lives, caps and quota

- **A student's drawing answer**: `drawings.board json NOT NULL` in place of
  `board_key`; `board_bytes` stays.
- **A question's canvas, a drawn sample answer, a bank question's canvas**:
  the board's `editor_assets` row keeps its id, owner (quiz, assignment, bank
  question, bank upload), adoption, copies, freezing, charge and trash, and
  holds the board in `editor_assets.board json` with no object
  (`object_path` `''`, which the blob-ref trigger and `lockCloneBlobPathsTx`
  skip; `editor_assets_board_check` ties `purpose = 'board'` to a
  board and an empty path). The question JSON keeps naming `board: <asset id>`, so
  `questions.AssetIDs`, `RewriteAssetIDs` and `DrawnBoards`
  (`questions.go:1793-1999`) do not change (§13.9 P2). The question's own JSON
  cannot hold it: 200 questions × 4 canvases × 525 KiB would sit in the quiz
  room and in every quiz read.
- **Size.** Measured on generated boards in BlockSuite's layout (yjs 13.6, a
  scratch script): pen strokes of 41 points are 1.08–1.14× their Yjs bytes as
  board JSON, shapes and notes 0.79×; gzipped, pen boards are the same within
  1% and a board of shapes and notes is a third of its Yjs size.
- **The cap** (`DrawingBoardBytes`, 525 KiB, §13.9 P3) counts the compact
  JSON's UTF-8 bytes: the browser at Done (`drawingBoard.ts` `save()` answers
  `boardJsonBytes(boardToJson(…))`, which `DrawingBoardScreen.tsx` holds to
  `DRAWING_BOARD_MAX`) and Go on every write (`internal/boardjson` `Check`:
  compact, the cap, text Postgres would refuse (invalid UTF-8, a NUL, a
  lone surrogate), nesting past `DrawingBoardDepth` (126 levels: collab's
  serde_json reads 127 and its request wraps the board in one; the catalog's
  `BOARD_JSON_DEPTH_MAX`, which collab's test parses at the edge), the
  `{blocks: {id: {…}}}` outline, then the charge; drawings, the board routes
  and the MCP draw, each "this board can't be read" past them).
  Collab's request bound (`MAX_QUESTION_BODY`) stays.
- **Quota.** The charge stays the board's gzipped size, as today
  (`drawings.go:469`; Epo 2026-11-06, every stored byte of a drawing cut as
  far as it goes): Go gzips the JSON to measure it (`boardjson.Gzipped`, one
  helper for drawings, board assets and the MCP draw) and stores that as `board_bytes` /
  `size_bytes`. Nothing is stored gzipped; Postgres compresses the json
  itself (TOAST). `account_drawing_storage`, the frozen copies' bytes and
  `storageBreakdown`'s canvas line (`storage.go:816-820`) read those columns
  unchanged; a copy charges its copier as now.

### 13.3 Every path that reads or writes a board file

Browser:

- **Load a board asset**: `boardAsset.ts` `boardFromAsset` (resolve link,
  gunzip before) reads `GET /api/editor-assets/{id}/board`
  (`getEditorAssetBoard`, resolve's read rule in `readableEditorAsset`,
  `private, max-age=3600`) or, on a shared page, `anonymousBoardUrl`'s
  `/p/{kind}/{token}/boards/{id}`, then `boardFromJson`. Its callers stay:
  `CanvasFrame.tsx`, `CanvasField.tsx`, `DrawnSample.tsx`, `CanvasAnswer.tsx`,
  `boardPrefetch.tsx`. Resolve answers a board's metadata with no link (the
  MCP's read admission asks it).
- **Done on a canvas or a sample, quiz or bank**: `DrawnSample.tsx`
  `drawnUpload` sends `{board, image}` through a `DrawnStore`: the board as
  one JSON POST answering the asset id (`storeMaterialBoard`,
  `storeBankQuestionBoard` in `editorAssets.ts`), the picture as an image
  upload. `POST /api/materials/{id}/boards` (`createMaterialBoard`: the
  quiz's editors, a canvas refused "a canvas takes no board asset") and
  `POST /api/item-banks/{id}/question-boards` (`createBankQuestionBoard`: the
  bank's editors and owner, waiting in the trash for the Save to adopt, as
  migration 0214's uploads do); both through `store.CreateBoardAsset`
  (scope lock, full-material check, storage gate, uploader pays). The upload
  routes refuse a `board` purpose. `gzipBoard`, `boardFile` and
  `boardAsset.test.ts` went.
- **Answers**: `drawingBoards.ts` `fetchDrawingBoard` (`boardUrl`, gunzip
  before) reads `GET /api/drawings/{id}/board` (`getDrawingBoard`, the
  drawing's read rule); `drawingValue.ts` `drawingUpload` sends
  `boardToJson(value.board)` for an assignment's Done and a practice or
  shared page's Check.
- **Shared pages**: `workers/site/public.ts` (the gzip pass-through before)
  serves `/p/{quizzes|notes}/{token}/boards/{assetId}` from Go's
  `GET /api/public/{quizzes|notes}/{token}/boards/{assetId}`
  (`huma_anonymous.go`), passing its JSON under `SHARED_CACHE` (2 MiB bound);
  a flashcard set's is 404. Its asset route serves images alone.
- **Mocks**: `src/mocks/editorAssets.ts` (the board routes, resolve with no
  link), `src/mocks/assignments.ts` (`/api/drawings/:id/board`),
  `src/mocks/answerKeys.ts` (`isSentDrawing`).

Go:

- **Drawing answers** (`httpapi/drawings.go`): `putDrawingObjects` became
  `putDrawingImage`, `gzipBoard` and `packedCheckDrawings` went
  (`checkDrawingsSize`, `keepCheckDrawings`), and `checkedDrawing` answers a
  `checkedUpload` holding the checked board: the board goes in the row
  (`store.putDrawingTx`, `SaveAssignmentDrawing`, `keepQuizDrawingsTx`) and
  `getDrawing`'s `boardUrl` gave way to `GET /api/drawings/{id}/board`; the
  bucket keeps the marking image and the pasted pictures.
  `drawingUpload.Board` is `json.RawMessage`, and `quiz_grading.go`
  `sentDrawing` reads a check's board as an object.
- **Board assets**: `checkEditorAsset` refuses an upload of purpose `board`
  ("purpose must be image, audio or cover"; a bank question's "upload is an
  image"), and the `.gz` rule went. `EditorAssetBytes("board")` stays for the
  copy paths. The board routes above write the row through `boardjson.Check`;
  what a board holds stays the browser's Done check and collab's read, as
  today.
- **Copies** (`questions.AssetIDs` to new rows): `editor_assets.go`,
  `item_banks.go` (two), `assignments.go`, `share.go` (two) and `embedded.go`
  take `board` from their source row as they take `thumbnail_key`;
  `lockCloneBlobPathsTx` already skips an empty path. The MCP draw's new rows
  (`agent_assets.go`, `DrawnBoard`) write it. Bank adoption moves rows and
  did not change. Signed-out reads: `AnonymousQuizBoard`,
  `AnonymousNoteBoard` (`anonymous_materials.go`).
- **MCP**: `drawn.go` `drawCanvases` checks collab's board with
  `boardjson.Check` (past the cap, the same refusal as before) and makes it a
  `store.DrawnBoard` row; `keptBoard` reads `EditorAssetBoard`; `readBoard`
  and `gzipped` went, and `putDrawn` / `dropDrawn` store and drop the picture
  alone. `fetch` on a question board (`fetchQuestionBoard`) and on a drawing
  (`fetchDrawing`) reads the row (`EditorAssetBoard`, `DrawingBoard`) and
  posts its JSON for the records; what `fetch` answers does not change.
  `download_file` on a board asset refuses it: "asset X is a question
  canvas's board, which is no file: fetch reads its records and its
  picture".
- `store/canvas_board.go` (`ReadQuestionBoard`, `EditQuestionBoard`,
  `DrawQuestionBoard`): the board as `json.RawMessage`.
- **Shared pages' asset route** (`huma_anonymous.go`): a board has a route of
  its own answering its JSON (above); the asset route never serves one.

Collab:

- `/internal/boards/question` (`board_agent/mod.rs`, `question`,
  `question_board`) takes and answers board JSON instead of a base64 update:
  `QuestionRequest.board` is JSON, built with `board_json::update_of` off the
  async thread (an unreadable one: "the canvas's board does not load: …"),
  the first state when there is none; the answer's `board` is `json_of` the
  edited document. The decode and `inspect_bounded` of a kept update went, as
  JSON carries no Yjs structs to bound (the converter's depth check and the
  body cap bound it). Records, the area and the version are read as now.
- **The renderer's input** does not change: the route hands `pictures.rs` the
  Yjs update of the document it built, as today.

Reaper, account deletion, grading:

- **The reaper**: `drawings_blob_refs_after` counts `image_key` alone
  (0215); the editor asset trigger meets an empty path for a board, which
  `blob_ref` skips. Both triggers read their blob columns by name
  (`account_drawing_blob_refs`, `account_editor_asset_blob_refs`, 0215):
  `account_blob_refs`'s `to_jsonb` of the whole row copied the board at every
  insert and delete (2026-12-12, Postgres 16, 200 rows of a `json` board near
  the cap: inserted in 1,086 ms and deleted in 903 ms, by name 193 ms and
  24 ms, with no trigger 243 ms and 11 ms). The sweep's `drawings/` prefix
  (`blob_workers.go:173`) stays for images and pictures.
- **Account deletion**: boards go with their rows (`account_purge.go:221`,
  drawings by cascade), and nothing of them is in the bucket.
- **Grading** reads no board: it marks the kept image (`keptDrawingImages`,
  `drawings.go:382`) and the sample's image (`quiz_grading.go:845-870`); only
  `sentDrawing` parses a check's board.

### 13.4 What goes away

- Board files in the bucket, the `.ydoc.gz` keys, upload sessions for boards,
  gzip on both sides (`gzipBoard` in `drawings.go`, `gzipped` in `drawn.go`,
  `gzipBoard` and `boardFile` in TypeScript, both `DecompressionStream`s),
  `boardUrl`, and the boards' blob references. The `board` purpose stays as
  the row's kind (§13.9 P2).
- The disk cache never held boards (`boardpictures.go:350` and `drawn.go:389`
  read them straight from the bucket), so it loses nothing.
  `BOARD_ASSET_CACHE_BYTES` stays for what it holds, a board's pictures
  (pasted images, later film frames), under its name.

### 13.5 Migration

`0215_boards_in_postgres.sql`: main ends at 0213 and this branch's 0214 is
not pushed (renumber at landing if main moves). There is no backfill:
`DELETE FROM drawings` and `DELETE FROM editor_assets WHERE purpose = 'board'`
(their objects, images and pictures queue for the reaper through the
triggers), then `drawings.board json NOT NULL` for `board_key` with the
blob-reference trigger on `image_key` alone, read by name like the editor
asset trigger's columns (so neither copies a board), and `editor_assets.board json`
with `editor_assets_board_check` (a board row, and only one, holds a board and
an empty `object_path`) and `editor_assets_size_check`'s board line at 537600
on `size_bytes` (the charge). `store/canvas_test.go`'s replay of 0181–0183
drops the board check to rewind.

UAT holds main's gzipped boards (0156, 0158), and the migration drops them:
drawn answers then read as deleted (their marks stay), and canvases keep their
picture but open as "This block cannot be shown" (Epo 2026-12-10, an
unresolvable reference never fails what holds it).

### 13.6 Publishing's redraw, in the request (decision 2)

`boardpictures.DrawMissing` (`boardpictures.go:188-288`) keeps its callers and
owners (`store/canvas_publish.go`: publish and republish the assignment's
quiz, a graded copy the source quiz, a bank quiz each picked question) and is
rebuilt:

1. Rows by id and the owner filter, as now.
2. One budget (`IOBudget`, 5 s; `budget.spend` runs each trip under what is
   left and takes its time off) covers every trip: the heads of the canvas
   pictures (8 at once), one Postgres read of the missing boards' JSON
   (`EditorAssetBoards`), each board's pictures through the disk cache, and
   each drawn picture's upload (`PutObjectOnce`, one attempt) with
   `EnqueueBlobDeletion` and `MarkPictureWebP`. The read and the upload are
   each tried once.
3. The draws run one at a time in the request, outside the 5 s, under collab's
   limits (3 s slot wait, 5 s draw, 100 MiB), and 60 s in all (`DrawBudget`,
   Epo 2026-12-12 "cap 60s"): past it the publish is the busy refusal, the
   pictures drawn by then kept, so publishing again goes on from there.
4. A board the renderer refuses (what it cannot draw, a draw past 5 s or
   100 MiB, a crashed draw: collab's `picture_refused`) stays
   `CanvasPictureError` (422, naming the question). A busy renderer (no slot
   within 3 s, or collab's memory share full) is no failure (coordinator,
   2026-12-12): it is collab's busy refusal as on every route, 503
   `collaboration_busy` with "The server is busy; nothing was changed. Try
   again in a minute." for people and agents alike, never reported to
   Sentry. A failed or late check, read or upload, or a draw that fails
   otherwise, is `CanvasPictureFailed{Question, Sample, Step, Copying, Cause}`
   (`canvas_publish.go`): 503 with the typed code `canvas_picture_failed`
   (§13.7), its cause kept for Sentry. Two publishes drawing the same picture
   write the same bytes, and the last write stands.

What went: `PublishWait` and `drawTimeout` (`boardpictures.go:35-56`), the
`drawing` map and `start` (`:81-99`, `:290-316`), `readBoard` from the bucket
(`:350-365`), `ErrCanvasPicturesDrawing` and `ErrCopiedPicturesDrawing`
(`canvas_publish.go:36-44`, `drawCopiedPictures` `:103-112`), their cases in
`mapHTTPError` (`huma_register.go:121-130`) and in `errors.ts:233-246`, the
messages `error_canvas_pictures_drawing` and `error_canvas_pictures_copying`
(en, zh), §7's background draw and its refusal, and the human/question-bank.md
entries decision 2 replaces (2026-12-10 P7's background draw, 2026-12-12's
"still drawing" refusal for copies). A publish with N lost pictures takes at
most 5 s plus 60 s of draws; a picture is lost only when its bucket file is,
so N is normally 0.

**Many lost pictures, queued (Epo 2026-12-12, human/question-bank.md's last
line; it supersedes "nothing keeps drawing after the request" for this
case).** Publishing a draft with `store.CanvasQueueAt` (5) or more lost
pictures draws none in the request: `DrawMissing(…, queueAt)` answers them as
`LostCanvas` rows, and `queueCanvasPublish` (`store/canvas_redraws.go`), after
the checks publishing makes (`publishChecksTx`), writes them to
`canvas_redraws` (migration 0216: the publish's id, board, picture, its
pictures, `status` waiting/drawing/drawn, `claimed_at`, `attempts`) and marks
the draft publishing (`assignments.publishing_id`, a new one per queueing so
a worker still on an earlier publish changes nothing; `publishing_by`;
`publishing_questions`, the questions it was asked with). Publishing it again changes nothing. A graded
quiz made published with as many (a graded copy, a bank quiz, `save_assignment`)
is made a draft and queued the same way.

- `boardpictures.Worker` (started in `cmd/api/main.go`) runs two slots
  (`WorkerSlots`), each claiming the next canvas (`ClaimCanvasRedraw`, `FOR
  UPDATE SKIP LOCKED`, a canvas claimed over a minute ago included, so a
  restart or a dead API picks up what waited or was mid-draw) and redrawing it
  as the request does, with its own 5 s of trips. Drawn: `CanvasRedrawn`;
  after the last, `FinishCanvasPublish` publishes the draft as its publisher
  asked, with the kept questions (what is lost again is redrawn inline, or
  queued again), in the same transaction that clears the queue, and tells its
  members' To do (`OnCanvasPublished`). Until that commits it stays
  publishing: a restart, a stop or a busy renderer at the finish leaves it to
  `NextCanvasFinish`, which an idle worker slot picks up. A quiz deleted or
  trashed meanwhile stops it as `quiz_gone`. A worker stopping mid-draw hands
  its canvas back, unreported.
- A board the renderer refuses stops the publish (`StopCanvasPublish`, which
  matches the publish's id): the rows go, it stays a draft, and
  `publish_error` keeps `{code, question, sample, detail}` (`picture_refused`,
  `quiz_gone` or `failed`; detail is the English agents read) until the next
  publish. The app words it from the code (en, zh). Busy: the
  canvas waits again, the slot idles 2 s. Any other failure goes to Sentry and
  waits again; the third stops the publish with "the graded quiz could not be
  published; try again" (`CanvasPublishFailedText`).
- A republish copies each board as its own frozen asset: `copyFrozenAssetsTx`
  reuses an earlier copy by its file's path, which boards have none of (`''`),
  so a board is reused only when it is that row itself.
- Cancel (`DELETE /api/assignments/{id}/publishing`, `CancelCanvasPublish`)
  drops every row: a draw running finishes and keeps its picture, its
  `CanvasRedrawn` changes nothing, and the draft stays one.
- Status (Epo 2026-12-12): `manage.publishing {done, total}` and
  `manage.publishError` on the assignment. Its Settings start with a line
  "Publishing status:" and a chip, Draft, Published or "Processing {done} of
  {total} canvases" with a muted cross (`IconButton` xs, a 16 px icon, dark on
  hover) "Cancel publishing", and a stopped publish's reason; the draft note
  "Members can't see this yet…" is gone. The same line heads a graded quiz's
  Questions. Publish is held while processing; the assignment query polls
  every 3 s while publishing. Over MCP,
  `set_assignment_state` publish answers `processing` with the counts.

### 13.7 The trace id

Today: the browser mints a `traceparent` per request, and the gateway
continues it and echoes `X-Request-Id` (observability-metering.md §1). An
untyped 5xx answers `{"detail": "Something went wrong", "traceId"}`, and a
typed 5xx (`typedServerCodes`) keeps its code but gets the same generic text
(`huma_register.go` `publicError`). The browser keeps `ApiError.traceId` and
shows "Error ID" only where an error stays on screen (boundaries, Retry panes,
`FormAlert`); toasts show none (Epo 2026-10-16). An MCP tool's failure reads
"`<tool>` failed; Capy's logs hold the detail (trace <id>)"
(`mcpserver/tools.go:315-322`), and the tools publish through the app's routes
in process, so they only ever see the generic body.

The gaps, and what closes them:

As built (§13.9 P4):

- **People**: Publish and Republish report a failure as a toast with the
  generic server copy and no error id, as every toast. `canvas_picture_failed`
  is in `TYPED_SERVER_CODES` (`src/lib/errors.ts`) as in Go's
  `typedServerCodes`, so nothing shows an id for it.
- **Sentry**: `obs.SentryMiddleware` captures the 503 (a 5xx that is not an
  expected refusal) with its cause and the hub's `trace_id` tag, the id the
  gateway echoes as `X-Request-Id` (`TestALostCanvasPictureReachesSentryWithItsTraceID`).
- **MCP**: `canvas_picture_failed` is a typed code, so `publicError` passes
  its `detail` as it does every typed 5xx's: `CanvasPictureFailed.Error()`, built from fixed parts
  with no error text in it ("the picture of question N's canvas|drawn sample
  answer is lost and could not be drawn again: <step>; nothing was
  published|nothing was made", the steps in `canvas_publish.go`
  `PictureStep*`). The tools answer "`<tool>` failed: <detail>. Capy's logs
  hold the detail (trace <id>)" (`mcpserver/tools.go`). The wording went to
  Epo with phase 2's report.

### 13.8 Size and order

Lines touched (estimates, about half tests):

- Collab, ~600: `board_json.rs` ~250 with ~150 of tests; the route and its
  tests ~200.
- Go, ~1,800: the migration ~50; the JSON check and charge ~80; httpapi ~350;
  store ~250 with the copy sites; `boardpictures` rebuilt ~200; mcpserver ~150;
  tests ~700.
- Browser, ~700: `boardJson.ts` ~130 and ~150 of tests; the edges ~250; mocks
  ~120; the publish error ~50; plus the worker ~40 and the generated API.
- Docs, ~250: backend-storage-quota (drawing answers, board assets, caps),
  question-bank, mcp (question canvases, `fetch`, `download_file`),
  plate-editor ("Full JSON later" points here), observability-metering (the
  typed code), test-catalog, this file's §7.

Order (all done 2026-12-12):

1. The format on both sides with the shared corpus (everything rests on it).
2. Collab's route on JSON.
3. The migration, Go's store and routes, the MCP draw and `fetch`.
4. The browser's edges, mocks and the worker.
5. The in-request redraw with its errors and trace id (after P4).
6. Docs; `test:go`, vitest, tsrs, `typecheck:board`, `cargo test -p server`;
   no e2e.

### 13.9 Epo's picks (all decided 2026-12-12, human/question-bank.md)

- **P1. Workspace canvases' JSON**: none stored ("i htink we cna do on
  demand"). A workspace canvas stays Yjs. A later feature that needs a
  canvas's JSON (such as picking an existing canvas for a question) converts
  it on demand with the shared converter (`board_json.rs` / `boardJson.ts`)
  and stores the result with the stored version it came from, so unchanged
  content is never converted twice. Nothing is built for it now.
- **P2. Where a question board's JSON sits**: a `board` column on its
  existing `editor_assets` row ("sure"); the `board` purpose stays, so copies
  into quizzes and banks carry it as they carry the row. A student's drawing
  answer's board is `drawings.board`. No bucket file. Both are Postgres
  `json`, the text as sent and checked, not `jsonb` (Epo 2026-12-12, "sure":
  jsonb writes numbers back in full, so a 455 KB board of `5e-324` read back
  as 21 MB, and a board is always read whole).
- **P3. The cap**: 525 KiB (`fieldlimits.DrawingBoardBytes`, was 400 KiB of
  Yjs), counted on the JSON's compact bytes: first 450 KiB ("sure, round it
  to 450KiB"), then 525 KiB (Epo 2026-12-12, "sure"), as a pen stroke's
  points are base64 in JSON and long strokes come out 1.26–1.31× their Yjs
  size, so every board that saves today still saves. The charge is the
  gzipped size, as today.
- **P4. People's trace id**: none shown ("we dont have to show if thats the
  case, as long as we can properly trace the error (likely from sentry)"). A
  failed publish stays a toast with no error id, as every toast (2026-10-16
  rule); the failure reaches Sentry with its trace id, server side; MCP agents
  get the detailed error with the trace id, as every MCP failure carries it.
