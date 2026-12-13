# Stored notes use less heap while opening

Opening a 4,000-paragraph note with 300 characters per paragraph took
**7.19 MiB at peak, down from 10.98 MiB**. Decoding now sets that peak.
For 4,000 one-character paragraphs the peak fell from 8.70 to 5.43 MiB,
below the 7.41 MiB admission charge in the [earlier run](2026-12-13-load-shapes.md).
The room kept exactly the same number of bytes after loading in every case.

## Where the savings come from

[Stored note validation](../../../collaboration-rs/crates/notes/src/material.rs)
now projects one top-level Plate node at a time. It checks each node and
its descendants with the store's existing rules. Only the normalized
root delta, a set of trimmed IDs and counts for interactive blocks and
table views span the nodes. During validation of the 4,000 × 300 note,
the peak above the live Yrs tree fell from 4.81 to 0.40 MiB.

The server still checks for imported reference bodies first. A potential
validation refusal goes through the full validator to preserve which
error wins. Other Plate material kinds also use the original path.
One large top-level subtree can still require most of the document at
once. These cases may see little benefit, and a late refusal can add work.

## Local measurements

All memory figures are MiB above the same pre-load baseline. Validation
includes the durable snapshot. The overall peak is the maximum across
decode, replay, limit checks and validation. Retained heap includes the
tree and durable snapshot.

| Paragraphs × characters | Validation before | Validation after | Peak before | Peak after | Peak reduction | Retained |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 30 × 300 | 0.08 | 0.05 | 0.08 | 0.05 | 35.8% | 0.05 |
| 1,000 × 1,900 | 5.80 | 3.17 | 5.80 | 4.85 | 16.4% | 3.07 |
| 1,000 × 1 | 2.18 | 1.36 | 2.18 | 1.36 | 37.6% | 1.26 |
| 4,000 × 300 | 10.98 | 6.57 | 10.98 | 7.19 | 34.6% | 6.17 |
| 4,000 × 1 | 8.70 | 5.43 | 8.70 | 5.43 | 37.6% | 5.03 |

[Baseline readings](2026-12-13-mac/load-shapes.csv) matched a fresh run
at `74f5b77e4`. The [new readings](2026-12-13-mac/note-validation.csv)
matched across three runs on macOS 27.2.1 arm64 with Rust 1.98.0.
Percentages use unrounded bytes. Run the [test](../../../collaboration-rs/crates/server/tests/item_memory.rs)
from the repository root and compare the rows beginning with `note-`.

```sh
cargo test --manifest-path collaboration-rs/Cargo.toml --locked --release \
  -p server --test item_memory -- --ignored --nocapture --test-threads=1
```

The counter covers heap requests on the loading thread for folded
documents without pending edits. Process RSS, allocator overhead, live
room activity and scheduling are outside this measurement. The results
alone cannot establish a lower admission charge for all notes.
