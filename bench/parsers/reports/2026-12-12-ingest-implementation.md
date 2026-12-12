# Ingest capacity after the parser and worker changes

12 December 2026 · Implementation of the [ingest review](2026-12-12-ingest-resource-review.md)

## How many jobs fit

**Fourteen active heavy parses fit in the isolated parser.** This was the largest concurrency tested, with only four simultaneous JVMs and a larger API thread pool. It used 12.23 GiB at peak, leaving a minimum 2.35 GiB available host-wide. At that level the other pipeline processes could consume the entire margin. Throughput was 17.5% below eight.

**Eight active parses gave the highest measured heavy throughput.** With eight direct clients and no separate Java ceiling, throughput rose 11.4% from seven and the slowest client took 5.6 s longer. Twelve children with four Java slots fit, but the 12th completion took 145 s longer than the eighth completion in the eight-child run. At 7.74 out of eight cores busy in the eight-child burst, extra RAM buys little CPU throughput.

For the mixed corpus the eighth worker saved only 0.3 s per batch, with a higher p95. Keep seven for mixed use. Eight is a candidate for a long-book backlog when other workloads leave room. The current coordinator can feed it. The shared host has no measured production traffic mix and this is a sizing recommendation only.

The production example has [seven parse children, eight claims and four ingest workers](../../../deploy/ingest-host.env.example). One [coordinator process per claim](../../../pipeline/pipeline/ingest/parse_worker.py) waits for a parse. The eighth document can wait in the parser FIFO. These eight claims represent the same documents as the parser's seven running and one waiting. Up to four **other** jobs can be processing completed bundles or direct uploads. Two import workers have a separate budget.

The [parser](../../../parser/app.py) counts active and waiting jobs toward a maximum depth of 16. The [pipeline](../../../pipeline/pipeline/config.py) limits a single coordinator pool to eight. Raising parser workers alone past eight cannot fill the extra slots through that pool. A production change beyond eight needs coordinator capacity, memory for those processes and a larger queue depth. The larger trial below used direct parser clients.

## Shared ingest host

Single passes on 8 vCPUs and 15.62 GiB RAM with the other deployed containers left running. Each row is a fresh disposable container, with a private spool and work volume. The parser had the production 14 GiB memory limit, 1 GiB heap per JVM and 600 s document deadline. Clients submitted one request per available child and immediately replaced each completed request while work remained. Pages/min is total completed pages divided by elapsed time. Peak includes cgroup file cache. Host available is the lowest sampled MemAvailable during that pass. Individual and aggregate process peaks occur at different times.

| Corpus and variant | Children | JVMs at once | Batch s | Pages/min | Client p95 s | Peak GiB | Host available GiB | Avg cores |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Mixed, baseline | 7 | 7 | 154.3 | 4,443 | 24.3 | 3.54 | 9.60 | 5.10 |
| Mixed, optimized | 7 | 7 | 143.5 | 4,777 | 22.5 | 3.50 | 9.64 | 5.15 |
| Mixed, limited Java | 7 | 4 | 144.2 | 4,754 | 22.8 | 3.70 | 9.40 | 5.12 |
| Mixed, optimized | 8 | 8 | 143.2 | 4,787 | 25.1 | 3.79 | 10.70 | 5.37 |
| Heavy, baseline | 7 | 7 | 248.8 | 2,363 | 248.7 | 10.17 | 3.20 | 6.94 |
| Heavy, optimized | 7 | 7 | 216.8 | 2,712 | 216.7 | 10.14 | 3.20 | 6.95 |
| Heavy, limited Java | 7 | 5 | 230.3 | 2,553 | 229.9 | 8.29 | 5.33 | 6.50 |
| Heavy, limited Java | 7 | 4 | 241.9 | 2,431 | 241.7 | 7.71 | 5.99 | 6.48 |
| Heavy, optimized | 8 | 8 | 222.4 | 3,022 | 222.3 | 11.96 | 2.78 | 7.74 |
| Heavy, limited Java | 12 | 4 | 367.8 | 2,741 | 367.5 | 11.80 | 2.62 | 7.53 |
| Heavy, limited Java, stock thread pool | 14 | 4 | 533.4 | 2,205 | 532.7 | 11.87 | 2.67 | 6.10 |
| Heavy, limited Java, 20 threads | 14 | 4 | 471.5 | 2,494 | 471.0 | 12.23 | 2.35 | 7.51 |

At a stricter initial guard of 0.25 GiB additional host swap, the harness stopped eight unrestricted children at 62 s and 14 children with four JVMs at 160 s. The parser had reached 11.71 and 11.06 GiB respectively. Neither parser cgroup used swap or reported an OOM. Host swap grew by 0.49 and 0.31 GiB respectively. Those runs give no completed-throughput numbers.

**Swap and stalls.** The eight-child repeat started with 1.03 GiB of host swap occupied. The parser used zero swap. The host wrote 4.45 MiB to swap and read back 0.06 MiB. Linux reported 22 ms of full memory stalls over a 228 s observation window. The first attempt had already displaced idle pages. A low paging rate on the repeat does not guarantee that a fresh host will avoid that initial displacement.

The 14-child repeat started with 1.04 GiB in swap. The host wrote 314.17 MiB, read back less than 1 MiB and recorded 96 ms of full memory stalls over 538 s. Eight one-second intervals exceeded 1 MiB written and none exceeded 1 MiB read. This is consistent with moving cold pages out. It offers little evidence for sustained paging as the cause of the long tail.

**Hidden wait at 14.** All 14 documents were admitted. Despite zero reported FIFO wait, the last two took 526 and 533 s and spent about 320 s outside the reported phases. In the same Python 3.12.16 image on this host, a probe launching 14 blocking `asyncio.to_thread` calls started 12 before the first group released. In [parser/app.py](../../../parser/app.py), waiting for a child response and sending the next child's input use that same default executor. The document deadline starts when a slot dequeues the job. The default thread pool can leave an admitted job consuming its deadline before it starts parsing. This only matters beyond the currently configured coordinator capacity.

**Fourteen active parses.** For the final isolated trial the runtime installed a 20-thread default executor at startup. The four JVM slots were unchanged. Each of 14 distinct children logged its arrival at the Java stage before waiting for a slot. First to last arrival took 22.6 s, well before the first book completed at 387.3 s. The batch finished 61.9 s faster than with the stock pool. Peak aggregate Python child RSS was 10.03 GiB. The host started with 1.35 GiB swapped out, wrote another 37.64 MiB to swap and read back 1.93 MiB during the sampled run, with 97 ms of full memory stalls over 476 s. Neither the larger executor nor Java slot control is in the deployed service.

The mixed set has 80 PDFs and one PPTX converted by LibreOffice, 11,425 pages and 180 scan renders. The heavy set repeats the same 1,400-page Biology PDF once per child. Compare throughput within a corpus. For the heavy set total pages depend on the number of children. The p95 for seven or eight jobs is the slowest job. These are single bursts with little background activity, so small differences are inconclusive. Every completed pass reported zero FIFO wait and no OOM kills. No test here measures live upload-to-search latency.

At seven children, mixed batch time fell 7.0% and heavy batch time fell 12.9%. Sampled cgroup CPU fell from 798 to 750 core-seconds on mixed and 1,741 to 1,520 on heavy. Average heavy phase seconds per document fell from 36.8 to 31.8 for flattening, 74.5 to 66.1 for structure and 93.0 to 76.1 for repairs. Aggregate peak Python child RSS fell from 5.42 to 5.06 GiB, and maximum single child RSS from 0.79 to 0.74 GiB. Simultaneous Java heaps still determine the seven-child peak. Limiting Java helped only on the synchronized books.

### Coexistence with workers

Four simultaneous heavy worker peaks at 367 MiB each would use about 1.43 GiB of anonymous memory. Eight coordinator processes at 113 MiB each would use another 0.88 GiB. These are rough illustrations from separate local measurements, not a simultaneous host test. The supervisor, imports, database connections, provider buffers, kernel and page cache need space too. The production Compose limits for the coordinator pool, four post-parse workers and two imports alone total 5.75 GiB. They are ceilings, not reservations. Parser clients drive the host experiment directly and do not exercise those services.

## What changed

- The parser holds one page of source spans at a time, retaining matched spans and dominant styles. It annotates its own native tree in place and releases it after list geometry. Both table contextualizers copy only tables they change. Flattening compares rectangle bounds directly. Office glyph checks reuse the existing float32-compatible centre test.
- Worker extraction reuses the content list decoded while validating the worker's private copy. The coordinator and worker still validate independently. The page reader admits JPEG bytes under the existing per-job semaphore, drops the JPEG before awaiting the model and merges successful reads in one reverse pass.
- Packing computes missing heading positions once. The PDF decoder checks only those boxes and still reads all page text for confidence. Office proofs stay relative to the original blocks even when an earlier scan inserts a new block. This intentional correction bumps the **global chunker version to v13**. Existing files stay published. On a subsequent upload, v12 donors miss on every route. No bulk reindex was started.
- Indexing converts one provider batch at a time to SQL literals. Exact reusable halfvec values stay in database text form. The chunk and vector inserts use two batched calls inside the original fenced transaction. The worker drops vector rows before the descriptor wait. Provider requests keep their pins, retry and accounting paths.

## Worker measurements

The Linux replay used the actual 81 new bundles and sources matched by SHA-256. It ran private extraction, page insertion, packing, the isolated decoder and confidence scoring with the original and revised worker. The same deterministic stand-in supplied text for each of the 180 scan renders. All **24,432** serialized chunks matched, including confidence reasons and citation geometry. Aggregate CPU for packing, decoding and scoring including child processes fell from **252.4 to 150.8 s**. Extraction took 2.44 and 2.14 CPU-seconds. The runs overlapped on local Docker, so these figures use process CPU. No provider calls or production writes were made.

An independent in-process Mac replay of 21 cached repaired PDFs, 5,388 pages, used the November repair ablation's frozen furniture. The worker needed only 159 heading candidates. Page texts and 11,324 final chunks matched. Packing through scoring fell from 132.3 to 39.2 CPU-seconds. This subset overrepresents large books and excludes decoder startup.

| Local probe | Before | After |
| --- | ---: | ---: |
| 500 synthetic 128 KiB scan images, 40 in flight, blocked provider, peak traced Python allocations | 147.2 MiB | 8.0 MiB |
| 1,931 synthetic 2,560-dimensional embeddings in batches of 64, peak Linux process RSS | 289.3 MiB | 104.1 MiB |
| Heavy book, peak worker RSS | 461.7 MiB | 195.1 MiB |
| Heavy book, peak anonymous memory including decoder | 450.9 MiB | 367.2 MiB |

A separate scan merge check compared the old and new functions on 200 random mixes of out-of-order native blocks, successful reads and unread pages. In a synthetic stress case with 250,000 native blocks and 500 page attempts, the outputs matched including page order, cache digests and unread numbers. CPU time fell from 9.60 s to 0.052 s with trivial synthetic page bytes. This isolates list insertion cost.

The heavy worker probe used a local one-CPU Linux container capped at 1 GiB with swap disabled. It validated and extracted a real 1,400-page bundle, ran the decoder and built all SQL rows with synthetic floats and in-memory stand-ins for the provider, database and descriptor. Both runs produced 3,921 chunks, 2,643 distinct embedding inputs, the same fingerprint and the same vector digest. Cgroup anonymous memory was sampled every 50 ms. After the changes the decoder sets the high point. One coordinator validating this bundle in isolation reached 113 MiB anonymous memory. Real database buffers, network responses, images, audio and busy-provider waits can change these figures.

A local disposable pgvector test alternated 256-row replacements with identical vectors. All six replacements wrote 256 vectors. The three sequential runs took 0.59, 0.73 and 1.19 s. The batched runs took 1.12, 0.30 and 0.41 s. The spread is too wide for a reliable speedup estimate. Integration tests verify signed halfvec equality across a refresh, duplicate ordering, the previous index surviving an incomplete batch, claims and publication.

## Reproduction and limits

Used [capacity_pass.sh](../scripts/capacity_pass.sh) and [stress_parser.py](../scripts/stress_parser.py) in burst mode with gap 0 and retained bundles. The disposable copies used unique names and a separate loopback port. The baseline image was the deployed parser at f89201e11. The candidate mounted the changed ODL code over the same image and kept that image's page-one capture revision. The worker baseline was local 5ad6cb503. The final lint cleanup combines two nested heading conditions without changing their evaluation.

For the Java-only experiments a temporary wrapper took one of N file locks before entering `java.run`, counted lock wait against the existing timeout and released on return or process exit. The application retains its original concurrency settings and per-job heap. All passes watched for service restarts. The first series stopped at 0.25 GiB of additional host swap. The reruns with eight and 14 children used the harness's ordinary 1 GiB growth limit. The larger passes also stopped below 1.2 GiB of available host memory. Swap already occupied was left intact between runs. The machine had already moved some idle pages out by the time of the reruns. Raw summaries, samples, comparison logs and local timings are under the ignored `bench/parsers/reports/local/2026-12-12-ingest/` on the developer Mac.

Compared the archive member sets and SHA-256 of all payloads, skipping run-specific manifests and normalizing only PDF trailer IDs. All mixed and seven-child variants matched the baseline, including the Office page evidence, page-one images and scan renders. All complete larger runs also matched the same heavy reference payload. The mixed run with four JVMs had a shell error after its driver finished when the temporary harness was edited for larger queues. Verified all 81 driver results, sample data, saved bundles, comparison and cleanup separately. Its final container status log is unavailable.

These checks protect existing table and math output. They do not measure answer accuracy. The dedicated Office regression covers the shifted-proof case absent from the real deck. No additional model reads, prompt changes or changes to formula or table heuristics were introduced.


## Verification

- Local root test harness against disposable pgvector and Redis, including ingestion, publication, indexing and reuse — 437 passed and two skipped.
- Linux Docker run of ODL, parser, confidence, packing, chunking, worker and the Office/PDF decoder parity check — 709 passed, three skipped and one integration test deselected. These suites overlap.
- Pipeline formatting, Ruff checks for the changed parser and benchmark modules, and whitespace checks passed.
