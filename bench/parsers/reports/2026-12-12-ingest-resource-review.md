# Ingest CPU, memory and extraction quality

12 December 2026 · ODL v20 and chunker v12

Keep ODL for digital documents. The best local evidence favors doing less work to verify headings, retaining fewer page objects, and admitting scan bytes before expanding them. For the biggest simultaneous memory peaks, test limiting concurrent JVMs independently of Python workers. Keep the existing per-document heap and isolation until that test passes.

## Scope

Pipeline source references below are relative to `pipeline/pipeline/`.

Reviewed local main `5ad6cb503`, checked relevant differences against the available origin/main `f89201e11` and the working tree of `claude/epic-robinson-d80644` at `788163e32`. The measured parser and packing functions agree. Preview capture has changed. No deployments, provider calls or shared-host tests. All new experiments were in memory on the developer Mac, Python 3.12 and PyMuPDF 1.28.2. No application changes.

The parse coordinator downloads and hashes the source, checks ready donors, and hands off a validated bundle. Modern Office formats first become PDFs through LibreOffice. Legacy formats first convert to modern Office. The parser checks the PDF, repairs fonts, flattens dense vector regions in a private copy **before** Java, then runs structure and repair passes. It renders page one and sends images of text-poor pages to the worker. The worker reads those pages, packs chunks, retains verified headings, scores confidence, reuses or embeds vectors, writes rows and creates the descriptor. Direct text, CSV/TSV, image and audio routes skip ODL. See [ingest workflow](../../../openwiki/agentic-retrieval.md#ingest-workflow) and `pipeline/pipeline/ingest/plan.py`.

## What dominates a parse

I regrouped the two seven-client candidate runs from [November's host comparison](2026-11-10-jvm-flags.md). Each share is summed phase time divided by summed server time in that page band. Jobs overlap, so these are elapsed-time shares, not CPU fractions or a production traffic mix.

| Pages | Distinct PDFs | Median server time across both runs | Java | Structure + repairs | Flatten |
| --- | ---: | ---: | ---: | ---: | ---: |
| 1–5 | 13 | 1.0 s | 83% | 5% | <1% |
| 6–50 | 32 | 2.8 s | 52% | 40% | 3% |
| 51–300 | 20 | 8.2 s | 43% | 47% | 5% |
| 301–1,016 | 15 | 15.2 s | 27% | 65% | 4% |
| All | 80 | 4.3 s | 36% | 55% | 4% |

The longest 15 account for 56% of summed time. On the separate heavy 1,400-page fixture the first seven active jobs averaged 227.6 s each. Structure and repairs took 158.6 s, flattening 33.6 s and Java 29.0 s. The parser container peaked at 10.5 GiB, with simultaneous JVM RSS reaching 7.69 GiB. Phase peaks occur at different times. The 80 ordinary PDFs peaked at 4.1 GiB under seven clients.

The quick compiler and earlier stage optimizations already reduced the 80-document batch from 184 s to 127–129 s. The [pre-Java memory release](2026-10-21-parser-v19-sandbox-stress.md) is also in place. The historical 60% Java CPU figure predates these changes. Serial GC hit a heavy-book slowdown and the local 512 MiB heap experiment failed on an 856-page book. Avoid lowering every heap, sharing a long-lived JVM across uploads, or adding an eighth child on the shared host on this evidence.

**Next capacity experiment.** Keep seven parse children and compare seven, five and four simultaneous Java phases on an isolated host. Acquire before spawn, include waiting in the existing deadline and release on child failure. Compare aligned heavy books, a mixed queue and short jobs arriving behind books. Measure peak cgroup memory, host available RAM, swap, CPU, queue age and p95 time to searchable. This may stagger the RAM peak while other children run Python. It can also delay short jobs. No gain is assumed.

**Where to profile next.** The November Mac replay of the optimized Python stages (`runs/br2-branch/*/meta.json`, 80 documents) totals 293 CPU-seconds. Picture classification and heading sourcing account for 52.5 and 44.6 s, including the cost of loading page text for later stages. Formula structure costs 44.2 s, layout heading recall 23.6 s, hidden-layer detection 21.2 s and table recovery 8.8 s. Dropping table repair has a small upside and a direct quality cost. Profile `scripts._restore_page` separately on math and prose. For repeated page reads, benchmark a compact line iterator over the existing column store before adding more caches. The stage order in `parser/odl/refine.py` matters because later steps consume earlier corrections and document-wide facts.

## Local experiments

These are separate, non-additive measurements. The local November files live under the ignored `bench/parsers/reports/local/`. The 21 cached, rewritten PDFs are a convenience sample with several long books. Their final saved block lists precede VLM insertion. All timings below use process CPU unless labeled otherwise.

### 1. Verify only headings the packer may need

Today `ingest/worker.py:2072–2083` packs first, then the PDF decoder gathers glyphs and text traces for every candidate heading. `retrieval/headings.py:55–85` skips most of those headings before it even asks whether they were verified. The expensive check is only needed for headings missing from the indexed text and passing the furniture rules. All page text is still needed for confidence.

| Paired replay on 21 PDFs, 5,388 pages | Baseline | Candidate | Same result |
| --- | ---: | ---: | --- |
| Reuse `parser/odl/source_text.py:76` centre test for all candidates | 67.41 s | 51.81 s | All page texts and 5,234 visible heading indexes |
| Test only the 159 needed out of 5,385 candidates, plus the centre test | 70.77 s | 15.48 s | All page texts and retained chunk lists on 21/21 |

**The 78% reduction applies only to evidence computation.** It excludes packing, candidate selection, process startup, Java and providers. The two comparisons have independent baselines. The second intentionally returns fewer unused proofs.

Method: alternate order by PDF. Read `2026-11-10-repair-ablation/cache/branch/*/document.pdf` with matching `runs/br2-branch/{name}/content_list.json` and frozen furniture from `meta.json`. Run the production packer (11,172 initial chunks). Record the indexes for which `retain_headings` queries membership in `verified`. Keep those indexes stable, ask `odl.evidence.page_evidence` for all or just those candidates, then compare the final retained chunks and full page texts. The evidence kernel used was the Office implementation with the same glyph checks as `ingest/decode.py:353–418`. The sandbox and full PDF ingestion path still need testing.

**Implementation direction.** Split heading selection and insertion so the checks run once. Send the already selected candidates to the PDF decoder in its existing isolated process. Share the float32-compatible centre test where packaging allows. Office has already discarded its PDF by packing time, so keep all Office proofs and use just the centre-test optimization there. Preserve the exact repaired source, page coordinates and confidence text.

**Correctness issue found in the current Office path.** `parser/app.py:333–338` freezes verified headings as block positions. `ingest/worker.py:2034–2054` inserts successful VLM reads into the middle of that list. `_page_chunks` then uses the old positions. In a two-page synthetic packing check, an inserted scan on page 1 shifted the standalone heading “Matrices and Determinants” on page 2 from position 0 to 1. Passing the frozen set {0} returned only the scan. Remapping to {1} returned both. This demonstrates the packing error, without a live Office conversion. It affects heading-only retention, not every section path. Remap original positions while merging page reads, including unread and partially cached pages. Never assign a native proof to a new VLM block. Treat any changed indexed output as a separate versioned change.

### 2. Bound scan bytes before preparing requests

`pipeline/pipeline/ingest/worker.py:2009–2026` starts one task per rendered page. It reads the JPEG and makes its base64 URL **before** acquiring the semaphore. A slow provider lets every queued page retain both representations.

I ran the current function in isolation with 500 synthetic 128 KiB page buffers and 40 permitted cache calls. The cache was blocked while measuring, with no provider or storage traffic. Moving only the read and URL construction inside the semaphore cut peak traced Python allocations from **147.22 to 12.72 MiB**. Both runs returned 500 unread page IDs after release. This measures Python allocations under backpressure, not process RSS or a typical scan.

Start here. Preserve ordering, cache keys, partial reads, cancellation, charging and busy handling. Then consider constructing the URL only on cache misses. A separate parser-side peak remains: `parser/app.py:331,669–706,1242–1279` builds a list of all JPEGs, writes a result file, loads the images again in the API, then packages them. Stream bounded image entries from disk if scan peaks remain high. Keep checksum and size checks.

### 3. Keep heading evidence without holding every span

`parser/odl/headings.py:57–105,424–464,556–628` retains all visited pages' reconstructed span dictionaries through role correction. The later rules need matched spans plus each page's dominant font and rounded size. I tested keeping only the current page's spans, caching that style per page, and retaining the original matching spans.

| Warm page store, peak Python allocations during role correction | Current | Smaller cache |
| --- | ---: | ---: |
| Open Logic, 1,016 pages | 227.53 MiB | 13.08 MiB |
| Java textbook, 856 pages | 161.16 MiB | 18.79 MiB |
| Biology, 610 pages | 45.75 MiB | 9.99 MiB |

Identical serialized role outputs in all three cases. The test warmed the existing column store and replayed **final cached blocks** rather than the exact earlier stage input. It excludes native allocations, the column store and JVM. Recheck on a complete parse. The largest savings occur after Java exits, so they cannot simply be subtracted from the container peak.

Also inspect `styles.py:22` copying the full native tree before finding yellow cells, and `refine.py` retaining that tree past its last use in list geometry. Prefer a lazy copy on the first change or explicit single ownership. Move document-wide facts into small summaries only where the stage order stays intact.

### 4. Optimize dense drawings only where they matter

For the 610-page Biology fixture, specializing rectangle-in-rectangle comparisons in memory to use the same four coordinate bounds reduced full `flatten.flatten` CPU from 7.93/8.21 s to 6.93/7.08 s in alternating order. The same 137 pages had regions. Regions, quiet regions and rewritten PDF hashes excluding trailer IDs matched. Metal fabrication and Waterworks had no flattened regions and negligible change. The probe specialized the PyMuPDF rectangle method process-wide. A production change should target local comparisons in `flatten.py:223–277`, with blind output checks. This is lower priority for ordinary uploads.

## Embeddings and handoff

- `retrieval/models.py:547–587` batches requests but accumulates every vector as Python floats. `retrieval/indexing.py:140–195,300–350` holds these alongside formatted strings through insert and summary. Reused vectors take a text → Python floats → text round trip in `retrieval/store.py:146–215`. On this Python build, 100 synthetic 2,560-dimensional vectors scaled to 1,000 used about **78 MiB** for floats and lists plus **26 MiB** for the six-significant-digit strings. The cached Open Logic pack yielded 1,931 distinct inputs, roughly 201 MiB by that model before other job memory. This is a representation estimate, not measured worker RSS.
- Convert each completed batch directly to the existing literal format and release the floats. Keep reused vectors compact, verifying exact halfvec equality. Release rows before awaiting the descriptor. Keep model pins, usage settlement and exact input deduplication. Then compare batched chunk and vector inserts with the current two sequential executes per chunk (`store.py:973–1060`). Preserve atomic replacement, claim fencing and previous-index availability. Keep provider waits outside the write transaction.
- `parse/parser_client.py:523–552,591–596,648–703` validates the coordinator handoff and independently verifies the worker's private copy. Within extraction the worker parses the content list in validation and again from disk. Return the already validated blocks and refinement from that same private copy. Keep both trust boundaries. `retrieval/packing.py:206` also deep-copies all blocks to add table metadata. Copy on change is worth profiling.
- The parser's scan cap is checked after the full parse. An early rejection experiment is worthwhile only for over-cap inputs if detection can prove the same result on the repaired PDF. An unconditional extra text walk would charge every ordinary document.

## Formula and table quality

The [older MinerU comparison](2026-10-12-v12-vs-mineru-unseen-books.md) used v12, not current v20. Its 72 pages included only four tables. It found stronger formula structure but also wrong digits and units. [Later native repairs](2026-10-12-parser-v13-budget.md) improved Waterworks. The [table audit](2026-09-09-odl-table-integration-experiment.md) caught a dropped 834.8 and merged task headers. These are valuable regression cases.

The production packer already preserves explicit native headers, merged-cell notes and captions where supported. Of 1,548 table blocks in 79 nonempty cached packs, 263 were marked for the specialized path after contextualization. That fraction measures routing, not accuracy. `retrieval/confidence.py` can miss swapped cells when every word survives, and gives a VLM page 1.0 by design. Low confidence alone is a poor selector.

Run a separate blind trial on digital formula and table regions. Sample both flagged and unflagged pages including Office exports, multi-row headers, fractions, matrices, units and outlined formulas. Compare current chunks, selective crop reads and the existing question-time source view. Grade exact digits, signs, units, numerator/denominator, header-to-cell association, citation box and answer correctness. Measure missed cases, false corrections, calls, latency and credits. Keep the original when a proposed correction conflicts with visible numbers or lacks support. Any new automatic paid read or changed chunk identity needs a separate decision. Avoid a full-document second parser on current evidence.

## Limits and verification

The [ingest host example](../../../deploy/ingest-host.env.example) and Compose defaults describe seven children, depth eight, 600 s per document, 1 GiB Java heap, eight coordinator claims, four 1 GiB ingest workers and 40 VLM reads per job. The older deployment runbook still mentions five children and four coordinators. Actual running values were not queried.

- PDF page count and placement/paint checks precede Java. DOCX/PPTX shape or row checks precede LibreOffice. XLSX lacks that specific XML precheck. The converted PDF still gets checked. The configured examples are 1,400 pages and 500 text-poor pages. PDF limits are 250,000 placements per file, 40,000 per page and 2 million paints. See `parser/odl/elements.py:16–35` and `parser/app.py:268–294`.
- Content and bundle limits include 250,000 blocks, 128 MiB content or entry, 256 MiB archive and 512 MiB expanded. They bound serialized sizes. Several checks follow allocation. Image pixels, audio duration and delimited tables have route-specific limits of 100 MP, two hours, 1,000 columns and one million estimated tokens.
- `ingest/worker.py:663–670,1572–1581,3425–3452` distinguishes ordinary indexing limits from parser resource failures. A first upload over an indexing limit stays usable but unindexed. A refused refresh keeps the published version. A terminal resource failure is a different outcome.
- Before deployment, rerun the 80-document comparison and heavy-book queue plus mixed Office/scan fixtures using the shipped Linux image. Compare blocks, outlines, page evidence actually used, chunk text, confidence, citation geometry, vectors, donor hits and billing events. Add partial scan retries and a mixed Office heading case. Measure parse-only and upload-to-searchable time separately. A CPU-only change should preserve output. Version intentional content changes separately.

Raw timing inputs for the phase table were `2026-11-11-normal-docs/results/q7-cand-r{1,2}/burst.jsonl` and `2026-11-11-capacity-flags-speed/results/a7-c1/burst.jsonl` under the local report directory. The cached replay and synthetic probes are diagnostic evidence. They do not establish production throughput.
