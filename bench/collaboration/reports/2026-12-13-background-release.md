# Releasing Yrs documents when rooms close together

**Move idle document destruction off Tokio's async workers.** Both
background runs got the eight edited rooms current within six seconds.
The main benefit was responsiveness under swap pressure. These runs
do not justify increasing the number of rooms admitted at once.

| Run | Server | Rooms | Last wave swap (MiB) | Unload spread (s) | Logs folded (s) | Projections current (s) | Failed metrics reads |
| ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | Previous | 295 | 896 | 16.17 | 18.62 | 59.73 | 7 |
| 2 | Background | 293 | 908 | 1.23 | 3.78 | 3.78 | 0 |
| 3 | Background | 295 | 903 | 2.78 | 5.24 | 5.50 | 1 |
| 4 | Previous | 295 | 909 | 15.08 | 17.37 | 59.50 | 5 |

Each previous run logged one failed unload projection. Run 1 also
missed a heartbeat. In both runs the final projection caught up near
the periodic scan. This accounts for much of the elapsed difference.
Neither background run logged a failed projection or heartbeat.
Run 3 still had one two-second metrics timeout.

All four runs completed ten waves, including the save checks after
the first refusals. All eight edited rooms passed the fresh reader
check each time. There were no out-of-memory kills.

| Run | Server | CPU (s) | Major faults | First RSS + swap below 128 MiB (s) | Final RSS + swap (MiB) |
| ---: | --- | ---: | ---: | ---: | ---: |
| 1 | Previous | 10.74 | 50,453 | 17.29 | 47 |
| 2 | Background | 6.21 | 35,768 | 13.86 | 32 |
| 3 | Background | 6.29 | 35,582 | 22.06 | 37 |
| 4 | Previous | 9.95 | 45,453 | 16.03 | 48 |

For a common observation window, the samples nearest 18 seconds give
10.08 and 9.42 CPU-seconds on the previous server, 6.19 and 5.10 with
background release. This window omits part of the work in run 3.
The table includes the longer waits for the previous server.

Memory recovery varied. In run 3 the edited rooms were current about
16.6 seconds before the process first went below 128 MiB. The room
count alone can make this process look ready for new work too early.
A useful next comparison is to reconnect clients during those first
seconds and measure admission refusals and time to the first saved edit.

## What changed

The [room task](../../../collaboration-rs/crates/server/src/room.rs)
used to drop its last handle to an idle note when the task returned.
Freeing a large tree can require reading many small allocations from
swap. The new unload path moves that handle to a blocking task.
A process-wide semaphore allows two such drops at once. It is acquired
before scheduling the task so waiting documents do not occupy threads.
Two was chosen for this test on a two-CPU server. The optimum was not
measured.

The limit covers concurrent standalone drops. Waiting trees still
consume memory and count toward the existing RSS plus swap admission
check. Dirty notes and flashcard sets give their tree directly to
the existing blocking projection task. Quizzes project from durable
state, boards keep their byte representation and source rooms keep
their existing cleanup. Session writes, folding and discard handling
can proceed while release waits. The room requests a trim after both
paths finish. In each run the trim counter rose by the number of closed
rooms plus four for the edited boards' fold permits.

## What ran

Follow the [mixed room procedure](2026-12-12-mixed-room-pressure.md)
with the [clean board unload settings](2026-12-13-clean-board-unload.md#method).
Use `80360d58a` for the previous binary and pressure driver. Build the
second server from the same sources with only the room change, using
the same Rust 1.98 release test profile on Linux x86_64. Seed 296 rooms
once, clone that database for each run and restart the test services.
Alternate 4,000-paragraph notes and boards with 4,000 strokes and four
image references. Keep two writers in each of the first eight rooms,
add idle rooms 32 at a time and disconnect everyone together after the
last wave. The pressure driver runs on the ingest host. The disposable
server shares UAT's two CPUs with the API, Postgres and Redis. Its limit
is 614 MiB RAM and 2,816 MiB including swap. The configured memory share
is 2,560 MiB with 1,082 MiB reserved for short-lived work.

[Samples](2026-12-13-uat/release.csv) use the database query and
process CPU and major fault counters from the clean board comparison.
Time zero is the first `room_unload` log entry in each run. In run order
the Unix timestamps were 1797091597.965, 1797091770.987,
1797091901.702 and 1797092035.450. Unload spread is the time
to the last such entry. It measures how quickly rooms enter cleanup.
Folds and projections cover only the eight edited rooms.

For each sample, read the process counters, query Postgres, sum
`VmRSS` and `VmSwap` in `/proc/<pid>/status`, request `/metrics` with a
two-second timeout, then sleep 250 ms. The timestamp is the database
clock. Empty metric fields denote a failed read. The caller waits
for the response, so timeouts also widen the gaps in database samples.
A metrics request is a probe of server responsiveness. It does not
measure an editor's keystroke latency.

After the eight rooms caught up, wait for memory to fall below 128 MiB
and allow two more seconds before stopping the server. This threshold
is a measurement marker only. CPU and major faults cover the sample
nearest the first unload through the last sample before stopping,
including any time waiting for projection catch-up. Each fresh server
then reopened the eight rooms with `pressure_check`.
