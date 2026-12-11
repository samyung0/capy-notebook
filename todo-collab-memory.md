# Collaboration memory budget

Status 2026-12-11: plan only, nothing built. Epo answered decisions 1, 2 and
4–9 on 2026-12-11 (recorded at the end of `human/deployment-runbook.md`);
3 and 10 wait (see Decisions). The trimming follow-up (Epo 2026-12-11: loads
trim, pictures decode one at a time, canvas agent edits read less) is in the
working tree, not committed; its numbers are in [Trimmed](#trimmed-2026-12-11). It answers Epo's direction of 2026-12-11. The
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
| markdown conversion, 1 MB | +109 MiB | V8 keeps it; limit 512 MiB |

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
- **What the share holds** (est.): the prod rooms' part (6 − 0.9 = 5.1 GiB)
  holds about 790 notes at the content cap, 710 cap sets, 880 cap quizzes or
  1,000 loaded 4 MB boards (before the trimming: 4.9 GiB, and 330 cap sets
  or 470 cap quizzes). At typical sizes it holds tens of thousands of
  rooms: the budget guards against cap-sized documents and fast live drawing,
  not against many people.

## Reserve

The reserve is the part of the share that only transients and growth may use;
loading a room may not. It is the sum of:

1. **One whole-board transient: 100 MiB** (300 MiB before the trimming).
   The largest measured is now a picture draw of 10 pictures at 2400 px
   (95 MiB), then a fold (92 MiB at worst, 2026-11-25) and a board agent
   edit (86 MiB). Board work and picture draws take turns (`BOARD_WORK = 1`),
   so one counts; decision 3 B would make this the work part instead.
2. **One markdown conversion: 150 MiB.** 956 KB grew V8 by 109 MiB. It runs on
   its own thread, one at a time.
3. **Joins and no-room edits in flight: 100 MiB.** 30 joiners on a 4 MB board
   took 41 MiB transient; a no-room edit of a 2 MB note 20–30 MiB.
4. **Growth headroom: 10% of the share.** This covers rooms growing between
   readings: typing (58–315 B a character) and a fold queue falling behind on
   fast-drawn boards (measured up to +153 MiB on one 4 MB board).

That makes the reserve 0.9 GiB on prod (100 + 150 + 100 + 600 MiB) and 0.6 GiB
on UAT (100 + 150 + 100 + 250 MiB); it was 1.1 and 0.8 GiB with item 1 at
300 MiB. Items 1–3 are fixed by the measurements
and move only when they are measured again, for example after a picture-crate
change. Item 4 scales with the share.

## Admission

**What is counted.** "Used" is collab's process RSS plus its swap (`VmRSS`
and `VmSwap` from `/proc/self/status`). The Office engine children are left
out (see Budget), though the container limit (decision 4) holds them. It is read at most every 100 ms. Every load in flight adds
its estimate until it finishes, since its memory is not in RSS yet:

- note, set, quiz or keys room: 0.5 MiB + 26 × stored bytes (the highest
  loaded multiple measured, a typed set);
- canvas: 0.5 MiB + 2 × stored bytes;
- stored bytes are known before the load (`room.rs` `stored_bytes`: base plus
  log rows).

The estimate only has to hold while the load runs. Once loaded, the room is
in RSS as it really is.

**Rules:**

1. **A room load** (a JOIN that spawns it, a draft send, a no-room agent edit,
   a board agent read or edit) is admitted while used + in flight + its
   estimate ≤ share − reserve.
   - The check sits at the spawn branch of `rooms.get_or_spawn` and at the
     no-room line in `edits.rs`.
   - Refused, it gets reason `collaboration-busy`, class `Unavailable`. It is
     not abuse and starts no timeout.
2. **Joining a room already loaded is always admitted.** The resident cost is
   ~0, and the encode transient is in the reserve.
3. **Transients may use the reserve.** A picture draw, a board agent edit's
   replica and a markdown conversion are admitted while used + their charge ≤
   share. The charges are:
   - a picture draw: 40 MiB plus 12 bytes a pixel of its largest picture
     (pictures are decoded one at a time), read from the file headers before
     any decode: at most 106 MiB at 2400 px;
   - board work: 25 × board bytes;
   - a conversion: 150 MiB.

   A fold is never refused, because it gives memory back.
4. **Nothing loaded is unloaded or blocked for memory.** Rooms past the share
   keep working, and only new loads wait. Idle eviction stays as it is.
5. **Trim before a refusal.** When a load would be refused and the last trim
   is over 1 s old, collab trims once (15–30 ms) and reads used again.
   - No-room edits and markdown conversions ask for a trim when they finish,
     as unloads do. Today their freed 20–140 MiB stays in RSS.

**The one-at-a-time whole-board limit stays** (decision 3 A). It is what
lets the reserve hold one 300 MiB transient instead of several. Picture draws
keep taking the same permit (`WorkKind::Agent`). A memory-weighted permit
would let small folds run beside a picture draw (decision 3 B).

**Agent edits and picture draws take their share as follows:**

- A no-room note or item edit is a room load under rule 1 (estimate from its
  stored bytes) and asks for a trim after.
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
  - Go turns that into the tool's error: "The server is busy; nothing was
    changed. Try again in a minute."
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
  `/metrics` for it.

## Build steps

Sizes: S is under half a day, M is one to two days.

1. **Settings and the reading (S).**
   - `COLLABORATION_MEMORY_SHARE_BYTES` and `COLLABORATION_MEMORY_RESERVE_BYTES`
     are required, with no defaults. `scripts/env/config.py` renders them per
     environment, as it does the engine settings.
   - Add `used`: RSS plus swap, cached for 100 ms. Add the health fields and
     the metrics above.
   - Tests: config refuses a missing or unparsable value (`config.rs` unit);
     the health line and `/metrics` carry the new names (`health.rs` unit);
     `scripts/env` renders both per environment (its pytest).
2. **Give memory back (S).**
   - No-room edits and markdown conversions ask for a trim when they finish.
   - The V8 converter replaces its isolate after any conversion that grew its
     heap past 64 MiB (decision 7 B), then asks for a trim. This is the
     interim: porting the converter to Rust, which drops V8, is queued as a
     task of its own (Epo 2026-12-11).
   - Room loads already ask for one (the trimming follow-up), counted on
     `/metrics` as `capy_collaboration_trim_requests_total`.
   - Tests: a no-room edit requests a trim (that counter, rooms test, as
     `a_room_load_asks_for_a_trim`); a 1 MB conversion replaces the isolate
     and a 95 KB one keeps it (`notes::markdown` test).
   - Re-run `material-memory/run.py markdown agent` on a Linux box.
3. **Admission (M).**
   - In-flight estimates and the rules above. The refusal reason
     `collaboration-busy` goes in `socket.rs`'s list of reasons. Drafts map it
     to `Class::Busy`; edits and the board routes answer 503
     `collaboration_busy`.
   - Tests (`server/tests/rooms.rs`, with a share set small for the test):
     - a JOIN that would load a new room is refused with the reason, while a
       second client still joins a loaded room;
     - after an unload, the next load is admitted;
     - a draft send answers 409 `busy`, and a no-room edit 503;
     - a picture draw is admitted into the reserve and refused past the
       share;
     - a fold is never refused.
4. **Client (M).**
   - Notes show the saved copy at once on `collaboration-busy`, with the
     neutral status (new `editor_status_busy` keys, English only).
   - Item rooms with a device copy take early edits on it. Without one, they
     build the document from the gateway's stored-state read (a new route and
     its Go test) and take early edits on that.
   - Office save processes go to 0 on both hosts (decision 8, a
     `scripts/env/config.py` value and its pytest). Built 2026-12-11 with the
     background lane too (decision 8 as amended): collab's config takes 0, a
     lane of 0 starts no process and refuses its calls (`engine_pool.rs`,
     `config.rs` tests), and the compose files and `deploy/.env.example`
     say 0.
   - The reconnector keeps its backoff.
   - Tests (Vitest):
     - `roomConnection.test.ts`: busy reaches the stuck state without the
       30 s grace and keeps retrying;
     - `editorMode`: the busy status text;
     - `itemRoom.test.ts`: a quiz with a device copy refused busy takes edits,
       keeps them as drafts and sends them at the join; one with no device
       copy builds from the stored state and does the same;
     - `earlyBoard.test.ts`: unchanged canvases.
   - The e2e spec is written but not run, while e2e runs wait.
5. **Agent and publishing (S).**
   - Go maps 503 `collaboration_busy` to the tool error text and the MCP
     error, and publishing's draw refusal to the existing answer.
   - Tests: Go unit tests in `store` (collaboration documents) and
     `boardpictures`. The tool text needs Epo's approval.
6. **Sentry and ops card (S).**
   - Tests: the ops backend's metrics parsing (Go unit), the ops page (Vitest).
7. **Container limit (S), built with admission (step 3), never before it.**
   Without admission's busy refusals the limit would kill collab where today
   the host swaps.
   - `docker-compose.prod.yml`'s collaboration service gets
     `mem_limit: ${COLLABORATION_MEM_LIMIT:?set COLLABORATION_MEM_LIMIT}` and
     `memswap_limit: ${COLLABORATION_MEMSWAP_LIMIT:?set COLLABORATION_MEMSWAP_LIMIT}`:
     required, no defaults, as `RETRIEVAL_MEM_LIMIT` is. `restart:
     unless-stopped` stays.
   - Both go in `deploy/env-manifest.json` and `deploy/.env.example`, and
     `scripts/env/config.py` renders them from the share: `mem_limit` = the
     RAM part, `memswap_limit` = the whole share (prod 2 GiB and 6 GiB, UAT
     0.6 and 2.5 GiB). Admission's share stays below the limit, so "Server
     busy" comes before a kill. Test: `scripts/env/test_config.py` renders
     both per environment.
   - While files are view-only no Office engine child runs (decision 8 as
     amended 2026-12-11), so the values need no room for one. Should
     editing come back, the children are in the container's cgroup, which
     admission does not count, each capped by `RLIMIT_DATA` at 4 GiB on prod
     and 3 GiB on UAT, more than the RAM part; Epo then picks one of: the
     limit = share + the engine's cap; a lower engine cap; or the engine
     counted in "used".
8. **Deploy (S).**
   - Prod and UAT values in `scripts/env/config.py`.
   - A runbook line for Epo to add to `human/`, and a check in
     `openwiki/uat-activation-checklist.md`: `/metrics` shows the share and
     used.
   - Re-run `material-memory/run.py picture` at the deployed commit, since the
     picture crate changed after the measured `4de759709`: lossy WebP past
     400 KiB adds encoder buffers.

## Decisions for Epo

Decided by Epo on 2026-12-11 ("1-2 sure", "5.-9 sure", and for 4 "yes like
ingest"): 1 A, 2 A, 4 B, 5 B, 6 A, 7 B, 8 A and 9 A. Then, after the trimming
([Trimmed](#trimmed-2026-12-11)): 3 B with a 500 MiB pool ("500MB pool lets
do") and 10 B at 500 cards a set ("1800 is insane, lower to 500"). Open:
a per-question text limit (10 C). The Office engine (step 7's note) is moot
while files are view-only: decision 8, amended on 2026-12-11, runs none.
The options are kept as they were put.

1. **The share's size.** Decided: A.
   - A: prod 6 GiB (2 GiB RAM + 4 GiB swap) with a 1.1 GiB reserve; UAT
     2.5 GiB (0.6 + 1.9) with 0.8 GiB.
     After the trimming the reserve's rule makes the reserves 0.9 and
     0.6 GiB (Reserve, item 1).
   - B: RAM only (prod 2 GiB, UAT 0.6 GiB), no swap counted.
   - C: more swap (prod 10 GiB).
2. **What admission counts.** Decided: A.
   - A: what collab actually holds (RSS + swap) plus estimates for loads in
     flight. Simplest, and it counts everything, fragmentation included.
   - B: a charge per loaded room from stored bytes × the measured multiple,
     summed. This needs no `/proc` reads, but it misses whatever the multiples
     miss.
3. **The whole-board limit.** After the trimming the largest whole-board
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
   Rust (queued as its own task, Epo 2026-12-11) removes V8.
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
10. **Quiz and set size limits** (2026-12-11, from the trimming follow-up;
    nothing changed). Today a set has no card count of its own: the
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
