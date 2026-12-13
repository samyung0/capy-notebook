//! Admission by memory (todo-collab-memory.md, Admission; Epo 2026-12-11).
//! Collab may hold its share of the host's memory, RAM and swap
//! (`COLLABORATION_MEMORY_SHARE_BYTES`). Loaded rooms may fill it up to a
//! reserve (`COLLABORATION_MEMORY_RESERVE_BYTES`) that transients use: a
//! picture draw, an agent's work on a board, a markdown conversion's child,
//! and the document built for an agent's read, a replace-block command or an
//! Undo or Redo's replay (Epo 2026-12-11).
//!
//! "Used" is the process's resident and swapped bytes ([Reading]), read at
//! most every [READING_FOR], and again after any charge ends. A room load in
//! flight adds its estimate until it ends, since its memory is not resident
//! yet ([load_estimate], rule 1), and a transient its charge while it runs
//! (rule 3). A load or transient that does not fit trims first, when the
//! last trim is over a second old, and reads again (rule 5); still past, it
//! is refused [Busy]: a joining editor
//! keeps its edits on the device and joins again, a draft send is retried,
//! an agent's edit is not applied. A room already loaded is always joined
//! (rule 2), and nothing loaded is unloaded or blocked for memory (rule 4).

use std::collections::VecDeque;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};

use serde_json::{Map, Value, json};

use crate::observe::{Level, log};

pub const MIB: u64 = 1024 * 1024;

/// How long a reading stands: `/proc/self/status` is read at most this
/// often.
const READING_FOR: Duration = Duration::from_millis(100);
/// A refusal is logged at most this often per path.
const LOG_EVERY: Duration = Duration::from_secs(1);
/// Sentry hears of refusals, of used past the share and of a failed
/// reading at most this often each.
const REPORT_EVERY: Duration = Duration::from_secs(600);
/// The hours the refusals of the ops card's window cover.
const WINDOW_HOURS: u64 = 24;

/// A room load's estimate before its memory is resident (rule 1): 0.5 MiB
/// plus 26 times its stored bytes for a note, set, quiz or keys room (a typed
/// set's loaded multiple, the highest measured), twice them for a canvas,
/// which never decodes its base.
pub fn load_estimate(board: bool, stored: u64) -> u64 {
    MIB / 2 + stored * if board { 2 } else { 26 }
}

/// Where a refusal came from, as `collab_health` and `/metrics` count them.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Path {
    /// A JOIN whose room would load.
    Join,
    /// A draft send whose room would load (`POST /drafts`).
    Drafts,
    /// An agent's edit or read: a room loaded for it, its no-room write or
    /// read, a replace-block command, an Undo or Redo's replay, its work on a
    /// board.
    Edit,
    /// A question board's picture.
    Picture,
    /// A markdown conversion's child.
    Markdown,
}

impl Path {
    pub const ALL: [Path; 5] = [
        Path::Join,
        Path::Drafts,
        Path::Edit,
        Path::Picture,
        Path::Markdown,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            Path::Join => "join",
            Path::Drafts => "drafts",
            Path::Edit => "edit",
            Path::Picture => "picture",
            Path::Markdown => "markdown",
        }
    }
}

/// The process's resident and swapped bytes.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Reading {
    pub rss: u64,
    pub swap: u64,
}

impl Reading {
    pub fn used(self) -> u64 {
        self.rss + self.swap
    }
}

/// A load or transient refused for memory.
#[derive(Debug, PartialEq, Eq)]
pub struct Busy;

/// Keep the reading and the estimates it needs behind one lock. A load
/// ending during a check is either counted here or in a new reading.
#[derive(Default)]
struct Flight {
    last: Option<(Instant, Reading)>,
    loads: u64,
    transients: u64,
}

#[derive(Clone, Copy)]
enum Kind {
    Load,
    Transient,
}

/// What a load in flight or a running transient adds to used, until dropped.
#[must_use]
pub struct Charge {
    flight: Arc<Mutex<Flight>>,
    kind: Kind,
    bytes: u64,
}

impl Charge {
    /// Runs `work` on a blocking thread holding this charge until the work
    /// ends: a caller that stops waiting (a cancelled request) leaves the
    /// work running, and its memory counted (review N3).
    pub async fn blocking<T: Send + 'static>(
        self,
        work: impl FnOnce() -> T + Send + 'static,
    ) -> Result<T, tokio::task::JoinError> {
        tokio::task::spawn_blocking(move || {
            let _charge = self;
            work()
        })
        .await
    }
}

impl Drop for Charge {
    /// The next check reads used again: an ended load's memory is resident
    /// now, and a reading taken before it ended lacks it (review N1).
    fn drop(&mut self) {
        let mut flight = lock(&self.flight);
        match self.kind {
            Kind::Load => flight.loads -= self.bytes,
            Kind::Transient => flight.transients -= self.bytes,
        }
        flight.last = None;
    }
}

type Read = Box<dyn Fn() -> Result<Reading, String> + Send + Sync>;
type Trim = Arc<dyn Fn() + Send + Sync>;

pub struct Memory {
    share: u64,
    reserve: u64,
    read: Read,
    /// Trims unless a trim ended under a second ago.
    trim: Trim,
    flight: Arc<Mutex<Flight>>,
    /// Refusals by path since the start, and since the last health line.
    refusals: [AtomicU64; 5],
    recent: [AtomicU64; 5],
    /// Refusals per hour since the start, the last [WINDOW_HOURS] kept.
    hours: Mutex<VecDeque<(u64, u64)>>,
    started: Instant,
    /// When each path's refusal was last logged (loads last).
    logged: Mutex<[Option<Instant>; 6]>,
    /// When Sentry last heard of refusals, used past the share and a failed
    /// reading.
    reported: Mutex<[Option<Instant>; 3]>,
}

/// What [Memory::reported] holds, by index.
const REFUSALS: usize = 0;
const PAST_SHARE: usize = 1;
const UNREAD: usize = 2;

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Whether `last` is unset or `every` ago, setting it to now when it is.
fn due(last: &mut Option<Instant>, every: Duration) -> bool {
    let now = Instant::now();
    if last.is_some_and(|last| now.duration_since(last) < every) {
        return false;
    }
    *last = Some(now);
    true
}

impl Memory {
    /// The process's admission: its own reading ([process_reading]) and
    /// trim (`trim::before_refusal`).
    pub fn of_process(share: u64, reserve: u64) -> Self {
        Memory::new(
            share,
            reserve,
            Box::new(process_reading),
            Arc::new(crate::trim::before_refusal),
        )
    }

    /// `share` and `reserve` in bytes; `read` reads used, `trim` gives freed
    /// memory back before a refusal.
    pub fn new(share: u64, reserve: u64, read: Read, trim: Trim) -> Self {
        Memory {
            share,
            reserve,
            read,
            trim,
            flight: Arc::default(),
            refusals: Default::default(),
            recent: Default::default(),
            hours: Mutex::default(),
            started: Instant::now(),
            logged: Mutex::default(),
            reported: Mutex::default(),
        }
    }

    /// Admits a room load estimated at `estimate` bytes ([load_estimate])
    /// while used, the loads in flight and it fit the share less the reserve
    /// (rule 1). The charge stands until the load ends. A refusal is counted
    /// by the caller that hears it ([Memory::refused]): a load serves joins,
    /// drafts and edits alike.
    pub async fn load(&self, room: &str, estimate: u64) -> Result<Charge, Busy> {
        let admitted = self.admit(Kind::Load, estimate).await;
        if admitted.is_err() {
            self.log_refusal(5, "load", room, estimate);
        }
        admitted
    }

    /// Admits a transient charged `charge` bytes on `path` while used, the
    /// loads in flight, the transients running and it fit the share (rule 3:
    /// transients may use the reserve). Refused, it is counted.
    pub async fn transient(&self, path: Path, room: &str, charge: u64) -> Result<Charge, Busy> {
        let admitted = self.admit(Kind::Transient, charge).await;
        if admitted.is_err() {
            self.log_refusal(path as usize, path.as_str(), room, charge);
            self.refused(path);
        }
        admitted
    }

    /// Every charge must fit beside all current work. Loads additionally
    /// leave the reserve free for transients. Check and reserve together,
    /// releasing the lock before trimming or running the admitted work.
    async fn admit(&self, kind: Kind, bytes: u64) -> Result<Charge, Busy> {
        let reserve = |fresh| {
            self.with_reading(fresh, |flight, reading| {
                let used = reading.used() + flight.loads;
                if used + flight.transients + bytes > self.share {
                    return None;
                }
                match kind {
                    Kind::Load => {
                        if used + bytes > self.share.saturating_sub(self.reserve) {
                            return None;
                        }
                        flight.loads += bytes;
                    }
                    Kind::Transient => flight.transients += bytes,
                }
                Some(Charge {
                    flight: self.flight.clone(),
                    kind,
                    bytes,
                })
            })
            .flatten()
        };
        if let Some(charge) = reserve(false) {
            return Ok(charge);
        }
        let trim = self.trim.clone();
        let _ = tokio::task::spawn_blocking(move || trim()).await;
        // Always read again, even if a recent trim made us skip this one.
        reserve(true).ok_or(Busy)
    }

    /// Counts a refusal on `path`, and tells Sentry refusals happen, at most
    /// every ten minutes.
    pub fn refused(&self, path: Path) {
        self.refusals[path as usize].fetch_add(1, Ordering::Relaxed);
        self.recent[path as usize].fetch_add(1, Ordering::Relaxed);
        let hour = self.started.elapsed().as_secs() / 3600;
        {
            let mut hours = lock(&self.hours);
            match hours.back_mut() {
                Some((last, count)) if *last == hour => *count += 1,
                _ => hours.push_back((hour, 1)),
            }
            while hours
                .front()
                .is_some_and(|(first, _)| first + WINDOW_HOURS <= hour)
            {
                hours.pop_front();
            }
        }
        if due(&mut lock(&self.reported)[REFUSALS], REPORT_EVERY) {
            sentry_warning(path, self.share);
        }
    }

    /// One `info` line per refusal, at most one a second per path.
    fn log_refusal(&self, index: usize, path: &str, room: &str, bytes: u64) {
        if !due(&mut lock(&self.logged)[index], LOG_EVERY) {
            return;
        }
        let used = lock(&self.flight).last.map(|(_, reading)| reading.used());
        log(
            Level::Info,
            "memory admission refused",
            json!({
                "bytes": bytes,
                "in_flight": self.in_flight(),
                "path": path,
                "reserve": self.reserve,
                "room": room,
                "share": self.share,
                "used": used,
            }),
        );
    }

    /// The loads in flight and transients running, in bytes.
    pub fn in_flight(&self) -> u64 {
        let flight = lock(&self.flight);
        flight.loads + flight.transients
    }

    /// Used now: the last reading while it stands (under [READING_FOR], no
    /// charge ended since), unless `fresh`. None when it could not be read
    /// (reported, at most every ten minutes), which admits nothing. A
    /// reading past the share is reported as an error, at most every ten
    /// minutes: growth outran the reserve.
    fn reading(&self, fresh: bool) -> Option<Reading> {
        self.with_reading(fresh, |_, reading| reading)
    }

    fn with_reading<T>(
        &self,
        fresh: bool,
        check: impl FnOnce(&mut Flight, Reading) -> T,
    ) -> Option<T> {
        let mut flight = lock(&self.flight);
        if let Some((at, reading)) = flight.last
            && !fresh
            && at.elapsed() < READING_FOR
        {
            return Some(check(&mut flight, reading));
        }
        let reading = match (self.read)() {
            Ok(reading) => reading,
            Err(error) => {
                drop(flight);
                if due(&mut lock(&self.reported)[UNREAD], REPORT_EVERY) {
                    crate::observe::capture(
                        &format!("collaboration memory unread: {error}"),
                        None,
                        &[("stage", "memory")],
                    );
                }
                return None;
            }
        };
        flight.last = Some((Instant::now(), reading));
        let result = check(&mut flight, reading);
        drop(flight);
        if reading.used() > self.share && due(&mut lock(&self.reported)[PAST_SHARE], REPORT_EVERY) {
            crate::observe::capture(
                &format!(
                    "collaboration memory past its share: {} MiB used of {} MiB",
                    reading.used() / MIB,
                    self.share / MIB
                ),
                None,
                &[("stage", "memory")],
            );
        }
        Some(result)
    }

    /// For `collab_health`: used against the share and reserve, what is in
    /// flight, and the refusals by path since the last call.
    pub fn take_stats(&self) -> Value {
        let reading = self.reading(false);
        let refusals: Map<String, Value> = Path::ALL
            .iter()
            .map(|path| {
                let count = self.recent[*path as usize].swap(0, Ordering::Relaxed);
                (path.as_str().to_owned(), json!(count))
            })
            .collect();
        json!({
            "in_flight_kib": self.in_flight() / 1024,
            "refusals": refusals,
            "reserve_kib": self.reserve / 1024,
            "rss_kib": reading.map(|reading| reading.rss / 1024),
            "share_kib": self.share / 1024,
            "swap_kib": reading.map(|reading| reading.swap / 1024),
            "used_kib": reading.map(|reading| reading.used() / 1024),
        })
    }

    /// The `/metrics` lines; used and swap only when they could be read.
    pub fn metrics(&self) -> String {
        let mut text = String::new();
        if let Some(reading) = self.reading(false) {
            text += &format!(
                "capy_collaboration_memory_used_bytes {}\ncapy_collaboration_swap_bytes {}\n",
                reading.used(),
                reading.swap
            );
        }
        text += &format!(
            "capy_collaboration_memory_share_bytes {}\ncapy_collaboration_memory_reserve_bytes {}\ncapy_collaboration_memory_in_flight_bytes {}\n",
            self.share,
            self.reserve,
            self.in_flight()
        );
        for path in Path::ALL {
            text += &format!(
                "capy_collaboration_memory_refusals_total{{path=\"{}\"}} {}\n",
                path.as_str(),
                self.refusals[path as usize].load(Ordering::Relaxed)
            );
        }
        let hour = self.started.elapsed().as_secs() / 3600;
        let window: u64 = lock(&self.hours)
            .iter()
            .filter(|(at, _)| at + WINDOW_HOURS > hour)
            .map(|(_, count)| count)
            .sum();
        text + &format!("capy_collaboration_memory_refusals_24h {window}\n")
    }
}

/// Sentry's warning that the share is full: refusals are happening.
fn sentry_warning(path: Path, share: u64) {
    log(
        Level::Warn,
        "collaboration memory share full",
        json!({ "path": path.as_str(), "share": share }),
    );
    sentry::with_scope(
        |scope| {
            scope.set_tag("stage", "memory");
            scope.set_tag("path", path.as_str());
        },
        || sentry::capture_message("collaboration memory share full", sentry::Level::Warning),
    );
}

/// The process's reading: `VmRSS` and `VmSwap` of `/proc/self/status`, the
/// kernel's counters (Linux, the production image's). Elsewhere, macOS
/// development included, there is no `/proc` and used reads 0, so only the
/// loads in flight and transients count: a platform cfg, as `trim.rs`'s, not
/// a fallback. Debug builds only: `COLLABORATION_IT_MEMORY_USED_FILE` names
/// a file whose number is used instead (the integration tests').
pub fn process_reading() -> Result<Reading, String> {
    #[cfg(debug_assertions)]
    if let Some(path) = std::env::var_os("COLLABORATION_IT_MEMORY_USED_FILE") {
        let text = std::fs::read_to_string(&path).map_err(|error| error.to_string())?;
        let used = text
            .trim()
            .parse()
            .map_err(|_| format!("not a number: {text}"))?;
        return Ok(Reading { rss: used, swap: 0 });
    }
    os_reading()
}

#[cfg(target_os = "linux")]
fn os_reading() -> Result<Reading, String> {
    let status = std::fs::read_to_string("/proc/self/status")
        .map_err(|error| format!("/proc/self/status: {error}"))?;
    status_reading(&status)
}

#[cfg(not(target_os = "linux"))]
fn os_reading() -> Result<Reading, String> {
    Ok(Reading::default())
}

/// `VmRSS` and `VmSwap` of a `/proc/<pid>/status`, in bytes.
#[cfg(any(test, target_os = "linux"))]
fn status_reading(status: &str) -> Result<Reading, String> {
    let field = |name: &str| -> Result<u64, String> {
        let kib: u64 = status
            .lines()
            .find_map(|line| line.strip_prefix(name))
            .ok_or_else(|| format!("no {name} in /proc/self/status"))?
            .trim()
            .trim_end_matches("kB")
            .trim()
            .parse()
            .map_err(|_| format!("{name} is not a number"))?;
        Ok(kib * 1024)
    };
    Ok(Reading {
        rss: field("VmRSS:")?,
        swap: field("VmSwap:")?,
    })
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::AtomicBool;

    use super::*;

    /// A memory of `share` and `reserve` whose used is `used` and whose trim
    /// sets used to `after_trim` when it holds a value.
    fn fake(
        share: u64,
        reserve: u64,
        used: &Arc<AtomicU64>,
        after_trim: Option<u64>,
    ) -> (Memory, Arc<AtomicBool>) {
        let read = used.clone();
        let (trimmed, set) = (Arc::new(AtomicBool::new(false)), used.clone());
        let flag = trimmed.clone();
        let memory = Memory::new(
            share,
            reserve,
            Box::new(move || {
                Ok(Reading {
                    rss: read.load(Ordering::Relaxed),
                    swap: 0,
                })
            }),
            Arc::new(move || {
                flag.store(true, Ordering::Relaxed);
                if let Some(after) = after_trim {
                    set.store(after, Ordering::Relaxed);
                }
            }),
        );
        (memory, trimmed)
    }

    /// A load fits while used, the loads in flight and its estimate stay
    /// within the share less the reserve; its charge counts until dropped;
    /// a transient may use the reserve but not pass the share. Fails if a
    /// load takes the reserve, an ended load still counts, or a transient
    /// is refused inside the share or admitted past it.
    #[tokio::test]
    async fn loads_fill_the_share_less_the_reserve_and_transients_the_rest() {
        let used = Arc::new(AtomicU64::new(50 * MIB));
        let (memory, _) = fake(100 * MIB, 20 * MIB, &used, None);
        let first = memory.load("a", 20 * MIB).await.expect("50 + 20 fit 80");
        assert_eq!(memory.load("b", 20 * MIB).await.err(), Some(Busy));
        let small = memory
            .load("b", 10 * MIB)
            .await
            .expect("50 + 20 + 10 fit 80");
        drop(first);
        drop(small);
        let picture = memory
            .transient(Path::Picture, "q", 45 * MIB)
            .await
            .expect("50 + 45 fit the share");
        assert_eq!(
            memory.transient(Path::Edit, "c", 10 * MIB).await.err(),
            Some(Busy)
        );
        // Loads must also fit the whole share if a transient went first.
        assert_eq!(memory.load("b", 20 * MIB).await.err(), Some(Busy));
        let last = memory.load("b", 5 * MIB).await.expect("50 + 45 + 5 fit");
        drop(picture);
        assert_eq!(
            memory.transient(Path::Edit, "c", 46 * MIB).await.err(),
            Some(Busy)
        );
        drop(last);
        assert_eq!(memory.in_flight(), 0);
        let stats = memory.take_stats();
        assert_eq!(stats["refusals"]["edit"], 2);
        assert_eq!(stats["used_kib"], 50 * 1024);
        assert_eq!(stats["share_kib"], 100 * 1024);
        assert_eq!(memory.take_stats()["refusals"]["edit"], 0);
    }

    /// A load past the share less the reserve trims and reads used again,
    /// admitted when the trim gave enough back. Fails if it is refused
    /// without trying, or reads the stale value after the trim.
    #[tokio::test]
    async fn a_refusal_trims_and_reads_again() {
        let used = Arc::new(AtomicU64::new(90 * MIB));
        let (memory, trimmed) = fake(100 * MIB, 20 * MIB, &used, Some(40 * MIB));
        let load = memory.load("a", 10 * MIB).await.expect("trimmed to 40");
        assert!(trimmed.load(Ordering::Relaxed));
        drop(load);
        // A trim that gives nothing back (or is spaced out) leaves it refused.
        used.store(90 * MIB, Ordering::Relaxed);
        let (memory, _) = fake(100 * MIB, 20 * MIB, &used, None);
        assert_eq!(memory.load("a", 10 * MIB).await.err(), Some(Busy));
    }

    /// A load that ended leaves its rooms resident: the next load reads used
    /// again rather than the reading taken before (review N1). Fails if the
    /// second load is admitted on the 100 ms reading that lacks the first.
    #[tokio::test]
    async fn an_ended_load_makes_the_next_one_read_used_again() {
        let used = Arc::new(AtomicU64::new(50 * MIB));
        let (memory, _) = fake(100 * MIB, 20 * MIB, &used, None);
        let first = memory.load("a", 20 * MIB).await.expect("50 + 20 fit 80");
        // Its rooms are resident as its estimate ends.
        used.store(70 * MIB, Ordering::Relaxed);
        drop(first);
        assert_eq!(memory.load("b", 20 * MIB).await.err(), Some(Busy));
    }

    /// A refusal reads used again after its trim even when the trim was
    /// skipped (another trim ended under a second ago and gave memory back,
    /// review N2). Fails if it refuses on the reading taken before that trim.
    #[tokio::test]
    async fn a_refusal_reads_used_again_when_its_trim_is_skipped() {
        let used = Arc::new(AtomicU64::new(90 * MIB));
        let (memory, trimmed) = fake(100 * MIB, 20 * MIB, &used, None);
        // A reading of 90 stands (the ops card's), then a spaced trim frees 50.
        memory.take_stats();
        used.store(40 * MIB, Ordering::Relaxed);
        let load = memory.load("a", 10 * MIB).await.expect("40 + 10 fit 80");
        assert!(trimmed.load(Ordering::Relaxed), "it tried to trim first");
        drop(load);
    }

    /// Blocking work holds its charge until it ends, also when its caller
    /// stops waiting (a cancelled request, review N3). Fails if the charge
    /// goes with the caller while the work still runs.
    #[tokio::test]
    async fn blocking_work_keeps_its_charge_when_its_caller_stops_waiting() {
        let used = Arc::new(AtomicU64::new(0));
        let (memory, _) = fake(100 * MIB, 20 * MIB, &used, None);
        let charge = memory.load("a", 10 * MIB).await.expect("fits");
        let (go, wait) = std::sync::mpsc::channel::<()>();
        let work = charge.blocking(move || wait.recv());
        assert!(
            tokio::time::timeout(Duration::from_millis(20), work)
                .await
                .is_err()
        );
        assert_eq!(memory.in_flight(), 10 * MIB, "the work still runs");
        go.send(()).expect("the work waits");
        for _ in 0..200 {
            if memory.in_flight() == 0 {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("the charge outlived its work");
    }

    /// The metrics carry used, swap, the share and the refusals by path and
    /// in the window. Fails if a name the ops card reads is missing.
    #[tokio::test]
    async fn the_metrics_carry_used_the_share_and_the_refusals() {
        let used = Arc::new(AtomicU64::new(10 * MIB));
        let (memory, _) = fake(100 * MIB, 20 * MIB, &used, None);
        memory.refused(Path::Join);
        memory.refused(Path::Join);
        memory.refused(Path::Drafts);
        let text = memory.metrics();
        for line in [
            format!("capy_collaboration_memory_used_bytes {}", 10 * MIB),
            "capy_collaboration_swap_bytes 0".to_owned(),
            format!("capy_collaboration_memory_share_bytes {}", 100 * MIB),
            format!("capy_collaboration_memory_reserve_bytes {}", 20 * MIB),
            "capy_collaboration_memory_refusals_total{path=\"join\"} 2".to_owned(),
            "capy_collaboration_memory_refusals_total{path=\"drafts\"} 1".to_owned(),
            "capy_collaboration_memory_refusals_total{path=\"markdown\"} 0".to_owned(),
            "capy_collaboration_memory_refusals_24h 3".to_owned(),
        ] {
            assert!(text.lines().any(|got| got == line), "{line} in\n{text}");
        }
    }

    /// `VmRSS` and `VmSwap` read in bytes.
    #[test]
    fn a_status_reads_rss_and_swap() {
        let status = "Name:\tcapy\nVmRSS:\t  204800 kB\nVmSwap:\t    1024 kB\n";
        assert_eq!(
            status_reading(status),
            Ok(Reading {
                rss: 200 * MIB,
                swap: MIB
            })
        );
    }

    /// The decided estimates: a note or item room 0.5 MiB plus 26 times its
    /// stored bytes, a canvas twice them.
    #[test]
    fn estimates_as_decided() {
        assert_eq!(load_estimate(false, MIB), MIB / 2 + 26 * MIB);
        assert_eq!(load_estimate(true, 4 * MIB), MIB / 2 + 8 * MIB);
    }
}
