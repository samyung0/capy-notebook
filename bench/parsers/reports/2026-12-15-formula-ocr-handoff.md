# Review handoff for PDF formula search

15 December 2026 · `codex/formula-ocr` from `origin/main` at `9ba707f7d`

**Ready for review. No rollout or backfill.** The goal is to find a page
when the math is stored as an image. Use `view_page` to verify notation and
numbers. Tables, Office documents, full-page OCR, layout and ODL-Java are unchanged.

## What to review

1. [Ingest selection](../../../pipeline/pipeline/ingest/formula.py) takes
   picture equations and uncaptioned, unlabelled native images up to 5% of
   page height. The [sandbox](../../../pipeline/pipeline/ingest/decode.py)
   renders up to 32 regions per batch at up to 300 dpi from the repaired or
   original PDF. Rotated pages and regions under 3 pt on either side are
   skipped. Equal PNGs share one read per document. Repeated margin art at
   identical rounded positions is suppressed.
2. The [service](../../../formula/app.py) screens ink coverage, saturation and
   connected components before RapidLaTeXOCR 0.0.9. A local Unix socket carries
   RGB PNGs up to 2048 × 256 and 512 KiB. Four single-threaded processes share
   eight slots including queued reads. The [image](../../../formula/Dockerfile)
   pins weights and patches the pinned wheel's ONNX thread default. Check
   that patch when changing the SDK. No runtime network or shared crop cache.
3. The [worker](../../../pipeline/pipeline/ingest/worker.py) keeps the source
   rectangle and formula marker, adding `[OCR estimate]` text before chunking.
   Check both display and inline cases. Inline markers can already be in
   prose, with the reading in a separate block. A 429 leaves the crop with
   the caller. Each file can occupy four slots and has a 120 s budget. There
   is no strict fairness guarantee. On failure the worker retains available
   text. Its PDF donor key gets an incomplete suffix. Unread pages still
   produce a null key. Check coordinator and worker version agreement.

## Evidence from Netcup

An earlier manual audit found 50 of 92 pictured expressions in the public
[157-page MATLAB book](https://www.opentextbooks.org.hk/tertiary-institutions/33089)
had no nearby equivalent in the original passages. In a separate crop trial
40 of those 50 were readable, six were questionable and four lost structure.
The same selection rules missed one of the 92 expressions. Its equivalent
appeared in code. The cutoffs were tuned on this sample.

For this branch I built the service on Netcup and ran isolated ingest
containers with one CPU and 1 GiB RAM each. They used the deployed pipeline
image at `e6e15859` with the four changed pipeline modules mounted, the
book's existing ODL content list, the PDF and an empty furniture list.
Timers cover sandbox rendering, filtering, socket calls and recognition.
They exclude parsing, chunking, embedding and database work.

| Load | OCR elapsed per copy | Service peak RAM so far | Peak swap |
| --- | --- | ---: | ---: |
| First book after startup | 9.35 s | 1338 MiB | 0 |
| Three simultaneous copies | 16.07, 18.63, 19.05 s | 1379 MiB | 0 |
| One warm repeat | 8.76 s | 1381 MiB | 0 |

All five runs saw 95 candidates, 91 distinct PNGs and 93 placements with
estimates. No OOM events. Chunking put estimates in 43 of 294 passages.
All five previously blank exercises on page 46 gained search text. On page
49 the stress formula survived, but the strain reading confused a length
symbol with a digit. Placements count repeats and isolated symbols. They
measure coverage only. The production search and embedding paths have
not been rerun with these estimates. The temporary project and files were removed.

## Verification and release

- 160 tests passed locally with Python 3.13 using `pnpm run test:pipeline:offline`
  on `pipeline/tests/test_formula_ocr.py`, `test_ingest_worker.py` and
  `test_ingest_compose.py`. Pipeline formatting and service Ruff checks passed.
- 181 passed on Linux with the formula, ingest worker and decoder sandbox
  suites, including the real sandbox. Counts overlap. The local Mac sandbox
  tests hit an existing process-group permission error.
- The deployment checks passed across both systems. macOS lacked `flock`
  for the app-host suite, so both app-host suites ran in Linux with stubbed
  deployment commands. The remaining deployment checks passed locally.
- Follow [the runbook](../../../openwiki/deployment-runbook.md#77-formula-ocr)
  to bring up the independent pool **before** enabling clients. Start with
  UAT. Test a second textbook, coloured math, decorative logos, matrices
  and a service outage. Check actual keyword and embedding ranks, false
  positives, parser latency and swap I/O under sustained mixed load.
  The 128-token limit can truncate long formulas. Existing indexed files
  need reprocessing to gain estimates.
