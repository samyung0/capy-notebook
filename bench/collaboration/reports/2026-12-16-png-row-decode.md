# 16-bit PNGs read a row at a time (2026-12-16)

Follows [Linux note bands](2026-12-16-linux-note-bands.md). That change left a
picture note just under the 4,194,304-pixel band threshold copied whole (about
20 MiB with its clip) beside a full 16-bit decode. Its own extra boards peaked
at 92–94 MiB RSS on Linux under the 100 MiB child cap, with no CJK faces
loaded.

## Change

`collaboration-rs/crates/picture/src/kinds/image.rs` reads a 16-bit PNG with
the `png` crate one row at a time, narrowing each row to 8-bit RGBA as it
arrives (the same `round(v × 255 / 65535)` as before). The only picture-sized
buffer is the 8-bit result: 22 MiB for a 2400² RGBA16 file instead of 44 MiB.
Interlaced files are laid out pass by pass, tRNS and EXIF orientation are kept,
and every other file goes through `image` as before. The output pixels are
identical (`sixteen_bit_pngs_read_by_rows_as_whole`). No limit or threshold
changed.

## Where the threshold falls

Measured on the child with a temporary print of each note copy's size
(full-size preview, device scale 2, one 2400² picture in the note):

| Note | Width | Copy (px) | Pixels | Painted |
| --- | --- | --- | --- | --- |
| Bench (English, 3 paragraphs) | 920 | — | below 960's | whole |
| Bench (English, 3 paragraphs) | 960 | 1,920 × 2,182 | 4,189,440 | whole |
| Bench (English, 3 paragraphs) | 980 | 1,960 × 2,222 | 4,355,120 | bands |
| Test (Chinese heading + 3 paragraphs) | 940 | 1,880 × 2,226 | 4,184,880 | whole |
| Test (Chinese heading + 3 paragraphs) | 950 | 1,900 × 2,246 | 4,267,400 | bands |

The earlier report's 920 and 960 boards were both whole, so its "either side
of the threshold" comparison compared the whole-copy path with itself. The
generator (`scripts/picture-assets/draw.mjs`) now writes 960 and 980.

## Memory (Apple M1, debug build, `peak memory footprint`)

Decoding one 2400² RGBA16 PNG (a 40.7 MB file read into memory first):

| Decode | Peak |
| --- | --- |
| Before (whole buffer, narrowed in place) | 89.2 MB |
| Rows | 66.2 MB |

Boards from `the_heaviest_boards_draw_under_the_cap`, drawn by the child with
the row decode:

| Board | Peak |
| --- | --- |
| Answer over the nearly 8 Mpx note, ten 16-bit files | 73.8 MB |
| Chinese note under the band threshold, ten 16-bit files | 92.6 MB (88.3 MiB) |
| Realistic board | 61.5 MB |
| Ten 16-bit pictures on the surface | 53.4 MB |
| Answer over parts, one photo | 66.3 MB |

The same boards with the old decode reached 470–512 MB on macOS, because its
allocator keeps the 44 MiB buffers after they shrink to 22 MiB. Linux, where
the cap applies, measured them at about 93 MiB before this change; those
macOS figures do not say anything about Linux.

## Not measured here

- Linux RSS for the Chinese board. CI's collaboration job runs
  `picture_child.rs` on Linux under the 100 MiB `RLIMIT_DATA`, which is the
  pass or fail check. A Linux run of the bench runner (`linux/main.go`) on
  `extra-960-0.bin` and `extra-980-0.bin` would give the margin.
- The Chinese board keeps about 12 MiB of margin on the Mac figure. If Linux
  shows less, the next step is to band picture notes earlier (a smaller
  `with_image_max`), which needs a decision on the new value.
