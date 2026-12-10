# Canvas pans and drags (2026-12-08)

Epo reported laggy panning and dragging on UAT canvases. `bench:canvas` timed
only wheel pans on the 40-stroke typical board (p90 39 ms against a 60 ms
budget on 2026-12-03), so it could not see it.

## How it was measured

Playwright from the Mac against UAT, signed in as the UAT owner test account,
on two canvases built in the page with the bench's boards: "large" (200
strokes, 30 shapes, 10 formulas, 30 note cards) and "dense" (25 plane cards,
64 formulas, 32 note cards, 80 strokes, shapes, connectors and labels). Each
gesture: a drag-pan with Space held, wheel pans, Ctrl+wheel zooms, and drags of
a shape, a note card and a plane card, 60 moves 16 ms apart. Recorded: frame
intervals, each move's delay to its frame, long animation frames, a trace and a
CPU profile per gesture, at 1x and at 4x CPU (CDP throttling), DPR 1 and 2.
UAT serves no source maps, so the hot functions were read from the minified
chunks. Other sessions were compiling on the Mac (load average about 14), so
absolute numbers swing; the proportions and the A/B direction held across runs.

## Findings

- At 1x on the M1 every board holds 60 fps, with occasional 50-130 ms stalls.
  At 4x (a mid-range laptop): frames p90 about 33 ms (30 fps), each move's
  delay p50 45-80 ms on the populated boards, and 130-470 ms hitches at a
  drag's start and end.
- The time is BlockSuite's canvas redraw. Each pan, zoom or drag frame draws
  every element in view again (`canvas-renderer.ts` `_renderByBound`); there
  is no bitmap cache.
  - Pen and highlighter strokes filled `new Path2D(model.commands)` at every
    draw: on the large board strokes were about 71% of the redraw and parsing
    their paths about 53%.
  - Plane cards drew their graph from scratch (grid, axes, labels, marks),
    about 27% of the dense board's redraw; formula cards replayed their glyphs,
    about 20% (through an invert filter on a dark board).
- Sentry Replay's buffer (`replaysOnErrorSampleRate: 0.1`) recorded each card's
  transform at every frame: 300-500 ms a gesture at 4x in sampled sessions.
- The toolbar hiding at a drag's start and showing at its end (floating-ui
  placement), and the edgeless toolbar's re-render on Space, are the one-off
  hitches.
- Not causes: a drag writes nothing to Yjs per move, presence is throttled to
  20 per second, and a pan re-renders no React.

A/B on UAT at 4x, DPR 2, on the large board, with an in-page cache of parsed
paths (an init script wrapping `Path2D`) against none, two rounds each:

| Gesture | Frames p90, no cache | With the cache |
| --- | --- | --- |
| Wheel pan | 33.9 / 67.6 ms | 18.7 / 17.6 ms |
| Drag-pan with Space | 33.6 / 82.6 ms | 33.3 / 17.5 ms |
| Ctrl+wheel zoom, each move's delay p90 | 84.1 / 133.8 ms | 68.7 / 52.3 ms |

## What changed

1. Vendored local change 90 keeps each stroke's `Path2D` with the `commands`
   string it parsed (`affine/gfx/brush` `renderer/element/stroke-path.ts`).
2. Plane and formula cards are drawn once into a bitmap, then copied while
   nothing they show changes (`src/features/blocksuite/cardBitmap.ts`). A card
   goes into a bitmap only once it draws the same twice running (same content,
   size, paper and device scale), so a zoom, a resize or an edit keeps drawing
   straight as before. The paper is part of the key, so the screen and a
   board image (`asImage`'s opaque paper) never share a bitmap. A plane card
   with a formula still being laid out draws straight. The bitmap is drawn at
   the card's place's fraction of a device pixel (in 64ths) and copied 1:1 onto
   whole pixels, so a copy is the drawing pixel for pixel; with 4 board units
   kept round the box. A turned card draws straight: a copy would be
   resampled. The first version snapped a copy to whole pixels instead, and a
   region drawn again (local change 76) then differed from a whole redraw by
   up to 166 pixels in CI (`drawing-board.spec.ts`, "a change draws again only
   what it reaches"); on the Mac a straight draw and a copy of the dev page's
   plane card at fractional pans differed in 777-4,442 pixels by more than 96
   levels, and 0-1 after the fix. Each board keeps its bitmaps within 12 million pixels (48 MB), one
   card's within 2 million; the least recently drawn go first, never one drawn
   in the same frame, and a card that doesn't fit draws straight. A deleted
   card's bitmap goes at the next frame, and the board's go when it unmounts.
3. Sentry Replay blocks the board's BlockSuite part (`.capy-board >
   editor-host`) and every element in it (`src/lib/observability.ts`): rrweb
   tests a changed attribute's own element only, so blocking the host alone
   would still parse each moved card's style. The menu, save status and card
   editors are recorded as before. Not measured: there is no Sentry in dev or
   the bench, and on UAT only sampled sessions buffer a replay, so the UAT
   before and after below does not single it out.
4. `bench:canvas` adds a shape's drag and a drag-pan on the typical and the
   large board, and a plane card's drag and a drag-pan on the dense board
   (`board.canvas.ts`). The drag-pans are gated since three CI runs gave
   them medians (below); the element drags are reported only.

In a dev build, a 40-move drag-pan over a board of 40 strokes, a plane card and
two formulas parsed no path after the first frame (40 `Path2D`s, one per
stroke), and the three cards were copied from bitmaps about 120 times. The
cards matched a straight draw by eye at the fit, after the pan and after a
zoom, in light and dark.

## Bench run on the Mac

`bench:canvas` with the new steps on the M1, a production build of origin/main
(a0bf5322e, no board, graph or Sentry change since this branch's base) and one
of this branch, run back to back against their own previews, the same bench
file in both. Each input's delay to its painted frame at 4x CPU, p50/p90/max in
ms:

| Input | main | this branch |
| --- | --- | --- |
| Dense board, drag-pan | 8/44/51 | 8/10/31 |
| Large board, wheel pan | 9/42/50 | 10/28/37 |
| Large board, Ctrl+wheel zoom | 40/51/52 | 31/38/40 |
| Large board, pen stroke | 14/18/64 | 10/12/53 |
| Typical board, wheel pan | 6/19/23 | 7/15/18 |
| Dense board, plane card drag | 4/5/121 | 4/5/105 |
| Large board, shape drag | 4/5/56 | 4/5/43 |
| Typical and large board, drag-pan | 6-7/7/7-8 | 6/7/8-28 |

The opens, typing and the plane editor's point drag came out the same within
a millisecond or two (typical typing p90 13 and 12 ms, dense note 11 and 11),
and both runs passed every budget. An element drag and the typical and large
boards' drag-pans were already cheap on main at the M1's 4x (a dragged
element draws only its own region again, local change 76), so their p90s
moved little; an element drag's maximum is its start (the toolbar). The first run
of this branch, while other sessions compiled (load average 16-25), missed two
typing budgets (typical 38 ms, dense note 50 ms against 30); the quiet runs
above put both at 11-13 ms on main and the branch alike. A `canvas` job on the
CI runner, which is 2-3x slower than the M1, will show larger differences.

## UAT before and after

The probe from the Mac on the two UAT canvases, before on d069aa9bd (main
without these fixes) and after on 9c123cd07 (this branch merged), at 4x CPU
and DPR 2 with no trace, two rounds each, about four hours apart. The Mac was
quieter than for the first profile (load average 3-5 against about 14), so the
before numbers sit below the first table's. Each cell is before → after, as
the range over the two rounds, in ms:

| Board, gesture | Frames p90 | Each move's delay p50 | Delay p90 | Frames over 33 ms | Longest frame |
| --- | --- | --- | --- | --- | --- |
| Large, drag-pan with Space | 33 → 18 | 45 → 24-25 | 65-66 → 35-36 | 10-15 → 1-2 | 66-98 → 67-81 |
| Dense, drag-pan with Space | 34-35 → 18 | 42-50 → 25 | 81-83 → 40-42 | 16-23 → 0 | 35-51 → 19 |
| Large, shape drag | 19 → 18 | 34-35 → 17-18 | 58-59 → 25 | 4 → 1-2 | 183-202 → 135-148 |
| Large, note card drag | 18 → 18 | 33-35 → 17 | 55 → 21-24 | 2-4 → 0-1 | 100-132 → 33-35 |
| Dense, plane card drag | 18-34 → 18-19 | 34-41 → 18 | 36-72 → 33 | 2-16 → 0-1 | 67-85 → 33 |
| Dense, note card drag | 18-32 → 18 | 34-49 → 31-33 | 50-54 → 35 | 3-12 → 1 | 135-182 → 101-102 |
| Dense, shape drag | 18 → 18 | 17 → 17 | 19-20 → 19 | 2-3 → 0-2 | 67-117 → 33-51 |
| Dense, wheel pan | 18-19 → 18 | 34 → 33-34 | 49-51 → 35-36 | 1-7 → 0 | 34-50 → 19 |
| Dense, Ctrl+wheel zoom | 18-19 → 18 | 33-34 → 33 | 36-52 → 35 | 1-6 → 1 | 35-100 → 35 |
| Large, wheel pan | 18 → 18 | 33 → 33 | 35 → 35 | 0 → 0 | 19-33 → 19 |
| Large, Ctrl+wheel zoom | 18 → 18 | 33-34 → 33 | 36-37 → 35 | 0-1 → 0 | 19-34 → 18-19 |

- A drag-pan now holds 60 fps on both boards, and each move reaches the
  screen in about half the time. The 60 moves took 2.8-3.1 s before and
  1.7-1.8 s after.
- Element drags on the large board and the plane card drag on the dense one
  halved their delay too. A shape drag's longest frame is its start (the
  toolbar), which this change leaves alone.
- At this load, wheel pans and zooms already held 60 fps before the fix.
  Their delay p50 of 33 ms, two frames, is the same before and after; the
  dense board lost its slow frames.

Raw runs: [`2026-12-08-canvas-pan-drag/uat/`](2026-12-08-canvas-pan-drag/uat/)
(frames, each move's delay, long animation frames per gesture).

## Calibration on CI

Three `canvas`-only Performance runs on main 5ae020ed3 (2026-12-09), with
these fixes and the plane editor split: 48111919656, 48111940992 and
48111959032. Two ran on the slower runner (EPYC 7763), one on the faster
(EPYC 9V45). Each input's delay p90 in ms:

| Figure | Runs | Median | Budget |
| --- | --- | --- | --- |
| Typical board, drag-pan | 30/26/32 | 30 | 40 |
| Large board, drag-pan | 17/14/16 | 16 | 30 |
| Dense board, drag-pan | 37/32/38 | 37 | 50 |
| Large board, shape drag | 59/13/13 | 13 | report-only |
| Dense board, plane card drag | 17/11/26 | 17 | report-only |

The element drags stay report-only. Most of their moves take 5-9 ms and a
few at the drag's start 60-100 ms (the toolbar hiding), so the p90 lands on
that edge and swings on the same code and runner. A 30 ms budget would have
failed one run in three. Every gated figure passed in all three runs. The
opens came out under their medians (typical open 1,628-2,249 ms against
2,921, dense open 2,112-3,297 against 3,610, blank 504-676 against 807),
likely the plane editor split; they are not recalibrated here.

## Left

- The toolbar's hide/show at a drag's start and end is untouched. It is also
  what keeps the element drags' p90 from being gated.
