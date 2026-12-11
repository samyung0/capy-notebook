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
the app a read link's 0.7–1.1 s comes before these.

**In the deployed app** (UAT at f8f369a4e, 2026-12-11 01:50 local, `uat-open-after.jsonl`, three
opens each; before = section 1's runs):

| Film | First picture before | First picture after | After the first bytes, before | After the first bytes, after |
| --- | --- | --- | --- | --- |
| Near 10 MiB, drawn 1080p60 | 4.6–10.9 s | 5.9, 2.1, 1.9 s | 3.3–7.8 s | 0.6–1.3 s |
| Menger slice, drawn 2.6 MB | 10.2–10.3 s | 1.0–1.2 s | 6.9–8.7 s | 0.23–0.24 s |
| Circle area, drawn 1.0 MB | 7.2–17.4 s | 1.0–1.2 s | 5.5–16.1 s | 0.23–0.25 s |
| Catenoid, video 1.4 MB | 5.9–8.0 s | 0.8–1.1 s | 4.5–6.2 s | 0.09–0.11 s |

This is not a like-for-like comparison: the bucket answered far faster on this run. The video
film, whose code did not change, took 75–83 ms to download where it took 4.4–6.1 s the day
before, so most of the drop in this table is the link, not the change. What the run does show
of the change: a drawn film's first picture now comes 0.2–1.3 s after its first bytes whatever
its size, with the engine loading from the first bytes on (it used to start after the last),
and the films play at 60 draws a second (Menger's first open froze once for 4.1 s at the
same point as section 2's once-a-browser freeze, which it most likely is). The first open in a fresh page is slower (5.9 s for the first film: 1.6 s for
the link, 2.4 s before the request starts, 1.1 s of engine). A like-for-like figure needs a run
at an hour when the bucket is slow again.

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

Size experiments (`scripts/variant.py`: the exporter run with a changed coding) on the 40
scenes under 30 MiB, 172.4 MB as exported today:

| Change | Needs | All 40 | Median scene | Range | The 12 scenes that are mostly records |
| --- | --- | --- | --- | --- | --- |
| zstd level 19 instead of 9 | The exporter's setting only; readers unchanged | −27% | −19% | −57% to +3% | −7% |
| Level 19, residuals zigzagged and stored as byte planes | A new coding in the format and both readers | −35% | −27% | −73% to +49% | −9% |
| Level 19, records' floats as integers on a 1/65,536 grid | A change to how records are stored, and both readers | −29% | −25% | −59% to −2% | −33% |
| All three | | −37% | −35% | −74% to +49% | −44% |

- **Level 19** is the only one that touches nothing else: its films pass `cmv-manimgx validate` and
  play in the current player (Hopf fibration, Euler identity checked). It costs export time:
  encoding all 40 took 313 s against 108 s (their renders take 352 s), a median 2.6 s a scene
  against 1.5 s, at worst Kuramoto fireflies' 33 s against 3 s. One scene came out 3% larger
  (Lagrange points). Films over 10 MiB: 7 before, 4 after.
- **Byte planes** lose on 7 scenes (small record-heavy ones by 2–10%, Lozenge cubes by 49%), so
  they would be one more coding an array may pick, as the format already picks the smallest of
  four. Picking per scene the smaller of with and without gives −36% (−39% with the grid).
- **Records on a grid.** Records are stored exactly today (float32 bit patterns, differenced).
  What rounding them does to the picture, checked with `check.py` on 16 scenes (`round`: the
  rounded values stored as the format stores them): the worst of 30 sampled frames stays at
  50 dB or more in every scene (50.0–69.6 dB; with exact records 50.9–76.1 dB), typically
  5–15 dB under the exact film, with under 0.1% of pixels more than 8/255 off (Surface plots
  0.36%). A video film is 28–42 dB. Checked at 1280×720 only.

Left to the player instead of stored (not measured here):

- **Every k-th frame of a deforming mesh or point cloud, the rest interpolated.** The largest
  parts are geometry sent again each frame. The 2026-11-26 experiments halved Vortex rings,
  Turing torus and Clifford torus at k = 3 with 0.2 px error; Wave packet failed at k = 2.
- **Arrays that did not change.** A mesh's triangles and UVs are written again with every upload
  as differences that are all zero: no file bytes to speak of, but Hopf fibration's reader
  inflates 172 MB of them (116 MB triangles, 56 MB UVs) against 84 MB of points. A "same as
  before" coding would spare the reader's time and memory, not the file.

Simulating a scene in the viewer stays out, as decided on 2026-11-26.
