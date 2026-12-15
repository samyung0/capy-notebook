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

After an [initial full-size sweep](2026-12-15-mac/pictures.jsonl),
[three paired runs](2026-12-15-mac/paired.csv) per case repeated the
asset benchmark, reversing order in the middle pair. The script feeds
distinct placements directly to the child, bypassing admission. Each
row gives the median per size. CPU from /usr/bin/time is rounded to
hundredths of a second for user and system time.

| Input per placement | Count | CPU full → compact (s) | Peak RSS full → compact (MiB) |
| --- | ---: | ---: | ---: |
| 600² JPEG | 10 | 0.03 → 0.02 | 25 → 15 |
| 2400² JPEG | 10 | 0.19 → 0.19 | 47 → 38 |
| 2400² JPEG | 16 | 0.31 → 0.30 | 47 → 38 |
| 2400² RGBA16 PNG | 10 | 0.80 → 0.80 | 444 → 435 |
| 2400² RGBA16 PNG | 16 | 1.32 → 1.30 | 696 → 653 |

Compact output leaves the input decoding work in place. Even the largest
PNGs here were only 57,577 bytes compressed. An aggregate download limit
alone cannot bound their decoded cost. macOS does not enforce the Linux
data limit and RSS varies with allocator behaviour. Keep the ten-picture
limit pending the [mixed Linux test](2026-12-13-picture-assets.md).

## Reproduce

Run at the repository root with Node dependencies and Python 3. The asset
sweep also needs ImageMagick 7 and /usr/bin/time.

```sh
pnpm run fonts:picture
cargo build --manifest-path collaboration-rs/Cargo.toml --release --locked -p server
node bench/collaboration/scripts/picture-assets/preview.mjs
node bench/collaboration/scripts/picture-assets/draw.mjs

# draw.mjs clears the parent environment before each draw.
compact=$(mktemp)
cat > "$compact" <<'SH'
#!/bin/sh
export CAPY_PICTURE_SMALL=1
exec collaboration-rs/target/release/capy-collaboration "$@"
SH
chmod +x "$compact"
node bench/collaboration/scripts/picture-assets/draw.mjs "$compact"
unlink "$compact"
```
