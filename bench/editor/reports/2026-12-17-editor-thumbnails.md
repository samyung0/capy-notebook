# Editor thumbnail check on Apple M1

The new Go scaler averages each 2 × 2 or 3 × 3 square for opaque 8-bit RGBA and NRGBA PNGs 960 or 1440 px wide. The full height must divide by the same factor and fit the 960 px thumbnail height. All other inputs use the existing path. This only affects the 480 px JPEG for the Embeds list.

I compiled the [Go trial](../scripts/chemistry/asset.go) against the previous `assetthumb.Make` at `f918b0d2a` and the integrated averaging implementation. Each measurement is process CPU and heap bytes allocated per thumbnail over 40 calls on the same Mac, with GOMAXPROCS=1. See the [chemistry study](2026-12-17-chemistry.md) for build instructions. Compare the `thumbnail` lines in each run. The previous trial's `box` implementation remains an independent output check for these examples.

| Input PNG | CPU before / after (ms) | Allocated before / after (MiB) |
| --- | ---: | ---: |
| Aspirin 1440 × 720 | 20.3 / 8.0 | 15.2 / 4.5 |
| Butan-2-ol 1440 × 720 | 19.0 / 7.6 | 15.2 / 4.5 |
| Ethanol oxidation 1440 × 720 | 19.0 / 7.4 | 15.2 / 4.5 |
| Mixed content 960 × 500 | 17.8 / 12.4 | 9.9 / 2.5 |
| Mixed content 1440 × 750 | 37.0 / 18.5 | 15.9 / 4.8 |

The chemistry inputs came from the browser trial. I also used a Chromium canvas at both scales with 9–15 px text, chemical subscripts, Chinese characters, 0.5–2.1 px diagonal strokes and the Go standard library's video-001.png photo. Comparing list JPEGs visually, thin diagonals changed slightly in sharpness, with the fine strokes, small labels and stereochemical marking still visible. For each of the five inputs the integrated JPEG matched the experimental block average byte for byte. These are local samples, without a production traffic mix, I/O or concurrency measurements.
