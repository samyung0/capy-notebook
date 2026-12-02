# Admission checks: latency, honest capacity and depth, 2026-12-02

What the room admission audit's fixes cost per update, which large honest
edits each room kind admits, and how deep each kind of document nests its
types. Measured for the fixes on `claude/room-admission` (base `3defa5624`,
BetterOffice `eb36664fc` plus the yrs fork's iterative delete and collect and
its sorted deleted ids).

## Setup

- Apple M1, 8 GB, macOS 15.3.1, rustc 1.98.0, release builds
  (`debug = "line-tables-only"`), one thread. The machine was under memory
  pressure (about 3 GB of swap in use) for every run.
- `bench/collaboration/scripts/admission-latency/` (standalone crate):
  - `run.sh`: each case repeats its checks on the same room (201 times up to
    4 KiB, 31 up to 200 KB, 7 above) and prints each check's median in µs.
  - `run.sh capacity` (builds the Office engine too): one line per edit with
    the update's bytes and the verdict and wall time of `ydoc::inspect`
    (every note, item and source room) and of `ydoc::inspect_bounded` (the
    canvas board's work budget), then the deepest type per document kind.
- Rooms and edits go through the editors' own shapes: slate-yjs Plate for
  notes, the flashcard map, a Y.Text for text sources, and the files the
  Office engine seeds (`office_service::seed`) for DOCX, XLSX and PPTX.
  Replace-all edits three units at each place, right to left.

## Latency before and after

The before binary was built from the same bench on the code before the fixes.
Both ran alternately, three rounds each; each cell is the median of the three
runs' medians, the ranges in brackets.

| Case | Bytes | Check | Before µs | After µs |
| --- | ---: | --- | ---: | ---: |
| note: type 1 char, note of 1.8 MB | 30 | admit | 2.3 [2.3–3.1] | 2.6 [2.6–3.5] |
| note: type 1 char, note of 16 KB | 28 | admit | 2.2 | 2.4 |
| note: delete 20 chars, note of 1.8 MB | 15 | admit | 1.0 | 1.0 |
| note: paste 60 paragraphs, note of 0.6 MB | 63,421 | admit | 2,833 [2,806–2,985] | 2,851 [2,851–2,900] |
| note: delete 60 paragraphs, note of 0.6 MB | 17 | heavy | 50.6 | 0.5 |
| note: delete 60 paragraphs, note of 0.6 MB | 17 | admit | 63.0 | 56.9 |
| note: paste 1,900 paragraphs near the cap | 1,989,239 | admit | 22,497 [21,981–22,628] | 23,786 [23,307–24,044] |
| item: type 1 char, set of 300 cards | 30 | admit | 1.5 | 1.7 |
| item: add 40 cards | 29,912 | admit | 1,643 [1,634–1,654] | 1,675 [1,671–1,688] |
| item: add 1,800 cards near the cap | 1,355,911 | inline | 211 | 222 |
| item: add 1,800 cards near the cap | 1,355,911 | admit | 19,997 [19,749–20,091] | 22,137 [21,829–22,446] |
| source: type 1 char, text of 1 MB | 16 | inspect | 0.4 | 0.5 |
| source: paste 50 KB, text of 1 MB | 52,017 | inspect | 0.4 | 0.5 |
| source: paste 6 MB near the update cap | 6,240,012 | inspect | 0.5 | 0.5 |
| source: type 1 char in a shape, 300 slides | 16 | inspect | 0.5 | 0.9 |
| source: paste 40 slides, 300 slides | 36,173 | inspect | 3,300 [3,291–3,300] | 3,467 [3,464–3,509] |

- Small edits: +0.1 to +0.4 µs.
- Medium edits: +0.6% (note paste), +2% (cards), +5% (structured slides).
- Near the cap: +5.7% for a note paste, +10.7% for 1,800 cards. Most of it is
  the depth walk (`nesting`) every room now runs. Before, only the board ran
  it. Its two maps keyed by struct id use the standard hasher.
- Rerun on the final fork (after the replay fix below), three alternating
  rounds again: the same within noise. A note's 1.9 MB paste 22,822 →
  24,573 µs, 1,800 cards 20,209 → 22,448 µs, 40 slides 3,358 → 3,521 µs,
  small edits +0.1 to +0.4 µs.
- A deletion of 60 paragraphs is now `heavy` at once (it deletes held types
  with content, so it leaves the async workers) instead of after a 50 µs walk.

## Room-load replay

A room's load replays its base and every row in one transaction
(`ydoc::Stored::replay`), and each deleted or collected struct of the base
adds a range to the transaction's deleted ids. The fork first checked the
whole set's order at the end of every `apply_update`, and sorted it all when
an append broke it, so each row paid a pass over the base's ranges (review of
these fixes). It now notes per client how many
ranges stay sorted when an append lands out of order and merges only those
(`IdRanges::squash_from`), so a row that deletes nothing, or in order, costs
no pass.

`bench/collaboration/scripts/room-load-replay/` (yrs alone). The base is one
text of client 1 with every other unit deleted. The rows are 1,000 updates of
client 2, each typing one character or deleting one of the base's units
below the last. The main column builds the same source against main's yrs
(`eb36664fc`). Each cell is the median of three alternating runs (each a
median of 7 loads) of the rows' apply in ms; the runs' ranges were within
0.2 ms except where shown.

| Base | Rows | Main's yrs | Fork before the fix | Fork after the fix |
| --- | --- | ---: | ---: | ---: |
| 20,000 deleted runs | typing, one transaction | 0.4 | 13.4 | 0.4 |
| 20,000 deleted runs | deleting base units, one transaction | 2.4 | 89.1 | 2.5 |
| 100,000 deleted runs | typing, one transaction | 0.4 | 64.8 | 0.4 |
| 100,000 deleted runs | deleting base units, one transaction | 14.6 | 458.8 [458.6–459.4] | 14.7 |
| 20,000 / 100,000 deleted runs | typing, a transaction each | 3.7 / 18.7 | 3.8 / 18.9 | 3.8 / 18.9 |

The base's own apply (5.0 and 27 ms) and the commit (3.0 to 23 ms) are the
same on all three.

## Honest capacity

"Today" is `ydoc::inspect` with the fixes. "Board budget" is what
`ydoc::inspect_bounded` would answer if every room took the board's budget.
Times are each inspection's wall time.

| Room | Edit | Bytes | Today | Board budget |
| --- | --- | ---: | --- | --- |
| note | replace-all 100 places, note of 1.8 MB | 3,066 | taken 10 ms | taken |
| note | replace-all 1,000 places, note of 1.8 MB | 30,968 | taken 15 ms | taken |
| note | replace-all 5,000 places, note of 1.8 MB | 154,869 | taken 44 ms | **refused** |
| note | replace-all 10,000 places, note of 1.8 MB | 309,719 | **refused** 88 ms | **refused** |
| note | paste 60 / 600 / 1,300 paragraphs, note of 0.6 MB | 63 KB to 1.4 MB | taken 3 to 10 ms | taken |
| note | delete 60 / 600 / 1,800 paragraphs, note of 1.8 MB | 15 | taken 0 ms | taken |
| note | replace-all 100 places in one 200 KB paragraph | 3,090 | taken 9 ms | taken |
| note | replace-all 1,000 places in one 200 KB paragraph | 30,767 | taken 84 ms | **refused** |
| note | replace-all 5,000 places in one 200 KB paragraph | 153,779 | taken 441 ms | **refused** |
| item | add 40 / 400 / 1,800 cards | 30 KB to 1.4 MB | taken 0 to 14 ms | taken |
| item | delete 1,500 cards | 15 | taken 0 ms | taken |
| item | replace-all, 5 places in each of 1,500 cards' backs | 232,156 | taken 77 ms | **refused** |
| text | replace-all 100 places, text of 1 MB | 1,701 | taken 46 ms | **refused** |
| text | replace-all 1,000 places, text of 1 MB | 16,961 | taken 432 ms | **refused** |
| text | replace-all 5,000 places, text of 1 MB | 84,760 | taken 2,156 ms | **refused** |
| text | replace-all 20,000 places, text of 1 MB | 339,000 | **refused** 8,110 ms | **refused** |
| text | replace-all 100 places, text of 4 MB | 1,851 | taken 199 ms | **refused** |
| text | replace-all 1,000 places, text of 4 MB | 18,425 | taken 1,854 ms | **refused** |
| text | replace-all 5,000 places, text of 4 MB | 92,071 | taken 9,166 ms | **refused** |
| text | replace-all 20,000 places, text of 4 MB | 368,148 | **refused** 35,441 ms | **refused** |
| text | delete half of a text of 1 MB or 4 MB; paste 1 MB into 1 MB | 10 to 1,040,017 | taken 0 ms | taken |
| docx | replace-all 100 / 1,000 places, long-handbook (body 99,822) | 1,659 / 16,801 | taken 23 / 40 ms | taken |
| docx | replace-all 5,000 places, long-handbook | 83,444 | **refused** 126 ms | **refused** |
| docx | replace-all 5,000 places, book-30p (body 95,035) | 82,762 | taken 41 ms | **refused** |
| docx | replace-all 5,000 places, exchange-plan (body 5,721) | 99,796 | taken 17 ms | taken |
| docx | delete half the body; paste 200 / 2,000 runs and marks (3 files) | 30 B to 877 KB | taken 0 to 43 ms | taken |
| xlsx | paste 1,000 / 10,000 / 50,000 / 200,000 cells (rows-50k, large-gradebook) | 32 KB to 7.0 MB | taken 1 to 250 ms | taken |
| xlsx | overwrite 10,000 / 50,000 of 50,000 cells with formulas | 281 KB / 1.5 MB | taken 42 / 94 ms | taken |
| xlsx | clear 50,000 cells | 8 | taken 0 ms | taken |
| pptx | paste 80% of the slides again (deck-50, lecture) | 104 KB / 78 KB | taken 6 / 4 ms | taken |
| pptx | delete 40% of the slides (deck-50, lecture) | 423 / 347 | taken 3 / 2 ms | taken |

- The board's budget would refuse realistic honest edits in notes, sets,
  text files and DOCX: a replace-all of 100 places in a 1 MB text, 1,000 in
  one long note paragraph, 5,000 in a long note or a 30-page DOCX. It stays
  on the board only. Whether other rooms get a budget, and at what number,
  is for Epo.
- Today's `inspect` already refuses a replace-all of 10,000 places in a
  1.8 MB note and of 5,000 in the long-handbook DOCX. Its trial counts yrs's
  steps, not the content yrs copies at each split.
- What a long text costs today: yrs splits a long string item by copying
  both halves (`ItemContent::splice`), so a replace-all in one long text
  costs places × text length. A 368 KB update held the inspection for
  35 s on a 4 MB text before the step count refused it.

## Depth

| Document | Deepest type (a root's own content is 1) |
| --- | ---: |
| note at Plate's own limit (16), Mermaid block at the bottom | 17 |
| note with a top-level chart | 3 |
| quiz rooms of the TS parity corpus (`items/tests/parity/ts.json`) | 7 |
| board (the editor's own, `openwiki/frontend/plate-editor.md`) | 5 |
| flashcard set | 2 |
| 19 DOCX, 9 XLSX and 58 PPTX fixtures seeded by the engine | 2 |

`ydoc::MAX_DEPTH` is 64 for every room, so the deepest honest document is
47 levels below it.
