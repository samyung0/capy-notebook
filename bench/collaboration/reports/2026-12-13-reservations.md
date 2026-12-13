# What a material room needs to open

**Keep the current admission rule while measuring a second estimate.**
After [streaming note validation](2026-12-13-note-validation.md),
the current charge still falls below peak heap in 6 of 28 Linux cases.
Halving the byte multiplier from 26 to 13 would miss 14. One estimate
using structure covers these 28 cases and reduces the charge for 7.
Its coefficients were chosen after looking at these measurements.
It needs an independent test against whole processes before use.

On [UAT](2026-12-13-combined-loads.md) a fixture-only 20 MiB charge
admitted 291 rooms, compared with 289 for the current charge in a
single paired trial. The stronger reason to investigate structure is
to catch underestimates on dense documents.

## The same byte count can hide different work

Peak heap, retained heap and estimates are MiB. The last column is the
experimental estimate. The server continues to apply the current charge.

| Document | Peak | Retained | Current | Experimental |
| --- | ---: | ---: | ---: | ---: |
| 1,000 paragraphs × 1,900 characters | 4.85 | 3.08 | 49.42 | 13.34 |
| 4,000 paragraphs × 300 characters | 7.19 | 6.21 | 37.56 | 19.85 |
| Same inside one blockquote | 11.03 | 6.21 | 37.56 | 19.85 |
| 4,000 paragraphs × 1 character | 5.46 | 5.06 | 7.41 | 14.05 |
| Same inside one blockquote | 8.74 | 5.06 | 7.41 | 14.05 |
| 8,000 deletions in one pending row | 3.20 | 2.94 | 1.49 | 7.05 |
| Same after folding | 3.32 | 2.94 | 6.05 | 13.79 |
| 8,000 deletions in 800 pending rows | 3.25 | 2.94 | 1.71 | 7.88 |
| 500 empty cards | 2.91 | 0.98 | 1.42 | 4.11 |
| 500 cards with one character per side | 3.12 | 1.18 | 1.77 | 5.64 |
| 500 cards with 200 + 1,000 characters | 5.40 | 1.75 | 16.71 | 8.51 |
| Answer keys of 150 short questions | 3.64 | 0.35 | 3.42 | 5.85 |

- The validator materializes one top-level subtree. Wrapping 4,000
  short paragraphs in a single blockquote adds 59 stored bytes but
  makes the entire subtree live at once.
- Deleting alternating characters from one 16,000-character paragraph
  adds zero encoded structs to the pending log. The 8,000 deletion
  ranges split the original text during replay. Folding leaves roughly
  the same live memory while increasing the stored size from 40,025
  to 223,886 bytes. Counting only newly inserted structs misses this.
- Empty cards still build their fields and a projected value for
  measurement. Quiz keys replay the quiz content too. The small tree
  retained by the keys room alone cannot explain the peak.

## Compare estimates

Use byte counts before rounding. B includes base and log bytes of both
documents for quizzes. The [current rule](../../../collaboration-rs/crates/server/src/memory.rs)
uses 524,288 + 26 × B for all these materials. The half-rate column
uses 524,288 + 13 × B. Canvases use a separate rule and are excluded.

For the experimental column, S counts encoded Yrs structs across bases
and log rows, D counts pending deletion ranges, and R counts log rows.
Folded structs already reflect splits caused by folded deletions.
Use 1,536 bytes per struct for flashcards and 768 for notes and both
quiz documents.

```text
estimate_bytes = 1,048,576 + 5 × B + bytes_per_struct × S + 768 × D + 1,024 × R
```

The fixed allowance and row term are allowances for small inputs and
per-update overhead. The coefficients are deliberately rounded. The
smallest observed ratio to peak heap is 1.41 for the empty set. The
same estimate more than doubles the flat short note's charge. It is
a poor reason on its own to change admission for all workloads.

The current [metadata query](../../../collaboration-rs/crates/server/src/note_store.rs)
can read B and row counts cheaply. It lacks S and D. Reading and
decoding the log before admission would defeat the check. A first
experiment could record these counts at seed, append and fold alongside
the bytes, then compare estimates with actual peaks without affecting
admission. Test histories with many editors, partial log folds, large
single tables, wide quizzes, mixed writers and simultaneous joins.
Recheck the first-open path separately since a document with no stored
row seeds before it has a charge.

## Reproduce

The [manual test](../../../collaboration-rs/crates/server/tests/item_memory.rs)
uses the server at `159b9a3c3` with this report's expanded fixtures.

```sh
cargo test --manifest-path collaboration-rs/Cargo.toml --locked --release \
  -p server --test item_memory -- --ignored --nocapture --test-threads=1
```

[Linux x86_64 readings](2026-12-13-ingest/reservations.csv) use Rust 1.98,
`CARGO_PROFILE_RELEASE_OPT_LEVEL=2` and `CARGO_PROFILE_RELEASE_DEBUG=0`.
[macOS arm64 readings](2026-12-13-mac/reservations.csv) use the repository
release profile. The last three columns apply the formulas above. Each
platform ran all 28 fixtures three times. The CSVs show the first run.
Peak and retained bytes matched across repeats on each host. A few
sets varied by up to two bytes in stored size and decode peak. All
six runs had the same six shortfalls.

The counter measures live heap requests on the loading thread above
its starting point. It counts owned copies of the input and drops them
before replay. The update rows come from actual Yrs transactions.
The counter excludes allocator slack, database and socket buffers,
other threads, sessions and live contributor markers. It cannot
establish a safe upper bound on process memory or a room count.
