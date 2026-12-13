//! A server-wide pool for whole-board work (Epo 2026-11-24, bytes-room plan
//! step 1; weighted by memory since 2026-12-11, todo-collab-memory.md
//! decision 3 B): a canvas room's load, its folds, its durable projection,
//! the trial of an update past a small edit, the answer to a joiner behind
//! its base and an agent's read or edit of a board each build the whole
//! board in memory (a question board's picture is drawn in a child process,
//! charged on its own: `pictures.rs`). Each is charged what it may hold at
//! its peak ([WorkKind::charge]) against [BOARD_WORK]. Trials first wait for
//! a CPU slot. Eligible work then waits in arrival order until its charge
//! fits beside the work running. A charge past the pool takes
//! the whole pool, so it runs alone. Office and text source rooms and notes
//! do not take it.
//!
//! A [Permit] is taken right before the work and held until the work ends, a
//! panic included: moved into the blocking closure that does it, held across
//! a trial's or a join's `block_in_place`, or, at a fold, until its new base
//! is stored. It is never kept on
//! a room between commands; its holder never waits for another permit, never
//! sends to a socket or its room's channel, and takes it before any material
//! lock it waits for, never after. Each call site frees what its work built
//! before the permit drops, and the drop asks for a trim
//! (`trim::give_back`'s): on glibc a whole-board operation's peak (25 to
//! 90 MiB on the prototype's Linux run) stays resident until
//! `malloc_trim(0)` runs.

use std::sync::Arc;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::time::Duration;

use serde_json::json;
use tokio::sync::{OwnedSemaphorePermit, Semaphore};
use tokio::time::Instant;

use crate::observe::{Level, log};

const MIB: u64 = 1024 * 1024;

/// The bytes whole-board work may be charged at once in this process (Epo
/// 2026-12-11: a 500 MiB pool, decision 3 B; it was one operation at a
/// time).
pub const BOARD_WORK: u64 = 500 * MIB;

/// Rebuilding boards is CPU intensive. Two concurrent trials kept live
/// drawing responsive and cleared reconnects faster than one on two vCPUs.
/// See bench/collaboration/reports/2026-12-12-trial-scheduling.md.
const TRIALS: usize = 2;

/// The pool's unit: charges are rounded up to whole KiB, so the pool's
/// permits fit a semaphore's `u32` acquire.
const UNIT: u64 = 1024;

/// A wait this long logs a Warn while it lasts, and another once it ends;
/// there is no timeout.
const SLOW_WAIT: Duration = Duration::from_secs(5);

/// The work a permit is for, in logs.
#[derive(Clone, Copy, Debug)]
pub enum WorkKind {
    /// A board room's load: its rows merged beside its base, which it never
    /// decodes (`board::Board::load`).
    Load,
    /// A loaded board's fold of its log.
    Fold,
    /// The fold when a board room unloads.
    UnloadFold,
    /// A board's projection from its durable rows (the cadence, an asset
    /// named, the pending scan).
    Projection,
    /// A loaded board's trial of a writer's update past a small edit, or
    /// near its cap, on a replica of the whole board (`board::Check`).
    Trial,
    /// The answer to a joiner holding part of a board's base: a diff of
    /// the whole base (`board::Board::join`).
    Rejoin,
    /// An agent's read or edit of a board, on a copy of the whole board
    /// (`board_agent.rs`).
    Agent,
}

impl WorkKind {
    fn as_str(self) -> &'static str {
        match self {
            WorkKind::Load => "load",
            WorkKind::Fold => "fold",
            WorkKind::UnloadFold => "unload_fold",
            WorkKind::Projection => "projection",
            WorkKind::Trial => "trial",
            WorkKind::Rejoin => "rejoin",
            WorkKind::Agent => "agent",
        }
    }

    /// What this work on a board of `bytes` stored bytes is charged (Epo
    /// 2026-12-11): a load twice its bytes (it never decodes the base);
    /// anything that builds the whole board 25 times (a typed set's 10 and a
    /// fold's measured worst, 92 MiB on a 4 MB board, with room).
    pub fn charge(self, bytes: u64) -> u64 {
        match self {
            WorkKind::Load => 2 * bytes,
            _ => 25 * bytes,
        }
    }
}

/// A pool of bytes for whole-board work, with its waits and runs.
#[derive(Clone)]
pub struct WorkLimit {
    permits: Arc<Semaphore>,
    trials: Arc<Semaphore>,
    /// The pool in units.
    units: u32,
    stats: Arc<Stats>,
}

struct Stats {
    /// Run as each permit drops, once its work is done.
    released: fn(),
    held: AtomicUsize,
    /// The units the permits held now were charged.
    held_units: AtomicU64,
    queue: AtomicUsize,
    /// Since the last `collab_health` line: permits given, and the longest
    /// wait and run (`office`'s names).
    calls: AtomicU64,
    wait_max_ms: AtomicU64,
    run_max_ms: AtomicU64,
}

/// A work's charge on the pool, given back when dropped.
pub struct Permit {
    _permit: OwnedSemaphorePermit,
    _trial: Option<OwnedSemaphorePermit>,
    units: u32,
    stats: Arc<Stats>,
    since: Instant,
}

impl Drop for Permit {
    fn drop(&mut self) {
        let ran = self.since.elapsed().as_millis() as u64;
        self.stats.run_max_ms.fetch_max(ran, Ordering::Relaxed);
        self.stats.held.fetch_sub(1, Ordering::Relaxed);
        self.stats
            .held_units
            .fetch_sub(u64::from(self.units), Ordering::Relaxed);
        (self.stats.released)();
    }
}

/// Counts a waiter until its acquire ends, cancelled included.
struct Queued<'a>(&'a Stats);

impl Drop for Queued<'_> {
    fn drop(&mut self) {
        self.0.queue.fetch_sub(1, Ordering::Relaxed);
    }
}

impl WorkLimit {
    /// A pool of `bytes` (the server's: [BOARD_WORK]); `released` runs as
    /// each permit drops (the server's: `trim::give_back`).
    pub fn new(bytes: u64, released: fn()) -> Self {
        let units = u32::try_from(bytes.div_ceil(UNIT)).unwrap_or(u32::MAX);
        WorkLimit {
            permits: Arc::new(Semaphore::new(units as usize)),
            trials: Arc::new(Semaphore::new(TRIALS)),
            units,
            stats: Arc::new(Stats {
                released,
                held: AtomicUsize::new(0),
                held_units: AtomicU64::new(0),
                queue: AtomicUsize::new(0),
                calls: AtomicU64::new(0),
                wait_max_ms: AtomicU64::new(0),
                run_max_ms: AtomicU64::new(0),
            }),
        }
    }

    /// A permit for `kind` of work on `room` (a room or material, for the
    /// logs) charged `bytes`. Trial waiters enter the FIFO memory queue
    /// only when they can run. A charge past the pool takes the whole pool.
    pub async fn acquire(&self, kind: WorkKind, room: &str, bytes: u64) -> Permit {
        let units = u32::try_from(bytes.div_ceil(UNIT))
            .unwrap_or(u32::MAX)
            .clamp(1, self.units);
        let started = Instant::now();
        self.stats.queue.fetch_add(1, Ordering::Relaxed);
        let queued = Queued(&self.stats);
        // Kept across the warning, so the waiter keeps its place.
        let acquire = async {
            let trial = match kind {
                WorkKind::Trial => Some(self.trials.clone().acquire_owned().await?),
                _ => None,
            };
            let permit = self.permits.clone().acquire_many_owned(units).await?;
            Ok::<_, tokio::sync::AcquireError>((permit, trial))
        };
        tokio::pin!(acquire);
        let acquired = match tokio::time::timeout(SLOW_WAIT, &mut acquire).await {
            Ok(acquired) => acquired,
            Err(_) => {
                let fields = |waited: Duration| json!({ "bytes": bytes, "kind": kind.as_str(), "room": room, "waited_ms": waited.as_millis() as u64 });
                log(
                    Level::Warn,
                    "board work still waiting",
                    fields(started.elapsed()),
                );
                let acquired = acquire.await;
                log(Level::Warn, "board work waited", fields(started.elapsed()));
                acquired
            }
        };
        // Never closed, so the acquire only ends with a permit.
        #[allow(clippy::expect_used)]
        let (permit, trial) = acquired.expect("the work limit is never closed");
        drop(queued);
        let stats = &self.stats;
        stats.held.fetch_add(1, Ordering::Relaxed);
        stats
            .held_units
            .fetch_add(u64::from(units), Ordering::Relaxed);
        stats.calls.fetch_add(1, Ordering::Relaxed);
        let waited = started.elapsed().as_millis() as u64;
        stats.wait_max_ms.fetch_max(waited, Ordering::Relaxed);
        Permit {
            _permit: permit,
            _trial: trial,
            units,
            stats: self.stats.clone(),
            since: Instant::now(),
        }
    }

    /// Permits held now.
    pub fn held(&self) -> usize {
        self.stats.held.load(Ordering::Relaxed)
    }

    /// The bytes the permits held now were charged (rounded up to KiB).
    pub fn held_bytes(&self) -> u64 {
        self.stats.held_units.load(Ordering::Relaxed) * UNIT
    }

    /// Acquires waiting now.
    pub fn queue(&self) -> usize {
        self.stats.queue.load(Ordering::Relaxed)
    }

    /// For `collab_health`: what is held and queued now, and the permits
    /// given and the longest wait and run since the last call.
    pub fn take_stats(&self) -> serde_json::Value {
        let stats = &self.stats;
        json!({
            "calls": stats.calls.swap(0, Ordering::Relaxed),
            "held": self.held(),
            "held_kib": self.held_bytes() / 1024,
            "queue": self.queue(),
            "run_max_ms": stats.run_max_ms.swap(0, Ordering::Relaxed),
            "wait_max_ms": stats.wait_max_ms.swap(0, Ordering::Relaxed),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Permits released in this module's first test (its trim requests).
    static RELEASED: AtomicUsize = AtomicUsize::new(0);

    /// Waiters on a full pool take their charges in the order they asked,
    /// however long they wait (no timeout: past the 5 s warning too), and a
    /// waiter whose charge does not fit holds back a smaller one behind it
    /// that would; each permit's drop asks for a trim once. Fails if a
    /// waiter jumps the queue or loses its place at the warning, a charge
    /// is taken while it does not fit, or a dropped permit asks for no trim.
    #[tokio::test(start_paused = true)]
    async fn waiters_take_their_charges_in_arrival_order() {
        let limit = WorkLimit::new(10 * MIB, || {
            RELEASED.fetch_add(1, Ordering::Relaxed);
        });
        let first = limit.acquire(WorkKind::Load, "r1", 6 * MIB).await;
        let order = Arc::new(std::sync::Mutex::new(Vec::new()));
        let mut waiters = Vec::new();
        for (n, kind, bytes) in [(2, WorkKind::Fold, 8 * MIB), (3, WorkKind::Projection, MIB)] {
            let (limit, order) = (limit.clone(), order.clone());
            waiters.push(tokio::spawn(async move {
                let permit = limit.acquire(kind, &format!("r{n}"), bytes).await;
                order.lock().unwrap().push(n);
                permit
            }));
            // Each waiter asks before the next is spawned.
            tokio::task::yield_now().await;
        }
        tokio::time::sleep(Duration::from_secs(60)).await;
        assert!(
            order.lock().unwrap().is_empty(),
            "the 1 MiB jumped the queue"
        );
        assert_eq!((limit.held(), limit.queue()), (1, 2));
        assert_eq!(limit.held_bytes(), 6 * MIB);
        assert_eq!(RELEASED.load(Ordering::Relaxed), 0);
        drop(first);
        let second = waiters.remove(0).await.unwrap();
        let third = waiters.remove(0).await.unwrap();
        assert_eq!(*order.lock().unwrap(), [2, 3]);
        assert_eq!(RELEASED.load(Ordering::Relaxed), 1);
        assert_eq!((limit.held(), limit.held_bytes()), (2, 9 * MIB));
        let stats = limit.take_stats();
        assert_eq!(stats["calls"], 3);
        assert_eq!(stats["held_kib"], 9 * 1024);
        assert!(stats["wait_max_ms"].as_u64().unwrap() >= 60_000);
        drop((second, third));
        assert_eq!((limit.held(), limit.queue(), limit.held_bytes()), (0, 0, 0));
        assert_eq!(RELEASED.load(Ordering::Relaxed), 3);
    }

    /// Small works run beside each other while their charges fit, and one
    /// charged past the pool takes all of it once the pool is free, running
    /// alone instead of waiting for good. Fails if fitting works wait for
    /// each other, or the oversized one never runs or runs beside another.
    #[tokio::test(start_paused = true)]
    async fn small_works_share_the_pool_and_an_oversized_one_runs_alone() {
        let limit = WorkLimit::new(10 * MIB, || {});
        let a = limit.acquire(WorkKind::Trial, "a", 3 * MIB).await;
        let b = limit.acquire(WorkKind::Rejoin, "b", 3 * MIB).await;
        assert_eq!(limit.held(), 2);
        let big = {
            let limit = limit.clone();
            tokio::spawn(async move { limit.acquire(WorkKind::Agent, "c", 40 * MIB).await })
        };
        tokio::time::sleep(Duration::from_secs(1)).await;
        assert_eq!(limit.queue(), 1);
        drop((a, b));
        let big = big.await.unwrap();
        assert_eq!((limit.held(), limit.held_bytes()), (1, 10 * MIB));
        drop(big);
        assert_eq!(limit.held_bytes(), 0);
    }

    #[tokio::test(start_paused = true)]
    async fn waiting_trials_leave_memory_for_other_work() {
        use futures::FutureExt;

        let limit = WorkLimit::new(10 * MIB, || {});
        let mut running = Vec::new();
        for _ in 0..TRIALS {
            running.push(limit.acquire(WorkKind::Trial, "running", MIB).await);
        }
        let waiting = limit.acquire(WorkKind::Trial, "waiting", 10 * MIB);
        tokio::pin!(waiting);
        assert!(futures::poll!(&mut waiting).is_pending());
        let fold = limit
            .acquire(WorkKind::Fold, "fold", MIB)
            .now_or_never()
            .expect("a trial waiting for CPU must leave memory available");
        assert_eq!(limit.queue(), 1);
        assert_eq!(limit.held_bytes(), (TRIALS as u64 + 1) * MIB);
        drop(running);
        assert!(futures::poll!(&mut waiting).is_pending());
        drop(fold);
        let trial = waiting.now_or_never().expect("the trial can now run");
        assert_eq!(limit.queue(), 0);
        assert_eq!(limit.held_bytes(), 10 * MIB);
        drop(trial);
        assert_eq!(limit.held(), 0);
    }

    /// The decided charges (Epo 2026-12-11): a load twice its board's bytes,
    /// other board work 25 times.
    #[test]
    fn charges_as_decided() {
        assert_eq!(WorkKind::Load.charge(4 * MIB), 8 * MIB);
        for kind in [
            WorkKind::Fold,
            WorkKind::UnloadFold,
            WorkKind::Projection,
            WorkKind::Trial,
            WorkKind::Rejoin,
            WorkKind::Agent,
        ] {
            assert_eq!(kind.charge(4 * MIB), 100 * MIB, "{kind:?}");
        }
    }
}
