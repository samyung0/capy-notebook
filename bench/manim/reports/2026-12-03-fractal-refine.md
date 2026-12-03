# Live fractals refine in batches (films addendums 4–5)

2026-12-03, MacBook Air M1 (8 GB), headless Google Chrome (Playwright, channel `chrome`,
`--enable-unsafe-webgpu`) against the app's dev server with mocks. Scripts:
`bench/manim/scripts/fractal-refine/` (`run.mjs` drives it, `probe.js` records the page's WebGPU
work, `harness.ts` holds one film fractal in Capy's own `FractalLayer`). Raw runs:
`2026-12-03-mac-fractal-refine/`.

## What changed

The settle draw was one GPU job: every pixel looped to the film's full count in one render pass,
150 ms after the last move. A heavy step near the GPU cap took about 500 ms at 1920×1080 on the
M1, so a GPU three or four times slower could near Windows' 2 s reset, and nothing new showed
until it ended.

Now an iterating kernel (Mandelbrot, Julia, Newton, iterate) keeps each pixel's state in storage
buffers: its status (u32), its z (vec2f; the colour parameter once coloured) and, when the step
reads it, its w. A compute pass (`advance`) gives every running pixel the next batch of
iterations; the canvas is then drawn from the state (a running pixel shows `inside`). The drag
draw is the first batch (100 iterations, as before); 150 ms after the last move the refinement
continues from it. A still draw (after a resize) starts with 10 iterations. Each batch is
submitted once the last is done (`onSubmittedWorkDone`) and sized to 40 ms of GPU time from the
last one's time, growing at most fourfold. The state is freed when the picture is final, the
layer hides or is destroyed. A field stays one draw.

## Method

**Harness:** each fractal of "Live fractals" (Julia 300, Mandelbrot 600, Newton 40 iterations,
field) and "Live fractals 2" (Burning Ship, Multicorn, Phoenix 300, Nova 100), plus a heavy step
(the iterate cost bench's 39-node step, reading w, 1,000 iterations: 154,000 of the 160,000 cap,
over [-0.01, 0.01]² so every pixel runs every iteration), at the film's own slider values.
40 frames of drag draws (the first slider swinging), then the last move; 3 rounds, the median's
round shown. "Still" is one draw with no drag, as after a resize. Sizes: 1920×1080 (a 1080p
film canvas wholly covered, the worst case) and 646×364 (the box a 360 px wide phone at 3×
would draw on these films). The single-pass numbers ran on origin/main's `fractal.ts` first.

**App:** "Live fractals 2" in the file viewer, each slide's slider dragged with the mouse for a
second. These films are 1280×720, so the largest box is 792×446; headless Chrome at 360 px wide
drew 215×121 (it reported CSS pixels even at a 3× scale).

Times are from the last move (or the still draw): "first" is the first picture of the
refinement done on the GPU, "final" the last. A batch's GPU time is its submit to its work done.

## Results: harness

| Case | Single pass: final ms | its GPU ms | Batched: first ms | final ms | batches | each batch ms | sum ms | state MiB | pixels differing |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Julia 1920×1080 | 170 | 19 | 164 | 164 | 1 | 12 | 12 | 23.7 | 0 |
| Mandelbrot 1920×1080 | 188 | 36 | 178 | 186 | 2 | 8–26 | 33 | 23.7 | 0 |
| Newton (40) 1920×1080 | 6 | 6 | – | 7 | 0 | – | – | 23.7 | 0 |
| Field 1920×1080 | 2 | 1 | – | 2 | 0 | – | – | 0 | 0 |
| Burning Ship 1920×1080 | 178 | 28 | 174 | 174 | 1 | 23 | 23 | 23.7 | 0 |
| Multicorn 1920×1080 | 166 | 15 | 163 | 163 | 1 | 12 | 12 | 23.7 | 0 |
| Phoenix (w) 1920×1080 | 166 | 15 | 163 | 163 | 1 | 12 | 12 | 39.6 | 0 |
| Nova (100) 1920×1080 | 13 | 13 | – | 9 | 0 | – | – | 23.7 | 0 |
| Heavy 1920×1080 | 727 | 576* | 231 | 741 | 14 | 11–40 | 518 | 39.6 | 0 |
| Heavy, still, 1920×1080 | 504 | 502 | 18 | 580 | 16 | 16–41 | 578 | 39.6 | 0 |
| Julia 646×364 | 156 | 5 | 156 | 156 | 1 | 4 | 4 | 2.7 | 0 |
| Mandelbrot 646×364 | 163 | 11 | 160 | 163 | 2 | 3–8 | 12 | 2.7 | 0 |
| Burning Ship 646×364 | 162 | 10 | 157 | 157 | 1 | 6 | 6 | 2.7 | 0 |
| Multicorn 646×364 | 156 | 4 | 155 | 155 | 1 | 4 | 4 | 2.7 | 0 |
| Phoenix 646×364 | 156 | 5 | 155 | 155 | 1 | 4 | 4 | 4.5 | 0 |
| Heavy 646×364 | 221 | 70 | 187 | 221 | 3 | 4–35 | 69 | 4.5 | 0 |
| Heavy, still, 646×364 | 67 | 66 | 5 | 83 | 5 | 4–27 | 81 | 4.5 | 0 |

Newton, Nova and the field finish within the drag draw (40, 100 and no iterations): nothing to
refine. Newton and Nova still hold their state until 150 ms after the last move.

\* The heavy step's drag draws (100 iterations, about 48 ms each at 1080p) are submitted every
frame, as before, and queue on the GPU: the last finished 220–245 ms after its submit, so the
single-pass settle waited behind them, and the batched refinement's first batch, sized from the
last drag draw's time, was 18 iterations (11 ms). The still rows have no queue.

The heavy still draw at 1080p: batches of 10, 24, 62, then 70–72 iterations at 39–41 ms each.

## Results: app ("Live fractals 2")

| Slide | 792×446: single pass final ms | batched final ms | batch ms | 215×121: single pass | batched | batch ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Burning Ship | 169 | 162 | 7 | 156 | 163 | 2.5 |
| Multicorn | 165 | 164 | 4 | 161 | 163 | 1.8 |
| Phoenix | 160 | 162 | 1 | 160 | 160 | 1.3 |
| Nova (100) | 9 | 13 | – | 15 | 14 | – |

One batch each: 200 iterations take 1–7 ms here. State: 4 MiB (6.7 with w) at 792×446, under
0.5 MiB at 215×121.

## Memory

12 bytes a pixel, 20 when the step reads w: 23.7 MiB (24.9 MB) and 39.6 MiB (41.5 MB) at
1920×1080, 2.7 and 4.5 MiB at 646×364. Held from the first drag draw until the picture is final.

## Correctness

Each final picture was read back (in its submit's task) and compared with the single-pass
picture at the same values and size: 0 differing pixels in all 20 cases. The kernels' f32
operations are unchanged; the colour parameter crosses from the compute pass to the colour pass
as an f32.

## Frame gaps

Headless Chrome kept firing animation frames at 16.7–16.8 ms through both paths, even under the
single 500 ms job (one round showed a 50 ms gap), so this run can't show whether the compositor
stutters; the main thread never blocked. A windowed Chrome on a weaker GPU is where batches of
40 ms against one of 500 ms would show.

## Reading

- **Correct:** identical pictures.
- **Light films:** unchanged. A 300-iteration settle is one batch; final within ±7 ms of before.
- **Heavy steps:** the first refined picture lands 18 ms after a still draw (was 504 ms) and the
  GPU's longest job is about 40 ms (was 502 ms, which a 4× slower GPU would make 2 s). The final
  picture comes 15% later at 1080p (580 against 504 ms) and 24% later at 646×364 (83 against
  67 ms): each batch's round trip and the small first batches.
- **Not measured:** the PC's integrated GPU and real phones; a windowed browser's frame pacing.
