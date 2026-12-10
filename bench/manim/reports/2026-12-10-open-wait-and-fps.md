# Films: the wait before a film plays, drawn-film frame rates, and what the drawn form could shed (2026-12-10)

Questions (Epo): does a film stream on UAT or download whole before it plays, and how long is
the wait; what frame rate do drawn films hold, in ms and fps; is there data in the drawn form
the format could compress better or leave to the player.

Measured on the Mac (M-series, 8 GB), Chrome with WebGPU, headless, with
`scripts/player/film_bench.mjs`. Raw records are in [`2026-12-10-mac/`](2026-12-10-mac/).

## 1. The wait before a film plays (UAT)

**Films do not stream.** The viewer's worker fetches the whole file and only then reads it
(`film.worker.ts`: `fetch(url)`, `await response.arrayBuffer()`). Nothing on the storage side
needs that:

- UAT's user files are on Cloudflare R2, read through presigned GETs. A `Range: bytes=0-65535`
  read of a film answers `206` with `Content-Range`, and the bucket's CORS (`deploy/r2-cors.uat.json`)
  allows the `range` header and exposes `content-range` to the UAT origin.
- The file is laid out for it: header, an index, then one self-contained chunk per second.

Time from opening a film in an open workspace to its first picture (`uat` target, the owner test
account, films uploaded to the fixture workspace):

| Film | Size | First picture | Read link | Download | Engine, after the download |
| --- | --- | --- | --- | --- | --- |
| Near 10 MiB, drawn, 1080p60 | 10.1 MB | 4.6–10.9 s (4 opens) | 0.7–1.1 s | 3.2–7.4 s | 0.4–1.6 s |
| Menger slice, drawn | 2.6 MB | 10.2–10.3 s (2) | 0.8–2.0 s | 6.2–8.9 s | 0.4–1.3 s |
| Catenoid, video | 1.4 MB | 5.9–8.0 s (2) | 0.8 s | 5.1–7.0 s | none |
| Circle area, drawn | 1.0 MB | 7.2–17.4 s (2) | 0.6–0.7 s | 6.0–15.9 s | 0.4–0.7 s |

- **The download is 60–90% of the wait** and does not follow the file's size: reads from the EU
  bucket to here (the edge answered from Osaka) ran from 65 KB/s to 3.2 MB/s, slowest on a
  film's first reads after its upload. The first byte came 0.4–0.9 s after the request.
- **Each open downloads the film again**: a new read link, no cache hit.
- **The engine loads only once the film's header has been read**, so after the whole download:
  `engine-frame.html`, `engine-frame.js`, `engine.js`, `engine.wasm`, one after another. First open
  1.0–1.6 s, later ones about 0.4 s (two of the four are still asked for again).
- A first open also waits about 0.5 s for the `FilmView` and worker scripts.

**What a film needs before it can show its first second:** the header, the index and chunk 0.
For the 10 MB film that is 288 KB; across the 40 example films under 30 MiB the median is 20.4 KB
and the largest 1.5 MB. Read as it arrives, with the engine loaded beside the download, the
first picture would come about 1.5–2.5 s after the open whatever the film's size (an estimate
from the link, first-byte and engine times above; not built).

Not measured: other networks and places, a phone, a seek past what has arrived.

### Built: drawn films play as they download

Later the same day (branch `claude/films-streaming`; `openwiki/films.md`, "Playing as it
downloads"): the worker reads the response as a stream and feeds the player each second as it
arrives, and the engine loads meanwhile. Video films still wait for the whole file.

First picture (a drawn film's first draw once its first second has reached the player), before
and after, in the standalone build of the player:

| Film | Size | Link | Whole download first | As it arrives |
| --- | --- | --- | --- | --- |
| Near 10 MiB, drawn, 1080p60 | 10.1 MB | UAT's bucket, read directly (3 opens each) | 3.0–5.7 s | 1.2–1.7 s |
| Near 10 MiB | 10.1 MB | 200 KB/s | 52.0 s | 2.0 s |
| Kuramoto fireflies (first second 977 KB) | 18.5 MB | 200 KB/s | 94.8 s | 5.4 s |
| Menger slice | 2.6 MB | 200 KB/s | 13.9 s | 0.7 s |
| Circle area | 1.0 MB | 200 KB/s | 5.7 s | 0.4 s |
| Near 10 MiB | 10.1 MB | 1 MB/s | 10.8 s | 0.8 s |
| Kuramoto fireflies | 18.5 MB | 1 MB/s | 19.5 s | 1.6 s |

The slow links are the bench's own server (`SLOW=<KB a second>`, first byte after 300 ms). In
the app a read link's 0.7–1.1 s comes before these. Not yet measured in the deployed app: the
`uat` target needs this build on UAT.

On a link slower than the film (100 KB/s against the 1080p60 film's 288 KB a second), Play
advances about a film second every three, holding the last frame between; a seek to the middle
at 600 KB/s kept its place for 8 s and then played on from there.

## 2. Drawn-film frame rates

All 48 ManimGX examples were exported drawn (1280×720, 30 fps). 8 are over 30 MiB and were left
out; the other 40, and the 1080p60 film above, were each played for 15 s in the exporter's
standalone build of Capy's player (`preview` target; built from Capy b5d5e0d98, the same player
but for the later WebGPU check). The player draws on every display frame (60 a second here),
whatever the film's own rate, so a 30 fps film's draws alternate a new frame with a cheap
repeat: the median draw is the repeat, the 95th percentile a typical new frame.

- **40 of 41 held 59–60 draws a second.** The one that didn't (Bifurcation Mandelbrot, 44.8) froze
  once for 3.7 s as the first film of a fresh browser; played second, it held 59.7.
- **20 of 41 had no draw over 16.7 ms and no gap over 50 ms.** Median p95 draw: 5.6 ms.
- First picture, local: median 94 ms.

The films with the most heavy draws:

| Film | Size | Draws a second | Draw p50 / p95 / max (ms) | Draws over 16.7 ms | Gaps over 50 ms |
| --- | --- | --- | --- | --- | --- |
| Lorenz attractor | 13.5 MB | 59.0 | 0.4 / 23.7 / 30.7 | 163 | 0 |
| Bifurcation Mandelbrot (played second) | 0.6 MB | 59.7 | 0.3 / 19.2 / 56.8 | 207 | 1 |
| Score diffusion | 2.2 MB | 59.7 | 0.7 / 18.4 / 39.8 | 65 | 0 |
| Menger slice | 2.6 MB | 59.3 | 0.5 / 15.5 / 68.6 | 38 | 4 |
| Sphere packing | 4.8 MB | 59.7 | 0.4 / 16.3 / 33.2 | 24 | 1 |
| Life spacetime | 2.8 MB | 60.0 | 0.5 / 12.2 / 26.8 | 24 | 0 |
| Hopf fibration | 4.7 MB | 59.9 | 0.8 / 4.3 / 55.3 | 13 | 1 |

- **A film's size says little about its draw cost**: the heaviest draws are in a 0.6 MB film; the
  10–23 MB films (Wave packet, Sugihara cylinder, Kuramoto fireflies, Catenoid) draw new frames
  in 7–11 ms.
- At 30 fps a new frame has 33 ms: every film here fits at the 95th percentile. Exported at
  60 fps, Lorenz, Bifurcation and Score diffusion likely would not (p95 over 16.7 ms).
- On UAT the 1080p60 film held 60 fps with draws of 1.1–1.7 ms (median) and 7.8 ms at most.
- **A freeze once a fresh browser:** the first film a newly started Chrome played froze for
  2.5–3.7 s shortly after Play when it holds images (Menger slice twice, Bifurcation once; on UAT
  too, 3.4 s). The same films played later in the same browser did not. The cause was not traced;
  the bench starts Chrome with an empty profile each run, which a returning viewer does not have.

There is no budget or gate for any of this yet. One that these numbers would pass, for Epo's
sign-off: at the film's own frame rate, p95 draw within the frame's time; no gap over 100 ms
after the first second; 58 draws a second or more on a 60 Hz screen.

Not measured: phones, Safari, a Windows GPU, 1080p or 60 fps exports of the heavy scenes, the
8 films over 30 MiB.

## 3. What the drawn form could shed

Bytes by part across the 48 drawn exports (477 MB): meshes 64%, point clouds 10%, colour rows
10%, records 9%, paths 6%. In the 2D explainer scenes (Derivative, Euler identity, Times tables,
Linear maps) records are 88–99% of the file.

Size experiments (`scripts/variant.py`: the exporter run with a changed coding, sizes only, the
results are not films a reader takes):

| Change | Needs | Ten scenes, 54.5 MB | Range |
| --- | --- | --- | --- |
| zstd level 19 instead of 9 | The exporter's setting only; readers unchanged | −23% | 0 to −39% |
| Residuals zigzagged and stored as byte planes | A new coding in the format and both readers | −25% | −39% to +14% |
| Both | | −32% | −45% to +10% |

- The byte planes lose on small record-heavy films (Euler identity +9%, Linear maps +14%), so
  they would have to be one more coding an array may pick, as the format already picks the
  smallest of four.
- **Records on a fixed grid.** Records are stored exactly (float32 bit patterns, differenced). With
  their floats rounded to 1/65,536 and differenced as integers, five 2D scenes came out 10–30%
  smaller, and 23–40% with level 19. Fidelity was not checked: some of the 68 floats may not
  bear rounding, and `check.py` should say before this is believed.

Left to the player instead of stored (not measured here):

- **Every k-th frame of a deforming mesh or point cloud, the rest interpolated.** The largest
  parts are geometry sent again each frame. The 2026-11-26 experiments halved Vortex rings,
  Turing torus and Clifford torus at k = 3 with 0.2 px error; Wave packet failed at k = 2.
- **Arrays that did not change.** A mesh's triangles and UVs are written again with every upload
  as differences that are all zero: no file bytes to speak of, but Hopf fibration's reader
  inflates 172 MB of them (116 MB triangles, 56 MB UVs) against 84 MB of points. A "same as
  before" coding would spare the reader's time and memory, not the file.

Simulating a scene in the viewer stays out, as decided on 2026-11-26.
