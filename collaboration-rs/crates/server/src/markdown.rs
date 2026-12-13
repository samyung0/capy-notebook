//! Agent markdown conversions (`/internal/markdown/convert`), each in a child
//! process of this binary, `capy-collaboration markdown` (Epo 2026-12-11), so
//! a parse that crashes, stalls or outgrows its memory fails only its own
//! edit and hands its memory back when it exits. One child converts all of
//! an edit's markdown (Epo 2026-12-11: one wait, one deadline and one cap an
//! edit): it reads the sources as a JSON array on stdin and writes their
//! answers in order as a JSON array on stdout, each the converted
//! document's JSON or `{"refused": message}`; [serve] is the child.
//!
//! The server runs at most `processes` at once ([Converter]); a conversion
//! waits up to its wait for a slot, then is [Outcome::Busy], answered as
//! memory admission's busy refusal (Epo 2026-12-11); a request dropped while
//! it waits leaves the queue. Once started it has its whole deadline, so
//! "stopped after" always means the markdown itself. Past the deadline, or
//! when the request is dropped, the child is killed. A source past the
//! import's 1 MiB is refused before any of that (each command's limit, Epo
//! 2026-12-11; the child's cap guards an edit's total). Each child gets none of
//! the server's environment but the allocator's tuning ([passes]). On Linux
//! each child has its data capped (`RLIMIT_DATA`, as the Office engines',
//! `sources::engine::child`), runs at a lower CPU priority than the server
//! and is the kernel's first choice when the host runs out of memory, then
//! takes the Office engines' sandbox (`sources::engine::sandbox::restrict`:
//! no network, no file but its own /proc entries, no new process; the
//! 2026-12-11 combined review); a child that cannot apply all of them
//! converts nothing (exit [UNLIMITED]).

use std::ffi::OsString;
use std::io::{Read, Write};
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;

use tokio::io::AsyncWriteExt;
use tokio::process::Command;
use tokio::sync::Semaphore;

/// The child's exit code when its limits or sandbox are not applied: its
/// stderr says why, and the conversion fails.
const UNLIMITED: i32 = 3;
/// What the server sets on each child (never user config).
const ENV_MEMORY_LIMIT: &str = "CAPY_MARKDOWN_MEMORY_LIMIT";
/// The child's niceness (Epo 2026-12-11; 19, the lowest, after the third
/// review measured 15 children at nice 10 leaving a busy server 46% of two
/// cores, at 19 91%): a burst of conversions yields the CPU to the rooms.
#[cfg(target_os = "linux")]
const NICE: i32 = 19;

/// How a conversion ended.
#[derive(Debug, PartialEq, Eq)]
pub enum Outcome {
    /// Each source's answer in order, a JSON array: the converted
    /// document's JSON, or `{"refused": message}` (a fence that does not
    /// parse, a limit) failing that command.
    Converted(Vec<u8>),
    /// The whole edit's markdown was refused (past the input limit, the
    /// deadline, the memory cap): an edit fails as is.
    Refused(String),
    /// No slot came free within the wait; the conversion never started.
    /// Or memory admission refused its child (todo-collab-memory.md rule 3).
    Busy,
    /// The child failed some other way (a crash, a spawn error, an answer
    /// that does not parse or does not answer each source).
    Failed(String),
}

pub struct Converter {
    program: PathBuf,
    args: Vec<OsString>,
    /// The server's variables a child gets ([passes]).
    env: Vec<(OsString, OsString)>,
    wait: Duration,
    deadline: Duration,
    memory_limit_bytes: u64,
    slots: Arc<Semaphore>,
    /// Memory admission, which charges each running child at its cap
    /// ([Converter::admitted], always the server's; unit tests' children
    /// are not charged).
    memory: Option<Arc<crate::memory::Memory>>,
}

impl Converter {
    /// Children of `program` with `args` (this binary and `markdown`), at
    /// most `processes` at once, each waiting up to `wait` for its turn and
    /// then running up to `deadline`.
    pub fn new(
        program: PathBuf,
        args: Vec<OsString>,
        processes: usize,
        wait: Duration,
        deadline: Duration,
        memory_limit_bytes: u64,
    ) -> Self {
        Self {
            program,
            args,
            env: child_env(std::env::vars_os()),
            wait,
            deadline,
            memory_limit_bytes,
            slots: Arc::new(Semaphore::new(processes)),
            memory: None,
        }
    }

    /// Charges each running child at its memory cap against collab's share
    /// (todo-collab-memory.md rule 3: a transient, which may use the
    /// reserve); a child that does not fit never starts ([Outcome::Busy]).
    pub fn admitted(mut self, memory: Arc<crate::memory::Memory>) -> Self {
        self.memory = Some(memory);
        self
    }

    /// Converts `sources` (one edit's) in one child. Dropping the future
    /// kills the child.
    pub async fn convert(&self, sources: &[String]) -> Outcome {
        // The import's limit, on each command (Epo 2026-12-11; the cap guards
        // an edit's total), before a slot, a charge and a spawn.
        if let Some(bytes) = sources
            .iter()
            .map(String::len)
            .find(|&bytes| bytes > notes::markdown::MAX_INPUT_BYTES)
        {
            return Outcome::Refused(
                notes::markdown::MarkdownError::TooLarge { bytes }.to_string(),
            );
        }
        let input = match serde_json::to_vec(sources) {
            Ok(input) => input,
            Err(error) => return Outcome::Failed(format!("markdown sources: {error}")),
        };
        // Dropped while waiting, the acquire leaves the semaphore's queue.
        let Ok(Ok(_slot)) = tokio::time::timeout(self.wait, self.slots.acquire()).await else {
            // Counted with memory's refusals, so the ops card shows a full
            // queue (final review N6).
            if let Some(memory) = &self.memory {
                memory.refused(crate::memory::Path::Markdown);
            }
            return Outcome::Busy;
        };
        // Counted at its cap while it runs.
        let _charge = match &self.memory {
            Some(memory) => match memory
                .transient(
                    crate::memory::Path::Markdown,
                    "markdown",
                    self.memory_limit_bytes,
                )
                .await
            {
                Ok(charge) => Some(charge),
                Err(crate::memory::Busy) => return Outcome::Busy,
            },
            None => None,
        };
        let mut child = match Command::new(&self.program)
            .args(&self.args)
            .env_clear()
            .envs(self.env.iter().map(|(name, value)| (name, value)))
            .env(ENV_MEMORY_LIMIT, self.memory_limit_bytes.to_string())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
        {
            Ok(child) => child,
            Err(error) => return Outcome::Failed(format!("markdown child did not start: {error}")),
        };
        let Some(mut stdin) = child.stdin.take() else {
            return Outcome::Failed("markdown child has no stdin".into());
        };
        let run = async {
            // A child that stops reading fails the write; its exit says why.
            let write = async {
                let _ = stdin.write_all(&input).await;
                drop(stdin);
            };
            let ((), output) = tokio::join!(write, child.wait_with_output());
            output
        };
        match tokio::time::timeout(self.deadline, run).await {
            Err(_) => Outcome::Refused(format!(
                "markdown conversion stopped after {} s",
                self.deadline.as_secs_f64()
            )),
            Ok(Err(error)) => Outcome::Failed(format!("markdown child failed: {error}")),
            Ok(Ok(output)) => match output.status.code() {
                // Checked before Go reads it (the 2026-12-11 combined
                // review): an answer that does not parse, or answers a
                // different number of sources, is a failed conversion.
                Some(0) => {
                    match serde_json::from_slice::<Vec<serde::de::IgnoredAny>>(&output.stdout) {
                        Ok(answers) if answers.len() == sources.len() => {
                            Outcome::Converted(output.stdout)
                        }
                        Ok(answers) => Outcome::Failed(format!(
                            "markdown child answered {} of {} sources",
                            answers.len(),
                            sources.len()
                        )),
                        Err(error) => {
                            Outcome::Failed(format!("markdown child's answer is not JSON: {error}"))
                        }
                    }
                }
                // Rust's allocation failure message, then an abort.
                _ if String::from_utf8_lossy(&output.stderr).contains("memory allocation of") => {
                    Outcome::Refused(format!(
                        "markdown conversion stopped at the {} MiB memory limit; send the markdown in smaller parts",
                        self.memory_limit_bytes >> 20
                    ))
                }
                _ => Outcome::Failed(format!(
                    "markdown child ended with {}: {}",
                    output.status,
                    tail(&output.stderr)
                )),
            },
        }
    }
}

/// The last lines of a child's stderr, for the error report.
pub(crate) fn tail(stderr: &[u8]) -> String {
    let text = String::from_utf8_lossy(stderr);
    let start = text.len().saturating_sub(2000);
    let start = (start..=text.len())
        .find(|&at| text.is_char_boundary(at))
        .unwrap_or(text.len());
    text[start..].trim().to_owned()
}

/// The child: converts the sources on stdin in turn, each tree dropped once
/// written, and writes their answers to stdout (exit 0; [UNLIMITED] its
/// limits or sandbox not applied, 1 unreadable input or broken pipes). Runs on the main
/// thread, whose stack is outside the data cap; a conversion recurses at most
/// 128 levels.
pub fn serve() -> i32 {
    if let Err(error) = apply_limits(ENV_MEMORY_LIMIT) {
        eprintln!("markdown limits not applied: {error}");
        return UNLIMITED;
    }
    // After the limits, whose oom_score_adj write it would refuse.
    if let Err(error) = sources::engine::sandbox::restrict() {
        eprintln!("markdown sandbox not applied: {error}");
        return UNLIMITED;
    }
    let mut input = Vec::new();
    if std::io::stdin().read_to_end(&mut input).is_err() {
        return 1;
    }
    let sources: Vec<String> = match serde_json::from_slice(&input) {
        Ok(sources) => sources,
        Err(error) => {
            eprintln!("markdown sources are not a JSON array of strings: {error}");
            return 1;
        }
    };
    drop(input);
    let mut answer = vec![b'['];
    for (index, source) in sources.iter().enumerate() {
        if index > 0 {
            answer.push(b',');
        }
        let converted = notes::markdown::convert(source, &mut block_id)
            .map_err(|error| error.to_string())
            .and_then(|converted| {
                serde_json::to_vec(&converted).map_err(|error| error.to_string())
            });
        match converted {
            Ok(json) => answer.extend_from_slice(&json),
            Err(message) => answer.extend_from_slice(
                serde_json::json!({ "refused": message })
                    .to_string()
                    .as_bytes(),
            ),
        }
    }
    answer.push(b']');
    let mut stdout = std::io::stdout().lock();
    if stdout
        .write_all(&answer)
        .and_then(|()| stdout.flush())
        .is_err()
    {
        return 1;
    }
    0
}

/// A child's data cap, read from the server's variable `memory_limit`
/// (Linux): `RLIMIT_DATA` counts the heap and private
/// anonymous mappings, so an allocation past it fails and the child aborts;
/// niceness [NICE]; `oom_score_adj` 1000 makes the child, not the server, the
/// kernel's first choice on a host out of memory. Any of them not applied is
/// an error: the child never converts without them (the 2026-12-11 final
/// review). Elsewhere (dev builds) the cap is read but none is applied.
#[cfg_attr(target_os = "linux", allow(unsafe_code))]
pub(crate) fn apply_limits(memory_limit: &str) -> Result<(), String> {
    let limit = std::env::var(memory_limit)
        .ok()
        .and_then(|value| value.parse::<u64>().ok())
        .ok_or_else(|| format!("{memory_limit} is not a byte count"))?;
    #[cfg(target_os = "linux")]
    {
        rlimit::setrlimit(rlimit::Resource::DATA, limit, limit)
            .map_err(|error| format!("memory limit: {error}"))?;
        // SAFETY: setpriority takes no pointers; `who` 0 is this process.
        if unsafe { libc::setpriority(libc::PRIO_PROCESS, 0, NICE) } != 0 {
            return Err(format!("priority: {}", std::io::Error::last_os_error()));
        }
        std::fs::write("/proc/self/oom_score_adj", "1000")
            .map_err(|error| format!("oom_score_adj: {error}"))?;
    }
    #[cfg(not(target_os = "linux"))]
    let _ = limit;
    Ok(())
}

/// Whether the server's variable `name` reaches a child: the allocator's
/// tuning only, never the server's secrets (`DATABASE_URL`,
/// `COLLABORATION_SECRET`, …), as the Office engines'
/// (`sources::engine::sandbox::passes`).
fn passes(name: &str) -> bool {
    name.starts_with("MALLOC_")
}

/// The variables of `vars` (the server's) a child gets.
pub(crate) fn child_env(
    vars: impl Iterator<Item = (OsString, OsString)>,
) -> Vec<(OsString, OsString)> {
    vars.filter(|(name, _)| name.to_str().is_some_and(passes))
        .collect()
}

/// A block id as the editor's `uid` makes one: the prefix and 11 base-36
/// characters (random here, where `uid` ends with 4 of the clock).
fn block_id(prefix: &str) -> String {
    use rand::Rng;
    const DIGITS: &[u8; 36] = b"0123456789abcdefghijklmnopqrstuvwxyz";
    let mut rng = rand::rng();
    let suffix: String = (0..11)
        .map(|_| char::from(DIGITS[rng.random_range(0..DIGITS.len())]))
        .collect();
    format!("{prefix}_{suffix}")
}

#[cfg(all(test, unix))]
mod tests {
    use std::time::Instant;

    use super::*;

    /// A converter whose child is a shell script (the server binary is not
    /// built for unit tests; `tests/markdown_child.rs` runs the real child),
    /// waiting as long for a slot as it runs.
    fn shell(script: &str, processes: usize, deadline: Duration) -> Converter {
        waiting(script, processes, deadline, deadline)
    }

    /// One edit of one markdown command.
    fn one(source: &str) -> Vec<String> {
        vec![source.into()]
    }

    fn waiting(script: &str, processes: usize, wait: Duration, deadline: Duration) -> Converter {
        Converter::new(
            "/bin/sh".into(),
            vec!["-c".into(), script.into()],
            processes,
            wait,
            deadline,
            64 << 20,
        )
    }

    #[tokio::test]
    async fn answers_map_to_outcomes() {
        let second = Duration::from_secs(5);
        // Each source's answer, a refused one too, is the child's to give.
        let answered = shell(
            "cat >/dev/null; printf '[{\"document\":1},{\"refused\":\"fence 1\"}]'",
            1,
            second,
        );
        assert_eq!(
            answered.convert(&["# a".into(), "b".into()]).await,
            Outcome::Converted(b"[{\"document\":1},{\"refused\":\"fence 1\"}]".to_vec())
        );
        let out_of_memory = shell(
            "cat >/dev/null; echo 'memory allocation of 8 bytes failed' >&2; kill -ABRT $$",
            1,
            second,
        );
        assert_eq!(
            out_of_memory.convert(&one("x")).await,
            Outcome::Refused(
                "markdown conversion stopped at the 64 MiB memory limit; send the markdown in smaller parts"
                    .into()
            )
        );
        let crashed = shell("cat >/dev/null; echo boom >&2; exit 101", 1, second);
        assert!(
            matches!(crashed.convert(&one("x")).await, Outcome::Failed(m) if m.contains("boom"))
        );
    }

    /// The 2026-12-11 combined review: what a child answers is checked, so
    /// Go never reads a cut or short answer as an outcome it does not know.
    #[tokio::test]
    async fn an_answer_that_is_not_one_per_source_fails() {
        let second = Duration::from_secs(5);
        // Killed halfway through writing its answer.
        let crashed = shell(
            "cat >/dev/null; printf '[{\"document\":'; kill -SEGV $$",
            1,
            second,
        );
        assert!(matches!(
            crashed.convert(&one("x")).await,
            Outcome::Failed(m) if m.contains("signal: 11")
        ));
        // A cut answer from a child that still exits 0.
        let cut = shell("cat >/dev/null; printf '[{\"document\":'", 1, second);
        assert!(matches!(
            cut.convert(&one("x")).await,
            Outcome::Failed(m) if m.starts_with("markdown child's answer is not JSON")
        ));
        let short = shell("cat >/dev/null; printf '[{\"document\":1}]'", 1, second);
        assert_eq!(
            short.convert(&["a".into(), "b".into()]).await,
            Outcome::Failed("markdown child answered 1 of 2 sources".into())
        );
    }

    #[tokio::test]
    async fn the_deadline_kills_the_child() {
        let pid_file = pid_file("deadline");
        let script = format!("echo $$ > {}; exec sleep 30", pid_file.display());
        let converter = shell(&script, 1, Duration::from_millis(400));
        let started = Instant::now();
        assert_eq!(
            converter.convert(&one("a")).await,
            Outcome::Refused("markdown conversion stopped after 0.4 s".into())
        );
        assert!(started.elapsed() < Duration::from_millis(1000));
        let pid = std::fs::read_to_string(&pid_file).unwrap();
        let _ = std::fs::remove_file(&pid_file);
        assert_gone(pid.trim()).await;
    }

    /// The final review: a child already running is killed when its request
    /// goes (the future dropped), not left to its deadline.
    #[tokio::test]
    async fn a_running_child_is_killed_when_its_request_drops() {
        let pid_file = pid_file("dropped");
        let script = format!("echo $$ > {}; exec sleep 30", pid_file.display());
        let converter = shell(&script, 1, Duration::from_secs(30));
        let sources = one("a");
        let mut converting = Box::pin(converter.convert(&sources));
        let pid = loop {
            tokio::select! {
                outcome = &mut converting => panic!("ended: {outcome:?}"),
                () = tokio::time::sleep(Duration::from_millis(20)) => {
                    let pid = std::fs::read_to_string(&pid_file).unwrap_or_default();
                    if pid.ends_with('\n') {
                        break pid;
                    }
                }
            }
        };
        drop(converting);
        let _ = std::fs::remove_file(&pid_file);
        assert_gone(pid.trim()).await;
        assert_eq!(converter.slots.available_permits(), 1);
    }

    /// Epo 2026-12-11: all of an edit's markdown commands, 20 here (the edit
    /// tool's most), go to one child in order, through the one slot there
    /// is.
    #[tokio::test]
    async fn an_edit_of_20_commands_takes_one_child_and_one_slot() {
        let spawns = pid_file("spawns");
        let input = pid_file("input");
        let answers = format!("[{}]", ["0"; 20].join(","));
        let script = format!(
            "echo spawned >> {}; cat > {}; printf '{answers}'",
            spawns.display(),
            input.display()
        );
        let converter = shell(&script, 1, Duration::from_secs(5));
        let sources: Vec<String> = (0..20).map(|i| format!("command {i}")).collect();
        assert_eq!(
            converter.convert(&sources).await,
            Outcome::Converted(answers.into_bytes())
        );
        let spawned = std::fs::read_to_string(&spawns).unwrap();
        let sent: Vec<String> = serde_json::from_slice(&std::fs::read(&input).unwrap()).unwrap();
        let _ = std::fs::remove_file(&spawns);
        let _ = std::fs::remove_file(&input);
        assert_eq!(spawned, "spawned\n");
        assert_eq!(sent, sources);
        assert_eq!(converter.slots.available_permits(), 1);
    }

    /// A file for a script's pid, unique to this test process and `name`.
    fn pid_file(name: &str) -> std::path::PathBuf {
        std::env::temp_dir().join(format!("capy-markdown-{name}-{}", std::process::id()))
    }

    /// Waits up to 5 s for `pid` to be gone, or a zombie until the runtime
    /// reaps it.
    async fn assert_gone(pid: &str) {
        for _ in 0..50 {
            let Ok(state) = std::process::Command::new("ps")
                .args(["-o", "stat=", "-p", pid])
                .output()
            else {
                panic!("ps did not run");
            };
            let state = String::from_utf8_lossy(&state.stdout);
            if state.trim().is_empty() || state.trim_start().starts_with('Z') {
                return;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        panic!("the child {pid} still runs");
    }

    /// The final review: a child gets none of the server's environment but
    /// the allocator's tuning and its cap, as the Office engines.
    #[tokio::test]
    async fn the_child_gets_none_of_the_servers_secrets() {
        let env_file = pid_file("env");
        let script = format!("cat >/dev/null; env > {}; printf '[0]'", env_file.display());
        let mut converter = shell(&script, 1, Duration::from_secs(5));
        converter.env = child_env(
            [
                ("DATABASE_URL", "postgres://collab@db/capy"),
                ("COLLABORATION_SECRET", "secret"),
                ("REDIS_URL", "redis://redis:6379"),
                ("SENTRY_DSN", "https://key@sentry.test/1"),
                ("MALLOC_ARENA_MAX", "2"),
            ]
            .into_iter()
            .map(|(name, value)| (name.into(), value.into())),
        );
        assert_eq!(
            converter.convert(&one("a")).await,
            Outcome::Converted(b"[0]".to_vec())
        );
        let env = std::fs::read_to_string(&env_file).unwrap();
        let _ = std::fs::remove_file(&env_file);
        let names: Vec<&str> = env
            .lines()
            .filter_map(|line| line.split('=').next())
            .collect();
        assert!(names.contains(&"MALLOC_ARENA_MAX"), "{env}");
        assert!(names.contains(&ENV_MEMORY_LIMIT), "{env}");
        // None of the server's: neither the secrets nor this test's own
        // (`PATH`, cargo's); the rest is what the shell sets itself.
        for name in names {
            assert!(
                [
                    "MALLOC_ARENA_MAX",
                    ENV_MEMORY_LIMIT,
                    "PWD",
                    "SHLVL",
                    "_",
                    "OLDPWD"
                ]
                .contains(&name),
                "{name} reached the child:\n{env}"
            );
        }
    }

    /// The final review: a command past the import's 1 MiB is refused at
    /// once, before a slot (all held here), a charge or a child; the limit is
    /// each command's, so two of 600 KB convert (Epo 2026-12-11).
    #[tokio::test]
    async fn a_source_past_the_input_limit_never_waits() {
        let converter = waiting(
            "cat >/dev/null; printf '[0,0]'",
            1,
            Duration::from_secs(5),
            Duration::from_secs(5),
        );
        let held = converter.slots.clone().acquire_owned().await.unwrap();
        let started = Instant::now();
        assert_eq!(
            converter.convert(&one(&"a".repeat((1 << 20) + 1))).await,
            Outcome::Refused("markdown is 1048577 bytes, over the 1048576-byte limit".into())
        );
        assert!(started.elapsed() < Duration::from_secs(1));
        drop(held);
        assert_eq!(
            converter
                .convert(&["a".repeat(600_000), "a".repeat(600_000)])
                .await,
            Outcome::Converted(b"[0,0]".to_vec())
        );
    }

    /// Epo 2026-12-11: a conversion waits up to its wait for a slot, busy
    /// past it; once started it has its whole deadline, the wait not counted.
    #[tokio::test]
    async fn a_conversion_waits_for_a_slot_then_runs_its_whole_deadline() {
        let script = "cat >/dev/null; sleep 0.3; printf '[0]'";
        let (wait, deadline) = (Duration::from_millis(200), Duration::from_millis(400));
        let converter = waiting(script, 1, wait, deadline);
        let held = converter.slots.clone().acquire_owned().await.unwrap();
        assert_eq!(converter.convert(&one("a")).await, Outcome::Busy);
        // The slot frees after 150 ms of the 200: the run's 300 ms fit the
        // 400 though 450 ms passed in all.
        let release = async {
            tokio::time::sleep(Duration::from_millis(150)).await;
            drop(held);
        };
        let sources = one("b");
        let ((), outcome) = tokio::join!(release, converter.convert(&sources));
        assert_eq!(outcome, Outcome::Converted(b"[0]".to_vec()));
    }

    #[tokio::test]
    async fn a_request_dropped_while_waiting_leaves_the_queue() {
        let converter = shell(
            "cat >/dev/null; sleep 0.3; printf '[0]'",
            1,
            Duration::from_secs(5),
        );
        let (a, b) = (one("a"), one("b"));
        let running = converter.convert(&a);
        let dropped = tokio::time::timeout(Duration::from_millis(100), converter.convert(&b));
        let (ran, gave_up) = tokio::join!(running, dropped);
        assert_eq!(ran, Outcome::Converted(b"[0]".to_vec()));
        assert!(gave_up.is_err());
        // The slot came back free, not handed to the dropped waiter.
        assert_eq!(converter.slots.available_permits(), 1);
    }

    /// todo-collab-memory.md rule 3: a child past collab's memory share
    /// never starts, counted as a markdown refusal; one that fits runs and
    /// gives its charge back at its end.
    #[tokio::test]
    async fn a_child_past_the_memory_share_never_starts() {
        use crate::memory::{MIB, Memory, Reading};
        let memory = |used: u64| {
            Arc::new(Memory::new(
                100 * MIB,
                32 * MIB,
                Box::new(move || Ok(Reading { rss: used, swap: 0 })),
                Arc::new(|| {}),
            ))
        };
        let script = "cat >/dev/null; printf '[0]'";
        // 64 MiB more than 40 used passes the 100 MiB share.
        let full = memory(40 * MIB);
        let refused = shell(script, 1, Duration::from_secs(5)).admitted(full.clone());
        assert_eq!(refused.convert(&one("a")).await, Outcome::Busy);
        assert!(
            full.metrics()
                .contains("capy_collaboration_memory_refusals_total{path=\"markdown\"} 1\n")
        );
        let room = memory(30 * MIB);
        let admitted = shell(script, 1, Duration::from_secs(5)).admitted(room.clone());
        assert_eq!(
            admitted.convert(&one("a")).await,
            Outcome::Converted(b"[0]".to_vec())
        );
        assert!(
            room.metrics()
                .contains("capy_collaboration_memory_in_flight_bytes 0\n")
        );
    }

    /// Final review N6: a conversion that found no free slot within its wait
    /// is counted as a markdown refusal, as the ops card reads them.
    #[tokio::test]
    async fn a_conversion_with_no_free_slot_is_counted_refused() {
        use crate::memory::{MIB, Memory, Reading};
        let memory = Arc::new(Memory::new(
            100 * MIB,
            32 * MIB,
            Box::new(|| Ok(Reading { rss: 0, swap: 0 })),
            Arc::new(|| {}),
        ));
        let script = "cat >/dev/null; printf ok";
        let converter = waiting(script, 1, Duration::from_millis(50), Duration::from_secs(5))
            .admitted(memory.clone());
        let _held = converter.slots.clone().acquire_owned().await.expect("slot");
        assert_eq!(converter.convert(&one("a")).await, Outcome::Busy);
        assert!(
            memory
                .metrics()
                .contains("capy_collaboration_memory_refusals_total{path=\"markdown\"} 1\n")
        );
    }

    #[tokio::test]
    async fn conversions_run_side_by_side_up_to_the_processes() {
        let converter = shell(
            "cat >/dev/null; sleep 0.5; printf '[0]'",
            3,
            Duration::from_secs(5),
        );
        let sources = one("a");
        let started = Instant::now();
        let outcomes = futures::future::join_all((0..3).map(|_| converter.convert(&sources))).await;
        assert!(
            outcomes
                .iter()
                .all(|o| *o == Outcome::Converted(b"[0]".to_vec()))
        );
        assert!(started.elapsed() < Duration::from_millis(1400));
    }
}
