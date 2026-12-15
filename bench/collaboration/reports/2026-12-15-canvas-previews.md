# Canvas previews on 15 December 2026

For checking placement, the compact preview cut median drawing CPU by 54%
and peak resident memory by 38% on six image-free boards. Both sizes cover
the same area. Use full resolution for reading fine marks and labels.

| Median per child | 1568 × 980 | 784 × 490 |
| --- | ---: | ---: |
| CPU, user + system | 32.64 ms | 14.95 ms |
| Elapsed | 35.77 ms | 17.37 ms |
| Peak RSS | 26.30 MiB | 16.40 MiB |
| WebP bytes | 34,189 | 18,176 |

Each of two runs made five measured pairs per board, alternating order after
one warmup pair. The 120 samples used fresh release children on an Apple M1
running macOS with other builds active. Each received the same initial board
and fixture elements within a pair. Median CPU fell for every fixture in
both runs. Times include process startup, reading, drawing and encoding.
See [run one](2026-12-15-mac/preview-1.csv) and [run two](2026-12-15-mac/preview-2.csv).

This does not measure transport, permissions, live crops, gateway memory or
queueing. A repeat of an unchanged image-free crop can skip the child after
the access and live board reads. No cache hit rate is assumed. Both sizes
keep the same admission and memory limits. Keep the heavy call charge
unchanged until mixed traffic on Linux shows headroom.

## Pictures

An additional [single sweep](2026-12-15-mac/pictures.jsonl) of the existing
asset benchmark bypassed admission. For 10 and 16 distinct placements of
a 2400² JPEG the full child used 46 and 47 MiB peak RSS. With 16-bit RGBA
PNGs the readings were 444 and 669 MiB, even though each file was only
57,577 bytes. macOS does not enforce the Linux data limit and these RSS
readings vary with allocator behaviour. Keep the ten-picture limit pending
the [mixed Linux test](2026-12-13-picture-assets.md). Measure decode work
separately before extrapolating from the image-free boards.

## Reproduce

Run at the repository root with Node dependencies and Python 3. The asset
sweep also needs ImageMagick 7 and /usr/bin/time.

```sh
pnpm run fonts:picture
cargo build --manifest-path collaboration-rs/Cargo.toml --release --locked -p server
node bench/collaboration/scripts/picture-assets/preview.mjs
node bench/collaboration/scripts/picture-assets/draw.mjs
```
