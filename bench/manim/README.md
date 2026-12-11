# ManimGX films without simulation (`bench/manim`)

Measures playing ManimGX scenes in the browser without running Python. Each scene becomes a CMV
file, the container: either a **drawn film** (what the engine drew, played by ManimGX's WebGPU
player) or a **video film** (every frame as H.264), whichever is smaller. Measured: size,
fidelity against ManimGX's exact render, JavaScript decode, and Chrome's CPU and memory while
playing. The exporter and the format are the `cmv-manimgx` package (https://github.com/samyung0/cmv-manim);
findings are in `reports/`.

Needs a Python with the exporter installed (Python 3.13: `uv pip install "cmv-manimgx @ git+https://github.com/samyung0/cmv-manim#subdirectory=manimgx"`,
which brings `manimgx` v0.1.1), ManimGX's `examples/`, `ffmpeg`, Node, and Chrome for the browser runs. Outputs go to the
gitignored `.results/`.

| Script | Does |
| --- | --- |
| `scripts/decode.py <file.cmv> [--take <t>]` | Decodes a film; a drawn film is rebuilt into a take |
| `scripts/check.py <original.take> <rebuilt.take \| video.cmv> [samples]` | Pixel comparison against ManimGX's headless render |
| `scripts/run_all.sh <python> <examples> <out.jsonl> <scene>…` | Export, decode and check each scene, one JSON line each |
| `scripts/run_files.py <python> <out.jsonl> <scene.py>[:<import folder>…] …` | The same for every scene class of other scene files (Manim CE code, run through `cmv-manimgx export --ce`), recording the error of each scene that doesn't run. For 3Blue1Brown's ManimGL files, pass `scripts/manimgl` and then the repository root as import folders |
| `scripts/player/decode_bench.mjs <fzstd> <file.cmv>…` | JavaScript decode time and memory (`cmv.mjs` is the reader) |
| `scripts/player/playback_run.mjs <playwright> chrome <page> <name>…` | Plays a page in Chrome and measures its processes. Pages: `film` (a video film from `.results/cmv/<name>.cmv`, WebCodecs), `playback` (a take from `.results/takes/<name>.take`, ManimGX's WebGPU player), `video` (`.results/takes/<name>.mp4` in a `<video>` element) |
| `scripts/iterate-gpu/` (`bun gen.ts > shaders.json`, then serve the folder and open `index.html`) | The iterate fractal kernel's GPU time per step (powers, ÷, exp, sin…) at 2,000 iterations and three sizes, with each pipeline's creation time: the cap's weights (`reports/2026-12-03-iterate-gpu-cost.md`). It times the single-pass shader: since the batched refinement (`reports/2026-12-03-fractal-refine.md`) the shaders carry an advance step and state, so rerun it from commit 3ebc2c691 |
| `scripts/fractal-refine/run.mjs <playwright> <base url> harness <out> [save\|compare]` (or `app <out>`) | A live fractal's settle against the app's dev server with mocks, headless Chrome with WebGPU: each fractal of "Live fractals" and "Live fractals 2" and a heavy step near the GPU cap in Capy's own `FractalLayer` (`index.html`, `harness.ts`) at 1920×1080 and a phone's size, or "Live fractals 2" dragged in the file viewer; the time from the last move to the first and final picture, each batch's GPU time, the state's storage, frame gaps (`probe.js` records the page's WebGPU work); `save` keeps the final pictures, `compare` diffs against them (`reports/2026-12-03-fractal-refine.md`) |
| `scripts/compare_forms.py <scene.drawn.cmv> <scene.video.cmv>` | Each second of one scene in both forms (`cmv-manimgx export --form drawn` and `--form video`): bytes drawn and as video, which is smaller, and the per-second floor a film switching form could reach |
| `scripts/player/film_memory_dump.mjs <playwright> <base url> <seconds> <film>` | Plays one film in the app's file viewer, then prints Chrome's memory-infra dump by process and allocator (`DEPTH=`, `MATCH=` narrow it) |
| `scripts/player/film_gpu_ledger.mjs <playwright> <base url> <seconds> <film.cmv>` | Plays one film in the app's file viewer and books every buffer and texture ManimGX's engine makes (label, size, until destroyed or collected), its uploads, the take it is fed and its WebAssembly memory, a line a second; then forces a collection (`DUMP=1` adds memory-infra dumps, `BASELINE=1` one before the film, `SCALE=2` a 2× screen) |
| `scripts/player/film_bench.mjs uat <runs> <seconds> <film.cmv>…` (run with `node --env-file=deploy/.env.uat`), or `… preview <preview folder> <runs> <seconds> <film.cmv>…` | A film in the app's own viewer: ms from opening it to its first picture (read link, download, engine) and, while it plays, draws a second, each draw's ms and the gaps between them (`film_probe.js` records in the page). `uat` signs in as the owner test account, uploads each film to the fixture workspace and moves it to the trash after; `preview` serves the standalone build of the player (below, or an installed cmv-manimgx's `cmv_manimgx/preview`) with the films, no account or network, at `SLOW=<KB a second>` if set (`reports/2026-12-10-open-wait-and-fps.md`) |
| `scripts/variant.py <flags> <scene.py> <out.cmv> [--take <original.take>]` (the exporter's Python) | One scene's drawn film under a changed coding, flags joined by `+`: `base`, `19` (zstd level 19), `planes` (residuals as byte planes), `grid` (records' floats as integers on a 1/65,536 grid); those two are sizes only, not films a reader takes. `round` rounds the records to that grid but stores them as the format does, a film every reader takes, for `check.py` to say what `grid` would look like |
| `scripts/image_track_take.py <film.cmv> [frames]` | What a video film's frames would weigh as take TEXTURE arrays (an image track, as `take.ts` codes one) against their H.264 |
| `scripts/player/note_films_run.mjs <playwright> <base url> <seconds per film> <film>…` | A note holding several films in the app (dev server with mocks): puts the films from `.results/notefilms/<film>.cmv` in a note, plays each in turn, then waits at the top and forces a collection, sampling each Chrome process's macOS footprint and the engine's WebAssembly heap |

`scripts/preview/` builds Capy's film player as a standalone page for cmv-manim's `cmv-manimgx
preview` and `inspect` (`bunx vite build -c bench/manim/scripts/preview/vite.config.ts --outDir
<cmv-manim>/manimgx/src/cmv_manimgx/preview`): `FilmView` and `FilmPlayer`, the film worker, the
engine frame and the vendored engine, React and the app's Tailwind CSS, English only, its theme
the system's light or dark. It plays `?film=` and polls `?watch=` (the preview server's
`{version, error}`); `window.capyFilm` is inspect's hook (`ready`, `show(time, sliders)`, `box`). It
writes a NOTICE naming the Capy commit; cmv-manim releases the build under its MIT license.

`fixtures/live/` holds the scenes behind the mock workspace's live-slider films
(`src/mocks/fixtures/films/live_*.cmv`): `live_demo.py` (`LiveDemo`, "Slide a"),
`live_kinds.py` (`LiveKinds`, a slide per kind and per known limit; `LiveNoSlides`) and
`live_rungs.py` (`LiveRungs`: an implicit curve, a vector field, streamlines; `LiveSurfaces`: a
surface coloured by height, a parametric surface) and `live_styles.py` (`LiveStyles`: style
trees and a number showing an area; a field coloured by length) and `live_designs.py`
(`LiveDesigns`: an L-system tree and Koch snowflake, an IFS fern) and `live_fractals.py`
(`LiveFractals`: a Julia set, a Mandelbrot zoom, Newton's basins, a colour field). Export one with
`cmv-manimgx export fixtures/live/live_kinds.py LiveKinds --form drawn -o live_kinds.cmv`.

The pages need `bench/manim` served on port 8765
(`python3 -m http.server 8765 --directory bench/manim`). The `playback` page also needs
ManimGX's web engine in `.results/web/`: `engine.js`, `engine.wasm` and `font0..23.bin`, from
`manimgx._engine.web()`.
