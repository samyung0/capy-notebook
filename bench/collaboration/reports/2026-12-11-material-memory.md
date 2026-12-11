# Collaboration memory per kind of material, 2026-12-11

What the collaboration server's resident memory goes to for each kind of
material, measured on the production app host. This is the input for the
memory budget in [`todo-collab-memory.md`](../../../todo-collab-memory.md),
which follows Epo's direction of 2026-12-11 (end of
`human/deployment-runbook.md`).

Reading rules:

- **Measured** means run for this report, **est.** means reasoned, and
  **code** means read from the commit measured.
- MiB is 1,024².
- RSS figures are the collaboration process's resident memory above that
  case's idle baseline unless a line says otherwise. **Peak** is `VmHWM` above
  the baseline, reset before each step (`clear_refs`).
- **Stored** is a material's stored Yjs bytes: its base state plus its update
  rows, and for a quiz its keys document's as well.
- Every case starts a fresh process, so a number never carries another case's
  leftovers.

## Short version

- **An idle process is 78 MiB** (measured), after its first trim. A fresh
  process is 91–92 MiB, and the first unload's trim gives back the 13 MiB of
  free start-up heap. The markdown converter's V8 costs 9 MiB before that
  trim and nothing after it.
- **A loaded room costs a fixed amount plus a multiple of its stored bytes**
  (measured). The multiple depends on how the document was written:

  | kind | per room, small | at the cap, loaded | typed live (one char per update) |
  |---|---:|---:|---:|
  | note | 0.13 MiB (11 KB stored) | 3.5× stored (6.6 MiB for 1.97 MB) | 19× loaded, 41× while being typed |
  | flashcard set | 0.25 MiB (13 KB) | 8.3× (15.1 MiB for 1.90 MB) | 26× loaded, 38× while being typed |
  | quiz (content and keys rooms) | 0.65 MiB (21 KB) | 5.7× (10.5 MiB for 1.92 MB) | not measured; +315 B per typed char |
  | canvas (bytes room) | 0.87 MiB (0.45 MB), 2.0× | 1.3× (5.1 MiB for 4.0 MB), plus about 11 MiB once per process | 26–38× while drawn faster than its folds; back to the loaded size after the fold |

- **Rooms grow while people work** (measured):
  - typing into a loaded note: about 58 B per character;
  - typing into a loaded quiz: about 315 B per character;
  - a canvas drawn at a person's pace (43 strokes a second) did not grow at
    all: each 256 KiB of log folds.
  - A canvas drawn as fast as the socket allows (3,300 updates a second) holds
    up to +153 MiB for a 4 MB board until the fold catches up. It then falls
    back to the loaded size while the writer is still there.
- **An extra client on a loaded room costs almost nothing resident**
  (measured). Thirty more readers or writers added 0.0–0.2 MiB on notes and
  quizzes, 1.4 MiB on a 4 MB board, and 7.4 MiB on a cap flashcard set, which
  is freed but not yet trimmed.
  - Joining does cost a transient while the server encodes each joiner's copy:
    +7 to +12 MiB for 30 joiners on a 2 MB note, and +41 MiB for 30 on a 4 MB
    board.
- **Unloading gives memory back** (measured). After the unload and its trim,
  RSS ends 0.7–6.9 MiB above the idle baseline. The exceptions are after
  live typing (+9.4 to +10.8 MiB) and after 20 boards drawn live (+18.3 MiB).
  That remainder does not grow with the number of rooms loaded.
- **Transients are the large items** (measured at `4de759709`; the
  follow-up's changes took picture draws to 90–95 MiB and the board agent
  edit to 86 MiB, and trim loaded sets and quizzes to 4.0× and 3.2×, see
  [Follow-up: trimming](#follow-up-trimming-same-day)):

  | work | peak above idle | time |
  |---|---:|---:|
  | question picture with 10 pictures at 2400 px | +260 to +291 MiB | 0.8–0.9 s |
  | board agent edit, 4 MB board, room loaded for it | +100 to +152 MiB | 1.2 s |
  | folds of a 1.3–2.6 MB board (room included) | +41 to +45 MiB | — |
  | markdown conversion of 956 KB | +109 MiB, **kept** | 0.9 s |

  The picture and board work take turns under the whole-board permit
  (`BOARD_WORK = 1`). The markdown converter does not, and its V8 heap is
  never given back.
- **Unreturned memory** (measured):
  - No-room agent edits leave their freed memory untrimmed: +20 to +28 MiB
    after edits of a 2 MB note or quiz, still there 7 s later.
  - The V8 converter keeps its heap: +24 MiB after 95 KB of markdown, and
    +138 MiB after two 956 KB conversions.
- **Swap on this host** (measured): the swap file is on the virtual disk.
  - A random 4 KiB page comes back in 0.25 ms (p50), 0.5 ms (p99).
  - Reading every page in order runs at 85–88 MiB/s.
  - A 10 MiB room read whole from swap therefore takes about 0.12 s, against
    microseconds from RAM.

## Setup

- **Host:** the production app host (4 vCPU EPYC-Rome, 7,746 MiB RAM, a
  12 GiB swap file, swappiness 10, no Capy app deployed). Its address is left
  out.
- **Commit:** `4de759709`, with BetterOffice `10e36a28f`. The tree was streamed
  with `git archive` and built on the host in a buildx builder of its own
  (`cm-mem`), as images `cm-mem-collaboration:a` and `cm-mem-server:a`.
  - The collaboration Dockerfile does not build as committed (see
    [Dockerfile bug](#dockerfile-bug)). The host copy ran `fonts.py` from
    its place in the tree instead of from `/fonts.py`.
- **Stack:** `deploy/docker-compose.e2e.yml` with
  `scripts/material-memory/compose.yml` (Compose project `cm-mem`).
  - Postgres, Redis and the gateway run on core 1.
  - Collaboration runs on cores 2–3, as production pins it, with production's
    settings: the glibc environment (`MALLOC_ARENA_MAX=2`, both thresholds at
    131072), Office engines 2 + 1 at 4 GiB, a 10 GiB source disk, the markdown
    bundle, and JSON logs.
  - The clients run on core 0.
- **Clients:** `scripts/material-memory/client.mjs`, a Node peer on yjs
  speaking capy-sync protocol 51 with minted tokens. It was bundled with
  esbuild and run in `node:22-alpine`, one container per client. It types
  Plate paragraphs one character per transaction, makes flashcards, types into
  any text, draws boards (binary pen points, a labelled shape every 10
  strokes, a new tab every 1,000 strokes), holds rooms with N sockets each,
  and dumps a room's state.
- **Orchestrator:** `scripts/material-memory/run.py` runs on the host. Each
  case:
  1. force-recreates the collaboration container;
  2. warms it up by opening and leaving one tiny note, so the unload's trim
     runs;
  3. reads the baseline;
  4. reads `/proc/<pid>/smaps_rollup` and `status` (RSS, anonymous memory,
     `VmHWM`, `VmSwap`) at each step.

  It waits for `capy_collaboration_active_rooms` to reach 0 before an
  "unloaded" reading, and records go to `records.jsonl`.
  `scripts/material-memory/summary.py` prints them as one table.
- **Content:** synthetic. Notes, sets and quizzes are inserted by SQL as JSON
  content and bootstrapped on first open, or typed live by the client. Boards
  are copies of a canvas the gateway made (`POST /api/canvases`), drawn live.
  Pictures are 10 plasma JPEGs at 2400 px (0.94–0.98 MB, q88) and 10 16-bit
  RGBA gradient PNGs at 2400 px.
- **Swap:** `scripts/material-memory/swap.mjs`, in a container limited to
  256 MiB of RAM and 3 GiB of RAM plus swap. It fills 1 GiB, then times random
  page reads and an in-order read.

## Results

All figures in MiB above the case's idle baseline. "Stored" is in bytes.

### Idle

| process | RSS | anonymous | peak |
|---|---:|---:|---:|
| fresh, with the markdown bundle | 91.6 | 51.8 | 91.6 |
| after the warm-up trim, with it | 78.2 (baseline) | 36.0 | 93.8 |
| fresh, without it | 82.2 | 41.7 | 82.2 |
| after the warm-up trim, without it | 78.5 | 35.9 | 84.1 |

Every later case's baseline was 77.8–78.5 MiB.

UAT's collaboration process, read-only at 16:45 UTC on 2026-12-10, had 68.5
MiB RSS (31 MiB anonymous) with 0 rooms and no Office process. Its cgroup peak
was 61.5 MiB since a 13:05 restart.

### Notes (Plate)

| step | RSS | peak | detail |
|---|---:|---:|---|
| 50 typical notes loaded (30 paragraphs × 300 chars; 550,830 stored) | +6.4 | +6.4 | 0.13 MiB a note with its socket |
| … unloaded | +2.9 | | |
| 4 notes at the content cap, first open (1,000 × 1,900 chars; 1,972,650 each) | +28.8 | +46.3 | bootstrapped from content |
| 4 cap notes loaded | +26.3 | +29.7 | 6.6 MiB each, 3.5× |
| +30 readers on one | +26.4 | +37.4 | +0.1 resident |
| +30 writers on one | +26.4 | +41.2 | +0.1 resident |
| … unloaded | +2.6 | | |
| one note typed live to the node cap (9,908 nodes; 293,966 updates from 10 tabs; 666,585 stored) | +26.1 | +26.1 | 41× while typed |
| … unloaded | +9.4 | +36.1 | |
| … loaded again, same process | +21.7 | +22.2 | +12.3 over the +9.4 left |
| +30 writers | +23.4 | +26.5 | +1.7 resident |
| the typed note loaded in a fresh process (`note-grow`) | +12.3 | +12.7 | 19× |
| +20,000 typed characters (stored +20.2 KB) | +13.4 | +13.4 | +1.1, about 58 B a character |
| … unloaded | +5.0 | +25.5 | |

### Flashcard sets

| step | RSS | peak | detail |
|---|---:|---:|---|
| 50 typical sets loaded (50 cards; 645,496 stored) | +12.4 | +12.4 | 0.25 MiB a set |
| … unloaded | +4.8 | | |
| 4 sets of 1,800 cards (100 + 850 chars; 1,902,768 each), first open | +67.6 | +70.7 | |
| 4 cap sets loaded | +60.3 | +60.3 | 15.1 MiB each, 8.3× |
| +30 readers on one | +67.7 | +67.7 | +7.4 resident, freed and untrimmed |
| +30 writers on one | +67.9 | +67.9 | +0.2 more |
| … unloaded | +3.9 | | |
| 600 cards typed live (40 + 160 chars; 180,929 stored) | +6.6 | +7.4 | 38× while typed |
| … loaded again | +8.5 | +8.5 | +4.5 above the +4.0 left, 26× |

### Quizzes (content and keys rooms)

| step | RSS | peak | detail |
|---|---:|---:|---|
| 25 typical quizzes loaded (20 questions; 537,199 stored, 50 rooms) | +15.8 | +15.8 | 0.65 MiB a quiz |
| … unloaded | +6.5 | | |
| 4 quizzes of 150 questions × 12,000 chars (1,922,422 each), first open | +42.3 | +53.8 | |
| 4 cap quizzes loaded | +42.0 | +47.2 | 10.5 MiB each, 5.7× |
| +30 readers / +30 writers on one | +42.0 | +49.0 | +0.0 resident |
| … unloaded | +5.5 | | |
| one cap quiz loaded, then 5,000 characters typed | +22.7 → +24.2 | +28.0 | +1.5, about 315 B a character |

### Canvases (bytes rooms)

| step | RSS | peak | detail |
|---|---:|---:|---|
| one typical board drawn live (700 strokes + 70 shapes, about 0.45 MB) | +16.8 | +16.8 | 37× while drawn fast |
| 20 such boards, drawn and unloaded | +13.8 | +29.2 | what the live draws left |
| the 20 loaded (9,075,942 stored) | +31.2 | +32.4 | +17.4 over that: 0.87 MiB each, 2.0× |
| … unloaded | +18.3 | | |
| a board drawn live to 4.0 MB (6,200 strokes; 31,620 updates in 9.5 s), four boards | +105.5 to +152.8 | +132 to +158 | 26–38× before its fold catches up |
| … each unloaded (fold) | +5.0 to +6.9 | | |
| one 4.0 MB board loaded, in a fresh process (4,007,132 stored) | +16.4 | +20.0 | |
| +30 readers | +17.8 | +59.1 | +1.4 resident; +41 while they joined |
| … unloaded | +0.9 | | |
| four 4.0 MB boards loaded | +31.7 | +35.4 | 5.1 MiB a further board, 1.3× |
| … unloaded | +0.7 | | |

The live board, step by step (`canvas-live`):

| step | RSS | peak | room log |
|---|---:|---:|---:|
| 2,000 strokes drawn fast, the writer stays (1.30 MB) | +28.8 | +28.9 | 1,840,921 |
| 15 s later, writer still there | +5.0 | +41.1 | 0 (folded) |
| 45 s later | +5.1 | | 0 |
| +1 reader | +10.1 | | |
| unloaded, then loaded again | +9.3 | | |
| 2,000 more strokes at 20 ms apart (46 s; 2.58 MB) | +9.3 | +45.3 | 168,856 |
| 15 s later | +9.1 | | 168,856 |
| unloaded, loaded again, unloaded | +13.2 → +2.4 | | |

A board folds once its log passes 256 KiB (code: `room.rs` `BOARD_TAIL`).
Folds take turns under the whole-board permit. A writer far faster than a
person leaves the log, and what the room keeps for it, growing until the next
fold; at a person's pace the folds keep up.

### Picture draws (`/internal/boards/question`, no room)

| draw | answer | time | RSS after | peak |
|---|---|---:|---:|---:|
| small question board (shapes with CJK text, connector, text, formula, plane, bar chart, note), first | 200, 26 KB | 71 ms | +15.3 (11.4 anonymous) | +31.4 |
| the same again | 200 | 73 ms | +15.3 | +31.4 |
| 10 JPEGs at 2400 px (12.9 MB of base64 sent) | 409 | 755 ms | +15.6 | +287.1 |
| the same again | 409 | 811 ms | +15.7 | +290.8 |
| 10 16-bit PNGs at 2400 px | 200, 10 KB | 895 ms | +15.9 | +259.5 |

- **The first draw loads the fonts and CJK faces.** They stay for the
  process's life (+15 MiB); later draws add nothing.
- **The pixels are given back at once.** Every picture is decoded to RGBA
  (2400² × 4 = 22 MiB) and held until the board is painted (code:
  `picture::kinds::image`).
- **The JPEG board was refused after it was drawn.** Its lossless picture was
  1,702,116 bytes, over the 307,200 a picture could be at `4de759709`.
  - At HEAD, `0a763c311` writes a picture past 400 KiB as lossy WebP and
    refuses it only past 1 MiB. That adds libwebp's working buffers to the
    peak: est. tens of MiB.
  - `d3a9d27a0` (decode once) changes notes' pictures, not board pictures.
- **A 445 KB drawn board dumped from a canvas room is not a question board.**
  It was refused (`not a whole board`) after +11.8 MiB of decoding. A drawing
  board at the 400 KiB answer cap was therefore not measured as a picture
  draw. Student answer boards never reach collab: the browser saves them with
  their picture (code: `store/drawings.go`).

### Agent edits

| edit | answer | time | RSS after | peak |
|---|---|---:|---:|---:|
| note at the content cap, no room: insert 20 paragraphs | 200 | 259 ms | +20.0, same 7 s later | +20.0 |
| the same note: replace a paragraph's text | 200 | 253 ms | +25.4, same 7 s later | +25.6 |
| quiz of 140 questions × 12,000 chars, no room: insert a question | 200 | 190 ms | +28.4, then +24.6 | +29.9 |
| canvas at 4.0 MB, no room loaded: add a shape (loads the room) | 200 | 1,192 / 1,238 ms | +75.9 / +151.9 | +99.7 / +151.9 |
| … unloaded | | | +9.5 / +6.1 | |

- **No-room edits leave their freed memory untrimmed.** The no-room line
  (code: `edits.rs`) asks for no trim, so the RSS stays up until the next
  unload's trim. The process can reuse that memory, but RSS still counts it.
- **A board agent edit's peak is its room load plus a replica of the board.**
  Its replica is the board as a live yrs document, 14× a mixed board's bytes
  (2026-11-23).

### Markdown converter (V8, `/internal/markdown/convert`)

| conversion | time | RSS after | 7 s later |
|---|---:|---:|---:|
| 95 KB of agent-style markdown | 211 ms | +24.2 | +24.2 |
| the same again | 106 ms | +27.7 | +27.7 |
| 956 KB (just under the 1 MiB input limit) | 885 ms | +109.2 | +105.9 |
| the same again | 846 ms | +138.1 | +138.1 |

- **The converter's isolate lives as long as the process.** It is dropped only
  after a conversion trips a limit (code: `notes::markdown`), so its heap stays
  at the most it reached, up to `HEAP_LIMIT` (512 MiB).
- **Conversions take turns on its own thread**, outside the whole-board
  permit.

### Swap read cost on this host

| run | fill (to swap) | random 4 KiB page from swap p50 / p90 / p99 | in-order read |
|---|---:|---|---:|
| 1 | 730 MiB/s | 0.26 / 0.36 / 0.53 ms | 85 MiB/s |
| 2 | 728 MiB/s | 0.25 / 0.35 / 0.48 ms | 88 MiB/s |

- The host's swap-in counter (`pswpin`) confirms the pages came from swap:
  2.1 GiB swapped in over the two runs.
- The in-order read is one page at a time, with the kernel's readahead of 8
  pages.

## What else in collab uses memory

| what | memory | can it go? |
|---|---|---|
| Office engine pool | Child processes, started on demand; 4 GiB `RLIMIT_DATA` each on prod (2 save + 1 background), 3 GiB on UAT (1 + 1). An XLSX replica was 161 MiB (2026-10-17). | Files are view-only (`FilesEditable = false`, code), so no Office room admits anyone and the save lane never starts. The background lane still serves the agent's `inspect_office_document` reads. Setting the save processes to 0 removes 8 GiB of possible demand on prod; the code stays for the switch. |
| Source rooms and the source disk store | Rooms only while Office files are editable; the store is on disk (10 GiB prod, 5 GiB UAT) | Nothing to free while files are view-only. |
| Markdown V8 | 9 MiB fresh, 0 after the first trim; then kept at its high-water mark (+24 MiB after 95 KB, +138 MiB after two 956 KB conversions, up to 512 MiB) | Keep it, but let it give back: a low-memory notification after each conversion, or a new isolate after one that grew past a size. Or move it out of collab. |
| Fonts and CJK faces of the picture renderer | +15 MiB from the first draw, for the process's life | Needed by every draw; small. |
| Presence and awareness | At most 64 names a second per room; awareness entries ≤ 4 KiB × ≤ 256 clients per room | Small; stays. |
| Rate tables, seats, sessions | Per-user maps pruned a minute after last use; a note's sessions hold ID sets for 25 h | A few hundred bytes per user; stays. |
| Postgres pool buffers | Up to about 2× the largest message per connection, 10 connections. Connections that carried over 1 MiB are closed (2026-11-24). | Bounded at about 10 × 3 MiB; part of the 0.7–18.3 MiB left after unloads. |
| Free heap glibc keeps | Freed memory between trims: trims run after unloads, discards and permit drops, at most once per 5 s | No-room edits and conversions should ask for a trim too. |

## Earlier numbers reused

- **2026-11-22 room memory (Linux heap ratios).** Its typed Plate note was
  11.2×; today's typed note is 19× loaded. Today's typing splits the text
  more: 10 tabs, a character per transaction and bold every tenth word.
  Bootstrapped notes were 4× then and 3.5× now: still holds.
- **2026-11-23 and 2026-11-24 prod passes.** They give the idle baseline
  (71–74 MiB then, 78 MiB now), the Postgres
  buffer ceiling (since fixed), and the trim's effect. Today's unloads ending
  0.7–18.3 MiB above idle confirm the trim still gives back.
- **Bytes-room step 2 audit (2026-11-25, Mac only).**
  - A board after load was 1.25–1.6× its state. Today on Linux it is 1.3×
    (4 MB) to 2.0× (0.45 MB).
  - A fold took 31–92 MiB, a trial replica 25–92 MiB, and a rejoin diff 23–75
    MiB. Today's peaks of +41 to +45 MiB above idle while 1.3–2.6 MB boards
    folded, the room included, fall inside that.
  - The 92 MiB worst case for a 4 MB board still stands as the whole-board
    work transient.
- **2026-10-17 Office room memory.** The 161 MiB XLSX replica is moot while
  files are view-only.
- **Capacity pass 3.** About 32 KiB per idle connection. Today's
  per-client resident cost in the process is under 10 KiB; kernel socket
  buffers are not in the process's RSS.

## Dockerfile bug

`collaboration-rs/Dockerfile` copies `crates/picture/scripts/fonts.py` to
`/fonts.py` and runs `python -I /fonts.py server /fonts`.

- `fonts.py` begins with `CRATE = Path(__file__).resolve().parents[1]`. For
  `/fonts.py` that raises `IndexError`, so the fonts stage fails, and with it
  every build of the image.
- `01c128468` brought it in. It holds at `4de759709` and still at this
  branch's HEAD `d3a9d27a0`; none of these commits is on `origin/main` yet.
- `ci.yml`, `perf.yml`, `audit.yml`, `agent-visibility.yml` and
  `deploy-environment.yml` all build this Dockerfile, so the branch cannot
  land as it is.
- The measured image ran the script from its place in the tree. No repo file
  was changed: the crate's files belong to another session.

## Follow-up: trimming (same day)

Epo asked (2026-12-11) why quiz and set rooms cost more than notes, and
whether picture draws and board agent edits could be trimmed. The changes are
in the working tree on top of `02ef96e11` (HEAD, which writes lossy WebP past
400 KiB). Both were measured on the production host as above, the same
cases on HEAD's image and on HEAD's image with the working tree's binary.

### Why quiz and set rooms cost more (measured on the Mac, then on the host)

`collaboration-rs/crates/server/tests/item_memory.rs` replays each stored
state as a room loads it and counts the heap the document keeps:

| document | stored | held | × stored | Yjs structs | bytes a struct |
|---|---:|---:|---:|---:|---:|
| note, 1,000 × 1,900 chars (cap) | 1,944,861 | 3,219,896 | 1.66 | 4,000 | 318 |
| set, 1,800 cards of 100 + 850 chars (cap) | 1,840,140 | 6,203,192 | 3.37 | 10,800 | 403 |
| set, 600 cards of 40 + 160 chars, typed a character at a time | 159,878 | 1,626,632 | 10.17 | 3,600 | 407 |
| set, 1,800 cards of 1 + 1 char | 122,925 | 4,493,192 | 36.55 | 10,800 | 404 |
| quiz, 150 × 12,000 chars (cap): content | 1,873,461 | 4,073,684 | 2.17 | 5,100 | 431 |
| quiz, 150 × 12,000 chars (cap): keys | 10,293 | 364,952 | 35.46 | 750 | 472 |

- **Each Yjs struct costs about 400 bytes in yrs.** A card is six structs (its
  map, `order`, two texts and their contents), about 2.4 KB before its text;
  a note paragraph is four (1.3 KB); a quiz question about 34. Short fields
  are all structure: a typed set holds 10×, one-character cards 37×.
- **The rest of a loaded room was its load's own freed memory, never given
  back.** A load decodes the stored state, builds the projection to measure
  it and, for a quiz, reads its other document; all of it is freed when the
  load ends, and nothing trimmed it until the next unload. On the host, a
  trim with the rooms still loaded (another room's unload) took 4 cap sets
  from 63.1 to 26.9 MiB and 4 cap quizzes from 47.2 to 20.7 MiB.
- Not the cause: undo (items keep none), the keys room (0.36 MB at the
  cap), the projection (built and dropped at load), the second room.

### Changes

1. **A room's load asks for a trim** once it is loaded (`room.rs` `run`,
   `trim::give_back`, spaced 5 s with the unloads' trims). `/metrics` counts
   the requests (`capy_collaboration_trim_requests_total`).
2. **A question picture decodes each picture as it is painted** and drops it
   once drawn (`picture` crate: `display::Picture` holds the source id and
   its placeholder; `paint.rs` decodes). Before, every picture was decoded
   while the board was read and all were held until painted (22 MiB each at
   2400 px). A note's picture is decoded for its size at layout and again
   when painted. Every compare fixture is unchanged.
3. **A canvas agent edit's answer reads only the records it touched**
   (`records::seen_of_ids`) and the version from the state vector, instead of
   reading every record of the board a second time (`write::apply`).
   Question canvases keep the whole read, which their area check needs.

### Before and after on the host (peak or RSS above idle, MiB)

| case | HEAD | working tree |
|---|---:|---:|
| 4 cap sets loaded, 7 s on | 63.1 | 29.3 |
| 4 cap quizzes (content and keys) loaded, 7 s on | 47.2 | 23.5 |
| typed set loaded (above its unloaded level) | 4.5 | 1.5 |
| cap quiz loaded for typing | 30.1 | 23.2 |
| question picture, 10 JPEGs at 2400 px: peak | 287.4 | 94.6 |
| question picture, 10 16-bit PNGs at 2400 px: peak | 261.5 | 89.9 |
| board agent edit, 4 MB canvas, room loaded for it: peak | 152.6 | 85.6 |

- Times: picture draws 0.92–0.95 s before and after; the board agent edit
  1,169 → 890 ms.
- A cap set is now 4.0× its stored bytes loaded (8.7× on HEAD in this run),
  a cap quiz 3.2× (6.4×), against a cap note's 3.5×.
- Typical sets and quizzes did not move (11.6–11.9 and 15.7–16.5 MiB for 50
  and 25): small rooms leave little to trim.
- Right after 4 loads at once, before the spaced second trim, the cap sets
  read 69.7 MiB; 7 s later 29.3.
- No-room agent edits of notes and quizzes are unchanged (21–30 MiB, still
  untrimmed): their trim is build step 2 of the plan.

On the Mac (the test binary's counting allocator, `memory_of_draws_and_edits`,
release build; heap only, no libwebp):

| work | before | after |
|---|---:|---:|
| question picture, 10 JPEGs at 2400 px | 236.4 MiB, 368 ms | 44.5 MiB, 355 ms |
| question picture, 10 16-bit PNGs at 2400 px | 241.9 MiB, 429 ms | 72.0 MiB, 424 ms |
| agent edit of a 4 MB board of strokes (replay, then `write::apply`) | 52.9 MiB, 554 ms | 41.5 MiB, 277 ms |
| of which the replay | 22.4 MiB, 17 ms | same |
| of which `write::apply` | 32.1 MiB, 518 ms | 20.6 MiB, 252 ms |
| its room's load, then the trial replica the edit's update takes | 4.4 + 22.4 MiB | same |

What is left in an agent edit is the board replayed twice: once for the edit
and once for the room's trial of the edit's update, which is past a small
edit (a shape is more than 16 structs). Not changed: the trial is the room's
admission rule for every update (Q402).

## Hosts: what was run and removed

**Production app host:**

- Before: no containers or volumes; 7 images; the default builder only; build
  cache 108 entries, 21.13 GB; disk 42 of 75 GB.
- **Added, all removed afterwards:**
  - `/root/cm-mem`: the source tree, scripts, images of the pictures and the
    run's logs and records;
  - the buildx builder `cm-mem` (container `buildx_buildkit_cm-mem0`, volume
    `buildx_buildkit_cm-mem0_state`);
  - the image `moby/buildkit:buildx-stable-1` it pulled;
  - the images `cm-mem-collaboration:a` and `cm-mem-server:a`;
  - Compose project `cm-mem`, with its containers, network `cm-mem_default`,
    volume `cm-mem_capy_e2e_pgdata` and Redis's anonymous volume;
  - `node:22-alpine` client containers, each run with `--rm`.
- **Removed with:**
  - `run.py down` (`compose down -v --remove-orphans`);
  - `docker rmi` of the two images and of `moby/buildkit:buildx-stable-1`;
  - `docker buildx rm cm-mem`;
  - `rm -rf /root/cm-mem`.
- After: no containers, volumes or extra networks; the same 7 images; the
  default builder only; build cache 108 entries, 21.13 GB; disk 42 of 75 GB;
  swap 18 MiB used, as before.
- The host also runs a system `redis-server` of its own (10 MiB, not Capy's,
  whose Redis is a container). It was left alone.

**UAT app host:** read-only. It was read with `ps`, `docker stats`, Postgres
`SHOW` and cgroup files; nothing was started or changed.

- Host: 3,921 MiB RAM, 6 GiB swap (45 MiB used), swappiness 60.
- Postgres cgroup 564 MiB, of which 74 MiB anonymous and the rest page cache;
  `shared_buffers` 128 MB.
- retrieval 125 MiB of its 1.5 GiB limit; gateway 50 MiB; Redis 10 MiB; ops
  14 MiB.
- dockerd 229 MiB, journald 139 MiB, containerd 71 MiB RSS.

**Mac:** the client bundle was built with esbuild. No Rust build ran on the
Mac.

**Follow-up (trimming), production app host:** the same layout again, at
`02ef96e11` plus the working tree's collaboration changes.

- Before: the same state as above (7 images, no containers or volumes, the
  default builder only, build cache 108 entries and 21.13 GB, disk 42 of
  75 GB, swap 18 MiB).
- Added, all removed afterwards: `/root/cm-mem` (the tree, the overlay of
  changed files, scripts, pictures, logs, records); the buildx builder
  `cm-mem` and `moby/buildkit:buildx-stable-1`; the images
  `cm-mem-server:a`, `cm-mem-collaboration:head`, `:tree` and `:a`; Compose
  project `cm-mem` twice (`run.py up`, `down`); `node:22-alpine` clients
  with `--rm`; one container `cm-mem-tree`, used for `docker commit` and
  removed.
- The tree image is HEAD's image with the working tree's binary put in by
  `docker commit` (the binary exported from the builder's build stage). Two
  rebuilds in the builder exported HEAD's image again: BuildKit reused the
  final stage's copy of the binary although the build stage had compiled the
  new one.
- After: the same 7 images, no containers, volumes or extra networks, the
  default builder only, build cache 108 entries and 21.13 GB, disk 42 of
  75 GB, swap 19 MiB.

**Follow-up, Mac:** the `picture` and `server` crates' tests and the two
memory measurements, in the worktree's target with `CARGO_INCREMENTAL=0`.
