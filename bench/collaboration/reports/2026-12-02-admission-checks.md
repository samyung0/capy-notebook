# Admission checks: latency, honest capacity, work cap and depth, 2026-12-02

What the room admission audit's fixes cost per update, which large honest
edits each room kind admits, how deep each kind of document nests its
types, and the work cap note, item and source rooms take since ("Cap at
2 s", Epo 2026-12-02). Measured for the fixes on `claude/room-admission`
(base `3defa5624`, BetterOffice `eb36664fc` plus the yrs fork's iterative
delete and collect and its sorted deleted ids); the cap on top of
`9f3af3087` (BetterOffice `848b678fe`), and the fixes of its review on top
of the cap (BetterOffice `848b678fe` plus the left-to-right merge).

## Setup

- Apple M1, 8 GB, macOS 15.3.1, rustc 1.98.0, release builds
  (`debug = "line-tables-only"`), one thread. The machine was under memory
  pressure (about 3 GB of swap in use) for every run.
- `bench/collaboration/scripts/admission-latency/` (standalone crate):
  - `run.sh`: each case repeats its checks on the same room (201 times up to
    4 KiB, 31 up to 200 KB, 7 above) and prints each check's median in µs.
  - `run.sh capacity` (builds the Office engine too): one line per edit with
    the update's bytes; the verdict and wall time of the inspection without a
    work cap (`ydoc::inspect_within` with no cap: what every note, item and
    source room ran before the cap), the room's apply on a copy and the steps
    the board's count gives the update; then the verdict and wall time of
    `ydoc::inspect_bounded` (the canvas board's budget) and of `ydoc::inspect`
    (`ydoc::ROOM_WORK`); then the deepest type per document kind.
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

### With the work cap

The same bench, the committed fixes (`9f3af3087`) against the cap on top,
alternately, three rounds each; medians of the runs' medians in µs, ranges
in brackets.

| Case | Bytes | Check | Fixes µs | With the cap µs |
| --- | ---: | --- | ---: | ---: |
| note: type 1 char, note of 1.8 MB | 30 | admit | 2.6 [2.6–2.8] | 2.8 [2.8–3.5] |
| note: type 1 char, note of 16 KB | 28 | admit | 2.4 | 2.5 [2.5–2.9] |
| note: delete 20 chars, note of 1.8 MB | 15 | admit | 1.0 [1.0–1.1] | 1.2 [1.2–1.4] |
| note: paste 60 paragraphs, note of 0.6 MB | 63,421 | admit | 2,894 [2,882–2,944] | 2,899 [2,895–2,917] |
| note: delete 60 paragraphs, note of 0.6 MB | 17 | admit | 58.6 [58.5–59.9] | 70.1 [69.7–71.2] |
| note: paste 1,900 paragraphs near the cap | 1,989,239 | admit | 24,719 [24,553–24,784] | 24,573 [24,506–24,822] |
| item: type 1 char, set of 300 cards | 30 | admit | 1.7 | 1.9 |
| item: add 40 cards | 29,912 | admit | 1,687 [1,684–1,694] | 1,695 [1,693–1,805] |
| item: add 1,800 cards near the cap | 1,355,911 | admit | 22,215 [22,158–22,249] | 22,450 [22,285–22,509] |
| source: type 1 char, text of 1 MB | 16 | inspect | 0.5 | 0.5 [0.5–0.6] |
| source: paste 50 KB, text of 1 MB | 52,017 | inspect | 0.5 | 0.6 |
| source: delete 50 KB, text of 1 MB | 10 | inspect | 0.2 | 0.3 [0.3–0.4] |
| source: type 1 char in a shape, 300 slides | 16 | inspect | 0.9 | 1.1 |
| source: paste 40 slides, 300 slides | 36,173 | inspect | 3,524 [3,507–3,542] | 3,552 [3,525–3,593] |
| source: delete 20 slides, 300 slides | 9 | inspect | 0.2 | 24.5 [24.4–24.5] |

- Small edits: +0.1 to +0.2 µs (the count's maps for an edit's one or two
  cuts). Pastes and near-cap updates: within 1.1%.
- A deletion of held content now walks what it deletes once in the
  inspection, to tell content it names from content it does not: 20 of 300
  slides +24 µs, 60 note paragraphs +12 µs. The room's apply deletes the
  same items, and such a deletion runs off the async workers already.
- The first A/B of the cap found a keystroke in a 1 MB text at 40.5 µs
  (from 0.5): the split's price read the whole text to tell ASCII. It now
  compares the text's bytes with its UTF-16 length, which the item holds.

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

## Work cap for note, item and source rooms

Epo picked "Cap at 2 s" (2026-12-02): a note, item or source room counts an
update's work as the canvas board does (yrs's own steps at `YRS_STEP` each,
plus what they miss: the content each split copies and walks, the walk from
each new struct to its root, the deleted ids content deleted unnamed may
move, all charged before the trial), and refuses it past about 2 s of server
work. The board keeps its own budget (`MAX_WORK`).

**Calibration.** The capacity run's edits whose cost the count carries
(replace-alls in one long text or list), with the inspection without a cap
(its trial included) and the room's apply on a copy, on the M1:

| Edit | Steps counted | Inspection + apply | ns a step |
| --- | ---: | ---: | ---: |
| replace-all 100 / 1,000 places, CJK text of 1M units | 4,812,532 / 47,027,767 | 182 / 1,712 ms | 38.0 / 36.4 |
| replace 100 / 1,000 of a list of 400,000 numbers | 5,199,906 / 50,229,479 | 165 / 1,445 ms | 31.8 / 28.8 |
| replace-all 100 / 1,000 / 5,000 places, text of 1 MB | 3,458,349 / 33,921,268 / 169,107,084 | 97 / 921 / 4,574 ms | 28.1 / 27.2 / 27.1 |
| replace-all 100 / 1,000 / 5,000 places, text of 4 MB | 13,832,233 / 135,701,282 / 677,135,188 | 395 / 3,876 / 19,602 ms | 28.6 / 28.6 / 28.9 |
| replace-all 1,000 / 5,000 places in one 200 KB note paragraph | 6,813,508 / 34,476,909 | 182 / 959 ms | 26.8 / 27.8 |

(The provisional run before it, with a 13,000,000 cap, gave the same within
3%.) A step costs at most 38 ns on the M1, for text that is not ASCII. The
host is taken as 3 times slower: UAT's 2 vCPUs under QEMU, assumed and **not
measured** (nothing ran on UAT or the ingest host); the Mac is 2 to 3 times
faster than the CI runner (`openwiki/editor-perf.md`), and Linux times in
Docker on the Mac were 2 to 4 times slower
([2026-11-22](2026-11-22-room-memory.md)). So a step is about 115 ns there,
and 2 s is 17.4 million steps: `ydoc::ROOM_WORK` = **17,000,000**, about 0.65 s
on the M1 for the slowest kind of step, 0.46 s for ASCII text.

The honest edits fall in two groups by their steps: up to 13.8 million
(taken) and from 33.9 million (refused). Any cap between them sorts them the
same, so the verdicts below hold for an assumed ratio from about 1.6 to 3.8.
Where the rule is tight: a replace-all of 1,000 places in a 1 MB text (921 ms
on the M1) is 2.8 s on the host at 3 times but 1.8 s at 2 times, and 5,000
in one 200 KB paragraph (959 ms) 2.9 s or 1.9 s. If the host is only 2 times
slower, these two finish in under 2 s today and the cap still refuses them;
measuring the ratio on UAT would settle it.

Uncounted, as on the board: what an update costs by its own size. A paste's
cost is per byte (the 1.9 MB note paste about 24 ms, 200,000 XLSX cells in
7 MB 283 ms), bounded by the 4 MiB sync message and the rooms' size caps.

## Honest capacity

"Steps" are the board's count of the update's work. "Today" is the
inspection every note, item and source room ran before the cap
(`ydoc::inspect_within` with no cap): its verdict and the time of the
inspection plus the room's apply, or the time to its refusal. "Board budget"
is what `ydoc::inspect_bounded` answers, "2 s cap" what `ydoc::inspect`
answers now (`ydoc::ROOM_WORK`), each with the inspection's time to its
verdict (a taken update's apply comes after). M1, release.

| Room | Edit | Bytes | Steps | Today | Board budget | 2 s cap |
| --- | --- | ---: | ---: | --- | --- | --- |
| text | replace-all 100 places, CJK text of 1M units | 1,701 | 4,812,532 | taken 182 ms | **refused** 0 ms | taken 94 ms |
| text | replace-all 1,000 places, CJK text of 1M units | 16,961 | 47,027,767 | taken 1,712 ms | **refused** 0 ms | **refused** 0 ms |
| list | replace 100 of 400,000 numbers | 1,595 | 5,199,906 | taken 165 ms | **refused** 0 ms | taken 88 ms |
| list | replace 1,000 of 400,000 numbers | 15,886 | 50,229,479 | taken 1,445 ms | **refused** 0 ms | **refused** 0 ms |
| text | 500 / 1,000 / 1,400 writers typing at one spot | 5 to 15 KB | 1,531 to 4,287 | taken 0 to 2 ms | taken 1 ms | taken 1 to 2 ms |
| note | replace-all 100 places, note of 1.8 MB | 3,066 | 40,440 | taken 8 ms | taken 8 ms | taken 9 ms |
| note | replace-all 1,000 places, note of 1.8 MB | 30,968 | 330,581 | taken 22 ms | taken 17 ms | taken 16 ms |
| note | replace-all 5,000 places, note of 1.8 MB | 154,869 | 1,489,755 | taken 80 ms | **refused** 48 ms | taken 49 ms |
| note | replace-all 10,000 places, note of 1.8 MB | 309,719 | - | **refused** 98 ms | **refused** 36 ms | **refused** 96 ms |
| note | paste 60 / 600 / 1,300 paragraphs, note of 0.6 MB | 63 KB to 1.4 MB | 26 to 568 | taken 2 to 11 ms | taken 3 to 11 ms | taken 3 to 12 ms |
| note | delete 60 / 600 / 1,800 paragraphs, note of 1.8 MB | 15 | - | taken 0 to 3 ms | taken 0 ms | taken 0 ms |
| note | replace-all 100 places in one 200 KB paragraph | 3,090 | 692,265 | taken 18 ms | taken 9 ms | taken 11 ms |
| note | replace-all 1,000 places in one 200 KB paragraph | 30,767 | 6,813,508 | taken 182 ms | **refused** 0 ms | taken 97 ms |
| note | replace-all 5,000 places in one 200 KB paragraph | 153,779 | 34,476,909 | taken 959 ms | **refused** 1 ms | **refused** 1 ms |
| item | add 40 / 400 / 1,800 cards | 30 KB to 1.4 MB | 32 to 1,462 | taken 0 to 14 ms | taken 0 to 15 ms | taken 0 to 15 ms |
| item | delete 1,500 cards | 15 | - | taken 4 ms | taken 0 ms | taken 0 ms |
| item | replace-all, 5 places in each of 1,500 cards' backs | 232,156 | 2,785,004 | taken 148 ms | **refused** 43 ms | taken 85 ms |
| text | replace-all 100 places, text of 1 MB | 1,701 | 3,458,349 | taken 97 ms | **refused** 0 ms | taken 50 ms |
| text | replace-all 1,000 places, text of 1 MB | 16,961 | 33,921,268 | taken 921 ms | **refused** 0 ms | **refused** 0 ms |
| text | replace-all 5,000 places, text of 1 MB | 84,760 | 169,107,084 | taken 4,574 ms | **refused** 1 ms | **refused** 1 ms |
| text | replace-all 20,000 places, text of 1 MB | 339,000 | - | **refused** 8,561 ms | **refused** 2 ms | **refused** 2 ms |
| text | replace-all 100 places, text of 4 MB | 1,851 | 13,832,233 | taken 395 ms | **refused** 0 ms | taken 202 ms |
| text | replace-all 1,000 places, text of 4 MB | 18,425 | 135,701,282 | taken 3,876 ms | **refused** 0 ms | **refused** 0 ms |
| text | replace-all 5,000 places, text of 4 MB | 92,071 | 677,135,188 | taken 19,602 ms | **refused** 1 ms | **refused** 1 ms |
| text | replace-all 20,000 places, text of 4 MB | 368,148 | - | **refused** 36,479 ms | **refused** 3 ms | **refused** 3 ms |
| text | delete half of a text of 1 MB or 4 MB; paste 1 MB into 1 MB | 10 to 1,040,017 | up to 223,955 | taken 1 to 4 ms | taken 0 to 13 ms | taken 0 ms |
| docx | replace-all 100 / 1,000 places, long-handbook (body 99,822) | 1,659 / 16,801 | 86,891 / 868,357 | taken 17 / 53 ms | taken 24 / 43 ms | taken 24 / 43 ms |
| docx | replace-all 5,000 places, long-handbook | 83,444 | - | **refused** 130 ms | **refused** 46 ms | **refused** 130 ms |
| docx | replace-all 5,000 places, book-30p (body 95,035) | 82,762 | 1,473,322 | taken 74 ms | **refused** 41 ms | taken 42 ms |
| docx | replace-all 5,000 places, exchange-plan (body 5,721) | 99,796 | 16,505 | taken 21 ms | taken 19 ms | taken 19 ms |
| docx | delete half the body; paste 200 / 2,000 runs and marks (3 files) | 30 B to 877 KB | 14 to 1,777 | taken 1 to 32 ms | taken 0 to 44 ms | taken 0 to 43 ms |
| xlsx | paste 1,000 / 10,000 / 50,000 / 200,000 cells (rows-50k, large-gradebook) | 32 KB to 7.0 MB | 187 to 37,500 | taken 1 to 283 ms | taken 1 to 255 ms | taken 1 to 249 ms |
| xlsx | overwrite 10,000 / 50,000 of 50,000 cells with formulas | 281 KB / 1.5 MB | 2,346 / 11,721 | taken 38 to 120 ms | taken 45 to 118 ms | taken 43 to 112 ms |
| xlsx | clear 50,000 cells | 8 | - | taken 13 to 14 ms | taken 2 ms | taken 1 to 2 ms |
| pptx | paste 80% of the slides again (deck-50, lecture) | 107 KB / 57 KB | 483 / 271 | taken 6 / 3 ms | taken 6 / 4 ms | taken 6 / 4 ms |
| pptx | delete 40% of the slides (deck-50, lecture) | 450 / 343 | 465 / 396 | taken 4 / 2 ms | taken 3 / 2 ms | taken 3 / 2 ms |

The "list" rows and the CJK text are shapes built for the calibration (any
room holding such a text or list costs the same); "-" marks an update
refused before its work was known, or a small edit (no trial).

- **Newly refused** (honest edits today takes), each in 0 to 1 ms: a
  replace-all of 1,000 places in a 1 MB text (921 ms today, 2.8 s on the
  host at 3 times), 5,000 in one 200 KB note paragraph (959 ms, 2.9 s),
  5,000 in a 1 MB text (4.6 s, 13.7 s), 1,000 and 5,000 in a 4 MB text
  (3.9 s and 19.6 s; 11.6 s and 59 s), and the shapes of 1,000 places in a
  CJK text of 1M units (1.7 s, 5.1 s) and in a list of 400,000 numbers
  (1.4 s, 4.3 s).
- **Still taken:** everything up to 13.8 million steps, the slowest a
  replace-all of 100 places in a 4 MB text (395 ms today, 1.2 s on the host
  at 3 times). Every honest edit that finishes in about 2 s or less on the
  host at 3 times is taken; at 2 times, the two edits above near 1.9 s are
  not.
- **The 35 s case:** a replace-all of 20,000 places in a 4 MB text was
  refused after 36.5 s today (its trial ran until yrs's own count passed
  `MAX_WORK`); the cap refuses it in **3 ms**, while counting its splits,
  before any copy of the room applies it. The same in a 1 MB text: 8.6 s
  today, 2 ms now.
- **Next to the board:** the cap takes what the board's budget refuses up
  to 17 million steps: a replace-all of 100 places in a 1 MB or 4 MB text,
  1,000 in one 200 KB paragraph, 5,000 in a 1.8 MB note or a 30-page DOCX,
  1,500 cards' backs.
- **Unchanged:** a replace-all of 10,000 places in a 1.8 MB note and of
  5,000 in the long-handbook DOCX are refused by yrs's own count in the
  trial (`MAX_WORK`), as before, not by the cap.
- **The count's own cost** on an update it takes is within the noise of the
  inspection (a replace-all of 100 places in a 4 MB text: 202 ms with it,
  203 ms without).
- **Refusals:** a note and a set or quiz answer `document-rejected`
  `invalid_document`, as for any update their admission refuses; a source
  room answers an unrecoverable `source-checkpoint-failed`
  (`sources::Refusal::Costly`, incident `save_refused/costly_update`), in a
  text room as in an Office one. A text room had refused a costly update as
  malformed, which closed its channel and let the tab resend it.
- A source room's measure near its size cap applies a taken update to a copy
  once more (after the inspection's trial), at most the trial's work again.

## Review of the cap

A fresh review of the uncommitted cap (2026-12-02) measured two costs no
count saw and one disagreement between rules. The probes are the reviewer's
(`review-probe` in the session's scratchpad, not kept); release, M1.

**A run of new items merged at commit.** yrs merges the blocks a commit
inserted with their left neighbours, from the last one back
(`ClientBlockList::squash_left` per block): each merge copied the run merged
so far into the block on its left and counted the merged text's UTF-16
length again (`Item::try_squash`), quadratic in a run that merges. An update
of one-character items, each typed after the one before as its own struct,
is such a run; its splits are none, so the count saw almost nothing.

| Run (one update) | Bytes | Steps counted now | Inspection before / after | Apply before / after |
| --- | ---: | ---: | ---: | ---: |
| 20,000 items | 0.12 MB | 1,721 | - / 22 ms | - / 6 ms |
| 80,000 items | 0.54 MB | 6,875 | 2.2 s / 94 ms | 2.09 s / 25 ms |
| 160,000 items | 1.1 MB | 13,750 | 8.39 s / 181 ms | 8.44 s / 52 ms |

(The 160,000 counted 10,003 steps before. yrs now counts the one pass that
removes the merged blocks, a step per 128 of them: 1,251 of its steps, at
three each. The inspection's other walks, linear in the run, are most of
its time after.)

The fork now merges left to right (`ClientBlockList::squash_forward`, a
second change on `capy/yrs-delete-order`): each block goes onto the head of
its run, and the merged blocks leave the list in one pass. A merged item's
length is the sum of the two (`Item::try_squash`). Whether two blocks merge
reads only fields the run's head shares with its first block (id, origins,
flags, content kind), so the same blocks merge into the same items: the
encoded state was byte-identical to the old yrs's (built from the commit
before the change) over 60 random multi-writer sessions and the chained
and unchained runs above. The commit's other merge (step 8, blocks an
update's deletions and pending structs touched) keeps upstream's order.

**Clients in yrs's order.** The count walked an update's clients in hash
order, while yrs integrates them in its own: the highest client first, a
client's structs in clock order, switching to another client when a struct
needs one of its structs first. So an update holding k client ids could
chain its structs (each client's item j has the previous client's item j as
its right origin) so yrs cut one long text in rising order across clients,
each cut copying the rest of the text, while the count, client by client,
priced each client's cuts as pieces of the pieces the clients before had
cut. A struct's cut is now priced against its own client's earlier cuts
alone: in any order yrs makes them, the piece it splits is never smaller.
Deleted ranges, which yrs applies after every struct, see every cut. The
cost is an overcount, up to once per client cutting the same long text.
Text of 1,000,000 characters, 6,000 cuts (`order` probe):

| Clients | yrs cuts the text | Steps before | Steps after | Inspection + apply | ns a step before / after |
| ---: | --- | ---: | ---: | ---: | ---: |
| 2 | client by client | 8,057,273 | 15,931,700 | 226 ms | 25.5 / 14.2 |
| 2 | rising across clients | 7,983,185 | 15,857,612 | 395 ms | 47.7 / 24.9 |
| 4 | client by client | 4,258,357 | 16,118,629 | 114 ms | 27.5 / 7.0 |
| 4 | rising across clients | 4,090,379 | 15,998,431 | 396 ms | 96.3 / 24.8 |
| 8 | client by client | 2,300,308 | 16,416,550 | 80 ms | 30.9 / 4.8 |
| 8 | rising across clients | 2,242,183 | 16,273,180 | 403 ms | 178.1 / 24.7 |

The same 6,000 cuts by one client cost about 16 million steps at about
25 ns a step. Chained across clients they now cost the same; client by
client (no chain) yrs splits pieces, and the count's per-client pricing
overcounts them up to k times (8 clients: 16.4 million steps for 80 ms).
An editor's update carries one client id; a catch-up of a user's earlier
sessions may carry a few.

**One small-edit rule.** `ydoc::applies_inline` read an update's delete
ranges merged where they touch, while the rooms' own rule (the inspection's
walk) read them as written. 17 touching one-unit deletions were inline by
the one and no small edit by the other, so a worker copied the room for a
trial on the async workers: 20 to 25 ms for a 2M-character room. Both now
read the ranges as written, as yrs applies them (each splits where it
starts and ends), through one walk (`covered`), which the inspection takes
inside its own walk of the ranges, so a reconnect's catch-up is still
walked once. `an_edit_applied_inline_takes_no_trial` checks they agree.

**The measure's refusal.** `sources::admit`'s measure near a source's size
cap answered its own work limit as malformed (the old close-and-resend
loop); it answers `Refusal::Costly` now, as the inspection does.

**Capacity, rerun.** The capacity run again with these fixes (the table
above is the cap round's): no verdict changed in any column, and the "2 s
cap" times are the same within 1 to 13 ms (the noise of the runs). Every
row's steps are the same but one: the replace-all in 1,500 cards' backs
counts 2,770,313 (from 2,785,004), since yrs now counts the commit's merge
pass once per client instead of once per run it merged. A typed run's case
is in the table at the top of this section: 160,000 items taken in 181 ms,
not 8.4 s.

**Latency.** The same bench as above, the cap round's build against these
fixes on top, alternately, seven rounds each; medians of the runs' medians
in µs, ranges in brackets.

| Case | Bytes | Check | Cap µs | Review fixes µs |
| --- | ---: | --- | ---: | ---: |
| note: type 1 char, note of 1.8 MB | 30 | admit | 2.8 [2.8–2.9] | 3.0 [3.0–3.1] |
| note: type 1 char, note of 16 KB | 28 | admit | 2.6 [2.5–2.6] | 2.8 [2.8–2.9] |
| note: delete 20 chars, note of 1.8 MB | 15 | admit | 1.2 | 1.2 [1.2–1.3] |
| note: paste 60 paragraphs, note of 0.6 MB | 63,421 | admit | 2,911 [2,863–2,970] | 2,911 [2,883–3,029] |
| note: delete 60 paragraphs, note of 0.6 MB | 17 | admit | 69.9 [69.5–71.0] | 66.6 [66.0–69.5] |
| note: paste 1,900 paragraphs near the cap | 1,989,239 | admit | 24,500 [24,376–24,733] | 24,504 [24,201–26,380] |
| item: type 1 char, set of 300 cards | 30 | admit | 1.9 | 2.1 [2.0–2.1] |
| item: add 40 cards | 29,912 | admit | 1,694 [1,685–1,702] | 1,693 [1,687–1,723] |
| item: add 1,800 cards near the cap | 1,355,911 | admit | 22,229 [22,020–23,994] | 22,282 [21,993–23,456] |
| source: type 1 char, text of 1 MB | 16 | inspect | 0.5 [0.5–0.6] | 0.8 |
| source: paste 50 KB, text of 1 MB | 52,017 | inspect | 0.6 | 0.8 |
| source: delete 50 KB, text of 1 MB | 10 | inspect | 0.4 [0.3–0.4] | 0.4 |
| source: type 1 char in a shape, 300 slides | 16 | inspect | 1.1 [1.1–1.2] | 1.3 [1.3–1.4] |
| source: paste 40 slides, 300 slides | 36,173 | inspect | 3,554 [3,516–4,422] | 3,522 [3,503–3,999] |
| source: delete 20 slides, 300 slides | 9 | inspect | 24.5 [24.3–26.0] | 25.2 [25.1–26.5] |

- Small edits: +0.2 to +0.3 µs: a cut's piece is now looked up by its
  client and kept in the set every cut shares too, a few more small maps
  per update. A deletion of 20 slides +0.7 µs. Pastes and near-cap
  updates: within 1% either way.
- A first run of three rounds each gave medians 1% to 7% higher for the
  near-cap updates, with overlapping ranges; the seven rounds above put them
  at 0.0% and 0.2%.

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
