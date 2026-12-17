# Earlier bands for large notes with pictures • 16 December 2026

The candidate starts banded drawing above 4,194,304 pixels when a note
contains a picture. This limits a whole note and its clip to about 20 MiB
while a 2400² RGBA16 decode needs another 44 MiB. Notes without pictures
retain the 8,388,608-pixel threshold. The Linux data cap stays at 100 MiB.
Picture count, accepted file sizes, output resolution, slots and rate
charges are unchanged.

## Results

The [previous run](2026-12-16-linux-canvas-previews.md) passed 168 of
196 draws. The candidate passed 196 of 196 within five seconds. All 28
allocation failures were full-size renders. They now complete, including
the cases with nine and ten large files within the current placement limit.
The maximum observed child RSS fell from 107.73 to 82.08 MiB across the
same 196 draws. The slowest candidate draw took 3.29 s.

An added regression test puts one of ten 2400² RGBA16 PNGs inside a locked
question note beneath an answer, with the other nine on the surface. This
test failed against the deployed Linux binary on a 46,080,000-byte decode.
All six Linux child tests passed with the new binary, including the test
that deliberately runs out of memory at 8 MiB.

The mixed cases include a locked note with one picture and an answer note.
The other pictures sit on the surface. Elapsed times below are medians for
the six concurrent full-size draws per case. RSS is the largest per-child
reading among those draws. RSS includes memory outside RLIMIT_DATA.

| Full-size mixed board | Old ms | New ms | Old peak MiB | New peak MiB |
| --- | ---: | ---: | ---: | ---: |
| 8 textured PNGs | 1,783 | 1,593 | 107.7 | 80.0 |
| 9 textured PNGs | Failed | 2,136 | — | 81.2 |
| 10 textured PNGs | Failed | 2,094 | — | 82.0 |
| 16 textured PNGs | Failed | 3,246 | — | 81.9 |
| 10 gradient PNGs | 2,034 | 1,986 | 100.5 | 72.8 |
| 10 JPEGs | 848 | 990 | 78.4 | 56.7 |

The JPEG time above rose, including on a control with no notes. To check for
a regression I alternated the two binaries on the same VM, running one
child at a time, four pairs at each resolution with the order reversed on
alternate pairs. Full-size medians were as follows.

| Ten pictures plus notes | Elapsed ms before → after | CPU ms before → after | Peak RSS MiB before → after |
| --- | ---: | ---: | ---: |
| JPEG | 903 → 834 | 845 → 817 | 78.2 → 56.7 |
| Gradient PNG | 2128 → 2089 | 2001 → 2027 | 99.9 → 72.6 |

This small sample supports a memory improvement. CPU moved by less than
4% in either direction, insufficient evidence for a rate limit change.

The result supports keeping the existing ten-picture limit with the new
rendering path. Sixteen placements bypass normal admission here. A change
to the product limit would still need end-to-end testing with cold object
storage, gateway load and realistic concurrent room traffic.

## Visual comparison

All 196 draws produced exactly the same WebP bytes as the reference. The four
additional boards rendered at both sizes. The two widths near the threshold
and the 90° turn matched exactly (correction, [row decode](2026-12-16-png-row-decode.md):
both of those widths, 920 and 960, were below the threshold and copied whole;
the generator now writes 960 and 980). On the 17° turn, 13 of 1,536,640 decoded
full-size pixels changed by at most 2/255 per channel. At compact size 2
of 384,160 changed by at most 1/255. These are the measured differences
for this case. The existing comparison tolerances are unchanged. Direct
full-size pixel comparisons before encoding gave the same differences on
Linux x86_64 and Apple M1.

## Method

I reused the [Linux inputs and baseline](2026-12-16-linux-canvas-previews.md).
Each of the fourteen boards ran at both sizes once alone, then in three
pairs at each size (196 child processes). The candidate used the same
five-second deadline, 100 MiB Linux data limit, two concurrent workers and
UAT host as the original. Only the release binary changed in the disposable
container. The host ran the deployed services separately. Nothing went
through live rooms, storage or the gateway.

The first ten-picture textured run overlapped a separate pixel comparison.
I paused that comparison and repeated the complete case alone. The table uses
the isolated repeat. [All measurements](2026-12-16-uat/note-bands.csv)
include the overlapping run separately as `overlap`. The four extra boards
ran once at each size. The 32 alternating single-child
measurements are marked `paired-old` and `paired-new`. The earlier
measurements and this pass ran at
different times on a shared VM, so small timing differences are inconclusive.

For image hashes I ran the unmodified binary separately at 160 MiB to make
references even for the cases that exhaust 100 MiB. Every reference that
could previously be made at 100 MiB had the same hash at 160 MiB. The higher
limit applied solely to reference generation. The tests and service keep the
original limit. For raw pixels I compared the previous and new thresholds
before WebP encoding with the same fonts and board on each architecture.

## Repeating the checks

Use the commands in the [baseline report](2026-12-16-linux-canvas-previews.md)
with a release build containing this change. The fixture generator also writes
`extra-*.bin` for widths 960 and 980 around the new threshold and for the
17° and 90° turns at width 1300. Include those files in the runner's arguments
to exercise them. The runner always enforces 100 MiB and runs all rounds.
For the direct child regression, run the following on Linux with the
server fonts installed.

```sh
cargo test --manifest-path collaboration-rs/Cargo.toml --locked --release \
  -p server --test picture_child the_heaviest_boards_draw_under_the_cap
```
