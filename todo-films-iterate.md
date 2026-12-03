# Films addendum 5: fractals from the film's own formula

Status: plan, 2026-12-02, reviewed once (reviewer subagent; findings folded in). D1–D6 decided as recommended
(Epo 2026-12-03, human/films.md). Built 2026-12-03: steps 0–6 done (step 0 on the M1 only; the
PC's GPU not measured), D4 measured small (bench/manim/reports/2026-12-03-iterate-gpu-cost.md);
the exponent and degree are a number or a slider, not a tree. Review next.
Branch `claude/films-iterate` (from main 3defa5624, which has films-bar-2 fd16bd24f).
Decisions marked **D** were Epo's; all taken as recommended.

## Why

Addendum 4 draws four fractal kernels Capy wrote itself (Mandelbrot, Julia, Newton, a colour
field). A film fills in their numbers but can't bring its own formula, so Burning Ship,
Tricorn, Phoenix, Nova, Halley and Multibrot variants can't be live (they still play as
frames). Epo 2026-12-02: "sure plan it".

## What exists today

- **No complex numbers in Capy's expressions.** Graph rows and film trees are real-only
  (`src/features/graph/calls.ts`, shared by `films/live.ts`). The only complex maths is inside
  the three built-in shaders (`src/features/films/fractal.ts`) and the exporter's numpy
  `picture` (`cmv-manim/manimgx/src/cmv_manimgx/designs.py`).
- **The colour field already compiles a film's tree into WGSL** (`wgslTree`) and runs it per
  pixel. Sliders' values go in as uniforms (`fractalBuilder` appends them, read as
  `param(k + 4)`). Addendum 5 does the same with complex trees inside a loop.
- **The player's UI doesn't change.** `FractalLayer` takes any generated shader, keeps the
  100-iteration drag (it applies to anything with `iterations`) and the 150 ms settle, and
  falls back to the film's frame without WebGPU. Its one change is to start the GPU pipeline
  when the film opens, not on the first slider move (step 0 times it). The built-in kernels get
  this too.
- **ManimGL films have no live objects at all**, so this is a ManimGX-exporter feature only.
- **The exporter's check compares the scene's image with the formula's numpy picture**, both in
  float64 (`fractal_off`, live.py). The page's f32 picture is never compared with anything (see
  Precision).

## How it works

Each pixel runs this on the GPU:

1. p = the pixel's point in the plane (the window, as now).
2. z = `z0`(p), c = `c`(p), w = 0 (w is the previous z, if D2).
3. Up to `iterations` times: w ← z, then z ← `step`(z, w, c, p).
4. Stop by `stop`.
   - **Escape:** stop when |z|² > R², tested before anything else.
     - Colour by the smooth count ν = n + 1 − ln(ln|z| / ln R) / ln d when the film gives a
       `degree` d, else by n.
     - A z that isn't finite counts as escaped at that step and is coloured by n. In f32 a
       big power or `exp` overflows long before f64, and inf·0 gives NaN.
   - **Converge:** stop when |z_new − z|² < ε.
     - Colour by step count (the usual Nova look), or by the angle of z as Newton does now
       (`color: "angle"`).
     - A z that isn't finite means `inside`.
5. Never stopped: `inside`.

Ultra Fractal's formula files work the same way: an init section, a loop section and a bailout
test.

## Format (draft)

```json
{"object": 4, "part": 0, "kind": "fractal", "kernel": "iterate",
 "box": [-4, 4, -2.25, 2.25], "window": [-2.5, 1.5, -1.3, 0.6],
 "z0": 0, "c": "p",
 "step": ["+", ["^", ["+", ["abs", ["re", "z"]], ["*", "i", ["abs", ["im", "z"]]]], "n"], "c"],
 "stop": {"escape": 16}, "degree": "n",
 "iterations": 300, "cycle": 32, "colors": [[0, 0, 0.3], [1, 0.8, 0]], "inside": [0, 0, 0]}
```

That is Burning Ship with a power slider `n`. In the exporter it is written as text:
`"step": "(abs(re(z)) + i*abs(im(z)))^n + c"`. Burning Ship is usually shown with the
imaginary axis flipped, so step 5 checks whether the window needs its edges swapped.

**Complex trees.** These are the same tree shape as now, but every value is complex. They are
only allowed in `z0`, `c` and `step`. Every other tree, the iterate fractal's `window` included,
stays real.

- **Names:**
  - `z`, `c`, `p`;
  - `w` (if D2);
  - `i`, `pi`, `e`;
  - sliders, which are real and read as x + 0i.
- **Operations:**
  - `+`, `-`, `*`, `/`, `neg`;
  - `re`, `im`, `conj`, `abs` (the modulus); these give a complex number with a zero
    imaginary part;
  - `exp`, `sin`, `cos`, `sinh`, `cosh`;
  - `^` with a whole-number exponent 0–16 (**D1**). The exponent is a real tree that may read
    sliders. It is rounded and run as a loop, as the built-in power loop does now, so there is
    no branch cut.
- **Left out:**
  - `ln`, `sqrt`, `arg` and non-whole powers, because of their branch cuts on the negative axis.
    There, f32 and f64 (and signed zero) land on different sides.
  - Real-only functions (`floor`, `min`, `atan2`…).
- **`degree`** is a real tree in the sliders, so it can follow a power slider. It must evaluate
  to 2–16.

**Keeping complex names out of real trees.** This is a separate table in each checker, not
additions to the shared `ARITY`/`FUNCTIONS`/`CONSTANTS`:

- a complex op and name table is passed to `checkTree` only for those three fields, in `live.ts`,
  `server/internal/cmvfile` and the exporter's `cmv.py`;
- `parse()` in the exporter takes the table as a parameter; today it reads the global
  `cmv.FUNCTIONS`;
- an iterate fractal refuses sliders named `z`, `c`, `p`, `w`, `i` or a complex op name. This
  reuses `UNRESERVED`'s per-kind rule, as a field already refuses a slider named `r`.

Slider names elsewhere are unaffected.

Complex values are computed in two places only: the WGSL writer (vec2f helpers `cmul`, `cdiv`,
`cexp`, `csin`…) and a new complex numpy evaluator in the exporter. Today's `evaluate` casts to
float. The three checkers only check shape, names, operations and caps. The existing shared
`live-vectors.json` holds their agreement, and the exporter's tests keep an identical copy.

## Caps (all pending Epo, like addendum 4's)

- `z0`, `c` and `step` are each at most 64 nodes (**D3**).
- Iterations are 1–2,000, as now.
- **GPU work:** iterations × the step's weighted cost ≤ a cap set by measurement (step 0).
  - Weights: `cexp`, `csin` and `cdiv` cost several `+`, and a `^` costs its largest exponent.
  - Why it matters: a draw that hangs makes the browser reset the GPU. That loses the fractal
    layer for good (`fail()` is permanent), and probably the ManimGX engine's device in the same
    GPU process, so the whole film stops drawing.
  - If step 0 shows the settle draw near the limit on weak GPUs, split it into strips (one
    submit per band of rows).
- Sliders read inside the trees go to the GPU as uniforms, within `PARAMS` in `fractal.ts`
  (20 slots; 8 sliders fit easily).
- **Stop values:**
  - `escape` R: 2–10⁴;
  - `converge` ε: 10⁻¹⁰–10⁻². The floor is Newton's: in f32, 10⁻¹² can't be reached once
    |z| ≈ 100;
  - `cycle`: as now.
- Per-move CPU budget: the trees count once (they run on the GPU), as a field's f does now.

## Precision

The exporter's check (99% of pixels within 2/255) compares the scene's own image with the
formula's numpy picture. Both are float64, so it always holds for a film drawn with
`Fractal("iterate", ...)`. The real risk is different. When a slider first moves, the page's f32
GPU picture replaces the film's float64 frame. Near a chaotic formula's edge the two can differ,
which shows as a visible jump. **D4.**

## Exporter

- `live(img, fractal={"kernel": "iterate", "z0": "0", "c": "p", "step": "...", "stop": {...},
  ...})` parses the text with the complex table and checks against `picture()`, as now.
- `Fractal("iterate", ...)` draws the still ImageMobject from the same `picture()`.
- **Cost:** the check draws the scene and `picture_at` at 5 values per slider. 2,000 iterations
  of a 64-node complex step over 480×270 pixels is tens of seconds per picture in numpy. Two
  mitigations, timed in step 4:
  - the evaluator works only on the pixels still iterating;
  - the check runs at a smaller size than the still.

## Steps

0. **Measure.** Write a throwaway WGSL loop at the heaviest allowed steps × 2,000 iterations at
   1440×900 and at phone size, on the M1 and on the PC's integrated GPU. Also time pipeline
   creation. Pick the GPU-work cap and weights. Write a report under `bench/manim/reports/`.
1. **Format.** Write addendum 5 in `FORMAT.md` (cmv-manim) and `openwiki/films.md`, and
   decisions with quotes in `human/films.md`.
2. **Checkers.**
   - `live.ts`: the complex table, `checkFractal`, `UNRESERVED` names for iterate,
     `fractalTrees`, and `fractalBuilder` treating iterate like field, sending the window's
     values plus every slider's. Without that, `compile()` throws on `z`.
   - Go: `livefractal.go` and node counts.
   - The exporter's `cmv.py`.
   - New vectors in `live-vectors.json` in both repositories.
3. **Shader writer.**
   - `wgslComplex(tree)`, the `^` loop and the `iterate` case in `kernelBody`, with the
     escape-first and non-finite rules above.
   - `FractalLayer` starts its pipeline when the film opens.
   - Tests: `fractal.test.ts` with WGSL for Burning Ship, Phoenix and Nova, and a non-finite
     step.
4. **Exporter.**
   - Complex parsing (the table as a parameter), a complex evaluator over the remaining
     pixels, the `picture()` iterate path, `declare_fractal`.
   - Tests: each example picture, plus the check's time on the mock film.
5. **Mock film.** Add "Live fractals 2" (`bench/manim/fixtures/live/`). Each slide is one frame
   with sliders:
   - Burning Ship with a power slider;
   - Tricorn (`conj(z)^2 + c`);
   - Phoenix (`z^2 + c + k*w`, if D2);
   - Nova (`z - (z^3 - 1)/(3*z^2) + c`, z0 = 1, converge, coloured by count).

   Export it, add it to `src/mocks/fixtures/films/` and size it in `src/mocks/db.ts`.
6. **Browser check.** Run MSW in the browser pane (headless Chrome for full screen) at desktop
   and 360 px:
   - drag frames stay smooth;
   - the settle shows the full count;
   - full screen works;
   - the WebGPU-off fallback shows the frame;
   - at each mock slide, read the GPU picture back and compare it with the film's frame (the
     D4 measurement).
7. **Review and land.** A reviewer subagent goes over both repositories, then fixes. Hand the
   Capy branch to the coordinator. After it lands, rebuild cmv-manim's preview bundle from the
   landed commit and push cmv-manim with Epo's yes.

## Decisions (Epo 2026-12-03: all as recommended)

- **D1 Powers.** Recommendation: whole-number exponents 0–16, from a number or a slider
  (rounded), and nothing else. Option: allow real exponents through the principal branch for a
  smoothly dragged Multibrot power. That shows a seam along the negative axis, and the GPU and
  the frame can disagree on which side of it a pixel falls.
- **D2 Previous z.** Recommendation: yes, add `w` (first value 0). It costs one more vec2 in
  the loop and is what Phoenix needs.
- **D3 Formula size.** Recommendation: at most 64 nodes per tree. Burning Ship is 13 and Nova
  about 15.
- **D4 The jump between frame and live picture.** Recommendation: measure it on the mock film
  (step 6) and decide after.
  - If it is small, nothing more is needed.
  - If some formulas jump, the exporter draws the frame itself in complex64 (close to the GPU's
    f32), so the frame already looks like the live picture and there is nothing to jump from.
    Chosen over a warning, which would only ask the author to work around it.
- **D5 Smooth colouring without a degree.** Recommendation: plain step counts (visible bands)
  when `degree` is missing. The exporter doesn't guess it.
- **D6 Built-ins.** Recommendation: keep Mandelbrot, Julia and Newton as they are. They are
  shipped and known-cost. `iterate` sits beside them.

## Not in this plan

- Complex numbers in graph rows (a domain-colouring graph would reuse the WGSL helpers, later).
- Attractors and 3D fractals.
- Live objects in ManimGL films.
