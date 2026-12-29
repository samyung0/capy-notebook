//! Environment configuration (the Node server's `config.ts`): the same names
//! and local-dev values, plus the Rust server's own (projection idle, folds,
//! the Office engine pool, the markdown conversions, the source disk store,
//! the picture renderer's faces). The engine pool, the markdown conversions,
//! the disk store and the faces have no default: each environment sets them
//! (scripts/env/config.py, the compose files, the image), as Epo decides
//! their sizes per environment.

use std::collections::{BTreeSet, HashMap};
use std::time::Duration;

#[derive(Clone, Debug)]
pub struct Config {
    pub allowed_origins: BTreeSet<String>,
    pub api_url: String,
    pub database_url: String,
    /// Note rooms' store debounce and its cap.
    pub debounce: Duration,
    pub max_debounce: Duration,
    pub host: String,
    pub port: u16,
    pub redis_url: String,
    pub secret: String,
    /// Source rooms' store debounce and its cap.
    pub source_debounce: Duration,
    pub source_max_debounce: Duration,
    /// UAT only: holds a publication while its file's name has the marker.
    pub uat_publication_hold: bool,
    /// A note projects after this long without a content change (Epo 2026-10-07).
    pub projection_idle: Duration,
    /// A note edited without such a pause still projects this often (Epo
    /// 2026-10-08).
    pub projection_cadence: Duration,
    /// A loaded room folds its log past `max(fold_min_bytes, base bytes)` or
    /// `fold_max_rows` rows (DESIGN.md 3.5); an unloaded one always.
    pub fold_min_bytes: u64,
    pub fold_max_rows: u64,
    /// A note's folds collect the tombstones no session can still name
    /// (`ydoc::gc`), in place, keeping what the room's sessions hold
    /// (`sessions.rs`), and an open room collects its own document at its
    /// threshold folds (Q401). The collection requires one collaboration
    /// process per database (Q400): a fold collects nothing while another
    /// process's heartbeat is seen. The kill switch, off unless exactly
    /// `true`.
    pub gc_collect: bool,
    /// Office engine child processes per lane and each one's memory cap
    /// (Epo 2026-10-07: production 2 + 1 at 4 GiB, UAT 1 + 1 at 3 GiB). A
    /// lane of 0 starts no process: while files are view-only both are 0
    /// (Epo 2026-12-11).
    pub engine_save_processes: u64,
    pub engine_background_processes: u64,
    pub engine_memory_limit_bytes: u64,
    /// Agent markdown conversions (`markdown.rs`, Epo 2026-12-11): child
    /// processes at once, how long one waits for a slot before it is busy,
    /// each one's deadline once started and its memory cap. No default: each
    /// environment sets them.
    pub markdown_processes: u64,
    pub markdown_wait: Duration,
    pub markdown_deadline: Duration,
    pub markdown_memory_limit_bytes: u64,
    /// The `collab_health` interval (capacity runs log more often).
    pub health_interval: Duration,
    /// The source rooms' disk store (Epo 2026-10-17): its folder, wiped at
    /// start (the image sets it), and its cap per environment (production
    /// 10 GiB, UAT 5 GiB). No default.
    pub source_disk_dir: std::path::PathBuf,
    pub source_disk_bytes: u64,
    /// The picture renderer's server faces (Noto Sans CJK, Noto Color Emoji;
    /// `crates/picture/scripts/fonts.py server`), a folder the image sets
    /// (`COLLABORATION_PICTURE_FONTS`). No default: the server does not start
    /// without them.
    pub picture_fonts: std::path::PathBuf,
    /// Each user's update allowance (Epo 2026-10-18, `rate.rs`), the same
    /// everywhere: sized from what editors send
    /// (bench/collaboration/reports/2026-10-18-update-rates.md), the burst
    /// for a DOCX paste of about 5,000 paragraphs (two updates each), the
    /// rate three times the fastest key repeat. The byte burst is at least
    /// the largest update (`ydoc::MAX_UPDATE_BYTES`). The open budget beside
    /// it (Epo 2026-10-19). An operator lowering any of these makes tabs
    /// time out (the client paces by the defaults, `allowance.ts`).
    pub update_limits: crate::rate::Limits,
    /// Sockets one client address may hold, and channels one user may have
    /// joined, in all and to one document, before a join closes their oldest
    /// (`seats.rs`): stress stacks with one address and one user raise them.
    pub sockets_per_address: u64,
    pub joined_per_user: u64,
    pub connections_per_document: u64,
    /// How often every socket is pinged, and how long one may stay silent
    /// before it closes (`socket.rs`); tests shorten them.
    pub ping_every: Duration,
    pub silent_close: Duration,
    /// How long an unfinished group of pieces may wait for its next piece
    /// past what the update allowance takes to carry its room's group cap
    /// (`Room::group_carry`), while no message arrives for it. 90 s by
    /// default (Epo 2026-11-23). Tests shorten it.
    pub group_slack: Duration,
    /// The slowest uplink a group must still land on, in bytes a second
    /// ([SLOWEST_UPLINK], `COLLABORATION_SLOWEST_UPLINK_BYTES`): a draft
    /// group waits for one whole piece at it past the slack
    /// (`Room::draft_wait`). Tests raise it.
    pub slowest_uplink: u64,
    /// How often a writer's access is rechecked on its updates
    /// ([crate::socket::RECHECK]); the rooms tests shorten it.
    pub recheck: Duration,
    /// Memory admission (`memory.rs`, todo-collab-memory.md): the share of
    /// the host's RAM and swap collab may hold, and the part of it loads
    /// leave to transients. No default: each environment sets them
    /// (scripts/env/config.py), the reserve below the share.
    pub memory_share_bytes: u64,
    pub memory_reserve_bytes: u64,
    /// The secret that opens `/metrics` and nothing else, for the ops
    /// service's memory card (`COLLABORATION_METRICS_SECRET`, Epo
    /// 2026-12-11). No default: each environment sets it, at least
    /// [METRICS_SECRET_CHARS] long (`/metrics` is on the public host).
    pub metrics_secret: String,
}

/// The slowest uplink a group of pieces must still land on: 8 KB/s (64
/// kbit/s), half the 128 kbit/s carriers throttle to past a data cap (round
/// 5; Epo 2026-11-23). The browser's `SLOWEST_UPLINK`
/// (src/lib/draftUpload.ts) is the same.
pub const SLOWEST_UPLINK: u64 = 8_000;

/// The most a browser sends in one piece, of a channel's group or a draft
/// send's (Epo 2026-10-18, `splitUpdate`).
pub const PIECE_BYTES: usize = 2 << 20;

/// The shortest metrics secret: the gateway's rule for
/// `COLLABORATION_SECRET` (`openssl rand -hex 32` gives 64).
pub const METRICS_SECRET_CHARS: usize = 32;

/// Local-dev values aligned with deploy/docker-compose.yml and the Go API.
pub mod dev {
    pub const ALLOWED_ORIGINS: &str = "http://localhost:5173";
    pub const API_URL: &str = "http://localhost:8080";
    pub const DATABASE_URL: &str = "postgres://capy:capy@localhost:5432/capy?sslmode=disable";
    pub const REDIS_URL: &str = "redis://localhost:6379/0";
    pub const SECRET: &str = "dev-collaboration-secret";
}

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
#[error("{0}")]
pub struct ConfigError(String);

fn optional(env: &HashMap<String, String>, name: &str, fallback: &str) -> String {
    match env.get(name).map(|value| value.trim()) {
        Some(value) if !value.is_empty() => value.to_owned(),
        _ => fallback.to_owned(),
    }
}

fn positive(env: &HashMap<String, String>, name: &str, fallback: u64) -> Result<u64, ConfigError> {
    match env.get(name) {
        None => Ok(fallback),
        Some(raw) => match raw.trim().parse::<u64>() {
            Ok(value) if value > 0 => Ok(value),
            _ => Err(ConfigError(format!("{name} must be a positive integer"))),
        },
    }
}

fn seconds(
    env: &HashMap<String, String>,
    name: &str,
    fallback: Duration,
) -> Result<Duration, ConfigError> {
    positive(env, name, fallback.as_secs()).map(Duration::from_secs)
}

fn millis(
    env: &HashMap<String, String>,
    name: &str,
    fallback: u64,
) -> Result<Duration, ConfigError> {
    positive(env, name, fallback).map(Duration::from_millis)
}

/// A window only the rooms tests scale: a debug build takes `name` (in
/// milliseconds) instead of `fallback`; a release build refuses it.
fn test_window(
    env: &HashMap<String, String>,
    name: &str,
    fallback: Duration,
) -> Result<Duration, ConfigError> {
    match env.get(name) {
        None => Ok(fallback),
        Some(_) if cfg!(debug_assertions) => millis(env, name, 0),
        Some(_) => Err(ConfigError(format!("{name} is for debug builds only"))),
    }
}

fn required(env: &HashMap<String, String>, name: &str) -> Result<u64, ConfigError> {
    match env.get(name) {
        None => Err(ConfigError(format!("{name} is required"))),
        Some(_) => positive(env, name, 0),
    }
}

/// A required count that may be 0.
fn required_count(env: &HashMap<String, String>, name: &str) -> Result<u64, ConfigError> {
    match env.get(name).map(|raw| raw.trim().parse::<u64>()) {
        None => Err(ConfigError(format!("{name} is required"))),
        Some(Ok(value)) => Ok(value),
        Some(Err(_)) => Err(ConfigError(format!(
            "{name} must be 0 or a positive integer"
        ))),
    }
}

fn flag(env: &HashMap<String, String>, name: &str) -> Result<bool, ConfigError> {
    match env.get(name).map(|value| value.trim()) {
        None | Some("") => Ok(false),
        Some("true") => Ok(true),
        Some(_) => Err(ConfigError(format!("{name} must be true or unset"))),
    }
}

impl Config {
    /// How long one whole piece takes at the slowest uplink a group must
    /// land on: 262 s for 2 MiB at 8 KB/s.
    pub fn slowest_piece(&self) -> Duration {
        Duration::from_secs_f64(PIECE_BYTES as f64 / self.slowest_uplink as f64)
    }

    pub fn from_env() -> Result<Self, ConfigError> {
        Self::load(&std::env::vars().collect())
    }

    pub fn load(env: &HashMap<String, String>) -> Result<Self, ConfigError> {
        let allowed_origins: BTreeSet<String> =
            optional(env, "COLLABORATION_ALLOWED_ORIGINS", dev::ALLOWED_ORIGINS)
                .split(',')
                .map(|origin| origin.trim().to_owned())
                .filter(|origin| !origin.is_empty())
                .collect();
        if allowed_origins.is_empty() {
            return Err(ConfigError(
                "COLLABORATION_ALLOWED_ORIGINS must contain an origin".into(),
            ));
        }
        let port = positive(env, "PORT", 1234)?;
        let update_limits = crate::rate::Limits {
            burst_updates: positive(env, "COLLABORATION_UPDATE_BURST", 10_000)?,
            burst_bytes: positive(env, "COLLABORATION_UPDATE_BURST_BYTES", 8 << 20)?,
            updates_per_second: positive(env, "COLLABORATION_UPDATES_PER_SECOND", 200)?,
            bytes_per_second: positive(env, "COLLABORATION_UPDATE_BYTES_PER_SECOND", 2 << 20)?,
            burst_joins: positive(env, "COLLABORATION_JOIN_BURST", 240)?,
            joins_per_second: positive(env, "COLLABORATION_JOINS_PER_SECOND", 4)?,
            open_bytes: positive(env, "COLLABORATION_OPEN_BYTES", crate::rate::OPEN_BYTES)?,
            open_refill_seconds: positive(
                env,
                "COLLABORATION_OPEN_REFILL_SECONDS",
                crate::rate::OPEN_REFILL.as_secs(),
            )?,
        };
        let ping_every = seconds(env, "COLLABORATION_PING_SECONDS", crate::socket::PING_EVERY)?;
        let silent_close = seconds(
            env,
            "COLLABORATION_SILENT_SECONDS",
            crate::socket::SILENT_CLOSE,
        )?;
        // A silent window no longer than the pings would close quiet sockets
        // that answer every ping.
        if silent_close <= ping_every {
            return Err(ConfigError(
                "COLLABORATION_SILENT_SECONDS must be greater than COLLABORATION_PING_SECONDS"
                    .into(),
            ));
        }
        // A tab's heartbeat keeps its socket heard through a long send to it,
        // and its group alive while the first piece's acknowledgement waits
        // behind that send: each window holds two. The rooms tests scale the
        // heartbeat ([crate::protocol::HEARTBEAT_MS]) down, and these windows
        // with it.
        let heartbeat = test_window(
            env,
            "COLLABORATION_IT_HEARTBEAT_MS",
            Duration::from_millis(crate::protocol::HEARTBEAT_MS),
        )?;
        let group_slack = millis(env, "COLLABORATION_GROUP_SLACK_MS", 90_000)?;
        for (name, window) in [
            ("COLLABORATION_SILENT_SECONDS", silent_close),
            ("COLLABORATION_GROUP_SLACK_MS", group_slack),
        ] {
            if window < 2 * heartbeat {
                return Err(ConfigError(format!(
                    "{name} must be at least twice the clients' heartbeat ({} ms)",
                    heartbeat.as_millis()
                )));
            }
        }
        let metrics_secret = match env
            .get("COLLABORATION_METRICS_SECRET")
            .map(|value| value.trim())
        {
            Some(secret) if secret.chars().count() >= METRICS_SECRET_CHARS => secret.to_owned(),
            Some(secret) if !secret.is_empty() => {
                return Err(ConfigError(format!(
                    "COLLABORATION_METRICS_SECRET must be at least {METRICS_SECRET_CHARS} characters"
                )));
            }
            _ => {
                return Err(ConfigError(
                    "COLLABORATION_METRICS_SECRET is required".into(),
                ));
            }
        };
        let memory_share_bytes = required(env, "COLLABORATION_MEMORY_SHARE_BYTES")?;
        let memory_reserve_bytes = required(env, "COLLABORATION_MEMORY_RESERVE_BYTES")?;
        // A reserve the size of the share would refuse every room load.
        if memory_reserve_bytes >= memory_share_bytes {
            return Err(ConfigError(
                "COLLABORATION_MEMORY_RESERVE_BYTES must be less than COLLABORATION_MEMORY_SHARE_BYTES"
                    .into(),
            ));
        }
        // A smaller burst would refuse an update the rooms take, every time.
        if update_limits.burst_bytes < ydoc::MAX_UPDATE_BYTES as u64 {
            return Err(ConfigError(format!(
                "COLLABORATION_UPDATE_BURST_BYTES must be at least {}",
                ydoc::MAX_UPDATE_BYTES
            )));
        }
        Ok(Config {
            allowed_origins,
            api_url: optional(env, "API_URL", dev::API_URL)
                .trim_end_matches('/')
                .to_owned(),
            database_url: optional(env, "DATABASE_URL", dev::DATABASE_URL),
            debounce: millis(env, "COLLABORATION_DEBOUNCE_MS", 2000)?,
            max_debounce: millis(env, "COLLABORATION_MAX_DEBOUNCE_MS", 10_000)?,
            host: optional(env, "HOST", "0.0.0.0"),
            port: u16::try_from(port)
                .map_err(|_| ConfigError("PORT must be a positive integer".into()))?,
            redis_url: optional(env, "REDIS_URL", dev::REDIS_URL),
            secret: optional(env, "COLLABORATION_SECRET", dev::SECRET),
            source_debounce: millis(env, "COLLABORATION_SOURCE_DEBOUNCE_MS", 5000)?,
            source_max_debounce: millis(env, "COLLABORATION_SOURCE_MAX_DEBOUNCE_MS", 30_000)?,
            uat_publication_hold: flag(env, "COLLABORATION_UAT_PUBLICATION_HOLD")?,
            projection_idle: millis(env, "COLLABORATION_PROJECTION_IDLE_MS", 30_000)?,
            projection_cadence: millis(env, "COLLABORATION_PROJECTION_CADENCE_MS", 300_000)?,
            fold_min_bytes: positive(env, "COLLABORATION_FOLD_MIN_BYTES", 256 * 1024)?,
            fold_max_rows: positive(env, "COLLABORATION_FOLD_MAX_ROWS", 1000)?,
            gc_collect: flag(env, "COLLABORATION_GC_COLLECT")?,
            engine_save_processes: required_count(env, "COLLABORATION_ENGINE_SAVE_PROCESSES")?,
            engine_background_processes: required_count(
                env,
                "COLLABORATION_ENGINE_BACKGROUND_PROCESSES",
            )?,
            engine_memory_limit_bytes: required(env, "COLLABORATION_ENGINE_MEMORY_LIMIT_BYTES")?,
            markdown_processes: required(env, "COLLABORATION_MARKDOWN_PROCESSES")?,
            markdown_wait: Duration::from_millis(required(env, "COLLABORATION_MARKDOWN_WAIT_MS")?),
            markdown_deadline: Duration::from_millis(required(
                env,
                "COLLABORATION_MARKDOWN_DEADLINE_MS",
            )?),
            markdown_memory_limit_bytes: required(
                env,
                "COLLABORATION_MARKDOWN_MEMORY_LIMIT_BYTES",
            )?,
            health_interval: millis(env, "COLLAB_HEALTH_INTERVAL_MS", 60_000)?,
            source_disk_dir: match env
                .get("COLLABORATION_SOURCE_DISK_DIR")
                .map(|dir| dir.trim())
            {
                Some(dir) if !dir.is_empty() => dir.into(),
                _ => {
                    return Err(ConfigError(
                        "COLLABORATION_SOURCE_DISK_DIR is required".into(),
                    ));
                }
            },
            source_disk_bytes: required(env, "COLLABORATION_SOURCE_DISK_BYTES")?,
            picture_fonts: match env.get("COLLABORATION_PICTURE_FONTS").map(|dir| dir.trim()) {
                Some(dir) if !dir.is_empty() => dir.into(),
                _ => {
                    return Err(ConfigError(
                        "COLLABORATION_PICTURE_FONTS is required".into(),
                    ));
                }
            },
            update_limits,
            sockets_per_address: positive(
                env,
                "COLLABORATION_SOCKETS_PER_ADDRESS",
                crate::seats::SOCKETS_PER_ADDRESS,
            )?,
            joined_per_user: positive(
                env,
                "COLLABORATION_JOINED_PER_USER",
                crate::seats::JOINED_PER_USER,
            )?,
            connections_per_document: positive(
                env,
                "COLLABORATION_CONNECTIONS_PER_DOCUMENT",
                crate::seats::CONNECTIONS_PER_DOCUMENT,
            )?,
            ping_every,
            silent_close,
            group_slack,
            slowest_uplink: positive(env, "COLLABORATION_SLOWEST_UPLINK_BYTES", SLOWEST_UPLINK)?,
            recheck: test_window(env, "COLLABORATION_IT_RECHECK_MS", crate::socket::RECHECK)?,
            memory_share_bytes,
            memory_reserve_bytes,
            metrics_secret,
        })
    }

    /// The largest WebSocket frame a client may send: the largest update
    /// and its framing (`socket.rs` refuses an update over the cap inside it).
    pub fn max_frame_bytes(&self) -> usize {
        ydoc::MAX_UPDATE_BYTES + 64 * 1024
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `pairs` plus the engine pool, markdown conversions and disk store
    /// every environment sets.
    fn env(pairs: &[(&str, &str)]) -> HashMap<String, String> {
        [
            ("COLLABORATION_ENGINE_SAVE_PROCESSES", "1"),
            ("COLLABORATION_ENGINE_BACKGROUND_PROCESSES", "1"),
            ("COLLABORATION_ENGINE_MEMORY_LIMIT_BYTES", "3221225472"),
            ("COLLABORATION_MARKDOWN_PROCESSES", "2"),
            ("COLLABORATION_MARKDOWN_WAIT_MS", "1000"),
            ("COLLABORATION_MARKDOWN_DEADLINE_MS", "5000"),
            ("COLLABORATION_MARKDOWN_MEMORY_LIMIT_BYTES", "268435456"),
            ("COLLABORATION_SOURCE_DISK_DIR", "/var/lib/capy/sources"),
            ("COLLABORATION_SOURCE_DISK_BYTES", "5368709120"),
            ("COLLABORATION_PICTURE_FONTS", "/usr/local/share/capy/fonts"),
            ("COLLABORATION_MEMORY_SHARE_BYTES", "2684354560"),
            ("COLLABORATION_MEMORY_RESERVE_BYTES", "1134559232"),
            ("COLLABORATION_METRICS_SECRET", METRICS),
        ]
        .iter()
        .chain(pairs)
        .map(|(k, v)| ((*k).to_owned(), (*v).to_owned()))
        .collect()
    }

    #[test]
    fn uses_local_dev_values_when_env_is_empty() {
        let config = Config::load(&env(&[])).unwrap();
        assert_eq!(
            config.allowed_origins.iter().collect::<Vec<_>>(),
            vec![dev::ALLOWED_ORIGINS]
        );
        assert_eq!(config.api_url, dev::API_URL);
        assert_eq!(config.database_url, dev::DATABASE_URL);
        assert_eq!(config.redis_url, dev::REDIS_URL);
        assert_eq!(config.secret, dev::SECRET);
        assert_eq!(config.port, 1234);
        assert_eq!(config.projection_idle, Duration::from_secs(30));
        assert_eq!(config.projection_cadence, Duration::from_secs(300));
        assert_eq!(config.group_slack, Duration::from_secs(90));
        assert_eq!(config.slowest_uplink, 8_000);
        assert_eq!(
            config.update_limits,
            crate::rate::Limits {
                burst_updates: 10_000,
                burst_bytes: 8 << 20,
                updates_per_second: 200,
                bytes_per_second: 2 << 20,
                burst_joins: 240,
                joins_per_second: 4,
                open_bytes: 80 << 20,
                open_refill_seconds: 300,
            }
        );
        assert_eq!(config.sockets_per_address, 500);
        assert_eq!(config.joined_per_user, 22);
        assert_eq!(config.connections_per_document, 4);
        assert_eq!(config.ping_every, Duration::from_secs(30));
        assert_eq!(config.silent_close, Duration::from_secs(60));
        // Epo 2026-11-24: "30 seconds is fine".
        assert_eq!(config.recheck, Duration::from_secs(30));
    }

    #[test]
    fn parses_origins_and_overrides() {
        let config = Config::load(&env(&[
            ("API_URL", "http://server:8080/"),
            (
                "COLLABORATION_ALLOWED_ORIGINS",
                "https://app.example.com, http://localhost:5173",
            ),
            ("COLLABORATION_SECRET", "prod-secret"),
            ("PORT", "2345"),
        ]))
        .unwrap();
        assert!(config.allowed_origins.contains("https://app.example.com"));
        assert!(config.allowed_origins.contains("http://localhost:5173"));
        assert_eq!(config.api_url, "http://server:8080");
        assert_eq!(config.port, 2345);
        assert_eq!(config.secret, "prod-secret");
    }

    /// Off unless exactly `true`, in any environment (the release that
    /// brought the late merge and the durable Undo checks lifted the
    /// refusal outside tests).
    #[test]
    fn the_collection_is_off_unless_exactly_true() {
        let on = ("COLLABORATION_GC_COLLECT", "true");
        assert!(!Config::load(&env(&[])).unwrap().gc_collect);
        assert!(Config::load(&env(&[on])).unwrap().gc_collect);
        assert!(
            Config::load(&env(&[on, ("APP_ENV", "production")]))
                .unwrap()
                .gc_collect
        );
        assert!(Config::load(&env(&[("COLLABORATION_GC_COLLECT", "on")])).is_err());
    }

    #[test]
    fn the_publication_hold_is_on_only_for_exactly_true() {
        assert!(!Config::load(&env(&[])).unwrap().uat_publication_hold);
        assert!(
            !Config::load(&env(&[("COLLABORATION_UAT_PUBLICATION_HOLD", "")]))
                .unwrap()
                .uat_publication_hold
        );
        assert!(
            Config::load(&env(&[("COLLABORATION_UAT_PUBLICATION_HOLD", "true")]))
                .unwrap()
                .uat_publication_hold
        );
        assert_eq!(
            Config::load(&env(&[("COLLABORATION_UAT_PUBLICATION_HOLD", "1")]))
                .unwrap_err()
                .to_string(),
            "COLLABORATION_UAT_PUBLICATION_HOLD must be true or unset"
        );
    }

    #[test]
    fn the_engine_pool_has_no_default() {
        let mut values = env(&[]);
        values.remove("COLLABORATION_ENGINE_SAVE_PROCESSES");
        assert_eq!(
            Config::load(&values).unwrap_err().to_string(),
            "COLLABORATION_ENGINE_SAVE_PROCESSES is required"
        );
        let config = Config::load(&env(&[])).unwrap();
        assert_eq!(
            (
                config.engine_save_processes,
                config.engine_background_processes,
                config.engine_memory_limit_bytes
            ),
            (1, 1, 3 << 30)
        );
        // While files are view-only no engine process starts (Epo 2026-12-11).
        let config = Config::load(&env(&[
            ("COLLABORATION_ENGINE_SAVE_PROCESSES", "0"),
            ("COLLABORATION_ENGINE_BACKGROUND_PROCESSES", "0"),
        ]))
        .unwrap();
        assert_eq!(
            (
                config.engine_save_processes,
                config.engine_background_processes
            ),
            (0, 0)
        );
        assert_eq!(
            Config::load(&env(&[("COLLABORATION_ENGINE_BACKGROUND_PROCESSES", "-1")]))
                .unwrap_err()
                .to_string(),
            "COLLABORATION_ENGINE_BACKGROUND_PROCESSES must be 0 or a positive integer"
        );
    }

    #[test]
    fn markdown_conversions_have_no_default() {
        for name in [
            "COLLABORATION_MARKDOWN_PROCESSES",
            "COLLABORATION_MARKDOWN_WAIT_MS",
            "COLLABORATION_MARKDOWN_DEADLINE_MS",
            "COLLABORATION_MARKDOWN_MEMORY_LIMIT_BYTES",
        ] {
            let mut values = env(&[]);
            values.remove(name);
            assert_eq!(
                Config::load(&values).unwrap_err().to_string(),
                format!("{name} is required")
            );
        }
        let config = Config::load(&env(&[])).unwrap();
        assert_eq!(
            (
                config.markdown_processes,
                config.markdown_wait,
                config.markdown_deadline,
                config.markdown_memory_limit_bytes
            ),
            (2, Duration::from_secs(1), Duration::from_secs(5), 256 << 20)
        );
    }

    #[test]
    fn the_source_disk_store_has_no_default() {
        for name in [
            "COLLABORATION_SOURCE_DISK_DIR",
            "COLLABORATION_SOURCE_DISK_BYTES",
            "COLLABORATION_PICTURE_FONTS",
        ] {
            let mut values = env(&[]);
            values.remove(name);
            assert_eq!(
                Config::load(&values).unwrap_err().to_string(),
                format!("{name} is required")
            );
        }
        let config = Config::load(&env(&[])).unwrap();
        assert_eq!(
            config.source_disk_dir,
            std::path::PathBuf::from("/var/lib/capy/sources")
        );
        assert_eq!(config.source_disk_bytes, 5 << 30);
    }

    /// todo-collab-memory.md step 1: the share and the reserve are
    /// required, and the reserve stays below the share.
    #[test]
    fn the_memory_share_has_no_default() {
        for name in [
            "COLLABORATION_MEMORY_SHARE_BYTES",
            "COLLABORATION_MEMORY_RESERVE_BYTES",
        ] {
            let mut values = env(&[]);
            values.remove(name);
            assert_eq!(
                Config::load(&values).unwrap_err().to_string(),
                format!("{name} is required")
            );
        }
        let config = Config::load(&env(&[])).unwrap();
        assert_eq!(
            (config.memory_share_bytes, config.memory_reserve_bytes),
            (2_684_354_560, 1_134_559_232)
        );
        assert_eq!(
            Config::load(&env(&[(
                "COLLABORATION_MEMORY_RESERVE_BYTES",
                "2684354560"
            )]))
            .unwrap_err()
            .to_string(),
            "COLLABORATION_MEMORY_RESERVE_BYTES must be less than COLLABORATION_MEMORY_SHARE_BYTES"
        );
        assert!(Config::load(&env(&[("COLLABORATION_MEMORY_SHARE_BYTES", "6G")])).is_err());
    }

    /// [env]'s metrics secret, 32 characters.
    const METRICS: &str = "metrics-secret-0123456789abcdefg";

    /// The metrics-only secret is required, with no default (Epo
    /// 2026-12-11), and at least 32 characters, as the gateway holds the
    /// service secret (second review N11).
    #[test]
    fn the_metrics_secret_has_no_default() {
        let mut values = env(&[]);
        values.remove("COLLABORATION_METRICS_SECRET");
        assert_eq!(
            Config::load(&values).unwrap_err().to_string(),
            "COLLABORATION_METRICS_SECRET is required"
        );
        assert!(Config::load(&env(&[("COLLABORATION_METRICS_SECRET", " ")])).is_err());
        assert_eq!(
            Config::load(&env(&[("COLLABORATION_METRICS_SECRET", &METRICS[1..])]))
                .unwrap_err()
                .to_string(),
            "COLLABORATION_METRICS_SECRET must be at least 32 characters"
        );
        assert_eq!(Config::load(&env(&[])).unwrap().metrics_secret, METRICS);
    }

    #[test]
    fn refuses_an_empty_origin_list_and_bad_numbers() {
        assert!(
            Config::load(&env(&[("COLLABORATION_ALLOWED_ORIGINS", " , , ")]))
                .unwrap_err()
                .to_string()
                .contains("must contain an origin")
        );
        assert!(Config::load(&env(&[("PORT", "0")])).is_err());
        assert!(Config::load(&env(&[("COLLABORATION_DEBOUNCE_MS", "x")])).is_err());
        assert_eq!(
            Config::load(&env(&[("COLLABORATION_UPDATE_BURST_BYTES", "8388607")]))
                .unwrap_err()
                .to_string(),
            "COLLABORATION_UPDATE_BURST_BYTES must be at least 8388608"
        );
        assert_eq!(
            Config::load(&env(&[("COLLABORATION_PING_SECONDS", "60")]))
                .unwrap_err()
                .to_string(),
            "COLLABORATION_SILENT_SECONDS must be greater than COLLABORATION_PING_SECONDS"
        );
    }

    /// The silent window and a group's slack each hold two of the clients'
    /// 20 s heartbeats (`HEARTBEAT_MS`): 40 s and 40,000 ms start, a second or
    /// a millisecond less is refused at start; a debug build's scaled
    /// heartbeat (the rooms tests') scales the bound, and its scaled writer
    /// recheck is taken; a release build refuses both knobs. Fails without
    /// the bounds (a tab beating through a
    /// long send would close as silent, or lose a group waiting on its first
    /// acknowledgement).
    #[test]
    fn the_silent_window_and_group_slack_hold_two_heartbeats() {
        let refused = |pairs: &[(&str, &str)]| Config::load(&env(pairs)).unwrap_err().to_string();
        assert!(
            Config::load(&env(&[
                ("COLLABORATION_SILENT_SECONDS", "40"),
                ("COLLABORATION_GROUP_SLACK_MS", "40000"),
            ]))
            .is_ok()
        );
        assert_eq!(
            refused(&[("COLLABORATION_SILENT_SECONDS", "39")]),
            "COLLABORATION_SILENT_SECONDS must be at least twice the clients' heartbeat (20000 ms)"
        );
        assert_eq!(
            refused(&[("COLLABORATION_GROUP_SLACK_MS", "39999")]),
            "COLLABORATION_GROUP_SLACK_MS must be at least twice the clients' heartbeat (20000 ms)"
        );
        let recheck = ("COLLABORATION_IT_RECHECK_MS", "1000");
        let scaled = [
            ("COLLABORATION_IT_HEARTBEAT_MS", "100"),
            ("COLLABORATION_PING_SECONDS", "1"),
            ("COLLABORATION_SILENT_SECONDS", "2"),
            ("COLLABORATION_GROUP_SLACK_MS", "300"),
            recheck,
        ];
        #[cfg(debug_assertions)]
        assert_eq!(
            Config::load(&env(&scaled)).unwrap().recheck,
            Duration::from_secs(1)
        );
        #[cfg(not(debug_assertions))]
        {
            assert_eq!(
                refused(&scaled),
                "COLLABORATION_IT_HEARTBEAT_MS is for debug builds only"
            );
            assert_eq!(
                refused(&[recheck]),
                "COLLABORATION_IT_RECHECK_MS is for debug builds only"
            );
        }
    }
}
