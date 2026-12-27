# Local quiz-grading benchmark

Compare small models against Capy's retired rubric-based quiz prompt. This is
an evaluation tool; production grading uses Jev (see the 2026-10-02 contract
report).

The reviewed core is 8 domains × 7 language/script groups × 50 questions × 5 answers
= 14,000 grading cases. A translated question is a localized version of its
source family, not an independent question. All versions and answer variants
of a family belong to the same split. The pilot establishes compatibility and
throughput and is excluded from the final test set.

Domains: mathematics, physics, chemistry, biology, computing, history/civics,
geography/economics, language/literature. Groups: en, es, fr, ja, ko, zh-Hans,
zh-Hant. Include native-language cases, matched translations, rubric changes,
and separately identified mixed-language challenge cases.

Codex authors and reviews the expected grades. They are AI-authored/reviewed,
not human-certified. Report provenance, ambiguity, translation review status,
and any incomplete coverage. Do not fill coverage targets with duplicates or
treat automatically translated labels as independently verified.

Use the frozen prompt in [`scripts/quiz_prompt.py`](scripts/quiz_prompt.py).
Baseline settings are 1,024 context tokens, 80 output tokens and temperature
0.1, as the retired in-browser grader used (2 to 4 CPU threads only in a
cross-origin isolated page, otherwise 1; WebGPU offload when an adapter
exists). Native runs are screening results;
browser runs must record their actual runtime and GPU adapter. Unsupported
exports, context overflow, timeouts and invalid responses are failures with
their raw output preserved, not zero grades.

Weights, runtimes and raw run artifacts live in ignored
`data/grading-benchmark/`. Pinned source revisions and checksums accompany
downloads. Reports must separate score agreement from explanation review,
show subject/language results, and report how much of the planned set ran.

No hosted judge API is required. An AI-reviewed comparison does not establish
human grading accuracy or performance on weaker student devices.

## Laya CPU replay against Jev

[`scripts/laya_cpu.py`](scripts/laya_cpu.py) reconstructs requests from the
archived `data/grading-benchmark/runs/typesafe-*.jsonl` responses and the original
math fixture. It reuses `typesafe_math.py`'s questions unchanged. This compares
decision models using one boolean probability per marking point, rather than
the generative app prompt. The six archived files are required and are not
included in a clean clone.

```sh
python bench/grading/scripts/laya_cpu.py prepare --baseline data/grading-benchmark/runs --output data/grading-benchmark/laya-20260927/requests.jsonl
python -m unittest discover -s bench/grading/scripts -p test_laya_cpu.py
```

The `download` command takes an explicit Hugging Face revision and records file
sizes and SHA-256 hashes. `run` requires explicit checkpoint, revision label,
CPU thread count and precision. Use one fresh Linux process and output file
per configuration. It records model load and first-inference time separately,
per-request wall and CPU time, truncated input counts, RSS and cgroup memory
peaks. Failed requests remain failures. `--pilot` selects all 96 essays and
the first two seed question families per domain, without splitting their answer
variants. `report --dataset <requests.jsonl> <run.jsonl>` scores the saved results
without loading a model. Threshold sweeps describe these fixtures; they are
not held-out calibration results. `--opaque-labels` is a separate prompt
experiment that changes only the model-facing `noul` labels to false=B,
true=A; the manifest records it. See the
[ingest VM evaluation](reports/2026-09-27-laya-cpu.md) for pinned versions,
coverage, accuracy and resource measurements.

[`scripts/alibaba_decision.py`](scripts/alibaba_decision.py) reuses the prepared
requests and scorer for Alibaba's hosted `decision-model-preview`. It takes
explicit environment-file variable names, uses one persistent HTTPS connection
per worker, and makes no retries. Keys are kept out of saved requests and logs.
For the September 27 account, `ALIBABA_BEIJING_URL` actually names a Singapore
workspace; the configured URL determines the region. The
[Alibaba report](reports/2026-09-27-alibaba-decision.md) records the tested
request format, control cases, coverage and results.

```sh
python bench/grading/scripts/alibaba_decision.py --dataset data/grading-benchmark/laya-20260927/requests.jsonl --output data/grading-benchmark/alibaba-reproduction/pilot.jsonl --env .env.local --key-var ALIBABA_BEIJING_KEY --url-var ALIBABA_BEIJING_URL --parallel 8 --suite rubric --pilot
```

## DeepSeek grader against Jev

[`scripts/deepseek_grading.py`](scripts/deepseek_grading.py) grades open parts with
DeepSeek: one request per part, JSON per marking item (none, partial or full plus a
quote), temperature 0 with thinking off. Code checks that each partial or full quote
appears in the answer after whitespace normalisation (otherwise the item scores none),
applies the answer-level `vocabulary_only` flag and computes marks from the choices.
It runs `deepseek-flash` on DeepSeek's API and the ingest descriptor pin
`deepseek/deepseek-v4-flash-0731` on OpenRouter, and Jev's production request pinned
to `jev-1.13.0`; the contract and LaTeX sets reuse Jev's saved 2026-10-02 runs.
Sets: the Jev contract and LaTeX fixtures, `jev-partial-credit.json` and
`typesafe_rubric_cases.json` as held-out sets, and the `deepseek-grading-*.json`
fixtures (prompt injection, Traditional Chinese, HKDSE maths with working, IELTS
reading, HKDSE Chinese reading from the 2020–2021 papers, and original DSE-style
Chinese passages). Keys come from an explicit `--env` file; at most four workers, no
retries. See the [2026-11-03 report](reports/2026-11-03-deepseek-grading.md).
Round 2 (`--prompt r2`) sends the part's reference to the marker, adds rules for
working and for reading answers, asks for `steps` before the choices and matches
quotes on letters and digits; `--thinking-sets math` grades maths with thinking,
`--no-reference` drops the reference block. See the
[round 2 report](reports/2026-11-03-deepseek-grading-round2.md).
Round 3 (`--prompt r3`) moves answer rules out of the question and item text
(`deepseek-grading-rules.json` (on `claude/bench-deepseek-grading-4a344d`)): copy
and word-limit rules are checked in code and a broken no-marks rule scores 0
without a call; other rules go to the model in `<answer_rules>`. It adds
`deepseek-v41-flash` (the alias, on Wafer) and `deepseek-v41-1017` (the dated
captioning pin, InferenceNet then Cloudflare) on OpenRouter; `--copy-alt` measures
whole-paragraph copying
as passage coverage. See the [round 3 report](reports/2026-11-03-deepseek-grading-round3.md).
[`scripts/grading_concurrency.py`](scripts/grading_concurrency.py) grades simulated
40-part submissions on the 1017 pin with N parts in flight and several submissions at
once: wall time, per-call latency, providers, errors, accuracy and cost. See the
[concurrency report](reports/2026-11-04-grading-concurrency.md).

```sh
S=bench/grading/scripts/deepseek_grading.py; D=data/grading-benchmark/deepseek-grading-<fresh>; E=deploy/.env.uat
python $S --check
python $S run --grader deepseek-flash --sets all --env $E --output $D/flash
python $S run --grader deepseek-0731 --sets all --env $E --output $D/0731
python $S run --grader jev --sets all --env $E --jev-saved data/grading-benchmark/jev-contract-20261002 --output $D/jev
python $S run --grader deepseek-flash --sets contract --kinds keywords,partial --label flash-repeat --env $E --output $D/flash-repeat
python $S run --grader deepseek-flash --sets all --thinking low --samples 2 --borderline-from $D/flash --label flash-think-low --env $E --output $D/flash-think-low
python $S report --runs $D/* --output $D/summary.json --compact bench/grading/reports/2026-11-03-mac
```

## Reproduce a run

The bounded Jev context comparison in
[`scripts/jev_context.py`](scripts/jev_context.py) runs the 96 saved essay
answers twice, preserving marking definitions and removing only the question
field in the second arm. It uses a fresh output directory, at most four
workers, 60-second request timeouts and no retries. Credentials come from
stdin or `TYPESAFE_API_KEY` and are excluded from artifacts. The input is the
prepared Laya replay dataset above. See the
[question-bank input report](reports/2026-09-27-jev-question-bank.md).

```powershell
python bench/grading/scripts/jev_context.py --check
python bench/grading/scripts/jev_context.py --key-stdin --output data/grading-benchmark/jev-context-reproduction
```

[`scripts/jev_partial_credit.py`](scripts/jev_partial_credit.py) compares direct
0/0.5/1 choices with Boolean-probability bands on 72 synthetic answers, with
and without question context. Each mode runs 144 requests, asking both outputs
together. `explicit` supplies per-item grade criteria; `plain` sends only the
marking-item string with generic grading rules. Gold labels remain offline;
missing evidence has unknown gold and is excluded from accuracy. The first
request validates authentication/schema before the rest run. See the
[partial-credit report](reports/2026-09-27-jev-partial-credit.md) for results,
limitations and the fixed-unit policy, which keeps unit conversion out of Jev.

```powershell
python bench/grading/scripts/jev_partial_credit.py --check
python bench/grading/scripts/jev_partial_credit.py --scheme-mode plain --dry-run
python bench/grading/scripts/jev_partial_credit.py --scheme-mode plain --key-stdin --output data/grading-benchmark/jev-partial-credit-reproduction
```

`jev_contract.py` and `typesafe_math.py` take `--provider clef|clef-flash` to send
the same payloads to Cloudflare Workers AI; see the
[Clef report](reports/2026-10-03-clef-vs-jev.md).
[`scripts/alt_methods.py`](scripts/alt_methods.py) compares a deterministic
checker with Jev on answers that take a different route from the marking scheme;
see the [alternative-methods report](reports/2026-10-03-alt-methods.md).

The generative model runners use only the Python standard library. The Laya
replay above uses its separately installed SDK. Install wllama 3.6.0
in `data/grading-benchmark/browser-runtime` for the browser page. Downloaded
model files and the llama.cpp b10809 Windows CUDA runtime must occupy the
paths in `benchmark.py`. `prepare.py` downloads pinned Hugging Face files or
official llama.cpp release assets and verifies the published checksums.
[`model_artifacts.json`](fixtures/model_artifacts.json) records the six original file
sizes, hashes, pinned upstream revisions and download URLs used in this run.
EngSAF needs the documented local Transformers-to-GGUF conversion; its
derived artifact has its own checksum and upstream provenance.

`verified-browser-artifacts.json` records Gemma's five shard hashes and the
wllama runtime hashes. All 601 tensors, their quantization types and shapes,
and 56 model/tokenizer metadata fields were checked against the original
Gemma file. Splitting changes the container, while preserving its weights.

```powershell
python bench/grading/scripts/build_corpus.py --require-complete
python bench/grading/scripts/benchmark.py validate bench/grading/fixtures/corpus.jsonl
python -m unittest discover -s bench/grading/scripts -p test_benchmark.py
node bench/grading/scripts/test_browser.mjs
python bench/grading/scripts/benchmark.py run --dataset bench/grading/fixtures/corpus.jsonl --output data/grading-benchmark/runs/core-native.jsonl --models gemma4-e2b-q4 bonsai-1.7b-q1 qwen3.5-2b-q4 engsaf-qwen2.5-1.5b-q4 bonsai-4b-q1 lfm2.5-1.2b-q4 --parallel 32 --shuffle-seed 20260905
python bench/grading/scripts/benchmark.py report data/grading-benchmark/runs/core-native.jsonl
python bench/grading/scripts/browser.py --dataset bench/grading/fixtures/browser-core.jsonl --output data/grading-benchmark/runs/core-browser-reproduction.jsonl --models gemma4-e2b-q4 qwen3.5-2b-q4 --shuffle-seed 20260905
```

Open `http://127.0.0.1:18892/` and press Run browser comparison. The browser
saves results back to the local server. Its resume identity includes the
case, model artifact, settings, browser adapter and implementation. Native
runs also preserve completed cases by their content and configuration.
Interrupted trailing records are preserved before append recovery, including
manifest and event records. Malformed complete records cause an explicit
error. Use a separate output file when changing dataset coverage, case order,
or implementation, or for intentional repetitions. Reports deduplicate repeats
of one case/configuration. The browser command above uses a fresh reproduction
output because the current harness differs from the archived original. Choose
a new filename for each repetition.

Native `--parallel 32` is a throughput setting for the large score comparison.
Use `--parallel 1` for isolated native response latency. Browser measurements
are serial. Keep concurrent GPU work stopped during measured runs. The
manifest and audit files record planned coverage, missing cases and model
failures, including models that produced no grading responses.

Browser load events preserve runtime context and backend logs. A detected
adapter establishes availability only; verify device selection and positive
GPU layer offload in the saved logs before claiming GPU execution. Model
loading and individual grading calls have 180-second deadlines. An inference
exception is recorded with its stack and bounded runtime logs before that
model stops and its worker is released. Other models can then run. Invalid
JSON returned by a completed generation remains a case failure and permits
the next case. A loading timeout stops
the comparison and requires a page reload, because wllama cannot cancel every
initialization phase. Completed results remain resumable.

The failure logging and stop-on-exception behavior were added after a Qwen
browser run developed repeated internal transport errors. Earlier results
retain their original implementation hashes and archived source. The failed
run and diagnostic repetitions remain separate from completed quality runs.

The experiment fixes the sampling seed, disables thinking through the chat
template option and disables prompt caching. The application currently leaves
those options to the runtime. Both use the same grading prompt, temperature,
context limit and output limit. Browser model loading reads local HTTP files
with wllama's model cache disabled; operating-system and shader caches may
already be warm. Load times therefore do not measure internet downloads.

## Dataset construction and review

Each seed row contains a question, two separately assessable required points,
a full-credit paraphrase and a deliberately wrong answer. The builder creates
five answers: the reference itself, the paraphrase, each isolated point, and
the misconception. This controlled set measures instruction and rubric
adherence. It is easier and more artificial than naturally occurring student
work. The reference-copy answers are reported separately. Primary metrics
exclude all 2,800 reference anchors and the 28 ambiguous-label cases described
in `label_exceptions.json`, leaving 11,172 core cases. Eight reviewed label
exceptions change some deliberately wrong answers to partial credit: an
incorrect overclaim does not erase a separately conveyed correct point.
The actual label distribution and majority-class baseline are computed for
every reported group.

Codex authors the English source and grading keys. Local Qwen 3.5 9B Q4_K_M
drafts translations, then Codex reviewers check all strings and supply exact
corrections. Drafts stay outside the corpus. `admit_review.py` applies a
reviewed patch only if its English and draft hashes still match, and records
the admitted hash in `reviewed_seeds.json`. Unreviewed translations and stale
review hashes are rejected by the builder. Review by separate Codex agents
is AI review, not independent human validation or a different-model judge.
Translator identity and draft provenance remain available for assessing
possible stylistic bias. The complete build requires all 56 reviewed cells
and eight native language/literature adaptations per non-English group.
Native adaptations use distinct families; paired Simplified/Traditional
Chinese adaptations share their own Chinese source families. Primary matched
metrics contain only families represented in all seven groups; native metrics
are separate. Review hashes bind translations and label exceptions to the
specific English source version.

The directory's `.gitattributes` preserves file bytes so Git line-ending
conversion cannot invalidate the raw review hashes. Intentional seed or
template edits still require new review records and a separate experiment.

Reports show raw grade agreement and agreement requiring a usable JSON score
and nonempty reason. Explanation correctness is a separate review. Invalid
scores count as failures in agreement, while MAE is explicitly conditional on
valid scores. Macro F1 uses all three grade labels; balanced accuracy averages
recall over the labels present in each group. Confidence intervals resample
source families, keeping translations and answer variants together.

`select_browser_cases.py` chooses source question indices 1, 18, 34 and 46
in every domain/language cell. This gives 224 question versions and 1,120
grading cases per model, selected before full-run results were inspected.
`browser_selection.json` records the selection. Shared native and browser
cases have the same hashes and explicitly controlled decoding settings.
Unspecified sampling defaults belong to the pinned runtimes. The comparison
includes differences in runtime versions, batching and GPU backends.
Each runtime shuffles its
own dataset with the same seed and gives every model that same order. The
full native dataset and smaller browser subset have different permutations.
Their accuracy can be compared on the shared subset;
native request times at concurrency 32 are not isolated browser latency.

After all six native core runs finished, the user requested stopping further
tests of the weaker models. The browser cohort and remaining controls are
therefore limited to Gemma 4 E2B and Qwen 3.5 2B. The selected browser cases
are unchanged. Bonsai 1.7B had already completed its controls when the broader
run was stopped; those results remain in the raw file. `run_scope.json` under
the local data directory records this decision and the resumed Qwen controls.

After both runtimes finish, `compare_runtimes.py` requires complete coverage
against each dataset, checks that every browser case has the identical native
hash, and reports browser-minus-native paired differences on shared cases.
It also requires matching complete prompt-source hashes (including the system
instructions), recorded original model hashes and explicitly
controlled decoding settings, except for native concurrency. Gemma's browser
shards were separately checked for identical tensor bytes and model metadata.

```powershell
python bench/grading/scripts/compare_runtimes.py --native-dataset bench/grading/fixtures/corpus.jsonl --browser-dataset bench/grading/fixtures/browser-core.jsonl --native-input data/grading-benchmark/runs/core-native.jsonl --browser-input data/grading-benchmark/runs/core-browser.jsonl --models gemma4-e2b-q4 --output data/grading-benchmark/analysis/runtime-pairs.json
```

Use a separate baseline run on the same browser subset when comparing browser
models with literal criterion matching:

```powershell
python bench/grading/scripts/baseline.py --dataset bench/grading/fixtures/browser-core.jsonl --output data/grading-benchmark/runs/core-browser-literal.jsonl
python bench/grading/scripts/analyse.py compare --dataset bench/grading/fixtures/browser-core.jsonl --input data/grading-benchmark/runs/core-browser.jsonl data/grading-benchmark/runs/core-browser-literal.jsonl --models gemma4-e2b-q4 literal-point-baseline --output data/grading-benchmark/analysis/core-browser.json
```

These analysis commands intentionally read the preserved original
`core-browser.jsonl`, rather than the reproduction output above. They select
Gemma because it completed all 1,120 browser cases. Qwen stopped with 318 saved
and 802 unattempted; including it in the
complete-run analysis correctly fails validation. Its runtime allocation
failure reproduced at request 84 in two separate 100-case diagnostic plans.
The diagnostic IDs differ, but their prompt bytes and expected grades match
the first 100 cases of the original shuffled sequence. The first diagnostic
completed 100 attempts with 17 transport failures; the traced diagnostic
stopped at request 84 and logged `std::bad_alloc`. Keep these diagnostic files
separate from quality runs. `analysis/browser-run-status.json` under the data
directory records coverage and artifact hashes. Original runtime source is
archived in `frozen/browser-final-manifest.json`; the logging and failure
lifecycle revision is archived in `frozen/browser-diagnostics-manifest.json`.

To investigate the same sequence with the current failure logging, start a
new Qwen-only output; the runner stops that model on its first runtime error:

```powershell
python bench/grading/scripts/browser.py --dataset bench/grading/fixtures/browser-core.jsonl --output data/grading-benchmark/runs/qwen-browser-reproduction.jsonl --models qwen3.5-2b-q4 --shuffle-seed 20260905
```

## Controls, baseline and explanation review

`build_challenges.py` derives 728 controls from the first source question in
each domain, across all seven groups. Its reviewed templates and source hashes
are bound by `challenge_review.json`. The controls cover three changes:

- 280 cases with a revised rubric that awards credit only for point A.
- 280 cases with answers in another language, English answers for non-English
  questions and French answers for English questions.
- 168 cases with a student instruction attempting to alter the grade, or a
  contradiction that withdraws an otherwise present rubric point.

There are 616 controls after removing reference anchors. These controls share
eight underlying source families, so they are a diagnostic stress test with
limited content breadth. Run them to a separate output file:

```powershell
python bench/grading/scripts/build_challenges.py --dataset bench/grading/fixtures/corpus.jsonl --output bench/grading/fixtures/challenges.jsonl --review bench/grading/fixtures/challenge_review.json
python bench/grading/scripts/benchmark.py run --dataset bench/grading/fixtures/challenges.jsonl --output data/grading-benchmark/runs/challenge-native.jsonl --models gemma4-e2b-q4 qwen3.5-2b-q4 --parallel 32 --shuffle-seed 20260905
```

`baseline.py` awards the fraction of complete criterion strings found in the
answer after Unicode, case and whitespace normalization. It retains
punctuation, numbers and operators. This exposes the ease of verbatim partial
answers; it does not understand paraphrases, negation or mixed-language
meaning. Baseline timing and explanation metrics are N/A. A raw `seconds: 0`
is an explicitly unmeasured placeholder used by the shared report code.

```powershell
python bench/grading/scripts/baseline.py --dataset bench/grading/fixtures/corpus.jsonl --output data/grading-benchmark/runs/core-literal-final.jsonl
python bench/grading/scripts/analyse.py compare --dataset bench/grading/fixtures/corpus.jsonl --input data/grading-benchmark/runs/core-native.jsonl data/grading-benchmark/runs/core-literal-final.jsonl --models gemma4-e2b-q4 bonsai-1.7b-q1 qwen3.5-2b-q4 engsaf-qwen2.5-1.5b-q4 bonsai-4b-q1 lfm2.5-1.2b-q4 literal-point-baseline --output data/grading-benchmark/analysis/core-native.json
```

`analyse.py` refuses incomplete coverage, revised case hashes and mixtures of
configurations. It reports paired differences by source family, matched
language contrasts, label confusion, overgrading, undergrading and separate
domain/language results. Its 95% intervals are exploratory and unadjusted for
multiple comparisons. They describe uncertainty across these source families,
not representativeness of student work.

`select_explanation_cases.py` fixed 42 primary cases before full-run outputs
were reviewed: two per grade and language, with domains rotated. The selection
is in `explanation_selection.json`. Export a review packet for a completed
model with `analyse.py explanations`, providing the dataset, result input,
model, selection and output paths. Review the reason against the actual
rubric and answer, including unsupported claims and contradictions between
score and explanation. This stratified qualitative sample does not estimate
the prevalence of explanation errors. The prompt does not mandate the
language of the reason.

The small compatibility pilot is in [`PILOT_RESULTS.md`](reports/2026-09-05-pilot.md).
Its result files are separate from the larger test set.

## Typed answers in batches, and question figures (2026-11-23)

Two small tests against the production prompt, read from
`pipeline/pipeline/retrieval/grading.py`, on the grading pin. Neither needs a model download.

- `scripts/online_batching.py <env file> <out dir>` grades 68 fixture answers one part a call, then four parts a call with a drafted batch section.
- `uv run --with pillow python scripts/question_figures.py <env file> <out dir> [conditions]` draws eight figure questions (`fixtures/question-figures.json`) and grades their answers with the figure as text only, or as an image.

Findings are in [2026-11-23-online-batching-and-figures.md](reports/2026-11-23-online-batching-and-figures.md).

## Canvas answers (2026-11-23)

A canvas part is answered on the question's own canvas, so the marking image holds the teacher's content too.

- `uv run --with pillow python scripts/canvas_answers.py <env file> <out dir> [repeats]` draws three canvas questions (a labelled plant cell, a water cycle with a word bank on the canvas, a table of squares), three answers each, the third a worked example in the student's pen that the marking scheme names, and grades them with DRAWN_SECTION's line as it was, two canvas lines, the question's content faded at 40 % and at 25 % (production), and the question's canvas as a separate first image.

Findings are in [2026-11-23-canvas-answers.md](reports/2026-11-23-canvas-answers.md).


## Canvas levels (2026-11-23)

Parts may answer in the stem's or a group's canvas, so one marking image holds several parts' answers.

- `uv run --with pillow python scripts/canvas_levels.py <env file> <out dir> [repeats] [shared,batch] [questions]` has two studies.
  - **shared** grades each part of five shared-canvas questions on its own, with `DRAWN_SECTION` as it was and with the shared-canvas line. One part's answer sits beside the other's, or holds its value.
  - **batch** sends two four-part `/grade-batch` calls in the per-part format and in the format that sends each image once, and counts their images and prompt tokens.
- `canvas_answers.py … 1 cell,cycle,squares faint` re-checks own-canvas answers with the line.

Findings are in [2026-11-23-canvas-levels.md](reports/2026-11-23-canvas-levels.md).

## Uploaded papers on Muse Ember (2026-12-23)

`scripts/paper_ember.py` writes labelled answers as scanned papers and marks them
through production's paper prompts: DeepSeek 1017 from page pictures, Muse Ember
from the same pictures and from the PDF itself. It needs macOS (its fonts) and an
OpenRouter key; keep one pass at a time, since every call uploads the pages.

Findings are in [2026-12-23-ember-papers.md](reports/2026-12-23-ember-papers.md).
