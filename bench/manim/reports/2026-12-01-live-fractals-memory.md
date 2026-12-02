# Memory of "Live fractals" in the film player (2026-12-01)

Question: what uses memory, and how much, while each of the 4 slides of the mock film "Live
fractals" (Julia set, Mandelbrot zoom, Newton basins, Colour field) plays in the file viewer and
its sliders are dragged? Each slide is a drawn ManimGX film plus Capy's fractal layer
(`FractalLayer` in `src/features/films/fractal.ts`): a WebGPU canvas over the image's box, with
WGSL Capy writes itself. Does anything grow and stay, and does each fractal slide make its own GPU
device?

Labels as before: **measured** (in Chrome, this run), **source** (read from the code),
**inferred** (worked out from the two).

## Setup

- The MSW mock app from the `films-players` worktree (dev build, `localhost:5312`), Chrome 158
  headless (Playwright `channel: "chrome"`, `--enable-unsafe-webgpu`, `--expose-gc`), a
  1400×900 window at 1×, on the Mac (M-series, 8 GB, other sessions running). One browser at a
  time.
- `scripts/player/live_fractals_memory.mjs` (new). It opens Biology 101 with
  "Cell structure.pdf" in the file viewer (the baseline), then opens the film in the same page.
  For each slide it plays to the slide's end (its sliders show), drags each slider for 3 s (a
  mouse move every 8 ms, sweeping its track twice), then waits 3 s. After slide 4 it runs the
  collector, goes back to slide 1, drags both sliders 3 times over, collects again, and finally
  opens the PDF again (the film closes). At each phase it records:
  - macOS's footprint per Chrome process type (as `note_films_run.mjs` does). The tracing
    service the dumps start is left out of the total. While a slider moves, the footprint is
    also sampled every 0.4 s without blocking the moves; "peak" is the highest sample;
  - the page's JS heap (`Runtime.getHeapUsage`; the engine frame is same-origin, so its realm is
    in the same heap);
  - a WebGPU ledger in **each realm**, as `film_gpu_ledger.mjs` keeps one: the engine frame's
    (`public/films/engine-frame.html`, ManimGX's device) and the page's own (only the fractal
    layers make devices there). It counts devices made, destroyed and lost, and every buffer and
    texture with its size until it is destroyed or collected;
  - the engine's WebAssembly memory, and the take fed to its `Player.feed`;
  - the canvases in the page (size, shown or hidden);
  - a memory-infra dump of the GPU process and the page's renderer: Metal, Dawn devices, shared
    images, transfer memory, IOAccelerator, malloc, V8, Blink's partitions.
- One JSON line per phase in `.results/fractals/` (not committed): `run3-clear.jsonl` (the
  tables below) and `run2.jsonl` (the same walk without clearing measures, finding 1).
- **Dev-build artifact removed for the tables.** React's development build adds a
  `performance.measure` entry for each component render. That is about 5,000 a second while a
  slider moves, and the performance timeline keeps every one. The tables' run clears measures
  once a second (`CLEAR_MEASURES=1`). Finding 1 has the run without it.

## Baseline

| Measured | PDF open, collected | Film opened, not played |
| --- | --- | --- |
| Chrome total | 810 MB | 883 MB |
| Renderer (the page) | 568 MB | 616 MB |
| GPU process | 92 MB | 108 MB |
| Browser process | 72 MB | 83 MB |
| JS heap used | 75 MB | 87 MB |
| Engine WebAssembly memory | — | 2.4 MB |
| Engine GPU resources (ledger) | — | 2.6 MB |
| Take fed to the engine | — | 0.93 MB (13 pieces, all at load) |

## Per slide (measured, `run3-clear`)

"Dragging" is taken at the end of each slider's 3 s drag, with the thumb still held; the figure in
brackets is the highest footprint sampled during that drag. "Devices" counts the page's own
WebGPU devices, made and not destroyed. Dawn and IOAccelerator are memory-infra lines in the GPU
process.

### 1 Julia set (sliders Re c, Im c)

| | Settled, sliders shown | Dragging Re c | Dragging Im c | Settled again |
| --- | --- | --- | --- | --- |
| Chrome total | 930 MB | 937 (985) MB | 948 (948) MB | 930 MB |
| Renderer | 637 MB | 621 MB | 625 MB | 623 MB |
| GPU process | 111 MB | 124 (141) MB | 126 (128) MB | 105 MB |
| JS heap used | 102 MB | 80 MB | 108 MB | 108 MB |
| Engine WebAssembly | 7.0 MB | 7.0 MB | 7.0 MB | 7.0 MB |
| Engine GPU (ledger) | 15.7 MB | 15.7 MB | 15.7 MB | 15.7 MB |
| Page devices (fractal) | 0 | 1 | 1 | 1 |
| GPU: Dawn / IOAccelerator | 1.2 / 54 MB | 9.5 / 67 MB | 9.3 / 67 MB | 1.1 / 58 MB |

### 2 Mandelbrot zoom (slider zoom)

| | Settled, sliders shown | Dragging zoom | Settled again |
| --- | --- | --- | --- |
| Chrome total | 947 MB | 969 (977) MB | 944 MB |
| Renderer | 627 MB | 626 MB | 628 MB |
| GPU process | 116 MB | 139 (141) MB | 112 MB |
| JS heap used | 106 MB | 80 MB | 80 MB |
| Engine WebAssembly | 9.0 MB | 9.0 MB | 9.0 MB |
| Engine GPU (ledger) | 16.9 MB | 16.7 MB | 16.7 MB |
| Page devices (fractal) | 1 (slide 1's, hidden) | 2 | 2 |
| GPU: Dawn / IOAccelerator | 1.1 / 60 MB | 9.6 / 73 MB | 1.1 / 64 MB |

### 3 Newton basins (sliders p, q)

| | Settled, sliders shown | Dragging p | Dragging q | Settled again |
| --- | --- | --- | --- | --- |
| Chrome total | 934 MB | — (968) MB | 930 (955) MB | 909 MB |
| Renderer | 616 MB | — | 608 MB | 605 MB |
| GPU process | 127 MB | — (147) MB | 134 (142) MB | 115 MB |
| JS heap used | 91 MB | 80 MB | 107 MB | 107 MB |
| Engine WebAssembly | 10.1 MB | 10.1 MB | 10.1 MB | 10.1 MB |
| Engine GPU (ledger) | 17.6 MB | 17.6 MB | 17.6 MB | 17.6 MB |
| Page devices (fractal) | 2 | 3 | 3 | 3 |
| GPU: Dawn / IOAccelerator | 1.1 / 65 MB | 9.6 / 78 MB | 9.3 / 77 MB | 1.1 / 69 MB |

The footprint call at the end of the p drag returned nothing (a process list that changed under
it); the samples during the drag did.

### 4 Colour field (slider k)

| | Settled, sliders shown | Dragging k | Settled again |
| --- | --- | --- | --- |
| Chrome total | 911 MB | 931 (965) MB | 905 MB |
| Renderer | 600 MB | 596 MB | 596 MB |
| GPU process | 124 MB | 147 (149) MB | 121 MB |
| JS heap used | 103 MB | 80 MB | 81 MB |
| Engine WebAssembly | 11.1 MB | 11.1 MB | 11.1 MB |
| Engine GPU (ledger) | 18.5 MB | 18.5 MB | 18.5 MB |
| Page devices (fractal) | 3 | 4 | 4 |
| GPU: Dawn / IOAccelerator | 1.1 / 70 MB | 9.5 / 83 MB | 1.1 / 74 MB |

### Afterwards

| | Chrome total | Renderer | GPU process | JS heap | Page devices |
| --- | --- | --- | --- | --- | --- |
| After 4 slides, collected | 895 MB | 579 MB | 129 MB | 80 MB | 4 |
| Slide 1 again, settled | 880 MB | 567 MB | 126 MB | 89 MB | 4 |
| … after drag round 1 / 2 / 3 | 886 / 883 / 893 MB | 577 / 589 / 592 MB | 120 / 120 / 125 MB | 81 MB | 4 |
| … collected | 869 MB | 571 MB | 124 MB | 81 MB | 4 |
| PDF again (film closed), collected | 925 MB | 651 MB | 105 MB | 83 MB | 0 (4 destroyed) |

Control without any film (`PDF → Organelles cheatsheet.md → PDF`, measures cleared, collected):
the renderer went 556 → 656 → 714 MB, and 749 MB after a second round trip.

## Where it goes

| Part | Measured | How |
| --- | --- | --- |
| **ManimGX engine, WebAssembly heap** | 2.4 MB loaded, 7.0 MB after slide 1, about +1 MB per slide, 11.1 MB at the end | ledger (`memory.buffer`) |
| **ManimGX engine, GPU** | 15.7 → 18.5 MB: depth/stencil ×4 samples 7.5 MB, colour targets 5.6 MB (canvas 638×359), coverage atlas 1 MB, one 0.88 MB image texture per slide played (4 at the end), store buffers 0.9 MB. 4.9 MB written in all | ledger, engine frame |
| **Take** | 0.93 MB fed at load; the page's `FilmView` keeps the same bytes (source) | ledger (`feed`) |
| **Fractal layers** | one device per slide, made on the slider's first move; one 48-byte uniform buffer each; a 395×222 canvas each, configured once. Swap-chain images aren't `createTexture` calls and aren't counted. At 4 B a pixel that's 0.33 MB an image, about 1–1.3 MB a layer with Chrome's few images (inferred), so about 5 MB for all four | ledger, page realm; DOM |
| **Page and JS heap** | JS heap 75 MB with the PDF, 80–108 MB with the film (80 MB after a collection). Renderer +32 to +69 MB over the PDF, mostly Blink's buffer partition (203 → 210–236 MB) and ArrayBuffers (+3–5 MB) | CDP, memory-infra |
| **GPU process** | 92 MB with the PDF; 105–129 MB settled with the film; 141–149 MB peak while dragging, back within 3 s | footprint, memory-infra |

## Findings

1. **Nothing in the player grows across slides or repeated drags. The development build does.**
   (Measured.) With measures cleared, the renderer stays at 567–592 MB over three rounds of
   dragging slide 1 (571 MB after a collection). It was 579 MB before those rounds. Without
   clearing (`run2`), it climbs about 30 MB per round (2 sliders × 3 s) and never comes back:
   584 MB with the PDF, 736 MB after the 4 slides, 845 MB after the rounds, all collected. That
   growth is in Blink's buffer partition and malloc (+110 and +85 MB), while the JS heap stays at
   81 MB. It comes from React's development build: about 32,000 `measure` entries a round, named
   after components (`IconButton`, `Menu`, `DropdownMenu`, the slider panel's re-renders). With
   them cleared each second, five rounds left the renderer flat (543 → 520 MB). A production
   build makes none.
2. **Each fractal slide makes its own GPU device and keeps it until the film closes.**
   (Measured, with source.) The page's devices went 0 → 1 → 2 → 3 → 4, one on each slide's first
   slider move. None were destroyed while the film was open: moving to the next slide only hides
   a layer (`DrawnPlayer.letGo` → `layer.hide()`). Going back to slide 1 reused its layer: no
   fifth device. All 4 were destroyed when the film closed. With the engine's, the page had 5
   WebGPU devices at slide 4. Each costs little here: settled GPU-process footprint rose about
   4 MB a slide, including the engine's 0.9 MB image per slide, and there was no step when a
   device was made. Memory-infra doesn't list page WebGPU devices.
3. **Dragging costs about 20–25 MB in the GPU process, for as long as the drag lasts.**
   (Measured.) That's 141–149 MB at the peak against 105–129 MB settled, back within 3 s on every
   slide. In memory-infra it appears as a Dawn device going from 1.1 to 9.5 MB (a 4 MB buffer and
   a 4 MB texture), IOAccelerator +8–13 MB and transfer memory +2 MB. The Dawn device was there
   with the PDF before any film (9.4 MB), so it is Chrome's own, probably Skia Graphite's
   compositing, not the fractal layer's device (inferred).
4. **The engine is small for this film.** (Measured.) About 30 MB in all at the end (11 MB
   WebAssembly, 18.5 MB GPU). Of that, 13 MB is render targets at 638×359. Drags add nothing to
   it: fractals are drawn by the page. The WebAssembly heap grows about 1 MB per slide played
   and doesn't shrink (WebAssembly), but it goes with the frame when the film closes.
5. **The whole film costs about 100–140 MB over the PDF baseline**, 985 MB at the highest
   sample. Most of it is the page (+32–69 MB) and the GPU process (+13–37 MB settled). The
   largest single consumer is still the dev-build app in the renderer (about 570 MB before any
   film).
6. **What stays after the film closes is file switching, not the film.** (Measured.) The renderer
   is 651 MB after going back to the PDF, against 568 MB before. Switching between two non-film
   files left more (+158 MB after one round trip, +193 MB after two). The GPU process returns to
   105 MB, and the 4 fractal devices and the engine frame go.

## Not measured

- A production build (no measure entries; a smaller app). Phones, Safari, Firefox.
- A 2× screen or full screen. The fractal canvas follows the film canvas's pixels, which are
  capped at the film's own (source), so its swap images are at most about 3.5 MB each at 1280×720.
- The GPU memory of each page WebGPU device: memory-infra doesn't list them, and swap-chain images
  aren't in the ledger. Their size above is inferred.
- A film with many fractal objects. Each object gets its own device (source), and Chrome's limit
  on devices per page wasn't probed.
- The 360 px layout, and frame timing (the films doc has the timing).
