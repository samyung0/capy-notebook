# Idle notes on UAT

**The memory saving is worth pursuing for long-idle notes. Keep current
admission settings.** Retaining a snapshot in place of a decoded Yrs
tree cut process RSS plus swap by 53% at 264 mixed rooms. The cost was
more CPU and a visible delay when 16 existing editors resumed at once.
This is a benchmark patch only.

## How many rooms fit

| Trial | Last completed wave | Connections then | RSS + swap | Final stroke / note p95 | Stop reason |
| --- | ---: | ---: | ---: | ---: | --- |
| 4. Ordinary | 294 rooms | 302 | 1,441 MiB | 46 / 260 ms | Memory refused two board joins |
| 5. Snapshot, skip restore on leave | 488 rooms | 496 | 1,256 MiB | 144 / 378 ms | Address cap in next batch |
| 6. Same, capped roster | 492 rooms | 500 | 1,112 MiB | 61 / 214 ms | Roster complete |

Trial 5 hit the [500-socket limit per client address](../../../collaboration-rs/crates/server/src/seats.rs)
with 492 rooms sampled and zero memory refusals. The driver expected
a room reply and failed on HTTP 429 during WebSocket setup. All 16
completed waves passed the cold check. Trial 6 stopped at exactly 500
connections after 17 verified waves, with the same socket and memory limits.
The ordinary server filled its memory allowance before reaching the
socket cap. The prototype's memory ceiling remains unmeasured.
No trial recorded an out-of-memory kill or a failed store.

The 67% increase in demonstrated room count is for **eight busy rooms**
throughout. In trial 6, 242 of the 246 notes had one idle client.
This is a lower bound on capacity for that mix, a poor estimate for
hundreds of active classrooms. For example, if those 242 notes grew
by the average amount released in the smaller test, the trees alone
would add about 1.3 GiB before any temporary work. Also, p95 latency
was already high for handwriting in trial 5. Keep the earlier
[168–200 planning range](2026-12-13-combined-loads.md) for this
workload until resume pressure and interactive latency are tested.

## Same 264 rooms, 16 simultaneous edits

Four notes and four boards each had two active writers. The other 128
notes and 128 boards each had one idle peer. After nine waves of edits,
the driver waited eight seconds. Halfway through, 16 idle note clients
sent awareness updates. They then sent edits prepared before the pause
on their original WebSockets. The last 16 notes to open were the ones
to resume, so the baseline has a good chance of finding them in RAM.

| Trial | RSS | Swap | Combined | After edits | CPU through edits | First ACK median / max | All durable by |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1. Ordinary | 520 | 783 | 1,303 | 1,354 | 49.3 s | 44 / 47 ms | 558 ms |
| 2. Snapshot | 469 | 140 | 609 | 724 | 58.1 s | 216 / 608 ms | 820 ms |
| 3. Snapshot, skip restore on leave | 475 | 132 | 607 | 727 | 57.6 s | 200 / 475 ms | 709 ms |

Memory in MiB just before the burst, with combined memory again after
the last save. **Most of the saving was swap.** RSS fell by 45–51 MiB
and swap by 643–651 MiB. Net savings averaged about 5.4 MiB per idle
note across this process, including allocator and swap effects. The average
snapshot occupied 1.42 MiB. Parking requested the existing spaced
allocator trim, so this comparison includes its effects. CPU increased
about 17–18% over the whole ramp through the burst. These are separate runs on shared CPUs. Differences
between trials 2 and 3 before disconnect are run variability.

Both prototypes kept all 16 awareness updates off the restore path.
Waiting for one of two workers took up to 428 ms in trial 2 and 313 ms
in trial 3. Once scheduled, median restore time including verification
was 59 and 37 ms. The single second-tab probes tell another part of the
story. Seven older notes per run received a second client one at a time.
Rebuilding took a median 22–24 ms. Full join and sync stayed under
215 ms in both prototypes. The ordinary server reached 2.16 seconds
for a previously idle note under swap pressure.

Each run then disconnected everyone together. The simple prototype
restored 112 unchanged notes solely to close them. Skipping those
restores cut the time from the first unload to the first sample with
zero rooms from **16.9 to 1.7 seconds**, versus 4.4 seconds on the
ordinary server. CPU from just before the first unload through the
last live metrics sample fell from 7.1 to 3.4 seconds. Zero rooms is
an actor count. Release, projection and shutdown can continue afterward.

The three 264-room trials verified the eight active rooms and 16 resumed notes
on fresh unmodified servers. The checks cover the appended text,
paragraph counts, paired edits, stroke counts, image references and
folded logs. A restore also compared the state vector and delete set
with the original. The exercise does not establish arbitrary document
equivalence or cover permission changes, agent mutations, concurrent
offline merges or a crash during restore.

## Implementation and next test

The [experiment](../scripts/room-capacity/park-notes.patch) applies
only to disposable benchmark builds. After two seconds without a room
command, a clean, projected single-peer note with no pending timers or
writes encodes a full Yjs v1 update and releases the Yrs tree. The
actor, channel, session tables, permissions and validator remain.
Restores use the same server client ID and never go through new-load
admission. Two slots shared by snapshot and restore bound concurrent
work. No document is read from Postgres to wake. A second join also
wakes the room. Boards already use a byte representation and stay as
they are. Neither quizzes nor flashcards were measured.

Two seconds accelerates the test. At that delay, normal reading
pauses could force repeated work. For a production candidate I would make these changes.

- Keep active writers warm. Start with long-idle or background tabs,
  use a longer delay after a wake and measure repeat wakes per minute.
- Keep presence, token refresh and clean disconnects independent of
  the tree. The browser's [awareness handler](../../../src/features/collaboration/roomProvider.ts)
  forwards periodic renewals even with no typing. Test real tabs and
  session changes, including a join racing the last leave.
- Give edits priority over background snapshots. Measure the first edit
  on one socket as well as simultaneous wakes. Explore a cancellable
  pre-wake on tab focus if latency remains high.
- Preserve the [loaded-room rule](../../../todo-collab-memory.md).
  Limiting simultaneous restores bounds scratch space. It cannot bound
  the live trees left after many users resume. Before increasing admission,
  test sustained concurrent wakes and account for their growth so an
  already connected editor never needs a new memory admission.
- Replace the experiment's placeholder document and assertions with an
  explicit parked state and a tested recovery path. Exercise deleted
  text, structured content, late edits, contributors and denied access.

## Reproduction

Use the [combined UAT setup](2026-12-13-combined-loads.md) with server
code at `72484b0b6`, Rust 1.98 Linux x86_64 release at optimization level
2 and `MALLOC_ARENA_MAX=2` explicitly set in every trial here. Keep
the UAT host's two shared vCPUs, 614 MiB container RAM, 2,816 MiB
combined limit, 2,560 MiB application share, 1,082 MiB reserve, two
load slots and original estimates. Use fresh isolated Postgres clones,
APIs and Redis databases. Run the clients on the ingest host.

1. Use the [room driver](../scripts/room-capacity/run.sh) to run
   `pressure_seed` with `CAPY_BENCH_ROOMS=520`. Each note has 4,000
   paragraphs of 300 repeated characters. Each board has 4,000 strokes
   and four image references. Set `CAPY_BENCH_STEP=32` for traffic.
2. Use the first 264 roster entries for `pressure_resume` on the original
   server, then a disposable copy built after applying `park-notes.patch`
   from the repository root, then the patched server with
   `CAPY_BENCH_SKIP_LEAVE=1`. Leave this variable unset for trial 2.
3. Use the full roster for `pressure_traffic` on the original and the
   skip-on-leave builds. The latter hits the socket cap. Repeat with
   just the first 492 entries for a complete run on one client host.
4. After each trial, wait for zero rooms, zero log rows and current
   projections. Check cgroup memory events, stop the server and run
   `pressure_resume_check` or `pressure_check` respectively with the
   printed `CAPY_BENCH_WAVES` on the same database and original binary.

[Run totals](2026-12-13-uat/idle-summary.csv),
[client waves](2026-12-13-uat/idle-ramp.csv),
[park and wake events](2026-12-13-uat/idle-events.csv) and
[process samples](2026-12-13-uat/idle-server.csv).
Each wave records the room count before the next batch of opens.
Process time is relative to the first unload. Sampling sleeps 250 ms
between requests. Empty counters mark unavailable metrics, including
after HTTP shutdown. CPU ticks are hundredths of a second. The swap
peak is the container counter. The process peak is sampled RSS plus
swap at the same instant.
