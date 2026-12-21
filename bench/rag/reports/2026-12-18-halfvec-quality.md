# Does binary halfvec transfer change search results?

Direct binary encoding of new passage embeddings cut their parameter bytes by **81.5%**. All 624 query cases kept the same ordered first 20 results and the same 40 candidates. One pair swapped at ranks 24 and 25. The change is small in this corpus, but 50.7% of passage vectors changed at least one stored coordinate.

For a performance trial, start with direct binary on **new passage embeddings** if this numerical drift is acceptable. Existing rows can stay as they are. Keep the query path unchanged initially so the trial isolates the ingest savings. If stored bytes must match, test the decimal-preserving alternatives below on the worker. This experiment changed no application behavior.

[Runner](../scripts/halfvec_quality.py) · [Aggregate results](2026-12-18-local/halfvec-quality.json) · [Separate load comparison](../../parsers/reports/2026-12-18-batched-index.md)

## Ranking check

The local [September multilingual study](2026-09-13-multilingual-language-handling.md) retained DeepInfra Qwen3-Embedding-4B v1 vectors at float32 precision before text formatting. It combined 240 public MIRACL questions with 384 questions about fictional records. The 624 query and locale pairs use 501 distinct query strings. The 3,277 distinct passages come from 3,149 documents. The cache does not preserve the original JSON decimals. The same cached floats feed every arm.

The baseline formats each value with Python `.6g` as in [store.py](../../../pipeline/pipeline/retrieval/store.py), then passes the string to PostgreSQL's `halfvec` input. The direct arm sends a 2,560-coordinate network-order binary parameter using the packing method in [index-replay.py](../../parsers/scripts/index-replay.py). PostgreSQL calculated cosine distance for all 2,044,848 query and passage pairs per arm, breaking ties by chunk ID. The mixed arm alternated existing text-path and new binary-path vectors in chunk ID order with text queries. This probes coexistence when the [indexer](../../../pipeline/pipeline/retrieval/indexing.py) reuses previous vectors.

| Direct binary used for | Largest absolute distance change | Locale top 40 | Pooled top 40 | Frozen hybrid top 40 |
| --- | ---: | --- | --- | --- |
| New passages only | 0.00001095 | One swap, 24 ↔ 25 | Unchanged | One swap, 29 ↔ 30 |
| Queries only | 0.00000699 | Unchanged | Unchanged | Unchanged |
| Both | 0.00001095 | One swap, 24 ↔ 25 | Unchanged | One swap, 29 ↔ 30 |
| Alternating passages | 0.00000727 | Unchanged | Unchanged | Unchanged |

Every arm kept the same top-five relevance grades. A labelled relevant file appeared in the first five for 615 of 624 locale searches, 520 pooled searches and 604 frozen hybrid searches. The pooled run tests ranking stability across languages. Judgments cover the assigned locale, so pooled hit counts can miss relevant passages in other locales.

- **Locale** searches used 72 passages each in zh-HK and zh-TW, 476 in es, 478 in fr, 480 in zh-CN, 499 each in en and ja, and 701 in ko. Even the smallest had 32 candidates outside the first 40. **Pooled** searched all 3,277. Neither covers large workspaces with many near ties or identical duplicate passages.
- **Frozen hybrid** combined the locale top 40 with the study's fixed baseline lexical ranks and lookup flags, using its reciprocal rank fusion weights and chunk ID tie-break. This isolates vector movement before any file cap or reranker. Today's lexical tokenization, content filters, model output and final answers were outside the test.
- The [workspace search](../../../openwiki/agentic-retrieval.md#search-workflow) uses exact cosine ranking with chunk ID ties. This is the relevant candidate check for that path. It says nothing about approximate HNSW traversal or index construction. The unfiltered library uses a Hamming shortlist followed by full-vector ranking. PostgreSQL's `binary_quantize` returned identical sign codes on all real samples, though one artificial near-zero test vector changed code. The full library shortlist was not replayed.

## Bytes and encoding cost

PostgreSQL returned the sent binary bytes unchanged. Against the text baseline, direct half conversion changed 14,201 of 8,389,120 passage components (0.169%) across 1,663 passages. Query conversion changed 2,595 of 1,597,440 components (0.162%) across 301 query cases.

| Encoder | Passage parameter bytes | Passage CPU, s | Query CPU, s | Matches baseline bytes here |
| --- | ---: | ---: | ---: | --- |
| Current six-digit text | 90,813,326 | 1.779 | 0.340 | Yes |
| Direct half | 16,791,348 | 0.190 | 0.035 | No |
| Six-digit decimal → float32 → half | 16,791,348 | 2.319 | 0.454 | Yes |
| Reformat only near rounding boundaries | 16,791,348 | 1.247 | 0.231 | Yes |

These are median process CPU seconds over three local encoding passes in rotated order. They exclude database execution, protocol framing, provider calls and transport. A binary parameter uses 5,124 bytes, versus 27,712 on average for a passage as text. Both store the same width in PostgreSQL. The timing is specific to CPython 3.11.11 on this Mac.

The simpler byte-preserving encoder formats every coordinate with `.6g`, parses it and rounds to float32 before packing half-precision values. The faster prototype uses float32 for ordinary values, repeating decimal formatting only below the smallest normal half magnitude or within 96 float32 steps of a half midpoint. Six significant digits can move a normal value by up to 0.000005 relative, under 84 float32 steps in its exponent interval. The extra margin accommodates the intermediate roundings. Both prototypes matched `halfvec_send` on every real sample and 460,800 synthetic coordinates at or around the midpoint of every adjacent pair of half-precision values from zero through one, for both signs. The latter test concentrated values near the guard, where the prototype lost its CPU advantage. These checks do not prove bitwise equivalence for every possible provider value or platform.

## Repeat locally

The runner verifies the four frozen file hashes and reads the SQLite cache in immutable mode. Set `CACHE` to the retained `2026-09-13-multilingual-language-handling` directory. These inputs are outside Git. The runner emits only aggregate metrics and never contacts a provider. The test used a disposable local PostgreSQL 16.16 container with pgvector 0.8.7 on ARM64 and psycopg 3.3.4. Run from the repository root with the Docker image and Python dependency cached.

```sh
(
  set -eu
  : "${CACHE:?point CACHE at the retained September study}"
  pg=$(docker run --rm --pull=never -d -e POSTGRES_HOST_AUTH_METHOD=trust \
    -p 127.0.0.1::5432 --tmpfs /var/lib/postgresql/data:rw,size=256m \
    pgvector/pgvector:pg16 -c work_mem=96MB)
  trap 'docker stop "$pg" >/dev/null' EXIT
  until docker exec "$pg" pg_isready -q -h 127.0.0.1 -U postgres; do sleep 1; done
  docker exec "$pg" psql -X -U postgres -c 'CREATE EXTENSION vector'
  port=$(docker port "$pg" 5432/tcp | cut -d: -f2)
  uv run --offline --no-project --with psycopg==3.3.4 python \
    bench/rag/scripts/halfvec_quality.py "$CACHE" --port "$port"
)
```
