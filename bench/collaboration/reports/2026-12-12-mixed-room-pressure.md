# Large notes and image boards under memory pressure

## UAT results, December 12–13, 2026

For this mix, **use 168–200 open rooms as a planning range** if some
swap is acceptable. In both 614 MiB runs the move from 200 to 232 rooms
coincided with a spike in single-stroke p95, from 54–61 ms to 162–324 ms.
Latency fell again at 264, so the spike does not establish a fixed cutoff.
The note ACKs were already variable at lower counts. This range leaves
room for another wave of joins. It assumes only eight actively edited
rooms and says little about hundreds of simultaneous writers.

All three runs admitted the first **264 rooms**. Each accepted 29 of
the next 32, leaving **293 rooms and 301 sessions**. In runs 1 and 2 the
refusals were three notes. In run 3 they were two notes and one board.
Existing writers converged and saved after those refusals every time.
No container was killed for memory and no store failure was reported.

| Rooms | RAM limit (MiB) | Process swap (MiB) | Stroke p95 (ms) | Note p95 (ms) | Last save (s) |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 72 | 614 | 0 | 48–53 | 199–248 | 3.34–3.64 |
| 136 | 614 | 134–144 | 50–52 | 434–533 | 4.18–4.38 |
| 168 | 614 | 294–302 | 51–52 | 297–388 | 3.83–4.12 |
| 200 | 614 | 445–464 | 54–61 | 277–314 | 3.87–4.24 |
| 232 | 614 | 635–646 | 162–324 | 387–390 | 4.69–4.80 |
| 264 | 614 | 756–769 | 52–56 | 294–334 | 3.89–4.07 |
| 293 | 614 | 887–914 | 52–58 | 407–511 | 4.25–4.53 |
| 136 | 1,024 | 0 | 52 | 322 | 4.17 |
| 168 | 1,024 | 0 | 50 | 212 | 3.53 |
| 200 | 1,024 | 30 | 51 | 321 | 4.04 |
| 232 | 1,024 | 213 | 78 | 364 | 4.70 |
| 264 | 1,024 | 343 | 52 | 288 | 4.08 |
| 293 | 1,024 | 495 | 48 | 452 | 4.41 |

Ranges span runs 1 and 3. Run 2 changed only the RAM allowance during
traffic. The [30 wave records](2026-12-12-uat/pressure.csv) include sample
counts, successful join times, checkpoint latency and the eight larger
batches per wave. The median 50-stroke batch took 1.63–1.76 s in the
final wave. All times include a network round trip and the 50 strokes
are one update.

Extra RAM delayed observed swap and improved some latency spikes.
It made little difference to overall run time or admissions. The logical
room budget remained 1,478 MiB, including swapped pages. Admission checks
at load time cannot prevent already-open rooms growing past that amount.
The ramps took 89.70, 89.81 and 86.03 s. Server CPU through the completed
disconnect work in runs 2 and 3 was 81.82 and 79.83 seconds respectively.
These measurements have too few repeats to attribute all the changes to
swap. I would keep the current allocation pending further measurements.

## Closing all tabs together

The first run exposed the difference between persistence and folding.
After all clients disconnected we waited four seconds before requesting
a graceful stop. The strict cold check failed because all eight edited
rooms still had durable log rows, and six projections lagged. On a fresh
process, replay of that same database recovered the expected edits and
image references. After the reader left, all eight logs were empty and
all projected versions matched the stored versions.

For runs 2 and 3 we waited for background work before shutdown. Both
passed the strict cold check. When polled after client exit, the eight
edited rooms first showed no pending rows or version lag at 8.94 and
14.81 seconds into polling respectively. The wait started after the
remote client command returned, so these are lower bounds on the time
from disconnect to the observation. In the 1 GiB run 56 board unloads
waited over five seconds for work permits, the longest 12.0 s. At 614 MiB
103 waited that long, the longest 17.9 s. Container swap peaked at 902
and 1,109 MiB respectively, including the disconnect work.

The next experiment should measure how much of that queue comes from
clean boards. [Room unload](../../../collaboration-rs/crates/server/src/room.rs)
takes a weighted board permit before
[the store](../../../collaboration-rs/crates/server/src/note_store.rs)
checks whether any rows need folding. A possible improvement is a
transactional check for a clean board before reserving memory for replay.
Keep session persistence, schema checks and projection work. For a dirty
board release the lock, acquire the permit and recheck under lock as
today. This benchmark changes no server behavior.

## What the room count measures

This is a count of **open documents** on one server. Four boards and four
notes each had two editing sessions for the owner. Each additional room
had one idle session. The driver verified the active room count and
connection count against the server's metrics after every wave of edits.

The database held 392 documents alternating between two kinds.

- Boards started with 4,000 ink strokes of 41 points and four image
  blocks. Each referenced a separate editor asset. This covers indexing,
  projection and storage of image references. The fixture stores asset
  metadata only. No image bytes are decoded or thumbnails drawn.
- Notes started with 4,000 paragraphs of 300 characters and a final
  period in the first paragraph. They have many blocks but little prior
  edit history. [Document shape and history](2026-12-11-material-memory.md)
  both affect room memory.

The first wave ran at eight rooms. The driver then opened up to four new
rooms concurrently in steps of 32. Each new peer downloaded and checked
the initial Yrs state, then kept its socket open and answered pings.
Between complete steps, a new tab opened one older board and one older
note, a different pair each time. These are individual observations of
a second join, with no guarantee that the specific pages had swapped.

Each wave used the same 16 independent writers. Each board writer sent a
50-stroke batch and 15 single strokes. Each note writer appended one
character 16 times. Each writer waited for an acknowledgement and paused
100 ms before the next edit. It then requested its own persisted checkpoint.
Both peers had to see the combined changes before the next step. The
active boards grew by 130 strokes each per wave, so compare like waves
across RAM allowances.

The driver finished the entire step containing the first
`collaboration-busy` refusal. It kept every successful join and ran one
last wave of writes and checkpoints. The last accepted count includes
those partial admissions. Note loads reserve 0.5 MiB plus 26 times the
stored size. Board loads reserve 0.5 MiB plus twice the stored size.
Actual memory, other loads in flight and the document being opened all
affect which joins fit. See [load admission](../../../collaboration-rs/crates/server/src/memory.rs).

The latency figures are client observations including network time and
client scheduling. Each wave has 120 single-stroke and 128 single-character
ACK samples. Open times cover successful first joins through initial
sync. The last save runs from wave start through the last persisted
checkpoint, including pacing. RSS and swap are server process samples
500 ms after convergence. The container's peaks also include temporary
allocations and can occur at different times.

## Reproduce

Use the [room driver](../scripts/room-capacity/run.sh) from the repository
root. The [trial scheduling setup](2026-12-12-trial-scheduling.md) describes
the two-host network, Linux release profile, fonts and disposable Postgres,
Redis and Go API stack. Use the server at `2075aa736`, including the two
trial slots. Use the test configuration from
[rooms.rs](../../../collaboration-rs/crates/server/tests/rooms.rs) for the
standalone server. The load host needs access to that private test
server's WebSocket and metrics endpoint.

1. On the server host, set `CAPY_IT_DATABASE_URL`, `CAPY_IT_REDIS_URL`,
   `CAPY_IT_API_URL` and an absolute output path for `CAPY_BENCH_ROSTER`.
   Run `CAPY_BENCH_ROOMS=392 bench/collaboration/scripts/room-capacity/run.sh pressure_seed --release`.
   The seed phase checks the folded logs and both the stored board
   projections and the Go material's image lists.
2. Stop the seed API. Start a fresh server and API for each run on a
   clone of the seeded database and a separate Redis database. The UAT
   host has two vCPUs. Keep the logical share at 2,560 MiB, reserve at
   1,082 MiB and combined RAM and swap limit at 2,816 MiB. Vary only
   the collaboration container's RAM limit. Record the container's
   `memory.peak`, `memory.swap.peak` and `memory.events` before shutdown.
3. On the ingest host, point `CAPY_BENCH_ROSTER` at a copy of the same
   file and set `CAPY_BENCH_HOST` and `CAPY_BENCH_PORT`. Run
   `CAPY_BENCH_STEP=32 bench/collaboration/scripts/room-capacity/run.sh pressure_traffic --release`.
   The driver had a separate four-CPU, 3,600 MiB container.
4. After disconnect, wait for the eight edited rows of
   `material_yjs_documents` to have `log_rows = 0` and equal
   `stored_version` and `projected_version`. Stop the server gracefully.
   Set the integration URLs to
   that run's stack and `CAPY_BENCH_WAVES` to its printed `waves` count.
   Run `bench/collaboration/scripts/room-capacity/run.sh pressure_check --release`
   with the same roster. A fresh reader checks the eight edited rooms
   for empty update logs, both writers' character counts and note block
   count, stroke counts, image source IDs and matching board projections.
   It does not compare every ink coordinate.
5. To test an early shutdown separately, stop the server while background
   folds are still pending. Record pending rows before starting a new
   server. Use `pressure_replay` with the same wave count and roster. This
   validates the cold state first, then checks that the rows fold and the
   boards project once that reader disconnects. Run it on the original
   interrupted database before making any more writes.
