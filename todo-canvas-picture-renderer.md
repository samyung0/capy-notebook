# Question canvas pictures drawn in Rust (plan, 2026-12-10)

**Status: plan only, nothing built.** Scope settled by Epo on 2026-12-10
(server only, a one-to-one port). Open before any code (§11): P1 previews,
P5 the faces a viewer's computer supplies (Chinese, Japanese and Korean;
emoji), P7 saving before the picture, the order of work, and whether step 1
lands on its own. Pictures:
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

## 1. What is there today

**Done's picture** (`DrawingBoardScreen.tsx:404` → `toImage`,
`drawingBoard.ts:1477`): the light palette (`lightImage`), the frame exactly
the answer area (`prop:area`, 1920 × 1200 at (0, 0) when none is stored),
scale `min(2, 1568 / longest side)` so 1568 × 980 on white, every layer in z
order that touches the frame. Canvas elements go through BlockSuite's canvas
renderer; notes through html2canvas; formula cards wait for KaTeX laid out in
the DOM; locked items are drawn together as one sheet at 0.25 alpha under all
the board's other work (`drawingBoard.ts:1255-1265`; on a teacher's question
board nothing is locked unless an agent op sets `locked`). Image blocks are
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
most 6 drawn canvases a call, 60 s budget. Only the board goes to the render
service, with no image blobs, so today's agent pictures leave a person's
pasted images out (`drawn.go:150`, `src/boardRender/main.ts:37-41`).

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

A module of collab's server crate, `crates/server/src/picture/`, with one
entry point:

```rust
pub fn draw(board: &yrs::Doc, images: &dyn ImageSource, fonts: &Fonts) -> Result<Picture, Refusal>
// Picture { webp: Vec<u8>, width: u32, height: u32 }
```

It runs in four steps, as BetterOffice's raster crates do:

1. **Read** the board as the board writer does, so the renderer and the writer
   agree on every field and default. The writer is in the same crate
   (`board_agent`); its agent-facing records leave out `seed` and swap stroke
   points for a count (`records.rs:509-538`), so the renderer reads the lower
   layer (`Layout`/`Held`), which keeps every stored prop. A module rather
   than a crate of its own because the server crate is a binary with no
   library, and with no WebAssembly build nothing else needs the board model;
   splitting it into a library stays possible later. The renderer takes bytes
   and gives bytes (no threads, files or network inside it), which costs
   nothing and leaves a browser build possible if it is ever wanted.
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

**The encoder** is the one new choice: BetterOffice encodes PNG only. The
pure-Rust `image-webp` writes lossless WebP, which suits line drawings
(estimate: smaller than the browser's lossy 0.75 for boards that are mostly
lines and flat fills; a dense plane grid is the case to measure). Over 300 KiB
the write is refused naming the size, as the browser fails past quality 0.4.
If the corpus (§9) shows lossless often passing 300 KiB, lossy WebP through
libwebp (C) is the fallback choice.

**Where it is called:** inside collab's `POST /internal/boards/question`,
which answers the board and its picture together. Go keeps storing both and
loses the `Renderer` interface and the board-render client; one request
instead of two. A kept board that holds image blocks (a person pasted them;
agents add none) needs their bytes: Go sends the kept board's images with the
request, read from the bucket as it reads the board. Done draws them, so the
port does too (board-render leaves them out today). A picture is estimated at well under 100 ms (resvg drew the
sample board's preview SVG in 55–65 ms on the Mac with fonts loaded once; to
measure). Fonts load once at start.

No WebAssembly build (decided): the browser's picture stays BlockSuite's.

## 3. Element kinds and how close each gets to Done

The question board holds these kinds (`board_catalog.rs`): canvas elements
`brush`, `highlighter`, `shape` (General or Scribbled; rect, ellipse,
diamond, triangle, right triangle, parallelogram, trapezium, pentagon,
hexagon, polygon of 3–12 corners; marks), `connector`, `text`, `group`, and
the cards `plane`, `chart` (bar, pie), `formula` and `solid`; blocks
`affine:note` with `affine:paragraph` (text, quote, h1–h6), `affine:list`
(bulleted, numbered, todo, toggle) and images inside notes, and
`affine:image`. Agents add no images, but a board a person drew may hold
pasted images, and an agent may change that board: the renderer draws
everything on it, not only what the agent wrote. Hidden elements and notes in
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
| Note | xywh, background, style, paragraph and list children | **the whole layout** (Lit blocks in the DOM, html2canvas), and so its height | headings, quotes, bullets, numbers, checkboxes, toggles, images, inline bold, italic, underline, strike, code and colour, with the same fonts and spacing (~1,000 Rust) | close; line breaks may differ slightly |
| Image | the asset | decode | `image` decoders (PNG, JPEG, WebP, GIF first frame) | exact |
| Formula card | `latex` | **KaTeX layout** in the DOM | katex-rs + walker, §5 | 45/49/52 of 58 trial formulas within 0.2/0.5/1 px; everyday 17/17 within 0.2 px |
| Plane card | elements, `ppu`, origin, fit, polar | grid, ticks, axis labels, curves (`graph/draw.ts` 893 + fit/view/model ~700); formulas in it need §5 | ~1,600 Rust | exact geometry; labels in Liberation Sans for Arial |
| Chart card | kind, bars, spokes, labels, axis max and step | axes, labels (`boardChart.ts` 491, `boardData.ts` 175) | ~500 Rust | exact; labels in Liberation Sans |
| Solid card | form, marks, yaw, pitch, hidden edges | the projected figure (`solid/` ~1,650 lines); collab already checks the form (`board_agent/solid.rs`) | ~1,200 Rust | exact |

The ones the editor computes and never saves are the work: connector routes,
note layout, stroke outlines, Scribbled outlines, text wraps, plane grids and
formula layout. Everything else is geometry that is saved and matches by
construction.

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
  (pick P5 a), emoji (pick P5 b), inline code in notes (Liberation Mono, which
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
| CJK | system fonts (only Latin subsets are declared) | pick P5 a |
| Emoji | the viewer's colour emoji (Apple Color Emoji, Segoe UI Emoji) | pick P5 b |

Latin faces come to about 4 MB (estimate). `ooxml-text`'s `FontStore` picks
fallback by cmap coverage but always uses a variable font's default instance
(`font_store.rs:866`), so it needs an extension to pass the weight to rustybuzz
and skrifa. The Liberation faces are copied in as plain TTF files rather than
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

- **Fallback**: a formula katex-rs refuses (bad LaTeX, or nesting past 32
  groups, which JS KaTeX mostly draws) is drawn as its LaTeX text scaled to
  fit the card and clipped (page §11 shows it). The refusal is not an error
  of the write: the agent's board is still saved.
- **Known misses** to finish in the walker: array `|` separators, top-level
  `\\`, CJK in `\text` (the CJK face, P5), `\char` outside the fonts.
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
  alone then fails CI until the table and the other side move with it. katex-rs has
  no licence file in its package (metadata says MIT): ask its author or
  vendor it with the licence text before shipping.

## 6. Previews that switch to the stored picture

| Where | Picture to show | Cost |
|---|---|---|
| Question canvas in `CanvasFrame` (taking, review, results, shared quizzes, editor's open card) | the question's stored `image` | none; drops a board fetch |
| Drawn sample answers | the sample's stored `image` | none |
| A student's answer drawing | the picture made at their Done (in the tab before it uploads, then the stored marking image) | the marking image fades the question's items to 0.25, so the preview would too |
| Files › Canvas, marked drawings | the stored marking image | assignments keep it with the attempt (Epo 2026-12-02); practice drawings drop it once marked (Epo 2026-11-06, "not a picture, we draw like in materials"), so these would need it kept and charged |

Pick P1 says which switch. The first two are free and recommended now; they
land before any Rust.

## 7. `save_questions`' `draw` until the renderer lands

Removing board-render (§8) leaves `draw` with nothing to draw its picture.

- **D1 (recommended): refuse `draw`** with "Drawing on question canvases is
  paused while Capy's picture renderer is rebuilt; send the canvas empty, as
  `{"type": "canvas"}`" until §10 step 7 turns it back on. Empty canvas blocks,
  kept drawings and everything else keep working. Changes MCP texts: the
  `save_questions` tool text in `server/internal/agenttools/mcp_pipeline_writes.go`,
  the guide pages `question-canvases.md` and `quizzes.md` ("Drawn answers")
  with `guide.go`'s `DrawingsMax` and `guide_test.go`, and
  `pipeline/pipeline/generated/agent_tools.json` regenerated (Epo is told
  before these change).
- **D2: save the board without its picture** and draw it later. Every
  validator refuses a board without its picture today, the grader reads the
  picture, and previews (§6) would have none, so it needs a "picture pending"
  state across TS, Go and Rust. Not recommended.
- **D3: keep board-render until then.** Contradicts the decision; listed only
  to rule out.

## 8. Removing board-render

From this branch, with D1 (or whichever interim P7 picks):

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
  endpoint, notes with every block kind, refused formulas). A Playwright script
  (local tooling and CI only, never a server) opens each in the app and saves
  Done's PNG beside it. They are regenerated by hand when the board's look
  changes on purpose.
- **Compare**: a Rust test draws each board and compares it with its reference,
  pixel by pixel after a 1 px tolerance for anti-aliasing, against a budget per
  kind (0 for geometry, small for text and formulas); a failure writes a diff
  image. This is the measure of "the gap is small".
- **Formulas**: the walker's positions against the 62-formula browser truth
  from the trial, within 0.5 px, and the hostile corpus with no panic.
- **Budgets**: a picture under 300 KiB and under a time limit on the corpus;
  the katex version pair test (§5).

## 10. Order of work (proposed; Epo to confirm)

Each step lands alone unless it says otherwise.

1. **Remove board-render and refuse `draw`** (§7 D1, §8). Small; can land with
   this branch. MCP text changes, told to Epo first.
2. **Previews to stored pictures** (§6, the picks of P1). Browser only.
3. **Formula fixes in the browser**: `\boxed`, array verticals, `\colorbox`,
   `\cancel`. TypeScript only.
4. **The renderer's frame**: display list, tiny-skia painter, fonts (the woff2
   conversion script, Liberation, KaTeX faces, the `FontStore` weight
   extension), palette, locked sheet, WebP with the size refusal, General
   shapes, brush and highlighter, text and wraps, groups, images; the reference
   corpus and the compare test. Not called by anything yet.
5. **The rest of the kinds**, one change each: shape marks, charts, solids,
   planes, connectors (the router), hand-drawn shapes and connectors, notes.
6. **Formulas**: katex-rs, the walker, the fallback, every KaTeX pin to
   0.19.1 and the version pair test.
7. **Wire it up**: `POST /internal/boards/question` answers the picture (and Go
   sends a kept board's images), Go stores it, `draw` is turned back on
   (MCP texts back, told to Epo first), docs, a check on UAT with real agent
   drawings. Needs 4–6.

Rough size (estimate): 9,000–11,000 lines of Rust with tests for steps 4–6,
most of it ports of code that exists in TypeScript.

## 11. Picks for Epo

Settled on 2026-12-10: P2, P3 and P4 are the one-to-one ports (the router,
the seeded hand-drawn outlines, laid-out notes), and P6 is no WebAssembly.
The one-to-one rule also settles P8: a person's pasted images are drawn, as
Done draws them. Open: P1, P5, P7, the order of work (§10) and whether step 1
(remove board-render, refuse `draw`) lands on its own now.

Pictures for P1, P5 and the formula fallback:
https://claude.ai/artifact/Soo1Shicghd7kjQPTZeasC (private to the account;
sources and crops in `artifacts/2026-12-10-canvas-renderer-plan/` of the
epic-robinson worktree, not committed)

- **P1. Which previews switch now?** Recommended: the question canvas and
  drawn samples (free). Student answers would show the faded question items;
  Files › Canvas drawings would need practice marking images kept and charged.
- **P2, P3, P4** (settled): port the router, the hand-drawn outlines and the
  note layout.
- **P5. Faces the viewer's computer supplies** (§3a).
  - a) Chinese, Japanese and Korean. Recommended: Noto Sans TC first, then SC,
    JP and KR, as font files in the collab image loaded on first use (the
    faces BetterOffice packs, taken as plain files). The browser uses the
    viewer's system face (PingFang, Microsoft JhengHei), so these glyphs look
    a little different in agent pictures.
  - b) Emoji. Recommended: Noto Color Emoji (COLRv1, a few MB, estimate):
    colour like Done, about 500 lines to paint colour glyphs (skrifa reads
    them; tiny-skia has linear and radial gradients but no sweep gradient,
    which needs a small fill of its own). Cheaper: Noto Emoji, one colour in
    the text's colour, no new code. Without either, an emoji draws as a blank
    box, as in BetterOffice.
- **P6** (settled): no WebAssembly build.
- **P7. May an agent's drawing be saved before its picture exists?**
  Recommended: no (§7 D1 until the renderer lands, then it is drawn in the same
  request).
- **P8** (settled by the one-to-one rule): pasted images are drawn.
- **Order of work** (§10): as listed, each step landing alone. And step 1
  (remove board-render, refuse `draw`, MCP texts changed) can land now with
  this branch, before any Rust.
