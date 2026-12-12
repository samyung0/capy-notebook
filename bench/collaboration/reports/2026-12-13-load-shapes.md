# How document structure changes peak heap during room loads

The [reconnect test](2026-12-13-reconnect-bursts.md) uses 4,000-paragraph
notes. One generated base with 300 characters per paragraph reserved
37.56 MiB and reached a peak of 10.98 MiB in the measured Rust stages.
Shortening every paragraph to one character reduced the charge to
7.41 MiB, **below the measured peak of 8.70 MiB**. Both notes still had
16,000 Yjs structs. A single lower multiplier for notes would increase
the shortfall on this second shape.

## Where the peak occurs

Stage peaks in MiB above the same pre-load baseline include all memory
still live at the time. Do not add the columns.

| Document | Decode | Replay | Measure limits | Validate and snapshot | Load quiz peer |
| --- | ---: | ---: | ---: | ---: | ---: |
| 4,000 paragraphs × 300 characters | 7.19 | 6.55 | 6.55 | **10.98** | — |
| 4,000 paragraphs × 1 character | 4.88 | 5.41 | 5.40 | **8.70** | — |
| 500 cards × 1 + 1 character | 1.15 | 1.29 | **3.08** | 1.20 | — |
| Answer keys for 150 short questions | 0.32 | 0.38 | 0.54 | 0.37 | **3.61** |

For notes, [measuring limits](../../../collaboration-rs/crates/notes/src/limits.rs)
walks the tree directly. [Validating a stored note](../../../collaboration-rs/crates/server/src/model.rs)
builds the Plate value while the Yrs tree is live. For sets and quiz
content, measuring limits builds the item value. A quiz keys room
retains a small document but also replays and measures the content
document during loading.

These results suggest two experiments. Measure whether validating
notes directly from the tree can lower the peak without changing which
documents pass. For admission, compare estimates using stored bytes
plus structural counts against measured peaks on Linux, including
pending edits and long histories. Each additional concurrent load can
add temporary demand even if little of it survives the load.

## Heap and reservation by shape

All memory columns use MiB. Stored includes both quiz documents.
The struct count covers only the opening document. The [admission charge](../../../collaboration-rs/crates/server/src/memory.rs)
is 0.5 MiB plus 26 times stored bytes, calculated from unrounded sizes.
The final column divides peak bytes by stored bytes. The fixed 0.5 MiB
helps small documents even when that ratio exceeds 26.

| Document | Stored | Structs | Retained | Peak | Charge | Peak / stored |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Note, 30 × 300 | 0.011 | 120 | 0.05 | 0.08 | 0.77 | 8.0× |
| Note, 1,000 × 1,900 | 1.881 | 4,000 | 3.07 | 5.80 | 49.42 | 3.1× |
| Note, 1,000 × 1 | 0.066 | 4,000 | 1.26 | 2.18 | 2.21 | 33.2× |
| Note, 4,000 × 300 | 1.425 | 16,000 | 6.17 | 10.98 | 37.56 | 7.7× |
| Note, 4,000 × 1 | 0.266 | 16,000 | 5.03 | 8.70 | 7.41 | 32.7× |
| Set, 50 × (100 + 850) | 0.050 | 300 | 0.17 | 0.49 | 1.81 | 9.8× |
| Set, 500 × (200 + 1,000) | 0.623 | 3,000 | 1.75 | 5.36 | 16.71 | 8.6× |
| Set, 500 × (1 + 1) | 0.049 | 3,000 | 1.18 | 3.08 | 1.77 | 63.0× |
| Typed set, 500 × (40 + 160) | 0.144 | 3,000 | 1.25 | 3.43 | 4.24 | 23.9× |
| Quiz content, 150 × 4,000 | 0.689 | 5,100 | 2.74 | 4.88 | 18.42 | 7.1× |
| Quiz keys, 150 × 4,000 | 0.689 | 750 | 0.35 | 5.90 | 18.42 | 8.6× |
| Quiz content, 150 × 1 | 0.112 | 5,100 | 2.17 | 3.16 | 3.42 | 28.2× |
| Quiz keys, 150 × 1 | 0.112 | 750 | 0.35 | 3.61 | 3.42 | 32.1× |

## Reproduce

Run from the repository root. The [ignored measurement](../../../collaboration-rs/crates/server/tests/item_memory.rs)
needs no database. Three separate release runs on macOS 27.2.1 arm64,
Rust 1.98.0, used the code at `64b03d214` with the updated test.

```sh
cargo test --manifest-path collaboration-rs/Cargo.toml --locked --release \
  -p server --test item_memory -- --ignored --nocapture --test-threads=1
```

[Raw readings](2026-12-13-mac/load-shapes.csv) include all three runs,
a smaller quiz and the [historical](2026-12-11-material-memory.md) 600-card
case above today's 500-card creation cap. All three runs matched on
peak and retained bytes. Two sets varied by a byte in encoding and
decode peak. Dimensions are paragraph count × text length, card count ×
(front + back lengths), or multiple-choice question count × question
text length. Typed sets start with blank fields and insert one character
per transaction. The fixtures use a fixed 53-bit seed client ID so its
encoded width resembles the IDs the server generates. The reconnect
note here has the same dimensions as the traffic fixture, without the
later edits.

A separate [Linux x86_64 run](2026-12-13-ingest/load-shapes.csv) on
the ingest host used Rust 1.98 in the release test profile with
optimization level 2 and debug info off. Across all 16 shapes its
peak requested bytes were 0.4% to 1.4% higher than the first Mac run.
The two 4,000-paragraph notes peaked at 11.07 MiB and 8.79 MiB.
For full-process measurements and the effects of overlapping loads see
[the Linux scheduling experiment](2026-12-13-load-scheduling.md).

The counter tracks live bytes requested through Rust's allocator on the
test thread. The source fixture stands in for storage. Measurement starts
before making an owned copy of the base and follows the document stages
of [room loading](../../../collaboration-rs/crates/server/src/room.rs).
`tree_bytes` measures the replayed tree. `retained_bytes` includes the
durable snapshot after temporary values and any peer tree have dropped.
A zero peer peak marks a single-document material.

These are isolated heap measurements. They exclude allocator slack, RSS,
swap, the database driver, sessions, connection state and other threads.
The fixtures have no pending update rows or contributor markers. They
do not establish a safe admission multiplier or an upper bound.
