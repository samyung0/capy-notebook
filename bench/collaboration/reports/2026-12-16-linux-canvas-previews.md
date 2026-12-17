# Linux canvas draws on 16 December 2026

A valid-size combination can exhaust the 100 MiB picture child data limit
before today's ten placements. Nine 2400² RGBA16 PNGs of about 1 MiB each
and a large locked note failed in **7/7 full-size draws**, even with a single
worker. All seven compact previews succeeded. A placement preview is therefore
insufficient evidence that the final image can be drawn.

Keep the ten-picture admission limit and heavy call charge while addressing
the full-size failure. Neither a queue change nor a 10 MiB aggregate file
limit would exclude this case. A candidate is painting image-heavy notes in
bands earlier. Verify pixel parity, especially rotated notes, and rerun the
same matrix before changing the limit.

## Reproduction and controls

This followed the [Mac preview measurements](2026-12-15-canvas-previews.md)
and the [mixed Linux test proposal](2026-12-13-picture-assets.md).
The UAT host has two x86_64 vCPUs. A disposable, network-isolated container
ran the deployed collaboration image at `608ca33d6` as its normal user, with
a 384 MiB container limit. Each fresh child retained its Linux sandbox and
100 MiB data limit. The runner enforced five seconds per draw. We sent
synthetic inputs directly over stdin. This excludes admission, gateway and
room work, asset downloads and cold storage. Sixteen placements are a trial
outside admission. No changes to service settings or live boards.

Each of fourteen inputs ran once per resolution alone, followed by three
pairs of concurrent draws per resolution, alternating size order. Across
[196 draws](2026-12-16-uat/picture.csv) all 98 compact draws succeeded.
70 of 98 full draws succeeded. All 28 exits reported the same allocation
failure for 46,080,000 bytes, the size of one 2400 × 2400 × 8-byte decode.
The longest successful draw was 3.45 s. The response hash was consistent
at each input and resolution. Failed rows have the hash of empty stdout.

The mixed boards place one picture inside the locked note and the rest on
the surface, with a separate answer note. The note at width 1300 follows
the near-8-megapixel case in `picture_child.rs`. The test uses distinct IDs
with repeated image bytes. The textured PNGs add noise to the first rows
to increase file size while retaining the same dimensions and bit depth.

| Textured PNGs | Combined files | Note width | Full successes | Compact successes |
| --- | ---: | ---: | ---: | ---: |
| 8 | 7.91 MiB | 1300 | 7/7 | 7/7 |
| 9 | 8.90 MiB | 1300 | 0/7 | 7/7 |
| 10 | 9.89 MiB | 1150 | 0/7 | 7/7 |
| 10 | 9.89 MiB | 1300 | 0/7 | 7/7 |
| 10 | 9.89 MiB | 1450 | 7/7 | 7/7 |
| 16 | 9.59 MiB | 1300 | 0/7 | 7/7 |

The larger note at width 1450 passes the 8,388,608-pixel whole-copy
threshold in `picture/src/paint.rs` and takes the banded path. Peak full
RSS in the concurrent runs was 82.17 MiB, compared with 107.73 MiB for
the width-1300 note with only eight files. RSS includes file-backed pages
outside the data limit. It cannot be compared directly with RLIMIT_DATA.
The child also retains stdin in a growing byte buffer. The 8-to-9 change
crosses 8 MiB of input. Buffer capacity was not instrumented.

## Cost under two concurrent draws

Medians per child for the six concurrent observations at each resolution.
The untextured 2400² pictures are gradients of 66,156 bytes (JPEG) or
57,577 bytes (PNG). Each mixed board below uses the 1300-wide note.

| Input | Count | Full elapsed (ms) | Compact elapsed (ms) | Full CPU (ms) | Compact CPU (ms) |
| --- | ---: | ---: | ---: | ---: | ---: |
| JPEG on surface | 10 | 387 | 425 | 370 | 357 |
| JPEG mixed | 10 | 848 | 826 | 792 | 733 |
| JPEG mixed | 16 | 1037 | 952 | 961 | 875 |
| PNG on surface | 10 | 1736 | 1814 | 1580 | 1609 |
| PNG mixed | 10 | 2034 | 1781 | 1847 | 1685 |
| PNG mixed | 16 | 3319 | 3170 | 3007 | 2821 |

## Repeat

Use Node with the repository dependencies, ImageMagick 7 (tested on
7.1.1-43 Q16-HDRI) and Go 1.26. The file sizes depend on the encoder.
Run from the repository root and use a newly created input folder.
The Linux runner reads only its fixture files and the image's own binary
and fonts. Set IMAGE to the collaboration image on a Linux Docker host.

```sh
b=bench/collaboration/scripts/picture-assets
dir=$(mktemp -d)
CAPY_PICTURE_INPUT_DIR="$dir" node "$b/draw.mjs"
GOOS=linux GOARCH=amd64 CGO_ENABLED=0 go build -o "$dir/measure" "$b/linux/main.go"
# On the Linux host, with dir pointing at the transferred folder
chmod 755 "$dir" "$dir/measure"
chmod 644 "$dir"/*.bin
docker run --rm --network none --read-only --cap-drop ALL \
  --security-opt no-new-privileges --memory=384m --memory-swap=384m \
  --pids-limit=64 --cpu-shares=128 \
  --mount type=bind,src="$dir",dst=/bench,readonly "$IMAGE" \
  sh -c 'exec /bench/measure /bench/2400-*-10*.bin /bench/2400-*-16*.bin /bench/textured*.bin /bench/control*.bin'
```
