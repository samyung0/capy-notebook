# Image-bearing previews and the 16-picture trial

On UAT, all 90 requests passed. The 54 repeated previews returned the same WebP bytes with zero GETs and zero renderer launches. The other 36 requests drew within the 5 s child deadline under the existing 100 MiB data limit. The 16-picture case cost more CPU even with slightly fewer compressed bytes. The results support a 16-placement limit **with** the 10 MiB total and the existing concurrency and rate limits.

## Measurements

[Raw observations](2026-12-16-uat/picture-trial.csv) from one run. Median milliseconds per request, including both sizes. Each row covers three cold and three disk requests per user plus nine hits per user. Gateway memory is the largest observed high-water RSS of one test process across all stages of that row.

| Pictures | Users | Cold reads | Cold total | Disk redraw | WebP hit | Slowest cold total | Gateway MiB |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 10 | 1 | 391 | 1,891 | 1,631 | 13 | 2,077 | 162.5 |
| 10 | 2 | 477 | 2,193 | 1,688 | 14 | 2,453 | 190.6 |
| 16 | 1 | 261 | 2,535 | 2,276 | 12 | 2,553 | 86.9 |
| 16 | 2 | 517 | 2,887 | 2,512 | 20 | 3,052 | 166.9 |

There were 234 cold object reads. The longest file stage took 801 ms. Hits still read and hash the files on disk, allocating about 9.7–9.9 MiB per request. The cache retains only the key and WebP under the existing 32-entry, 4 MiB limit. Go's pooled JSON buffers, garbage collection and input lengths vary, so the lower observed gateway peaks at 16 do not establish a memory saving.

| Pictures | Frame | Draws | Median CPU ms | Slowest child ms | Peak child RSS MiB |
| ---: | --- | ---: | ---: | ---: | ---: |
| 10 | Full | 12 | 1,299 | 1,583 | 93.48 |
| 10 | Compact | 6 | 1,066 | 1,193 | 81.53 |
| 16 | Full | 12 | 1,900 | 2,423 | 93.28 |
| 16 | Compact | 6 | 1,768 | 2,125 | 81.13 |

The renderer's data limit and RSS measure different things. The harness read Linux `VmHWM` in each gateway and sampled it every 10 ms during each child. This can miss a final spike. An initial run also passed 90 requests but used forced GC between groups and inherited pre-exec RSS in `ru_maxrss`. Its timings and memory are excluded here.

## Verification with the gateway change

[Repeat run](2026-12-16-uat/picture-limits.csv) with the new Go code on UAT. The overlay now adds only the benchmark test. All 90 requests passed, all 36 renders matched the trial hashes and all 54 hits skipped the renderer and R2. The run verified deletion of all 52 temporary objects. The live service and Rust parent were unchanged.

| Pictures, two concurrent users | Median cold | Median disk redraw | Median WebP hit | Slowest cold | Gateway peak | Child peak |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 10 | 2,222 ms | 1,685 ms | 14 ms | 3,076 ms | 221.16 MiB | 93.54 MiB |
| 16 | 2,944 ms | 2,440 ms | 20 ms | 3,479 ms | 158.08 MiB | 93.27 MiB |

## Scope

UAT Linux x86-64, two CPUs, collaboration image from `4a54fac2a`. Two users used distinct object paths. Each board had a locked 940-unit-wide note with one image, regular and bold Traditional and Simplified Chinese, emoji, two further paragraphs, a separate answer and the remaining pictures on the surface. Every picture used the same synthetic 2400 × 2400 RGBA16 PNG within its case, stored under independent keys. Ten files were 1,036,840 bytes each and sixteen were 628,459 bytes each. Both cases approach 10 MiB. The trial overlay capped reads at ten at once per draw and checked both declared and actual aggregate bytes.

The measured path starts at Go's `previewCanvas`. It uses fixture rows and a prepared crop, real UAT R2, a separate gateway disk directory, the normal Go JSON/base64 HTTP client and a loopback receiver launching the deployed drawing child with its fonts. The receiver verifies the board JSON and supplies the equivalent prepared Yjs update. Two additional ten-picture controls through the deployed Rust `/internal/boards/question` endpoint matched the WebP hashes at both sizes. The live service still enforced ten during the test.

This excludes MCP transport, real database queries, live room projection, Rust parent memory and queueing, and publishing's other I/O. This focused stress case cannot predict production percentiles or guarantee that all allowed files fit. There is no evidence here for increasing the rate allowance.

## Reproduction

Run from the checkout root with Go, Python 3, ImageMagick 7 and installed JS dependencies.

```sh
p=bench/collaboration/scripts/picture-assets
work=$(mktemp -d)
mkdir "$work/in" "$work/kit"
CAPY_PICTURE_INPUT_DIR="$work/in" node "$p/draw.mjs"
pnpm exec tsx "$p/trial.mjs" "$work/in" "$work/kit"
"$p/trial.sh" "$work/kit/trial"
```

Run the kit only in an isolated UAT collaboration image container. Mount the kit read-only at `/bench`, use it as the working directory, mount an empty writable disk directory at `/tmp`, give the container 820 MiB and run `/bench/trial -test.run='^TestPictureTrial$' -test.v`. Set `TRIAL=uat-pictures` and privately pass only the gateway's UAT R2 `B2_*` bucket, region, endpoint, path-style and credential variables. The test creates 52 synthetic objects under a fresh random prefix, deletes them and checks every deletion. Both runs verified cleanup. The live controls are separate read-only draws of the ten-picture JSON with the PNG under ids p0 through p9.

Each run starts a fresh gateway per picture count and user count. Rounds 0 and 2 are full, round 1 compact. Each round clears the disk cache, draws cold, clears the WebP cache for a disk redraw and repeats three times. Group allocations are cumulative Go allocations during that group. Draw rows are individual children in completion order. Control rows record HTTP elapsed time.
