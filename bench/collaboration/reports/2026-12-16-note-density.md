# Note density in server drawings · 16 December 2026

The full-size 1568 × 980 renderer now captures each note at 1.5 pixels per CSS pixel, down from 2. The 784 × 490 preview still covers the same area. It captures just the visible part of each note, aligned so the four samples of the bilinear filter average one complete 2 × 2 square per output pixel. At ordinary note scale this means about 0.817 capture pixels per board unit. Outside notes, the drawing pipeline is unchanged.

## Visual comparisons

[Side-by-side renders on Apple Silicon](2026-12-16-mac/note-density.png) show the same board before and after. The full-size text is slightly softer. In compact previews, thin strokes in text and formulas remain visible where the old sampler skipped them. Small Chinese characters can still be hard to read at this scale. Use full size to read dense notes.

The browser's Done images stay at 2× device density. Of 28 full-size server fixtures, 23 produced byte-identical PNGs on the Mac. The five with changed pixels are below. Counts use the comparison harness's existing anti-alias tolerance against the same browser images. The new per-fixture budget is the measured count plus the usual 16 pixels. The renderer's own snapshots were refreshed for those five only.

| Fixture | Before | After |
| --- | ---: | ---: |
| Image placeholder | 39 | 135 |
| Formulas in notes | 591 | 1,450 |
| Styled text | 387 | 777 |
| Notes | 538 | 1,526 |
| Mixed scripts | 7,414 | 7,620 |

A separate placement check moved a 580-unit note with English, Traditional Chinese, symbols and numbers through 24 positions. The mean compact WebP grew from 4,061 to 4,813 bytes, and the full-size mean from 12,896 to 14,245. In a sampling experiment we integrated the area of each original capture pixel inside each destination pixel. Of 38,939 pixels with at least one-third black coverage, 3,166 fell to 25/255 or less with the old filter placement. The aligned prototype lost none by this criterion. This measures ink coverage. Reading accuracy was not tested. The final build clips to the original rounded edges. Its ink totals, dark pixel counts and encoded lengths matched the prototype at every position. A separate WebP regression checks a fractional note over a blue rectangle for white fringes.

Review fix: the compact capture now stretches the note's box onto the pixels it covers, as drawImage maps a copy onto its place. The prototype kept the note's fractional offset inside the copy, so an edge pixel the box only partly covered mixed in the copy's white: a lighter rim on coloured notes (the `notes` fixture's blue border pixel went from #CEDCE5 to #E0E9EE). The box now moves by under half an output pixel, and every output pixel still averages one 2 × 2 square. The compact sizes above were measured before this fix; the full-size picture is unchanged.

Forced 8 MiB strips matched whole copies exactly on the comparison cases (at 1.5 each of these copies fits in one 8 MiB strip, so only the 2 MiB strips cut them), including text enlarged to 4× and notes shrunk to 30%. Forced 2 MiB strips at 30% changed one pixel on each of two rotated notes on the Mac, by at most 5/255 on `notes` and 2/255 on `note-text`. Only these two narrow-strip cases allow one pixel up to 5/255. All other strip comparisons remain exact.

## Linux results

[All 192 draws](2026-12-16-uat/note-density.csv) passed the 100 MiB data limit and five-second deadline. Each version had 56 single-child draws and 40 draws in pairs. The slowest new draw took 1.925 s. Peak RSS across all cases fell from 101.67 to 93.30 MiB. RSS includes file-backed pages outside the Linux data limit. Output hashes were stable for each combination of version, board and size.

Times below are single-child medians in milliseconds before → after. Memory is the maximum per-child RSS across both sizes and both concurrency levels. The sample is small. Differences of a few percent can be shared-host variation.

| Board | Full ms | Compact ms | Peak MiB |
| --- | ---: | ---: | ---: |
| Six paragraphs | 56 → 54 | 40 → 34 | 34.3 → 34.7 |
| Thirty paragraphs | 174 → 146 | 130 → 64 | 50.2 → 41.0 |
| Mixed scripts | 118 → 113 | 77 → 60 | 58.7 → 58.4 |
| Formulas | 75 → 70 | 52 → 33 | 30.1 → 29.6 |
| Rotated image note | 534 → 344 | 486 → 98 | 55.2 → 54.5 |
| Ten pictures, 940 wide | 1,588 → 1,504 | 1,504 → 1,245 | 88.5 → 79.7 |
| Same with both Chinese scripts and emoji | 1,472 → 1,359 | 1,454 → 1,313 | 101.7 → 93.3 |
| Ten pictures, 1300 wide | 1,670 → 1,669 | 1,641 → 1,179 | 82.8 → 82.4 |
| Threshold, 960 wide | 1,532 → 1,537 | 1,563 → 1,451 | 72.5 → 64.0 |
| Threshold, 961 wide | 1,694 → 1,487 | 1,392 → 1,158 | 64.4 → 62.7 |

The temporary full-size sheet uses about 44% fewer pixels. Both whole-copy limits scale by 9/16 to keep previously banded large notes in strips. The picture-note threshold is now 2,359,296 pixels. For the English benchmark layout the 960-wide capture is 1,440 × 1,637 (whole) and the 961-wide capture is 1,442 × 1,638 (strips). The temporary runner used 961; the generator writes 980 (1,470 × 1,667, strips). Without adjusting the threshold, the 1300-wide case would return to a whole copy. On the Mac that cost about 12 MiB more peak heap in a separate trial.

## Method

The two binaries were Linux x86_64 release builds of `7c399e09d` and this change, including the same [PNG row decoder](2026-12-16-png-row-decode.md). A temporary variant of the [Linux runner](../scripts/picture-assets/linux/main.go) alternated binaries and sizes in an isolated, network-disabled UAT container. Each draw started a fresh sandboxed child with the server fonts. The first four cases used four solo rounds, the others two. All ended with one round of two simultaneous children per size and binary. These direct renders exclude admission, downloads, room work and network latency. The results support keeping the existing picture and rate limits.

The short note starts at (12, 12) and the long one repeats its paragraphs five times at width 1120. Scripts and formulas use the `scripts` and `note-latex` fixtures. The 17° note is 1300 wide and holds one 1200 × 800 gradient PNG. The ten-picture cases use the [generator's](../scripts/picture-assets/draw.mjs) 1,036,840-byte 2400² 16-bit textured PNG under ten IDs, one in a locked question note with three paragraphs and nine on the surface, with an answer alongside. The two threshold cases vary the width of the generator's English note. The other image cases use Traditional Chinese in regular and bold, with Simplified Chinese in both weights and an emoji added for `mixed`.
