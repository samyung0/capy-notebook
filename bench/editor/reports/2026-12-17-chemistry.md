# Chemistry equations, structures and editor image costs

17 December 2026, Capy base `0ed7a31ab`. This is a feasibility measurement. The trials ran in disposable containers and a standalone browser page. No deployment, server configuration change or application dependency.

## Recommendation

- Keep chemical equations as editable formulas. Convert short chemistry notation into supported LaTeX on the author’s device. Show the typeset result and keep the coefficients the author entered. No upload, automatic balancing or thumbnail is needed for the formula itself.
- Render structures on the author's device or in an external agent. Save a single 1440 × 720 image per view using the normal editor compressor. The [server trial](#single-still-and-webp) peaked at 116 MiB per child, so we removed the prototype chat tool before deployment.
- Keep the saved image for grading, offline display and locked questions. A live model needs a separate permission and storage design. Existing canvas drawing still applies to any question board containing these items.

## Which server does work?

An editor asset and a searchable source file take different paths. [MCP uploads](../../../server/internal/mcpserver/guides/uploads.md) use the destination material ID to attach an image. [Go upload completion](../../../server/internal/httpapi/editor_assets.go) reads the image back, checks its signature and dimensions, and finalizes the asset. [The thumbnail helper](../../../server/internal/httpapi/editor_asset_thumbnails.go) starts background work for content images in up to two concurrent batches and skips a batch when full. The 480 px JPEG serves the Embeds list. No parser, OCR, embedding job or new chemistry process is required for these uploads. Uploading a searchable file instead would have different costs.

The ingest host was the **test machine** for both Go and renderer trials. In the app the Go work runs on an API host. Network, storage I/O, database, queueing, full board drawing, grading and searchable file ingest are outside these timings.

## What was measured

Linux x86-64, AMD EPYC 9645 guest, containers limited to one CPU. Each row uses a fresh process. Eight warmups followed the first render. Each structure case made 80 measured renders rotating among aspirin, caffeine, butan-2-ol and benzoic acid, or repeating one ethanol oxidation for the reaction case. For each size the Go trial used the first exported structure (aspirin). CPU columns are process CPU per operation. Cold time covers library imports and the first draw, excluding process and container startup. Process peak RSS includes runtime and libraries. It is neither per-image RAM nor an estimate of steady-state usage.

### Native Python RDKit with Cairo

| Input | First draw incl. imports | Warm wall p50 / p95 | Render CPU | Peak RSS | Current thumbnail CPU | Render + thumbnail CPU estimate |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Molecule 720 × 360 | 294 ms | 7.6 / 8.4 ms | 7.4 ms | 75 MiB | 10.0 ms | 17.4 ms |
| Molecule 960 × 480 | 271 ms | 12.2 / 13.6 ms | 12.0 ms | 76 MiB | 13.9 ms | 25.9 ms |
| Molecule 1080 × 540 | 279 ms | 14.6 / 17.3 ms | 14.8 ms | 76 MiB | 18.3 ms | 33.1 ms |
| Molecule 1440 × 720 | 346 ms | 24.5 / 28.2 ms | 24.9 ms | 78 MiB | 24.6 ms | 49.5 ms |
| Reaction 1440 × 720 | 302 ms | 23.1 / 24.4 ms | 23.1 ms | 78 MiB | 24.8 ms | 47.9 ms |

The last column adds two separate measurements, with rounded inputs. The 960 case ran in the [second trial](2026-12-17-ingest/box.txt), the other rows in the [first](2026-12-17-ingest/native.txt). RDKit metadata embedding was disabled. The first PNG was checked for text chunks. This trial measures cost without verifying every chemical depiction.

### Node, RDKit.js and resvg

| Molecules | Paced warm CPU | Peak RSS with 15 ms gap | Peak RSS in a tight loop |
| --- | ---: | ---: | ---: |
| 720 | 8.8 ms | 212 MiB | 248 MiB |
| 1080 | 13.4 ms | 300 MiB | 391 MiB |
| 1440 | 18.5 ms | 397 MiB | 502 MiB |

At 1440 the paced run started around 140 MiB RSS after the first frame. Yielding reduced peak memory in this run. The batch ran close to its 512 MiB container limit. This does not establish a leak or a bounded steady state. The native Python setup used less memory in this trial. The renderers use different versions and rasterizers. The Node measurements do not represent browser RAM.

### Equations

Converting 400 equations with mhchemparser followed by KaTeX HTML generation in Node used about 1.0 ms CPU per equation and 0.38 ms median wall time, with a 0.92 ms p95 in the second run. The browser can do this work locally. No HTML-to-PNG conversion was involved.

The standalone Chromium demo tested combustion, precipitation, equilibrium and a catalyst, including a 360 px layout. I replaced the emitted unsupported `\longrightleftharpoons` with `\rightleftharpoons`. I fed the four expanded LaTeX strings into a temporary board using the Rust [picture comparison harness](../../../collaboration-rs/crates/picture/tests/compare.rs) and inspected the resulting picture. All four drew. This does not establish support for arbitrary mhchem input, raw `\ce` on boards or full edit round trips in every destination. Test those separately before integration.

### Go image work and cheaper thumbnails

5,000 checks and 40 thumbnail operations per fixture, with one Go execution thread. Header checks took roughly 0.005 ms CPU. The existing [thumbnail code](../../../server/internal/assetthumb/assetthumb.go) decodes the PNG, scales with Catmull–Rom, composites onto white and encodes JPEG. For three browser-rendered 1440 px images this used 25–26 ms CPU and about 15.2 MiB allocated per operation. Allocations measure total heap traffic, not live memory.

I tested two alternatives for the list thumbnail, leaving the approved full-size image intact. Approximate bilinear scaling made the test outlines visibly jagged. For opaque PNGs with exact size ratios, averaging each square of pixels retained smoother lines in the three inspected images. It took 8.1–8.2 ms and about 4.5 MiB of allocations at 1440 px. For native aspirin at 960 px it took 5.5 ms and 2.3 MiB versus 13.9 ms and 9.4 MiB with the existing code. This experiment does not cover transparency, orientation, cropping or arbitrary dimensions. Before any change, compare a broader set of small text, drawings and photos and measure actual upload traffic.

## Reproduce

Use the [trial scripts](../scripts/chemistry/) in a disposable scratch directory, with separate output folders for each renderer. The first PNG of each case is written into the working directory. Do not include user files.

1. Copy `asset.go` into a scratch Go module named `github.com/samyung0/capy-notebook/server/trial`. Use Go 1.26.12, require `github.com/samyung0/capy-notebook/server@v0.0.0` and replace that module with the absolute checkout server directory. Build with `CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -mod=mod -o thumb asset.go`.
2. In the isolated Python 3.11.18 pipeline image, install wheels for rdkit 2026.3.3, numpy 2.3.5 and pillow 12.2.0 in temporary storage. Set `OPENBLAS_NUM_THREADS=1`. Run `python native.py molecule 960` and repeat at the other widths. Run `python native.py reaction 1440`. The container allowed 768 MiB including temporary package files.
3. In Node 22.24.0 use mhchemparser 4.2.1 and @resvg/resvg-js 2.6.2 with `RAYON_NUM_THREADS=1`. Place KaTeX 0.19.1's katex.min.js and @rdkit/rdkit 2026.9.3's RDKit_minimal.js and RDKit_minimal.wasm beside trial.mjs in a CommonJS package directory. Run `node trial.mjs equation`, `node trial.mjs molecule 1440 paced` and `node trial.mjs reaction 1440 paced`. Repeat at the listed widths. Omit paced for the tight loop. See [batch](2026-12-17-ingest/linux-results.txt) and [paced](2026-12-17-ingest/linux-paced.txt) output. The two extra RSS figures on paced-run headings are first and final RSS in KiB.
4. Run `./thumb molecule*.png reaction1440.png` for each renderer. For the optional visual comparison, use `SAVE_THUMBS=1 ./thumb molecule1440.png` on opaque, landscape PNGs with integer scale. Additional browser examples used the same molecules and reaction as the standalone [feasibility trial](../../../artifacts/2026-12-17-specialist-embeds.md).

For the original thumbnail baseline use `f918b0d2a`. Later versions of `assetthumb.Make` include [the measured fast path](2026-12-17-editor-thumbnails.md). Chat uses disposable processes for isolation, so budget for a cold draw on each new input.

## Retired PNG chat prototype

After integration I repeated the isolated Linux trial with the same image and wheels, one CPU, a 768 MiB container and the Python prototype from `55a1652df`. I called `await pipeline.retrieval.chemistry.render(smiles, width)` five times per case with a fresh child each time, timing each call with `time.perf_counter()`. This bypasses the per-turn reuse in the tool. The measurements include process startup, confinement and imports. No storage, quota transaction or thumbnailing ran in these calls.

| SMILES | Width | Wall time (ms) | PNG (bytes) | Peak child RSS so far (KiB) |
| --- | ---: | --- | ---: | ---: |
| `CC(=O)Oc1ccccc1C(=O)O` | 960 | 594, 565, 524, 557, 559 | 28469 | 86056 |
| `CCO.O=O>>CC(=O)O.O` | 1440 | 580, 565, 551, 582, 563 | 25802 | 87632 |

RSS is the cumulative maximum from `getrusage(RUSAGE_CHILDREN)`. In that prototype each retrieval process serialized the child draws. The measurements describe a single caller, with contention unmeasured.

## Browser modules

An isolated minified Vite 6.4.6 build of `src/features/chemistry/render.ts` on the Mac, with ES workers and the application's source and Paraglide aliases, produced these sizes. Counts use Node gzip on each build output, before CDN compression. Production chunk splitting can change them.

| On-demand module | Bytes | Gzip bytes |
| --- | ---: | ---: |
| mhchemparser | 35306 | 8809 |
| 3Dmol | 629204 | 183810 |
| 2D structure worker | 66273 | 23208 |
| RDKit WASM | 7493201 | 2439042 |

The 3D viewer takes the model from the document. Opening it does not start the 2D worker. A saved still alone requires neither engine.

## Single still and WebP

17 December follow-up. One full-size image is stored per placement. An eligible list thumbnail is a separate 480 px wide JPEG. The browser passes a temporary PNG to its usual image worker. The worker tries WebP at quality 85, keeps a smaller original and follows the normal image fallback when a codec is unavailable. Chromium tests checked a 360 px model import's WebP PUT and a quiz reaction's saved dimensions.

### Retired chat prototype on Linux

The prototype at `b1450b679:pipeline/pipeline/retrieval/chemistry.py` ran in a disposable, read-only, single-CPU ingest container with 768 MiB memory, RDKit 2026.3.3, NumPy 2.3.5 and Pillow 12.2.0. Call `asyncio.run(chemistry.render(smiles))` five times per row, bypassing turn reuse. Measure elapsed time around each call and child CPU and peak RSS with `resource.getrusage(resource.RUSAGE_CHILDREN)`. This includes launching the sandbox and importing the libraries. It excludes model inference, the parent process, upload and thumbnail. Compare against three runs per row at the previous 1440 px setting.

| Input | PNG bytes | WebP bytes | Median PNG CPU | Median WebP CPU | Median WebP elapsed |
| --- | ---: | ---: | ---: | ---: | ---: |
| Aspirin `CC(=O)Oc1ccccc1C(=O)O` | 47,791 | 11,888 | 516 ms | 664 ms | 669 ms |
| Reaction `CCO.O=O>>CC(=O)O.O` | 25,802 | 6,104 | 508 ms | 716 ms | 723 ms |

Peak child RSS across these examples rose from 85.7 to 116.2 MiB. The prototype allowed one child per retrieval process. It registered the WebP plugin explicitly and released Cairo before encoding. Both outputs matched the prior PNGs in every decoded RGB pixel on the Mac. The test covers two drawings, well below the 100-atom ceiling. The PNG timings earlier in this report measured a different setup, including warm draws.

### Browser images and thumbnails on the Mac

Encode the 1440 × 720 browser examples with libwebp 1.5.0 `cwebp -q 85` or `cwebp -lossless`. The 3D samples were fitted onto white from 1420 × 684 captures. These sizes illustrate the choice of codec. Browser encoders can produce different bytes.

| Example | PNG bytes | Quality 85 WebP bytes | Lossless WebP bytes |
| --- | ---: | ---: | ---: |
| Aspirin | 69,385 | 16,484 | 12,082 |
| Reaction | 40,126 | 8,874 | 4,490 |
| Butan-2-ol | 54,341 | 11,262 | 8,360 |
| Methane model | 68,088 | 7,650 | 36,868 |
| Protein model | 110,702 | 18,986 | 80,244 |

Repeat the Go thumbnail trial above for 40 operations per image on an Apple M1. For lossless WebP aspirin and reaction drawings the opaque 3 × 3 average reduced thumbnail CPU from 17.5–18.8 ms to 7.7–8.0 ms and heap allocations from about 15.2 to 4.5 MiB per call. Quality 85 WebPs decode to YCbCr and keep the general scaler, about 23–25 ms CPU and 12.7 MiB allocated for these samples. Browser imports require no server chemistry process or document ingest.
