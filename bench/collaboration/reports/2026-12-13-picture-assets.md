# Drawing pictures with 10, 16 and 20 assets

Keep the current ten for now. The existing disk cache takes the bucket out
of repeat draws. Raising the count alone also raises the maximum transfer,
the number of parallel downloads, the request's memory charge and the pixels
decoded in the child. A small compressed file can still expand to 5.76 million
pixels. The measurements here bypass admission to look at each cost separately.

## Gateway reads

Apple M1, 8 GiB, Go 1.26.12. Five batches per case with the real
`assetcache` directory and a synthetic source that waits 40 ms per GET then
serves from memory. Each batch starts all reads concurrently as
`boardpictures.Pictures.Files` does. A pair of draws shares all its paths.
Cold batches have new paths. Warm batches have all files on disk. Neither
case includes database, TLS, network throughput or JSON costs. MB allocated
is cumulative Go allocation per batch, not peak memory.

| Cold files per draw | Draws | GETs before → after | MB allocated before → after | ms before → after |
| --- | ---: | ---: | ---: | ---: |
| 10 × 128 KiB | 1 | 10 → 10 | 3.05 → 1.43 | 48 → 53 |
| 10 × 128 KiB | 2 | 20 → 10 | 6.09 → 1.43 | 63 → 51 |
| 10 × 1 MiB | 1 | 10 → 10 | 22.31 → 10.60 | 53 → 58 |
| 10 × 1 MiB | 2 | 20 → 10 | 44.61 → 10.60 | 56 → 53 |
| 16 × 1 MiB | 2 | 32 → 16 | 71.37 → 16.96 | 68 → 60 |
| 20 × 1 MiB | 2 | 40 → 20 | 89.21 → 21.19 | 96 → 59 |

All warm batches issued zero GETs on both versions. One draw of 10, 16 or
20 files of 1 MiB averaged 4, 13 and 10 ms respectively after the change
(2, 5 and 6 ms before). The Mac also ran multiple builds, so timing differences
of a few milliseconds are noisy. There is no evidence that a bigger disk
cache would speed up these warm reads. No production hit rate was measured.

The cache now sizes its buffer from each asset row and still checks actual
length. Readers of the same object share one in-flight read. Distinct paths
still need one GET each when cold. Canceling a waiter leaves the read alone.
A canceled owner can release a remaining caller to fetch for itself. The
reaper still invalidates active fills before a deleted object can be installed.

## Drawing

Fresh processes, three alternating pairs per case, direct child protocol
with distinct IDs and a repeated ImageMagick gradient at a grid of positions.
The 600² JPEG was 7,420 bytes, the 2400² JPEG 66,156 bytes and the 2400²
16-bit RGBA PNG 57,577 bytes. The reference was the existing release binary.
The candidate linked the optimized picture crate (`rustc -Copt-level=3`)
against the same cached release dependencies, with the server entry point
compiled at level 0 to avoid rebuilding the Office engines. This gives a
directional comparison of image work. A repeat for deployment decisions
should use matching release builds on Linux. All 12 pairs of fixture outputs
matched byte for byte on every run, including the one-file controls.

| Files | Count | Median user CPU seconds before → after | Median child peak RSS MiB before → after |
| --- | ---: | ---: | ---: |
| 600² JPEG | 10 | 0.07 → 0.06 | 26 → 28 |
| 600² JPEG | 16 | 0.10 → 0.08 | 24 → 29 |
| 600² JPEG | 20 | 0.12 → 0.09 | 27 → 29 |
| 2400² JPEG | 10 | 0.52 → 0.32 | 44 → 47 |
| 2400² JPEG | 16 | 0.84 → 0.50 | 44 → 47 |
| 2400² JPEG | 20 | 1.01 → 0.61 | 45 → 47 |
| 2400² RGBA16 PNG | 10 | 1.04 → 1.08 | 290 → 252 |
| 2400² RGBA16 PNG | 16 | 1.72 → 1.72 | 363 → 298 |
| 2400² RGBA16 PNG | 20 | 2.15 → 2.16 | 267 → 193 |

The fast path expands RGB8 directly and skips alpha premultiplication for
opaque formats. User CPU fell by about 40% on large JPEGs. The RGBA16 path
does the same work as before. Child RSS includes the executable and varied
substantially under memory pressure. macOS does not enforce the Linux
100 MiB data cap. These measurements do not justify reducing it. The 16-file
PNG draw took 4.42–7.02 s wall time after the change on this busy machine,
crossing the service's five-second deadline. The benchmark allows 20 s.

The parent now writes the same framing through a buffered pipe from the
existing board and file slices. This removes a second contiguous copy of
those inputs, up to 10 MiB of files per active draw at today's limit, plus
the board and framing. This is a code-level buffer bound, outside the child
measurements. The parent still reserves twice the incoming body before
reading, because the wire bytes and parsed base64 strings overlap.

## Proposed next test

Trial **16 placements, 1 MiB per file and 10 MiB aggregate per draw**,
keeping at most ten concurrent downloads per draw. Films stay out of
question and answer drawings.
An aggregate limit preserves the present worst case of about 13.3 MiB
base64 before the board and metadata. Raising just the count to 16 would
allow 21.3 MiB of base64. Even an ideal shared 100 Mbit/s link takes about
0.84 s for 10 MiB and 1.34 s for 16 MiB before latency and contention.
Publishing shares five seconds of I/O across checks, downloads and uploads.

Before shipping that change, check the byte sum both from rows before
fetching and on actual transferred inputs. Keep the request bound independent
of placement count and make the same limits visible to people and agents.
Measure two simultaneous mixed draws on the Linux target under the existing
deadline and data cap, including a note near its pixel limit, locked question
content beneath a sample, large 16-bit PNGs, and cold object storage. If
these time out, try a decoded pixel budget before increasing the count.

## Reproduce

Run at the repository root with Go, ImageMagick 7 (`magick`), Node dependencies,
the picture fonts, a release binary and BSD or GNU `/usr/bin/time`.

```sh
bench/collaboration/scripts/picture-assets/run.sh
pnpm run fonts:picture
cargo build --manifest-path collaboration-rs/Cargo.toml --release --locked -p server
node bench/collaboration/scripts/picture-assets/draw.mjs
```

The Go script uses an overlay to put its benchmark in the cache package.
For the pre-change checkout omit the `int64(size)` argument to `cache.Read`
in the benchmark. For a paired draw run pass two absolute binary paths
to `draw.mjs` and reverse their order on the second of three runs. The
script reports each output digest and resource readings, and stops on a
difference.
