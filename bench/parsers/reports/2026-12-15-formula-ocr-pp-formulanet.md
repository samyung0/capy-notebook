# Formula OCR: PP-FormulaNet_plus-S against RapidLaTeXOCR 0.0.9

15 December 2026, on the Netcup ingest host (AMD EPYC 9645, 8 vCPU, 16 GB).
The question: should the formula service move from RapidLaTeXOCR 0.0.9
(pix2tex/LaTeX-OCR on ONNX Runtime, today's `capy-formula` image) to
PaddleOCR's PP-FormulaNet_plus-S, on CPU, one thread per worker as in
production? The run records that survived (the ONNX Runtime variants, the
4-process pools and the runtime probes) are in
`2026-12-15-formula-ocr-pp-formulanet.json` next to this file.

## Answers

- **On the real book, plus-S reads fewer formulas correctly than the current
  model.** I graded a fixed random sample of 40 of the 91 crops production
  sends for the MATLAB book against my own readings. The current model had
  30 correct, 4 minor errors, 5 wrong and 1 empty. PP-FormulaNet_plus-S had
  16 correct, 15 minor, 8 wrong and 1 empty. Most of plus-S's errors are on the
  book's low-resolution Computer Modern bitmaps: `V^{1.4}` became `Gamma
  cdot11.1`, `2^3/(3^2-1)` became `x^3/(x^2-1)`, `3x^2` became `\exists x^2`
  and `V_{top}` became `\Gamma_{ttpp}`. Both models fail on all three
  matrices in the sample.
- **On the clean synthetic set (set B), plus-S is better.** Of 18 images,
  plus-S read 8 correct, 6 with minor errors and 4 wrong; the current model
  read 2 correct, 9 minor and 7 wrong. Exact matches after normalisation were
  8 for plus-S and 1 for the current model. The two test sets rank the models
  in opposite order, and set A is the one production sends.
- **On ONNX Runtime plus-S is slightly faster than the current model.** With
  one thread on the book's crops, the median was 0.168 s against 0.185 s,
  p90 0.243 s against 0.348 s and the maximum 0.83 s against 1.89 s. Through
  the real service and `FormulaOCR.enrich`, a book took 6.9 s against 9.2 s,
  and three books at once took 17.0–18.2 s against 18.0–20.1 s. On Paddle
  Inference, plus-S is about 4.8 times slower (median 0.815 s) and three books
  take 52–65 s.
- **In today's 4-process layout, plus-S needs about 2.4 times the memory.**
  Each ONNX process holds about 790 MB anonymous memory. The 4-process
  service idled at 3.18 GiB and peaked at 3.33 GiB, against 1.10 GiB and 1.39
  GiB for the current model. That does not fit the 1536m limit.
- **One process with one shared session and four threads fixes the memory
  without losing speed.** ONNX Runtime releases the GIL in `run()`. Through
  the real service the shared layout idled at 716 MiB and peaked at 939 MiB.
  A book took 7.0 s, and three at once took 13.1–15.2 s. Outputs were
  identical to sequential runs on all 91 crops. Turning off weight prepacking
  saves 73 MB but costs about 40% latency. Turning off the memory arena saves
  nothing.
- **Cold start is about five times longer.** One process takes 6.2–6.8 s from
  exec to a loaded model, against 1.3 s. The service answered `/healthz`
  6.7–7.7 s after container start, against 2.1 s, well inside the health
  check's 30 s `start_period`.
- **The ONNX export is official and faithful.** PaddleX's own
  `paddlex --paddle2onnx` converted the official weights to a 232 MB ONNX
  file (opset 18). Two conversions were byte-identical. On all 91 book crops,
  Paddle Inference and ONNX Runtime gave identical strings, and so did
  PaddleX's predictor and a direct ONNX Runtime session. PaddleX's
  `normalize()` changed nothing but whitespace on all 109 crops, so every
  plus-S error above is the model's own.
- **Licences.** The weights are Apache-2.0 (Hugging Face model card). The
  runtime is Apache-2.0 for PaddlePaddle, PaddleX, Paddle2ONNX, onnx,
  Polygraphy, onnx-graphsurgeon, OpenCV and tokenizers, MIT for ONNX Runtime
  and Apache-2.0 for ftfy. PaddleX's dependency tree also pulls two LGPL
  packages: `crc32c` (through `bce-python-sdk`) and `python-bidi`. Formula
  recognition uses neither, and an image without PaddleX would not include
  them.

## Recommendation

Do not switch to plus-S on this evidence. Speed and memory are solvable:
with ONNX Runtime and one shared session it is faster than today and fits
today's limit. Quality is not solved. On the one real book, which is the
kind of input this service exists for (picture equations stored as
bitmaps), plus-S was correct on 16 of 40 crops against 30 for the current
model. Its win on set B comes from clean, synthetic renders. If more evidence
is wanted before deciding, the next cheap step is to run both models on two or
three other PDFs with picture equations in other styles. The scripts are in
`/opt/capy-formula-bench-20261215/results/scripts`. A larger PaddleOCR model
(plus-M or plus-L) was not measured.

A side result for the current service: the same shared-session layout ran
the current model at 7.2 s per book with a 658 MB peak, against 1.39 GB for
four processes. I did not compare those outputs with sequential ones, so
RapidLaTeXOCR's thread safety is unverified.

## Numbers

All rows are measured unless marked. "Harness" means the OCR call alone on
the 91 unique book crops. "Service" means production `formula/app.py`
behind its Unix socket, driven by the deployed pipeline's `FormulaOCR.enrich`
(sandbox rendering, deduplication, 4 in flight). Every container ran with
`--cpu-shares 128`.

| | Current (RapidLaTeXOCR 0.0.9) | plus-S, ONNX Runtime, 4 processes | plus-S, ONNX Runtime, 1 process × 4 threads | plus-S, Paddle Inference, 4 processes |
| --- | ---: | ---: | ---: | ---: |
| Model files | 179 MB (3 ONNX) | 232 MB ONNX | 232 MB ONNX | 257 MB `.pdiparams` |
| Bench image, weights not baked in | 873 MB (production image, models included) | 997 MB (PaddleX, no Paddle) | same image | 1,677 MB |
| One process, exec to model loaded | 1.27–1.33 s | 6.45–6.78 s | 6.16–6.33 s (load only) | 6.92–9.29 s |
| Service, container start to `/healthz` | 2.09 s | 7.70 s | 6.72 s | 7.72 s |
| One process idle: anon / RSS | 263 / 321 MB | 791 / 879 MB | 715 / 803 MB | 520 / 743 MB |
| One process peak RSS after the book | 405 MB | 924 MB | 872 MB | 841 MB |
| Four workers idle, anon (harness / service) | 1,078 / 1,095 MiB | 3,163 / 3,180 MiB | 718 / 716 MiB | 2,104 / 2,112 MiB |
| Service peak incl. three concurrent books: anon / `memory.peak` | 1,371 / 1,392 MiB | 3,281 / 3,326 MiB | 930 / 939 MiB | 2,394 / 2,523 MiB |
| Per crop, 1 thread, 90 read: median / p90 / max | 0.185 / 0.348 / 1.89 s | 0.168 / 0.243 / 0.83 s | 0.168 / 0.254 / 0.77 s | 0.815 / 1.08 / 2.95 s |
| 91 crops one after another | 23.6 s | 17.4 s | 17.4 s | 80.3 s |
| Book, harness, 4 workers (two runs) | 6.75 / 6.64 s | 5.04 / 4.81 s | 4.89 / 5.16 s | 22.26 / 21.42 s |
| Book, service: first / warm | 9.23 / 9.09 s | 6.89 / 7.42 s | 6.99 / 7.12 s | 24.41 / 23.03 s |
| Three books at once, service | 18.02 / 19.01 / 20.11 s | 16.99 / 17.18 / 18.17 s | 13.07 / 14.55 / 15.22 s | 51.82 / 61.58 / 65.32 s |
| Placements with estimates (95 candidates) | 93 | 94 | 94 | 94 |
| Empty of 91 / dropped by `_reading()` | 1 / 1 | 1 / 0 | 1 / 0 | 1 / 0 |

The current model's service run reproduces Codex's handoff: 9.23 s against
9.35 s for the first book, 18–20 s against 16–19 s for three copies, and a
1,392 MiB peak against 1,381 MiB. The published PaddleX figure for plus-S
(about 261 ms in its CPU high-performance mode, on other hardware and
images) is in line with the 168 ms median here. PaddleX's HPI table lists
ONNX Runtime first for this model on x86 CPU. ONNX Runtime with arena off had
a median of 0.168 s and an idle anon of 724 MB. Without prepacking it was
0.235 s and 642 MB.

## Quality

**Method.** I wrote my reading of each of the 40 sampled crops (seed
20261215) into `sampleA_reference.json` before seeing either model's output.
I then graded the two outputs per crop under shuffled A/B labels. The
blinding is partial, because the models' LaTeX styles differ visibly. The
grades are content against my reading:

- **Correct:** every symbol and the structure are right. Style is ignored
  (`\operatorname{s i n}` against `\sin`, braces, `\left(`).
- **Minor:** one or two symbol errors with the structure intact. A
  bracket-type swap counts as one.
- **Wrong:** the structure is lost, there are more than two errors, or the
  output is garbage or ends in a broken LaTeX tail.

Set B compares against `make_ab.py`'s ground truth. A strict exact match
normalises whitespace, braces, spacing commands, `\left`/`\right`,
`\dfrac` and `\mathrm{sin}`/`\sin`. The rubric grades are by hand.

| Set | Model | Correct | Minor | Wrong | Empty |
| --- | --- | ---: | ---: | ---: | ---: |
| A, MATLAB book, 40 of 91 | current | 30 | 4 | 5 | 1 |
| A, MATLAB book, 40 of 91 | plus-S | 16 | 15 | 8 | 1 |
| B, 12 PNGs and 6 PDF crops | current | 2 (1 exact) | 9 | 7 | 0 |
| B, 12 PNGs and 6 PDF crops | plus-S | 8 (8 exact) | 6 | 4 | 0 |

The empty crop is a 16 × 26 px italic ell, which `looks_like_math` rejects
before either model runs. On all 91 book crops, the two models agree after
normalisation on 32.

Examples from set A (crop, current, plus-S):

- `10b15cb1…` P = c / V^1.4: `P={\frac{c}{V^{1.4}}}`, `F=\frac{c}{Gamma cdot11.1}`.
- `d8760232…` 2^3 / (3^2 − 1): `\frac{2^{3}}{3^{2}-1}`, `\frac{x^{3}}{x^{2}-1}`.
- `6357f26c…` V_top = 2/3 π r^3: `V_{t o p}={\frac{2}{3}}\pi r^{3}`,
  `\ Gamma{{}__{t t p p}}=\frac{3}{3}\pi r^{3}`.
- `3352d999…` −π ≤ x ≤ π: the current model produced a degenerate array of
  nested `\alpha`, which `_reading()` drops; plus-S was correct. This crop is
  plus-S's extra placement (94 against 93).
- `57a33ca4…` 5^0.5 − 1: `5^{0.5}-1`, `\Sigma^{[15]}`.
- `6ac88203…` ε = Δl / l: both read the length `l` as `1`. The glyph looks
  like a 1, and this is the strain Codex flagged on page 49.
- The 2 × 3, 2 × 2 and 5 × 1 matrices are wrong for both. They come out as
  fractions or `\binom`.

Several of plus-S's 15 minor errors change the meaning: `3` read as
`\exists`, `c` read as `0`, `dv` read as `du`, and `tan(45)` read as
`tan[4pm5]`. Three are bracket swaps that are harmless for search:
`sin[x]`, `cos[x]` and `\vartheta`. Of the current model's 4 minor errors,
one is a spelling (`enerey`) and one a trailing comma.

Examples from set B: on `dejavusans-deriv`, the current model gave
`{\frac{d}{d x}}S i\Pi\,X=C0S\,X` and plus-S was correct. On the test PDF's
quadratic formula, plus-S got the formula right inside
`\begin{array}{r}{…}}` and then added a broken tail (`\\{arrayarray{{}}{x=\\
\end{array}`). That tail is in the raw token decode, not added by PaddleX's
post-processing. `n(n+1)` in the Computer Modern sum came out as
`n(n(+1+)))`.

**Automatic indicators over all 91 book crops.** Each model had 1 empty
reading. One current reading is dropped by the pipeline's own repetition
filter, against none for plus-S. One current reading and two plus-S readings
have unbalanced braces.

## What it would take to switch

This section applies if the decision goes the other way, or for a better
model later.

- **Runtime.** Use ONNX Runtime, as today. Paddle Inference is 4.8 times
  slower here, because PaddleX blocklists oneDNN for this model. Its image is
  1.7 GB before weights.
- **Model file.** The official release is Paddle format only (Hugging Face
  `PaddlePaddle/PP-FormulaNet_plus-S` at `3d46f557`, `inference.pdiparams`
  sha256 `e464f944…`). Convert it in a build stage with PaddleX 3.8.0,
  PaddlePaddle 3.3.1, paddle2onnx 2.0.2rc3 and onnx-graphsurgeon; that stage
  was a 1.8 GB image. Without onnx-graphsurgeon, Polygraphy skips constant
  folding and the file is 334 MB instead of 232 MB. The output is
  reproducible: sha256 `e048777cc76258f2…003a465d` on two runs, so it can
  be pinned. The alternative is to host the converted file.
- **Service code.** Replace `rapid_latex_ocr` with one ONNX Runtime session
  plus PaddleX's four processor classes (`UniMERNetImgDecode`,
  `UniMERNetTestTransform`, `LatexImageFormat`, `UniMERNetDecode`). They are
  Apache-2.0 and about 350 lines; vendoring them avoids installing PaddleX.
  PaddleX itself brings GUI OpenCV (it checks for `opencv-contrib-python` by
  name, so it also needs `libgl1` and `libglib2.0-0`), plus modelscope,
  pandas, the Baidu SDK and the two LGPL packages. The runtime would need
  onnxruntime, numpy, opencv-python-headless, pillow, tokenizers, ftfy and
  pyyaml. `inference.yml` (2.2 MB) carries the tokenizer.
- **Image size.** Estimated, not built: about 0.93 GB, against 0.87 GB today
  (873 MB, minus 179 MB of old models, plus 232 MB of ONNX and 2 MB of yml).
  The PaddleX-based bench image was 997 MB before weights, about 1.23 GB
  with them.
- **Process count and layout.** Load the model once and run
  `FORMULA_WORKERS` threads on one session, in place of four spawned
  processes. `app.py`'s lifespan changes to a `ThreadPoolExecutor`, and the
  `BrokenProcessPool` path goes. A native crash then ends the whole service,
  and Docker restarts it; today a lost worker already makes the service
  SIGTERM itself. Keep the 8 admission slots.
- **Memory limit.** With the shared layout, 1536m holds: the peak was 939
  MiB including three concurrent books. Four processes would need at least
  3.5 GiB (peak 3.33 GiB), which is not advisable on a 16 GB host shared with
  the parser, layout, workers and databases.
- **The 120 s `DOCUMENT_SECONDS` budget.** There is ample headroom on ONNX:
  7 s for this book alone and 13–18 s with three books at once. On Paddle
  Inference, three books take 52–65 s, half the budget.
- **ONNX thread patch.** The Dockerfile's `sed` on `rapid_latex_ocr`'s
  `num_threads` default goes away. Set `intra_op_num_threads = 1` and
  `inter_op_num_threads = 1` in `SessionOptions` explicitly, because ONNX
  Runtime's default uses every core. Keep `cv2.setNumThreads(1)` and
  `OMP_NUM_THREADS=1`. If PaddleX's predictor is used instead, its ONNX
  engine needs the same two settings, and its Paddle path defaults to 10
  threads (`PADDLE_PDX_CPU_NUM_THREADS`).
- **Token limit.** Today's 128-token cap patch has no equivalent. The
  exported decode loop has no fixed trip count and stops on EOS or an
  internal condition; `inference.yml` says `max_seq_len: 1024`. The longest
  observed decode took 0.83 s (314 characters). The worst case was not
  measured; the client's 15 s per-request timeout bounds it.
- **Search text.** plus-S writes spaced letters inside text commands
  (`\mathrm{i n t e r n a l\ e n e r g y}`, `\operatorname{s i n}`). Keyword
  search would need those spaces collapsed; `_reading()` only collapses
  whitespace runs. The current model does this occasionally too
  (`V_{t o p}`).
- **Version and reindexing.** Bump `formula.VERSION` (today
  `rapid-latex-0.0.9-v1`). It is the suffix of `_pipeline_identity`, so new
  ingests get new donor keys and old and new readings never mix. Indexed PDFs
  keep their old estimates until reprocessed. There is no production data,
  so this is UAT only. Per runbook §7.7, roll the service and the workers
  together, and update the runbook's "four RapidLaTeXOCR processes", the
  requirements lock for the daily pip-audit, the test catalog and
  `test_formula_ocr.py`'s version assertion.

## What ran

- **Isolation.** Everything ran in `/opt/capy-formula-bench-20261215` and in
  containers and images named `capy-formula-bench-*`. Each container had at
  most 4 GiB and 4 CPUs with `--cpu-shares 128`, and model containers had no
  network. Production containers, projects and directories were not touched.
  The UAT ingest containers were redeployed by someone else at about 14:33
  CET, before the measured runs (14:39–15:00), and were up during them, so
  every number may include some contention.
- **Set A.** I downloaded the 157-page book (sha256 `73a7bdff…98232`). The
  deployed parser image `capy-ingest-nonprod-parser:f41980b6` ran
  `odl.refine.parse_pdf` on it: 2,068 blocks, no repaired PDF, 4.85 s. The
  deployed pipeline image `capy-ingest-nonprod-pipeline:f41980b6`, as uid
  10002 with no capabilities, then ran `formula._candidate` and
  `decode.formula_crops` in the decoder sandbox, in batches of 32. That gave
  95 candidates, 95 non-empty crops and 91 unique PNGs in 1.6 s, the same
  counts as Codex.
- **Set B.** The 12 PNGs from `make_ab.py` (DejaVu Sans and Computer Modern
  mathtext), plus `picture-equations-test.pdf` through the same parser and
  crop path: 6 candidates, 6 crops.
- **Current model.** The production image
  `capy-formula:f41980b6b9ae2f99d81dc81f1dbdacaa8d21fc3a` in new
  containers. The harness calls production `app.load()` and `app.recognize()`;
  the service runs the image's own command.
- **plus-S.** The same PNG checks and `looks_like_math` from production
  `app.py` run in front, via PaddleX `create_predictor` (`engine=onnxruntime`
  with 1 intra and 1 inter thread, or `paddle_static` with `cpu_threads=1`,
  `run_mode=paddle`). The shared-session runs use a direct ONNX Runtime
  session with PaddleX's processor classes. The service runs production
  `app.py` with `load`/`recognize` swapped in, or, for the shared layout,
  production's `read`/`health` handlers with a thread pool.
- **Harness.** Three cold starts in fresh containers; one process, two
  passes over each set (pass 2 equal to pass 1 for every model); a 4-process
  spawn pool, two book runs. Memory comes from `/proc/<pid>/status`,
  `smaps_rollup` and the container's cgroup v2 `memory.stat`/`memory.peak`.
  For the service runs, a host-side sampler read the container cgroup every
  0.2 s. Clients were 1-CPU, 1 GiB pipeline containers: first book, warm
  repeat, then three copies at once.
- **Bugs found in my own harness.** The first 4-process run of the current
  model crashed, because my harness lacked a `__main__` guard, so spawned
  children reran it. It was rerun after the fix (the row above). The first
  service run hung after its clients until released, because its `wait`
  also waited on the memory sampler; the measurements were unaffected.
- **Not measured.** A second real book, plus-M and plus-L, worst-case decode
  length, and the trimmed production image (only estimated above).

## Files

- `2026-12-15-formula-ocr-pp-formulanet.json` next to this file: the run
  records kept on the host, without OCR output texts.
- On the host, `/opt/capy-formula-bench-20261215/results` (1.9 MB): the
  scripts, the crop manifests and the raw results. The weights, the book, the
  ONNX files and every bench image and build-cache record were deleted.
- The harness and end-to-end records behind the tables above, the 91 set A
  crops, the reference readings and the grading sheet were in the Mac's
  temporary folder and were lost when it was cleared; their numbers are the
  ones in this report.
