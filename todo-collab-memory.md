# Collaboration memory budget

Status 2026-12-11: every decision taken (see Decisions). The trimming follow-up is committed (`63ea72f8c`); its
numbers are in [Trimmed](#trimmed-2026-12-11). Every build step is built,
uncommitted (2026-12-11): the weighted work pool (step 9), admission
(step 3) with its required settings (step 1), the no-room trim (step 2), the
client's busy status and items' early edits with the stored-state read
(step 4), Go's mapping with Epo's busy text (step 5), Sentry and the ops
card (step 6), the container limit (step 7) and the deploy values (step 8).
A review of parts 1 and 2 found nits N1–N7, all fixed and tested
(uncommitted, 2026-12-11; marked "review N…" in the code); its I1 and N8
Epo decided ("Yes, your picks", `02909bf77`), and both are built: the
container's RAM and swap limit is the share plus 10% (step 7), and ops reads
`/metrics` with a metrics-only secret (step 6). A second review's N9 Epo
decided ("sure count the agent as short live work", `fe217dcba`): an
agent's read, a replace-block command and an Undo or Redo's replay are
transients (rule 3), built (uncommitted). Left: the e2e spec's run,
`COLLABORATION_METRICS_SECRET` in the UAT and production GitHub environments
(Epo, before the next deploy of the app, ingest or ops), and the two re-runs
on a Linux box. It answers Epo's direction of 2026-12-11. The
direction is:

- give the collaboration server a large share of the host's memory, swap
  included, with a reserve inside it for rooms that grow;
- admit rooms until the share is full;
- after that, materials open locally with a server-busy notice, without
  blocking edits;
- count server picture draws inside the share.

The numbers come from
[`bench/collaboration/reports/2026-12-11-material-memory.md`](bench/collaboration/reports/2026-12-11-material-memory.md).
They were measured on the production app host at `4de759709`, with
production's cores and glibc settings. The decisions for Epo are at the end,
simplest option first.

The collaboration image's `fonts.py` bug the report found is fixed
(`1dd9badf2`).

## What the memory goes to

Resident memory above an idle process of 78 MiB:

| | small, loaded | at its cap, loaded | written live | per extra client |
|---|---:|---:|---:|---:|
| note | 0.13 MiB | 3.5× stored (6.6 MiB) | 19× loaded, 41× while typed; +58 B a typed char | ~0 resident; the join's encode is transient |
| flashcard set | 0.25 MiB | 4.0× (7.3 MiB; 8.3× untrimmed) | 8.5× loaded (26× untrimmed), 38× while typed | ~0 to 0.25 MiB |
| quiz (two rooms) | 0.65 MiB | 3.2× (5.9 MiB; 5.7× untrimmed) | +315 B a typed char | ~0 |
| canvas | 0.87 MiB, 2.0× | 1.3× (5.1 MiB), plus ~11 MiB once per process | no growth at a person's pace; up to +153 MiB when drawn faster than its folds, given back by the fold | ~0 resident; +41 MiB transient for 30 joiners on 4 MB |

Transients (peak above idle):

| | peak | notes |
|---|---:|---|
| question picture, 10 pictures at 2400 px | 90–95 MiB (260–291 before the trimming) | under the whole-board permit |
| board agent edit, 4 MB board | 86 MiB (100–152 before) | loads the room; under the permit |
| board fold | ~40 MiB (92 MiB worst, 2026-11-25) | under the permit |
| no-room agent edit, 2 MB note or quiz | 20–30 MiB | kept untrimmed today |
| markdown conversion, 1 MB | +109 MiB in V8; a child process since 2026-12-11 | a real page 1–15 MiB of data (Linux), the child capped at 32 MiB |

Every unload returns to within 1–18 MiB of idle.

Other users of collab memory:

- The **Office engine processes** are not started while files are view-only:
  both lanes are 0 on both hosts, and the chat offers no
  `inspect_office_document` (decision 8, Epo 2026-12-11). With files
  editable each is capped at 4 GiB on prod and 3 GiB on UAT.
- **The rest** is small: picture fonts 15 MiB, presence, rate tables,
  sessions, and the Postgres pool's buffers (about 10 × 3 MiB at most).

## Trimmed (2026-12-11)

Epo's follow-up: why quiz and set rooms cost more, and whether picture draws
and agent edits can be trimmed. Measured on the prod host at `02ef96e11`
against the working tree, and on the Mac with counting allocators
(report: [Follow-up: trimming](bench/collaboration/reports/2026-12-11-material-memory.md#follow-up-trimming-same-day)).

- **Quiz and set rooms.** Each Yjs struct costs about 400 bytes in yrs, and a
  card is six of them (2.4 KB before its text), so a cap set's document holds
  3.4× its stored bytes, a cap quiz's 2.2×, a cap note's 1.7×; typed or short
  fields are mostly structure (10× to 37×). The rest of a loaded room was its
  load's freed memory (the decode, the projection measured, a quiz's other
  document), which nothing trimmed until the next unload. Undo, the keys
  room and the projection were not the cause.
  - Change: a room's load asks for a trim (`trim::give_back`, spaced 5 s).
  - 4 cap sets 63.1 → 29.3 MiB, 4 cap quizzes 47.2 → 23.5 MiB, a typed set
    4.5 → 1.5 MiB. Typical rooms did not move.
- **Picture draws.** Every picture was decoded when the board was read and
  held until painted, 22 MiB each at 2400 px.
  - Change: each picture is decoded as it is painted and dropped once drawn.
  - Ten 2400 px pictures: 287 → 95 MiB (JPEG), 262 → 90 MiB (16-bit PNG);
    0.9 s either way; every compare fixture unchanged.
- **Canvas agent edits.** The edit read every record of the board twice,
  before and after, beside its replayed copy.
  - Change: the answer reads only the touched records and the version.
  - A 4 MB canvas: 153 → 86 MiB, 1,169 → 890 ms. What is left is the board
    replayed twice, for the edit and for the room's trial of its update
    (Q402's admission, unchanged).
- The no-room agent edits of notes and quizzes (21–30 MiB, untrimmed) wait
  for build step 2.

## Budget

The share is RAM plus swap per host. Everything else on the host is counted
first, at the most it may take (est. from UAT's read and the compose limits):

| | prod (7.6 GiB RAM, 12 GiB swap) | UAT (3.8 GiB RAM, 6 GiB swap) |
|---|---:|---:|
| OS, Docker, journald (UAT: dockerd 229, journald 139, containerd 71 MiB) | 0.5 GiB | 0.45 GiB |
| Postgres (128 MB shared buffers plus backends; its page cache is apart) | 1.0 GiB | 0.6 GiB |
| gateway | 0.5 GiB | 0.3 GiB |
| retrieval (its container limit) | 3.0 GiB | 1.5 GiB |
| Redis, ops | 0.1 GiB | 0.05 GiB |
| page cache kept for Postgres and the API's picture cache | 0.5 GiB | 0.3 GiB |
| **left for collab in RAM** | **2.0 GiB** | **0.6 GiB** |
| **collab share, RAM plus swap (proposed)** | **6 GiB** (2 RAM + 4 swap) | **2.5 GiB** (0.6 RAM + 1.9 swap) |

- **Swap's speed cost.** Measured on prod's swap file: a 4 KiB page comes back
  in 0.25 ms (p99 0.5 ms), and an in-order read runs at 85–88 MiB/s.
  - Joining a room whose pages are in swap reads it whole: 0.08 s for a cap
    note, 0.12 s for 10 MiB, 1.7 s for a fast-drawn 150 MiB board.
  - Typing touches a few pages, a millisecond each the first time.
  - Idle loaded rooms (open tabs nobody types in) are the pages the kernel
    swaps first, which is what the swap part is for.
  - The cost turns bad only if the rooms people type in outgrow the RAM part.
    The reserve and the admission keep the total inside the share, not inside
    RAM; the decisions below choose how strictly RAM is held.
- **The Office engine processes stay outside the share.** Their own cap
  (`RLIMIT_DATA`) bounds them, and decision 8 takes them all out of play
  while files are view-only.
- **What the share holds** (est.): the prod rooms' part (6 − 1.2 = 4.8 GiB,
  the reserve with the 500 MiB work pool) holds about 740 notes at the
  content cap, 670 cap sets, 830 cap quizzes or 940 loaded 4 MB boards
  (with the 0.9 GiB reserve: 5.1 GiB, 790, 710, 880 and 1,000; before the
  trimming 330 cap sets or 470 cap quizzes). The sets and quizzes the 500
  card and 4,000 character limits allow are smaller (decision 10). At
  typical sizes it holds tens of thousands of rooms: the budget guards
  against cap-sized documents and fast live drawing, not against many
  people.

## Reserve

The reserve is the part of the share that only transients and growth may use;
loading a room may not. It is the sum of:

1. **Whole-board work: 500 MiB**, the weighted pool (decision 3 B, Epo
   2026-12-11; it was one 100 MiB transient at a time, and 300 MiB before
   the trimming). The largest single work measured was a picture draw of 10
   pictures at 2400 px (95 MiB; draws now run in children of their own,
   item 5), then a fold (92 MiB at worst, 2026-11-25)
   and a board agent edit (86 MiB); the pool lets several run at once up to
   500 MiB of charges.
2. **One markdown conversion: 32 MiB**, its child's cap (Epo
   2026-12-11; it was 100 MiB, and 150 MiB for V8). Each conversion runs in
   a child process (todo-markdown-rust.md), at most 15 at once, outside
   collab's RSS, and returns its memory when it exits; admission charges
   each at its cap while it runs (rule 3), 480 MiB when all 15 run.
3. **Joins and no-room edits in flight: 100 MiB.** 30 joiners on a 4 MB board
   took 41 MiB transient; a no-room edit of a 2 MB note 20–30 MiB. Agents'
   reads, replace-blocks and Undo replays draw on the reserve too since N9
   (Epo 2026-12-11); its size was left as it is.
4. **Growth headroom: 10% of the share.** This covers rooms growing between
   readings: typing (58–315 B a character) and a fold queue falling behind on
   fast-drawn boards (measured up to +153 MiB on one 4 MB board).
5. **Two picture draws: 200 MiB**, both draw slots at the child's 100 MiB
   cap (Epo 2026-12-12, "cap 100MiB", and "minimum supported must be 2
   drawing simultaneously"): the draw's memory was cut so the worst board
   measured needs about 66 MiB (`RLIMIT_DATA`, Linux), and two draws can
   always run at once.

That makes the reserve about 1.4 GiB on prod (500 + 200 + 32 + 100 + 600 =
1432 MiB) and 1.06 GiB on UAT (500 + 200 + 32 + 100 + 250 = 1082 MiB), the
values step 8 renders, approved by Epo as the sum of its parts (2026-12-11,
"Yes, your picks", `194b4aae6`; item 5 2026-12-12). Before item 5 it was
1.2 and 0.86 GiB (1232 and 882 MiB). With item 1 at one 100 MiB transient it was 0.81 and
0.47 GiB; it was 0.9 and 0.55 GiB with item 2 at 100 MiB and 0.9 and
0.6 GiB at 150 MiB (V8). Conversions past the one item 2 holds
are refused once the share is full (rule 3), as picture draws past the
pool's charges wait for it. Items 1–3 are fixed by the measurements
and move only when they are measured again, for example after a picture-crate
change. Item 4 scales with the share.

## Admission

**What is counted.** "Used" is collab's process RSS plus its swap (`VmRSS`
and `VmSwap` from `/proc/self/status`). The Office engine children are left
out (see Budget), though the container limit (decision 4) holds them. It is read at most every 100 ms, and again after any charge
ends: an ended load's rooms are resident then, and a reading taken before
lacks them (review N1). Every load in flight adds
its estimate until it finishes, since its memory is not in RSS yet:

- note, set, quiz or keys room: 0.5 MiB + 26 × stored bytes (the highest
  loaded multiple measured, a typed set);
- canvas: 0.5 MiB + 2 × stored bytes;
- stored bytes are read before the load, without its rows
  (`note_store::stored_bytes`: the base's length plus the stored `log_bytes`);
  a quiz room counts both its documents, as its load replays the other one
  (review N4).

The estimate only has to hold while the load runs. Once loaded, the room is
in RSS as it really is.

**Rules:**

1. **A room load** (a JOIN that spawns it, a draft send, an agent edit
   whose room loads for it, a no-room agent edit) is admitted while used +
   the loads in flight + its estimate ≤ share − reserve.
   - The check sits at the start of the room's load, on the stored size,
     before any row is read or lock taken (`room.rs` `admit_stored`, review
     N5): a refused load, which joins and draft sends retry while the share
     is full, costs one small query. A document never stored is admitted
     once its first load stored it (second review N10, left as is: there are
     no stored bytes to estimate from before that, and an estimate from its
     content would be a new rule for Epo; the seed is written once per
     material, its build bounded by the 2 MiB content cap, and every later
     load takes the size path).
   - A no-room agent edit (`material_stored`) builds the whole stored
     document and is admitted the same way, its estimate from the bytes it
     read (`edits.rs` `admit_build`, review N4). The other whole-document
     builds with no room, an agent's read (`inspect_material`), a
     replace-block command and an Undo or Redo's replay (stored, or the
     check of an Undo's update against an open room's stored note), take
     the same estimate as transients under rule 3 (Epo 2026-12-11, second
     review N9). Each holds its charge inside the blocking work
     (`Charge::blocking`, review N3), so a cancelled request leaves the build
     counted while it runs. A refused replace-block answers 503
     `collaboration_busy`, which Go reads as the authority unavailable,
     expected (not reported).
   - Refused, the room unloads at once and answers what queued for it: a
     JOIN hears reason `collaboration-busy`, a draft send class `Busy`
     (decision 6 A), an agent edit 503 `collaboration_busy`. It is not
     abuse, starts no timeout and is not an authentication failure.
2. **Joining a room already loaded is always admitted.** The resident cost is
   ~0, and the encode transient is in the reserve.
3. **Transients may use the reserve.** A picture draw, an agent's read or
   edit of a board, a markdown conversion, and the document built for an
   agent's read of a note or item, a replace-block command or an Undo or
   Redo's replay are admitted while used + the
   loads in flight + the transients running + their charge ≤ share, after
   their pool permit (step 9). The charges are:
   - a picture draw: 40 MiB plus 12 bytes a pixel of its largest picture
     (pictures are decoded one at a time), read from the file headers before
     any decode: at most 106 MiB at 2400 px;
   - board work: 25 × board bytes;
   - an agent's read, a replace-block or an Undo or Redo's replay: a room
     load's estimate from the stored bytes it read (Epo 2026-12-11, N9: so
     agents keep working on notes people have open while loads are full);
   - a conversion: its child's cap (`COLLABORATION_MARKDOWN_MEMORY_LIMIT_BYTES`,
     32 MiB), charged from its spawn to its exit, since the child is in the
     container but not in "used" (Epo 2026-12-11): at most 15 × 32 MiB
     (480 MiB) when all run; a real page uses 1–15 MiB of it. A conversion
     waits up to 5 s for one of the 15 slots, then is refused busy, counted
     with the markdown refusals the ops card reads (final review N6); once
     started it runs up to 10 s (Epo 2026-12-11, "Yes, both"), so the worst
     case is 5 + 10 s, under Go's 20 s.

   A picture draw takes its turn on the renderer's faces before its pool and
   memory charges (`App::picture_turn`, review N6): draws waiting for theirs
   hold neither, so folds and loads never queue behind them.

   A fold is never refused, because it gives memory back.
4. **Nothing loaded is unloaded or blocked for memory.** Rooms past the share
   keep working, and only new loads wait. Idle eviction stays as it is.
5. **Trim before a refusal.** When a load would be refused and the last trim
   is over 1 s old, collab trims once (15–30 ms). It reads used again before
   refusing either way, so a refusal never rests on a reading taken before
   another trim (review N2).
   - No-room edits ask for a trim when they finish, as unloads do. Today
     their freed 20–30 MiB stays in RSS. A markdown conversion's memory goes
     with its child process.

**Whole-board work takes a weighted pool** (decision 3 B, step 9): 500 MiB
of charges at once, in arrival order, the charges as rule 3's. Picture draws
take it too (`WorkKind::Picture`), so a typical board's fold no longer waits
behind one. Loads, folds, trials, rejoins and projections take only the
pool, never admission: a fold gives memory back, and the others are a
loaded room's own work.

**Agent edits and picture draws take their share as follows:**

- A no-room note or item edit is a room load under rule 1 (estimate from
  the stored bytes it read) and asks for a trim after.
- An agent's read, a replace-block command and an Undo or Redo's replay
  are transients under rule 3 with the same estimate (Epo 2026-12-11, N9).
  The Undo is the person's button on an AI edit in the chat; agents have no
  Undo tool.
- The children pass a no-room write queues (an AI edit or its Undo that
  brings a quiz or image back from Trash) loads the note's room as a
  transient too (rule 3, `room::spawn_for_pass`, final review I1): the pass
  belongs to admitted work. Refused at the whole share, the pass is kept,
  logged (`children pass deferred: memory full`) and queued again after
  5 s, doubling to a minute, until a load is admitted; it lives in the
  process only, so a restart in between loses it, as before.
- An edit of a room already loaded goes through the room and needs no
  admission.
- A board agent edit is a room load (rule 1) plus a transient (rule 3).
- A question picture draw is a transient (rule 3).

## Budget full

On the server, a JOIN that would load a room gets REFUSED with reason
`collaboration-busy`; the socket and its other rooms stay. What each kind
does:

- **Notes (writers).**
  - Today a join that never succeeds shows, at 30 s, the editable saved copy
    (Q229) with a red `Cloud unavailable` status and the Retry strip.
  - On `collaboration-busy` the editor shows the editable saved copy at once,
    with no 30 s wait.
  - The status is neutral, not red: "Server busy" with the tooltip "Your
    edits are kept on this device and sync when the server has room" (a new
    key; Epo's wording, decision 9).
  - The join keeps retrying on the existing jittered backoff (up to 30 s).
  - A socket that drops after a busy refusal is a lost connection: past the
    30 s grace the note or item reads offline, not "Server busy" (review N7;
    the reconnector says busy only while the socket is open). A tab shown
    again stays busy until a sync or a real drop (second review N8).
  - Edits are kept as today's copy row (`capy-edit-drafts`): written each
    second and at `pagehide`, bounded at 2 MiB of growth and 7 days. They
    merge by block id when the room joins (`src/features/notes/merge/`).
  - Closing the tab keeps the copy row for the note's next open, since no
    sweep sends copy rows.
- **Notes (viewers).** They stay on the paint from the device copy or the
  projection, as when the server is down, with the busy status. Nothing else
  changes.
- **Quizzes, flashcard sets, diagrams.**
  - Today an item room stays read-only until it joins.
  - With a device copy, they take edits before the join as canvases do
    (`early` in `itemRoom.ts`): Yjs updates on the copy's own document. These
    are kept as offline drafts (`capy-edit-drafts`, 2 MiB) and sent at the
    join, or by the drafts sweep after the tab closes.
  - Without a device copy, they open editable from the stored state
    (decision 5 B):
    - The gateway reads the stored base and update rows from Postgres (the
      content document's, and the keys document's for an editor) and sends
      them as they are. Collab is not involved, so the read costs collab no
      memory.
    - The page applies them to a fresh Y.Doc under the room's name and
      schema, which is the room's own lineage. It then takes edits on it as
      it would on a device copy, as drafts sent at the join.
    - The stored state is current. A room that is loaded admits the join
      (rule 2), so a refused room has nothing unstored.
- **Canvases.** With a device copy, early edits as today, up to 4 MiB of
  drafts. Without one, read-only under the notice. The stored-state read
  above could serve canvases too; decision 5 named quizzes and sets only.
- **Embeds in a note** (a quiz or set) are rooms of their own. A refused one
  shows its painted copy under the same rules.
- **Drafts sent without an editor** (`POST /drafts`, the sweep). A refused load
  answers class `Busy` (409), which the sweep retries after 10 s
  (decision 6 A, decided). It does not answer `Unavailable`, which waits for
  the next page load.
- **Agent edits.**
  - A refused no-room edit or board edit is not applied and leaves no receipt.
    Collab answers 503 `collaboration_busy`.
  - Go turns that into the tool's error in Epo's text (approved 2026-12-11,
    step 5): "The server is busy; nothing was changed. Try again in a
    minute."
  - What the in-app agent is sent changes only with Epo's approval. MCP gets
    the same text.
  - Nothing retries automatically: the model or the user does (AGENTS.md: no
    retries for calls a user can retry).
- **Picture draws at publishing.** Go already waits up to 8 s for the
  pictures, then refuses the publish with the pictures-drawing answer
  (`store.ErrCanvasPicturesDrawing`). A busy refusal ends in that same answer,
  and publishing again retries.
- **Markdown conversion.** A refusal is the agent edit's busy error above.

## Watching it

- **`collab_health`**, every 60 s, gets a `memory` object:
  - `rss_kib`, `swap_kib`, `used_kib`, `share_kib`, `reserve_kib`, `in_flight_kib`;
  - refusals since the last line, by path: `join`, `drafts`, `edit`,
    `picture`, `markdown`.
- **`/metrics`** adds:
  - `capy_collaboration_memory_used_bytes`;
  - `capy_collaboration_swap_bytes`;
  - `capy_collaboration_memory_share_bytes`;
  - `capy_collaboration_memory_refusals_total{path}`.
  
  Today's `capy_collaboration_process_rss_bytes` stays.
- **One `info` log line per refusal**, at most one a second per path, naming
  the room, the estimate, used and the share.
- **Sentry:**
  - a warning "collaboration memory share full" at most once per 10 minutes
    while refusals happen;
  - an error when used passes the share itself (growth outran the reserve).
- **Ops:** the Health page gets a collaboration memory card: used against the
  share, swap, and refusals in the last 24 h. The ops backend reads collab's
  `/metrics` for it with `COLLABORATION_METRICS_SECRET`, which opens
  `/metrics` and nothing else (Epo 2026-12-11).

## Build steps

Sizes: S is under half a day, M is one to two days.

1. **Settings and the reading (S).** Built.
   - `COLLABORATION_MEMORY_SHARE_BYTES` and `COLLABORATION_MEMORY_RESERVE_BYTES`
     are required, with no defaults, the reserve below the share. `scripts/env/config.py` renders them per
     environment, as it does the engine settings.
   - Add `used`: RSS plus swap, cached for 100 ms. Add the health fields and
     the metrics above.
   - Tests: config refuses a missing or unparsable value and a reserve not
     below the share (`config.rs` `the_memory_share_has_no_default`);
     `/metrics` carries the new names (`memory.rs` unit); `scripts/env`
     renders both per environment
     (`test_render_sizes_collaboration_memory_per_environment`).
   - Local and test stacks: `deploy/docker-compose.yml`, the e2e compose and
     `deploy/.env.example` carry UAT's values; the material-memory bench a
     64 GiB share it never fills (it measures past what admission allows);
     the rooms tests' `launch()` a 64 GiB share, the memory test its own.
2. **Give memory back (S).** Built (part 1).
   - No-room edits ask for a trim when they finish (markdown conversions
     run in child processes since 2026-12-11; their memory goes with them).
   - ~~The V8 converter replaces its isolate after any conversion that grew
     its heap past 64 MiB (decision 7 B)~~: moot, the converter is Rust in
     child processes since 2026-12-11 (todo-markdown-rust.md).
   - Room loads already ask for one (the trimming follow-up), counted on
     `/metrics` as `capy_collaboration_trim_requests_total`.
   - Tests: a no-room edit requests a trim (that counter, rooms test
     `a_no_room_edit_asks_for_a_trim`, run 2026-12-11). ~~A 1 MB conversion replaces the
     isolate and a 95 KB one keeps it~~ (moot with V8 gone).
   - Re-run `material-memory/run.py markdown agent` on a Linux box (its
     compose no longer sets the removed bundle; the e2e compose gives the
     `COLLABORATION_MARKDOWN_*` values, production's).
3. **Admission (M).** Built (part 1), `memory.rs`.
   - In-flight estimates and the rules above. The refusal reason
     `collaboration-busy` goes in `socket.rs`'s list of reasons. Drafts map it
     to `Class::Busy`; edits and the board routes answer 503
     `collaboration_busy` (`edits::MEMORY_BUSY`).
   - The share, the reserve, the reading and the trim are passed to
     `Memory::new`, so tests set them. Used is `VmRSS` + `VmSwap`; macOS has
     no `/proc` and reads 0 there (a platform cfg, as `trim.rs`'s). Debug
     builds read used from `COLLABORATION_IT_MEMORY_USED_FILE` when set (the
     rooms tests').
   - Markdown children are charged at their cap while they run
     (`markdown.rs` `Converter::admitted`): one that does not fit never
     starts and answers the same busy refusal.
   - Tests: `memory.rs` units (rules 1, 3 and 5, the metrics names, the
     status reading; review N1 `an_ended_load_makes_the_next_one_read_used_again`,
     N2 `a_refusal_reads_used_again_when_its_trim_is_skipped`, N3
     `blocking_work_keeps_its_charge_when_its_caller_stops_waiting`);
     `board_agent` `a_draw_waiting_for_its_turn_holds_no_charge` (N6);
     rooms `a_refused_load_reads_no_rows_first` (N5) and
     `a_quiz_rooms_load_counts_both_its_documents` (N4); store
     `TestRoomUnavailableContentCommandIsNotReported` (a busy
     replace-block); `markdown.rs` `a_child_past_the_memory_share_never_starts`;
     `server/tests/rooms.rs`
     `a_restore_pass_runs_while_room_loads_are_full` and
     `a_restore_pass_refused_at_the_full_share_runs_once_memory_frees`
     (final review I1); `markdown.rs`
     `a_conversion_with_no_free_slot_is_counted_refused` (N6);
     `a_full_memory_share_refuses_loads_but_not_loaded_rooms` (a JOIN that
     would load is refused with the reason while a second client joins the
     loaded room; a draft send answers 409 `busy` and a no-room edit 503; a
     picture is admitted into the reserve and refused past the share, as a
     markdown conversion, an agent's read and a replace-block command are;
     once used falls the next load is admitted; each refusal counted) and
     `an_agent_reads_an_open_note_while_room_loads_are_full` (N9), run
     2026-12-11 on the Mac against a disposable Postgres and Redis. A fold asks no admission at all, so it is never
     refused.
4. **Client (M).** Built but the e2e run.
   - Built: notes show the saved copy at once on `collaboration-busy` (it is
     editable before the first sync already, Q229) under the neutral status
     "Server busy" (`editor_status_busy`, its tooltip
     `editor_status_busy_tooltip`, the header's cloud-off icon in neutral
     ink; a dialog's labelled status shows the tooltip too, final review
     N8), with no 30 s wait, and rejoin on the backoff
     (`roomReconnector.busy`). A note refused busy after its first sync
     goes into offline mode as a lost connection does, its strip included,
     under the busy status. Item rooms read "Server busy" the same way and
     rejoin; a synced one edits on as offline.
   - Built: a writer's quiz or set refused busy before its first sync takes
     edits at once (`ItemRoom.editWhileBusy`, the snapshot's `early`): on
     its device copy, or else on its stored state from the gateway's new
     read, `GET /api/materials/{id}/collaboration-state` (`?document=keys`
     for a quiz's keys; writers who may write now only, as their token;
     quizzes and sets only), applied only when it names the token's room.
     Its edits go under the client id its JOIN took from the token, which
     every rejoin's token offers again (Q236), so nothing is renamed: the
     recorder `restore` started keeps them as drafts, and the join that
     finds room syncs them. It shows offline under "Server busy", as a
     synced one does. The set's and quiz's editors take `early` as synced
     (`LiveFlashcards`, `liveQuizRooms`).
   - Not covered: an item whose room never loaded has no Yjs rows (its first
     load seeds them from its content, under the server's id), so it has no
     stored state to edit on; it stays as it shows under "Server busy" until
     it joins. A canvas keeps its own early path (device copy only).
   - Office save processes go to 0 on both hosts (decision 8, a
     `scripts/env/config.py` value and its pytest). Built 2026-12-11 with the
     background lane too (decision 8 as amended): collab's config takes 0, a
     lane of 0 starts no process and refuses its calls (`engine_pool.rs`,
     `config.rs` tests), and the compose files and `deploy/.env.example`
     say 0.
   - The reconnector keeps its backoff.
   - Tests (Vitest):
     - `roomConnection.test.ts`: busy is reported at once, keeps retrying,
       and a wait past the grace stays busy while the socket is open (a tab
       shown again included), stuck once it dropped (built; review N7,
       second review N8);
     - `editorMode`: the busy status text (built);
     - `itemRoom.test.ts`: a room refused busy reads busy at once and joins
       again; a quiz with a device copy refused busy takes edits at once,
       offline under busy, until its sync; one with no device copy reads its
       stored state once (its keys for a keys room) and does the same, and
       one whose stored state names another room does not; one whose socket
       dropped after a busy refusal reads offline past the grace, and one
       whose tab shows again on an open socket stays busy (all built);
     - Go: `httpapi` `TestWritersReadAnItemsStoredState` (the read, its room
       and version, viewers and full owners refused, notes and a set's keys
       not found, a quiz never loaded not found);
     - `earlyBoard.test.ts`: unchanged canvases.
   - The e2e spec is written but not run, while e2e runs wait.
5. **Agent and publishing (S).** Built (part 1).
   - Go maps 503 `collaboration_busy` to an `EditRefusal` with
     `unavailable_target` and collab's message, wrapping
     `store.ErrCollaborationBusy`: the in-app agent, MCP and the internal
     documents route read it as a refusal (nothing applied, never an
     unknown outcome or a report), the chat keeps the step's Undo, and
     publishing's picture wait answers it as pictures still drawing
     (`store.ErrCanvasPicturesDrawing`).
   - The agent and MCP read Epo's text (approved 2026-12-11, "Yes, all
     three"; `human/mcp.md`): "The server is busy; nothing was changed. Try
     again in a minute." (`store.CollaborationBusyText`). The chat shows the
     existing `chat_tool_error_unavailable_target` copy. No golden hash
     changes: the text is a tool result, not in a prompt or tool list.
   - Tests: `store` `TestCollaborationBusyIsARefusal`. The `boardpictures`
     test waits until the board catalog work on that file is committed.
6. **Sentry and ops card (S).** Built (part 1).
   - Sentry: a warning "collaboration memory share full" at most every 10
     minutes while refusals happen; an error when used passes the share, and
     one when used cannot be read, each at most every 10 minutes.
   - Ops: the Health page's "Collaboration memory" card (used of the share,
     swap, refusals in 24 hours; warning with any refusal or no reading,
     danger past the share). The ops backend reads collab's `/metrics` with
     a secret that opens `/metrics` and nothing else (Epo 2026-12-11, "Yes,
     your picks", after review N8 found the service secret mints room
     tokens and opens every internal route): `OPS_COLLABORATION_URL` and
     `OPS_COLLABORATION_METRICS_SECRET`, required: the ops compose gives
     `http://collaboration:1234` on the shared `capy` network and
     `COLLABORATION_METRICS_SECRET`. That secret is required by collab too,
     with no default and at least 32 characters, as the gateway holds
     `COLLABORATION_SECRET` (`config.rs`, and `scripts/env/config.py`
     before any check, push or render; second review N11); the manifest
     sends it to the app and
     Ops renders (`deploy-environment.yml`, `deploy-ingest.yml` and
     `deploy-ops.yml` pass it), and Ops no longer gets
     `COLLABORATION_SECRET`. Collab's `/metrics` still takes the service
     secret (the benches and rooms tests read with it).
     Collab's metrics add `capy_collaboration_memory_reserve_bytes`,
     `capy_collaboration_memory_in_flight_bytes` and
     `capy_collaboration_memory_refusals_24h`.
   - Tests: `ops` `TestCollaborationMemoryIsReadFromItsMetrics` and
     `TestConfigRequiresTheCollaborationServer` (Go), the card's
     `collaboration-memory.test.ts` (Vitest); collab
     `the_metrics_secret_has_no_default` and
     `the_metrics_secret_opens_the_metrics_alone` (every internal route
     answers it 401, a room token it signs does not verify);
     `test_config.py` `test_the_metrics_secret_is_at_least_32_characters`;
     `test_prod_compose.py`
     `test_ops_reads_collaboration_metrics_with_the_metrics_secret_alone`.
7. **Container limit (S), built with admission (step 3), never before it.**
   Built.
   Without admission's busy refusals the limit would kill collab where today
   the host swaps.
   - `docker-compose.prod.yml`'s collaboration service gets
     `mem_limit: ${COLLABORATION_MEM_LIMIT:?set COLLABORATION_MEM_LIMIT}` and
     `memswap_limit: ${COLLABORATION_MEMSWAP_LIMIT:?set COLLABORATION_MEMSWAP_LIMIT}`:
     required, no defaults, as `RETRIEVAL_MEM_LIMIT` is. `restart:
     unless-stopped` stays.
   - `scripts/env/config.py` renders them from the share, as it renders
     `RETRIEVAL_MEM_LIMIT` (derived values, so not in the manifest or
     `.env.example`): `mem_limit` = the RAM part, `memswap_limit` = the
     share plus 10% (Epo 2026-12-11, "Yes, your picks", after review I1
     found a limit equal to the share let transients reach the kill before
     "Server busy"): prod `2048m` and `6758m` (6.6 GiB), UAT `614m` and
     `2816m` (2.75 GiB). Admission stops at the share, so "Server busy"
     always comes first and the limit only catches what admission
     underestimated; the "past its share" Sentry error and the ops card's
     danger state can fire before it. Tests: `scripts/env/test_config.py`
     renders both per environment; `pipeline/tests/test_prod_compose.py`
     `test_collaboration_has_its_memory_share_and_limit`.
   - No Office engine child runs while files are view-only (decision 8 as
     amended, `262e6fce9`), so the limit needs no room for one. The markdown
     children are in the container's cgroup and outside "used"; admission
     charges each at its cap while it runs (rule 3).
8. **Deploy (S).** Built but the re-run and the new secret in GitHub.
   - Prod and UAT values in `scripts/env/config.py`: the share 6 and
     2.5 GiB (6144 and 2560 MiB), the reserve about 1.4 and 1.06 GiB (1432
     and 1082 MiB, Reserve, with both picture draws since 2026-12-12).
   - Epo's runbook lines in `human/deployment-runbook.md` (decision 4 and
     its 10% amendment, the metrics secret), and a check in
     `openwiki/uat-activation-checklist.md` (built): the container's limits,
     Ops' memory card and `/metrics` showing the share, reserve and used,
     and `COLLABORATION_METRICS_SECRET` set in the UAT and production GitHub
     environments (Epo sets it; every app, ingest and ops render requires
     it).
   - Re-run `material-memory/run.py picture` at the deployed commit, since the
     picture crate changed after the measured `4de759709`: lossy WebP past
     400 KiB adds encoder buffers.
9. **Weighted whole-board work (S), decision 3 B.** Built (part 1).
   - `work.rs`: a 500 MiB pool (`BOARD_WORK`) in KiB permits of a fair
     semaphore (`acquire_many`): each work takes its charge
     (`WorkKind::charge`, `work::picture_charge`) before it starts and
     gives it back at its end; a work waits, in arrival order, while the
     charges held plus its own pass the pool; one charged past the pool
     takes all of it and runs alone. Every call site passes its board's
     stored bytes (`room.rs`, `projection.rs`) or its pictures' pixels from
     their headers (`picture::pixels`, `board_agent`). `/metrics` adds
     `capy_collaboration_board_work_held_bytes`, the health line
     `board_work.held_kib`.
   - Tests: `work.rs` units (arrival order with a large waiter holding back
     a small one, small works side by side, an oversized one alone, the
     decided charges); `picture` `pixels_are_read_from_the_header`.

## Decisions for Epo

Decided by Epo on 2026-12-11 ("1-2 sure", "5.-9 sure", and for 4 "yes like
ingest"): 1 A, 2 A, 4 B, 5 B, 6 A, 7 B, 8 A and 9 A. Then, after the trimming
([Trimmed](#trimmed-2026-12-11)): 3 B with a 500 MiB pool ("500MB pool lets
do") and 10 B at 500 cards a set ("1800 is insane, lower to 500"), with
a question text at most 4,000 characters (10 C's figure), both committed in
`9006362ce`. Decision 8, amended on 2026-12-11, runs no Office engine
while files are view-only.
The options are kept as they were put.

1. **The share's size.** Decided: A.
   - A: prod 6 GiB (2 GiB RAM + 4 GiB swap); UAT 2.5 GiB (0.6 + 1.9).
     Amended (Epo 2026-12-11, "Yes, your picks", `194b4aae6`): the reserve
     is the sum of its parts ([Reserve](#reserve)), 1.2 GiB on prod
     (1232 MiB) and 0.86 GiB on UAT (882 MiB), with decision 3 B's 500 MiB
     pool; with both picture draws (Epo 2026-12-12) about 1.4 and 1.06 GiB
     (1432 and 1082 MiB).
   - B: RAM only (prod 2 GiB, UAT 0.6 GiB), no swap counted.
   - C: more swap (prod 10 GiB).
2. **What admission counts.** Decided: A.
   - A: what collab actually holds (RSS + swap) plus estimates for loads in
     flight. Simplest, and it counts everything, fragmentation included.
   - B: a charge per loaded room from stored bytes × the measured multiple,
     summed. This needs no `/proc` reads, but it misses whatever the multiples
     miss.
   - Amended (Epo 2026-12-11, "sure count the agent as short live work",
     second review N9, `fe217dcba`): the separate document collab builds for
     an agent's read, a replace-block command or an Undo or Redo's replay
     is short-lived work like a picture draw: it may use the reserve and is
     refused only when the whole share is full, so agents keep working on
     notes people are typing in. It was a room load before, refused once
     loads filled the share less the reserve.
3. **The whole-board limit.** Decided: B with a 500 MiB pool (Epo
   2026-12-11, "500MB pool lets do"), built as step 9. After the trimming
   the largest whole-board
   works peak at 90–95 MiB (a question picture with ten 2400 px pictures),
   92 MiB (the worst fold measured, 2026-11-25) and 86 MiB (an agent edit of
   a 4 MB canvas, its room's load included); a fold of a 1.3–2.6 MB board
   takes 41–45 MiB and a typical board's far less. One picture draw takes
   about 1 s, during which every fold, trial and canvas load waits.
   - A: keep `BOARD_WORK = 1`; the reserve's item 1 is 100 MiB.
   - B (proposed): a permit weighted by each work's estimate over a work part
     of 300 MiB (the reserve's item 1 as it was), not built yet. Each work
     takes its charge before it starts and gives it back at its end: a
     picture draw 40 MiB plus 12 bytes a pixel of its largest picture (at
     most 106 MiB); a fold, trial, replica, rejoin diff, projection or agent
     edit 25 × the board's bytes (at most 100 MiB at the 4 MiB cap); a canvas
     load 2 × its bytes. A work waits while the charges held plus its own
     pass 300 MiB, in arrival order as today. Three cap-sized works run
     together, and a typical board's fold (a few MiB) no longer waits behind
     a picture draw. It costs 200 MiB of reserve more than A and a charge at
     each call site of `work.rs` (`Semaphore::acquire_many`).
4. **Keeping other services out of swap.** Decided: B, as the ingest host's
   services (replacing the 2026-10-08 no-limit decision). Built as step 7.
   Amended (Epo 2026-12-11, "Yes, your picks", review I1): `memswap_limit`
   is the share plus 10%, so admission's "Server busy" always comes first.
   - A: no container limit (as since 2026-10-08); the share is enforced by
     admission only.
   - B: the collaboration container gets `mem_limit` = its RAM part and
     `memswap_limit` = the share. Collab then swaps its own pages, never
     Postgres's or the gateway's. A collab past the whole share is killed
     instead of the host swapping others.
   - The ingest host does this for every service
     (`deploy/docker-compose.ingest-host.yml`): `mem_limit` plus
     `memswap_limit` (the parser 14g/18g, the parse coordinator 1280m/1536m,
     the worker 1g/1280m) and `restart: unless-stopped`.
   - What a kill costs (code and `openwiki/frontend/plate-editor.md`):
     - Docker restarts collab at once. Every socket drops and every client
       reconnects on its jittered backoff (up to 30 s). Each open room
       reloads at its first rejoin, which admission paces.
     - Edits not yet stored (up to about 10 s for notes and live items, 30 s
       for Office and text files; Saved shows only after the store) are
       still in the open tabs and in the device's draft rows, which only the
       store's receipt deletes. Open tabs send them at the rejoin; closed
       ones at the note's next open on that device, or by the drafts sweep
       for items.
     - Lost: an agent edit answered at admission whose store had not
       committed (one store's time), and work in flight. A picture draw
       ends in publishing's pictures-drawing answer (publish again); a
       markdown conversion or agent edit in flight ends in a tool error.
5. **Items without a device copy when busy.** Decided: B.
   - A: read-only under the notice.
   - B: a new read of the stored Yjs state, so they can be edited locally and
     sent as drafts.
6. **Draft sends refused for memory.** Decided: A.
   - A: `Busy` (409), retried every 10 s.
   - B: `Unavailable`, retried at the next page load.
7. **The markdown converter.** Decided: B, until the converter's port to
   Rust (queued as its own task, Epo 2026-12-11) removes V8. Moot since the
   port (todo-markdown-rust.md, 2026-12-11): collab holds no V8 and no
   isolate to swap. Each conversion runs in a child process of collab's
   binary (Epo 2026-12-11, todo-markdown-rust.md), killed at its deadline,
   its data capped at 32 MiB, at most 15 at once, at nice 19, below
   collab; a real page needs 1–15 MiB, the worst 1 MiB sources inside
   the pre-scan's bounds 180–395 MiB, which the cap refuses.
   - A: keep it in collab, counted, with a low-memory notification after each
     conversion.
   - B: a new isolate after any conversion that grew it past 64 MiB.
   - C: move it out of collab into a process of its own.
8. **Office engine processes while files are view-only.** Decided: A, then
   amended (Epo 2026-12-11, `human/agentic-retrieval.md`): the chat's
   `inspect_office_document` is not offered while files are view-only, so
   the background lane goes to 0 too and no engine process runs. The chat
   reads Office files through their index, as MCP does.
   - A: save processes to 0 on both hosts; the background lane stays for
     inspect reads.
   - B: keep 2 + 1 on prod and 1 + 1 on UAT.
9. **The notice's wording.** Decided: A.
   - A: "Server busy", with the tooltip "Your edits are kept on this device
     and sync when the server has room".
   - B: other words.
10. **Quiz and set size limits.** Decided: B at 500 cards a set, and a
    question text at most 4,000 characters (C's figure), both committed
    (`9006362ce`). The measured "cap set" and "cap quiz" in this plan were
    larger than these allow, so their numbers are upper bounds now. As
    put on 2026-12-11: Today a set has no card count of its own: the
    document caps (2 MiB of content, 10,000 nodes, five a card) hold about
    1,800 cards of 100 + 850 characters or 2,000 short ones, a front taking
    up to 200 characters and a back 1,000. A quiz holds up to 200 questions
    and 150 parts, a question text up to 12,000 characters, within the same
    cap. What others publish (their help pages, 2026-12-11):
    - Kahoot: a question up to 120 characters, an answer up to 75, up to 6
      answers; up to 100 questions a kahoot (a community post says 200).
    - Microsoft Forms: up to 200 questions a form, 4,000 characters a
      question.
    - Quizlet and Google Forms publish no limit on cards, questions or
      characters.
    - A: keep them. With the trim after a load, a cap set is 7.3 MiB loaded
      (4.0× its stored bytes) and a cap quiz 5.9 MiB (3.2×), near a cap
      note's 6.6 MiB (3.5×).
    - B: at most 1,000 cards a set, which halves a set's worst case.
    - C: a question text up to 4,000 characters (Microsoft Forms' figure),
      which cuts a cap quiz's content to about a third.
