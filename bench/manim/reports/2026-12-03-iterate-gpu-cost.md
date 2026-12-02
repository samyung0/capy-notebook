# Iterate kernel GPU cost (films addendum 5, step 0)

2026-12-03, MacBook Air M1 (8 GB), the desktop app's browser pane (Chromium,
WebGPU adapter `apple` / `metal-3`). Scripts: `bench/manim/scripts/iterate-gpu/`
(`gen.ts` writes each step's shader with Capy's own `fractalShader`; `index.html`
times them).

## Method

Each step runs over the window [-0.01, 0.01]² with z0 = 0, c = p, escape 16, so
z stays bounded and every pixel runs every iteration: the worst case a film can
ask for. One draw is one `submit` timed to `onSubmittedWorkDone`, into an
rgba8unorm texture, median of 3 after a 100-iteration warm-up, at 2,000
iterations.

## Results

| Step | 1920×1080 ms | 1440×900 ms | 390×220 ms |
| --- | ---: | ---: | ---: |
| `0.5z + c` | 166 | 109 | 7.8 |
| `z*z + c` | 165 | 106 | 7.5 |
| `z^2 + c` | 180 | 114 | 8.5 |
| `z^15 + c` | 231 | 148 | 10.4 |
| `z^16 + c` | 214 | 134 | 9.5 |
| `z*z*z*z*z*z*z*z*0.5 + c` | 252 | 160 | 11.4 |
| `0.5 abs(z) + c` | 153 | 100 | 6.9 |
| `z/(z*z + 2) + c` | 191 | 122 | 8.7 |
| `0.5 exp(z) − 0.5 + c` | 237 | 150 | 10.5 |
| `0.5 sin(z) + c` | 264 | 170 | 11.7 |
| `0.5 cos(z) − 0.5 + c` | 266 | 170 | 11.7 |
| `0.5 cosh(z) − 0.5 + c` | 266 | 166 | 11.6 |
| heavy (39 nodes: sin, cos, sinh, cosh, exp, two ÷) | 968 | 610 | 42.7 |
| built-in Mandelbrot, power 8 (today's worst) | 218 | 138 | 9.8 |

`^` first ran as a loop of n multiplications: `z^16 + c` took 1,163 ms. It now
squares and multiplies (`cpow`), as the exporter's numpy picture does: 214 ms.

**Pipeline creation:** the first shader on a fresh page took 416 ms (the
compiler warming up), later ones 6–57 ms; the device 8 ms. Starting the
pipeline when the film opens takes this off the first slider move.

## Weights and cap

One unit is about one complex add: 6 ms per 2,000 iterations at 1920×1080
(from `z*z*…` against `z*z + c`). Fitted from the table:

- each iteration's own test and loop: 25;
- `*` 2, `/` 4, `exp` 11, `sin`, `cos`, `sinh`, `cosh` 16, the rest 1;
- `^e`: 2 × (e's bits + its one bits − 1), so `^16` 10, `^15` 14, `^2` 4.

The heavy step's predicted cost (129 + 25) is within 6% of its measured time
(137 + 25). Built-in Mandelbrot at power 8 is 12 + 25.

**Cap:** iterations × (step cost + 25) ≤ 160,000, about 480 ms at 1920×1080 on
the M1, 2.2 times the built-in kernels' worst. Burning Ship with a power slider
up to 16 (18 + 25) and Nova (about 19 + 25) fit 2,000 iterations; the heavy step
fits about 1,000.

## Not measured

- **The PC's integrated GPU.** This session is on the Mac; open
  `bench/manim/scripts/iterate-gpu/index.html` there (run `gen.ts` first). A
  GPU 3× slower than the M1 takes about 1.4 s for a worst-case settle, under
  Windows' 2 s reset but slow to look at. If it is past 2 s, the settle draw
  should split into strips (one submit per band of rows) or the cap come down.
- Phone GPUs. A phone draws far fewer pixels (390×220 above: 10–43 ms).

## The jump from frame to live picture (D4, step 6)

The mock film "Live fractals 2" (`bench/manim/fixtures/live/live_fractals_2.py`) in the
browser pane at 1400×900, MSW: at each slide's first slider values, the page's own settle
draw (f32, read back in the submit's task) against the same formula in float64 at the same
792×446 pixels (a port of the exporter's numpy loop in the page).

| Slide | Pixels within 2/255 | Pixels off by more than 64/255 |
| --- | ---: | ---: |
| Burning Ship, power 2 | 96.4% | 2.4% |
| Multicorn, power 2 | 99.9% | 0.05% |
| Phoenix, k = −0.5 | 99.0% | 0.5% |
| Nova, a = 1 | 99.7% | 0.14% |
| Julia set (addendum 4, shipped), c = −0.8 + 0.156i | 96.1% | 1.5% |

Burning Ship's far pixels all sit in its flame edge, where the float64 picture is itself
speckled (94% of them have a neighbour more than 64/255 away in the float64 picture): both are
noise there, a different noise. The new kernel jumps no more than the shipped Julia set, so the
exporter keeps its float64 frame (D4's complex64 frame is not needed). Each draw (two drag
draws of 100 iterations, then the settle) took 9–28 ms on the GPU at 792×446; the page redraws
at 360 px wide too.
