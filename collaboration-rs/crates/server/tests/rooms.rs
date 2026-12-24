//! Integration tests of note rooms against Postgres (migrated by the Go API)
//! and Redis: the server binary runs as a child process and two clients speak
//! capy-sync 1 to it. Set CAPY_IT_DATABASE_URL and CAPY_IT_REDIS_URL (the
//! docker e2e stack's); without them every test skips, unless CAPY_IT_REQUIRED
//! is set (CI), which makes a missing one (CAPY_IT_API_URL included) a failure.
//! CAPY_IT_API_URL names that stack's Go API (with this file's secret) for
//! the projections a command waits for.

use std::process::{Child, Command, Stdio};
use std::time::Duration;

use futures::{SinkExt, StreamExt};
use tokio::net::TcpStream;
use tokio_tungstenite::tungstenite::Message as Ws;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream};
use yrs::updates::decoder::Decode;
use yrs::updates::encoder::Encode;
use yrs::{Doc, GetString, ReadTxn, StateVector, Text, Transact, Update};

const SECRET: &str = "it-collaboration-secret";
const ORIGIN: &str = "http://it.test";

struct Env {
    database: String,
    redis: String,
    api: Option<String>,
}

fn env() -> Option<Env> {
    let found = (|| {
        Some(Env {
            database: std::env::var("CAPY_IT_DATABASE_URL").ok()?,
            redis: std::env::var("CAPY_IT_REDIS_URL").ok()?,
            api: std::env::var("CAPY_IT_API_URL").ok(),
        })
    })();
    // CI runs these against a stack: there a missing variable fails, the
    // API's too (the tests that need it would skip without it).
    assert!(
        found.as_ref().is_some_and(|env| env.api.is_some())
            || std::env::var_os("CAPY_IT_REQUIRED").is_none(),
        "CAPY_IT_REQUIRED is set but CAPY_IT_DATABASE_URL, CAPY_IT_REDIS_URL or CAPY_IT_API_URL is not"
    );
    found
}

struct Server {
    child: Child,
    port: u16,
    /// A collecting server's own Redis database (`redis_db`), given back
    /// once the server is gone.
    redis: Option<RedisDb>,
}

/// The collaboration processes' heartbeat registry (`app.rs`).
const INSTANCE_REGISTRY: &str = "capy:collaboration:instances";

/// Redis databases 1-15 for collecting servers (every other server uses the
/// stack's): a fold collects nothing while another collaboration process's
/// heartbeat is in its registry (Q400, review r3 L1), and the tests run
/// servers side by side.
static REDIS_DBS: std::sync::LazyLock<std::sync::Mutex<Vec<u8>>> =
    std::sync::LazyLock::new(|| std::sync::Mutex::new((1..16).collect()));

/// A Redis database a collecting server has to itself.
struct RedisDb {
    index: u8,
    url: String,
}

impl Drop for RedisDb {
    fn drop(&mut self) {
        REDIS_DBS.lock().expect("databases").push(self.index);
    }
}

/// A free Redis database, its registry emptied (a server stopped before
/// keeps its last heartbeat there for a minute). Pub/sub crosses databases,
/// but keys the test API writes (in the stack's database 0, eviction
/// requests and the like) are not seen by a server in one of these.
async fn redis_db(env: &Env) -> RedisDb {
    let index = loop {
        if let Some(index) = REDIS_DBS.lock().expect("databases").pop() {
            break index;
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
    };
    let base = match env.redis.rsplit_once('/') {
        Some((base, db)) if db.parse::<u8>().is_ok() => base,
        _ => env.redis.as_str(),
    };
    let db = RedisDb {
        index,
        url: format!("{base}/{index}"),
    };
    let mut redis = redis_at(&db.url).await;
    let _: () = redis::AsyncCommands::del(&mut redis, INSTANCE_REGISTRY)
        .await
        .expect("registry");
    db
}

async fn redis_at(url: &str) -> redis::aio::MultiplexedConnection {
    redis::Client::open(url)
        .expect("redis url")
        .get_multiplexed_async_connection()
        .await
        .expect("redis")
}

impl Drop for Server {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        let _ = std::fs::remove_dir_all(disk_dir(self.port));
    }
}

/// A server's disk store folder, one per port (removed with the server).
fn disk_dir(port: u16) -> std::path::PathBuf {
    std::path::Path::new(env!("CARGO_TARGET_TMPDIR")).join(format!("disk-{port}"))
}

async fn start(env: &Env) -> Server {
    start_with(env, env.api.as_deref()).await
}

/// The server with `api` as its gateway (a stand-in for source rooms).
async fn start_with(env: &Env, api: Option<&str>) -> Server {
    start_configured(env, api, &[]).await
}

/// The writer recheck scaled down from production's 30 s (debug builds only),
/// for the tests that write past it, and how long they wait for it.
const RECHECKED: &[(&str, &str)] = &[("COLLABORATION_IT_RECHECK_MS", "1000")];
const PAST_RECHECK: Duration = Duration::from_millis(1100);

/// `start` with the writer recheck scaled down ([RECHECKED]).
async fn start_rechecked(env: &Env, api: Option<&str>) -> Server {
    start_configured(env, api, RECHECKED).await
}

/// The server with `api` as its gateway and `extra` settings.
async fn start_configured(env: &Env, api: Option<&str>, extra: &[(&str, &str)]) -> Server {
    let stdout = if std::env::var_os("CAPY_IT_LOGS").is_some() {
        Stdio::inherit()
    } else {
        Stdio::null()
    };
    launch(env, api, extra, stdout).await
}

/// The server, its log lines kept for the test to read (`Logs`).
async fn start_logged(env: &Env) -> (Server, Logs) {
    start_logged_with(env, &[]).await
}

/// `start_logged` with `extra` settings.
async fn start_logged_with(env: &Env, extra: &[(&str, &str)]) -> (Server, Logs) {
    start_logged_at(env, env.api.as_deref(), extra).await
}

/// `start_logged_with` with `api` as its gateway.
async fn start_logged_at(env: &Env, api: Option<&str>, extra: &[(&str, &str)]) -> (Server, Logs) {
    let mut server = launch(env, api, extra, Stdio::piped()).await;
    let logs = Logs::default();
    let stdout = server.child.stdout.take().expect("piped output");
    let lines = logs.0.clone();
    std::thread::spawn(move || {
        use std::io::BufRead;
        for line in std::io::BufReader::new(stdout)
            .lines()
            .map_while(Result::ok)
        {
            lines.lock().expect("logs").push(line);
        }
    });
    (server, logs)
}

/// A server's log lines (`start_logged`).
#[derive(Default)]
struct Logs(std::sync::Arc<std::sync::Mutex<Vec<String>>>);

impl Logs {
    /// How many lines so far hold every one of `parts`.
    fn count(&self, parts: &[&str]) -> usize {
        self.0
            .lock()
            .expect("logs")
            .iter()
            .filter(|line| parts.iter().all(|part| line.contains(part)))
            .count()
    }

    /// Whether a line holding every one of `parts` comes within 10 s.
    async fn has(&self, parts: &[&str]) -> bool {
        for _ in 0..100 {
            let found = self
                .0
                .lock()
                .expect("logs")
                .iter()
                .any(|line| parts.iter().all(|part| line.contains(part)));
            if found {
                return true;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        false
    }
}

#[allow(clippy::zombie_processes)]
async fn launch(env: &Env, api: Option<&str>, extra: &[(&str, &str)], stdout: Stdio) -> Server {
    // A free port per server, so the tests run in parallel.
    let port = std::net::TcpListener::bind(("127.0.0.1", 0))
        .and_then(|listener| listener.local_addr())
        .map(|address| address.port())
        .expect("a free port");
    let redis = if extra.contains(&("COLLABORATION_GC_COLLECT", "true")) {
        Some(redis_db(env).await)
    } else {
        None
    };
    let child = Command::new(env!("CARGO_BIN_EXE_capy-collaboration"))
        .env("DATABASE_URL", &env.database)
        .env(
            "REDIS_URL",
            redis
                .as_ref()
                .map_or(env.redis.as_str(), |db| db.url.as_str()),
        )
        .env("PORT", port.to_string())
        .env("HOST", "127.0.0.1")
        .env("COLLABORATION_SECRET", SECRET)
        .env("COLLABORATION_ALLOWED_ORIGINS", ORIGIN)
        // Without the API, projections fail and are recorded.
        .env("API_URL", api.unwrap_or("http://127.0.0.1:9"))
        .env("COLLABORATION_DEBOUNCE_MS", "200")
        .env("COLLABORATION_MAX_DEBOUNCE_MS", "1000")
        .env("COLLABORATION_PROJECTION_IDLE_MS", "60000")
        .env("APP_ENV", "test")
        // UAT's engine pool (no default in the server).
        .env("COLLABORATION_ENGINE_SAVE_PROCESSES", "1")
        .env("COLLABORATION_ENGINE_BACKGROUND_PROCESSES", "1")
        .env("COLLABORATION_ENGINE_MEMORY_LIMIT_BYTES", "3221225472")
        .env("COLLABORATION_MARKDOWN_PROCESSES", "2")
        .env("COLLABORATION_MARKDOWN_WAIT_MS", "1000")
        .env("COLLABORATION_MARKDOWN_DEADLINE_MS", "5000")
        .env("COLLABORATION_MARKDOWN_MEMORY_LIMIT_BYTES", "268435456")
        // A disk store per server (it wipes its folder at start), UAT's cap.
        .env("COLLABORATION_SOURCE_DISK_DIR", disk_dir(port))
        .env("COLLABORATION_SOURCE_DISK_BYTES", "5368709120")
        // The picture renderer's server faces, as `pnpm run fonts:picture`
        // fetches them (the image sets its own folder).
        .env(
            "COLLABORATION_PICTURE_FONTS",
            concat!(env!("CARGO_MANIFEST_DIR"), "/../picture/fonts/server"),
        )
        // The tests scale the silent window and group slack down from
        // production's, under the startup bound of two 20 s heartbeats: in a
        // debug build this only scales that bound. Nothing beats at it; the
        // clients here that beat send one every 1 s themselves.
        .env("COLLABORATION_IT_HEARTBEAT_MS", "100")
        // Memory admission (no default in the server): a share no test here
        // fills; the memory tests set their own and what used reads.
        .env("COLLABORATION_MEMORY_SHARE_BYTES", "68719476736")
        .env("COLLABORATION_MEMORY_RESERVE_BYTES", "1073741824")
        // The metrics-only secret (no default in the server).
        .env(
            "COLLABORATION_METRICS_SECRET",
            "it-collaboration-metrics-secret-0123",
        )
        .envs(extra.iter().copied())
        .stdout(stdout)
        .spawn()
        .expect("the server starts");
    for _ in 0..100 {
        if TcpStream::connect(("127.0.0.1", port)).await.is_ok() {
            return Server { child, port, redis };
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    panic!("the server did not listen");
}

async fn db(env: &Env) -> tokio_postgres::Client {
    let (client, connection) = tokio_postgres::connect(&env.database, tokio_postgres::NoTls)
        .await
        .expect("postgres");
    tokio::spawn(connection);
    client
}

/// A note owned by a fresh user; returns (user, material).
async fn note(env: &Env, text: &str) -> (String, String) {
    note_named(env, text, "m_it").await
}

/// A note whose material id starts with `prefix`.
async fn note_named(env: &Env, text: &str, prefix: &str) -> (String, String) {
    let client = db(env).await;
    let suffix = uuid_like();
    let user = format!("u_it_{suffix}");
    let material = format!("{prefix}_{suffix}");
    client
        .execute("INSERT INTO users (id, name) VALUES ($1, 'IT')", &[&user])
        .await
        .expect("user");
    let content = serde_json::json!({
        "schemaVersion": 1,
        "value": [{ "type": "p", "id": "b1", "children": [{ "text": text }] }],
    });
    client
        .execute(
            "INSERT INTO materials (id, created_by, kind, title, content) VALUES ($1, $2, 'note', 'IT', $3)",
            &[&material, &user, &content],
        )
        .await
        .expect("material");
    (user, material)
}

/// Another note of `user`'s, holding `text`.
async fn note_for(env: &Env, user: &str, text: &str) -> String {
    let material = format!("m_it_{}", uuid_like());
    let content = serde_json::json!({
        "schemaVersion": 1,
        "value": [{ "type": "p", "id": "b1", "children": [{ "text": text }] }],
    });
    db(env)
        .await
        .execute(
            "INSERT INTO materials (id, created_by, kind, title, content) VALUES ($1, $2, 'note', 'IT', $3)",
            &[&material, &user, &content],
        )
        .await
        .expect("material");
    material
}

fn uuid_like() -> String {
    // A counter too: two tests in one clock tick (100 ns on Windows) took the
    // same user id.
    static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_nanos())
        .unwrap_or(0);
    let next = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    format!("{nanos:x}{next:x}")
}

fn token(room: &str, user: &str, access: &str) -> String {
    token_for(room, user, access, 300)
}

/// A token for `room` that expires `ttl` seconds from now.
fn token_for(room: &str, user: &str, access: &str, ttl: i64) -> String {
    signed_token(room, user, access, ttl, None)
}

/// An embedded item's token, naming its note as Go does.
fn embed_token(room: &str, user: &str, note: &str) -> String {
    signed_token(room, user, "write", 300, Some(note))
}

fn signed_token(room: &str, user: &str, access: &str, ttl: i64, parent: Option<&str>) -> String {
    let mut claims = token_claims(room, user, access, ttl);
    if let Some(parent) = parent {
        claims["parent"] = parent.into();
    }
    sign_claims(&claims)
}

/// A token naming who the connection is, as Go mints one (Epo 2026-10-20):
/// the user's name alone, nothing about the device.
fn identity_token(room: &str, user: &str, access: &str, name: &str) -> String {
    let mut claims = token_claims(room, user, access, 300);
    claims["name"] = name.into();
    sign_claims(&claims)
}

/// A token offering the client id `client`.
fn token_offering(room: &str, user: &str, access: &str, client: u64) -> String {
    let mut claims = token_claims(room, user, access, 300);
    claims["clientId"] = client.into();
    sign_claims(&claims)
}

/// A write token offering `client`, issued `age` seconds ago (and valid for
/// an hour from then).
fn token_issued(room: &str, user: &str, client: u64, age: i64) -> String {
    let mut claims = token_claims(room, user, "write", 300);
    let issued = claims["iat"].as_i64().expect("iat") - age;
    claims["clientId"] = client.into();
    claims["iat"] = issued.into();
    claims["exp"] = (issued + 3600).into();
    sign_claims(&claims)
}

/// A write token offering `client` and, for a DOCX session's resident
/// layout worker, `worker` (Q219).
fn token_with_worker(room: &str, user: &str, client: u64, worker: u64) -> String {
    let mut claims = token_claims(room, user, "write", 300);
    claims["clientId"] = client.into();
    claims["workerClientId"] = worker.into();
    sign_claims(&claims)
}

fn token_claims(room: &str, user: &str, access: &str, ttl: i64) -> serde_json::Value {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_secs() as i64)
        .unwrap_or(0);
    let schema: i64 = room
        .rsplit(':')
        .next()
        .and_then(|n| n.parse().ok())
        .unwrap_or(1);
    serde_json::json!({
        "access": access, "aud": "capy-collaboration", "clientId": fresh_client_id(), "exp": now + ttl,
        "iat": now, "iss": "capy-api", "jti": format!("t_{now}_{user}"), "room": room, "schema": schema,
        "sub": user,
    })
}

/// A Yjs client id as Go mints one per token: random, 1..2^32.
fn fresh_client_id() -> u64 {
    u64::from(uuid::Uuid::new_v4().as_u128() as u32 | 1)
}

/// The client id a token offers (`clientId`); none for a junk token.
fn token_client_id(token: &str) -> Option<u64> {
    use base64::Engine;
    let payload = token.split('.').nth(1)?;
    let claims: serde_json::Value = serde_json::from_slice(
        &base64::engine::general_purpose::URL_SAFE_NO_PAD
            .decode(payload)
            .ok()?,
    )
    .ok()?;
    claims["clientId"].as_u64()
}

fn sign_claims(claims: &serde_json::Value) -> String {
    use base64::Engine;
    use base64::engine::general_purpose::URL_SAFE_NO_PAD;
    use hmac::{Hmac, Mac};
    let header = URL_SAFE_NO_PAD.encode(br#"{"alg":"HS256","typ":"JWT"}"#);
    let payload = URL_SAFE_NO_PAD.encode(claims.to_string());
    let mut mac = Hmac::<sha2::Sha256>::new_from_slice(SECRET.as_bytes()).expect("key");
    mac.update(format!("{header}.{payload}").as_bytes());
    let signature = URL_SAFE_NO_PAD.encode(mac.finalize().into_bytes());
    format!("{header}.{payload}.{signature}")
}

// ------------------------------------------------------------------ client

fn var(out: &mut Vec<u8>, mut value: u64) {
    loop {
        let byte = (value & 0x7f) as u8;
        value >>= 7;
        if value == 0 {
            out.push(byte);
            return;
        }
        out.push(byte | 0x80);
    }
}

fn read_var(bytes: &[u8], at: &mut usize) -> u64 {
    let (mut value, mut shift) = (0u64, 0);
    loop {
        let byte = bytes[*at];
        *at += 1;
        value |= u64::from(byte & 0x7f) << shift;
        if byte & 0x80 == 0 {
            return value;
        }
        shift += 7;
    }
}

fn varbytes(out: &mut Vec<u8>, bytes: &[u8]) {
    var(out, bytes.len() as u64);
    out.extend_from_slice(bytes);
}

/// The client protocol an up-to-date browser sends: the server's own
/// (`CLIENT_PROTOCOL` in `protocol.rs`).
fn client_protocol() -> u64 {
    protocol_constant("CLIENT_PROTOCOL")
}

/// A `pub const <name>: u32` of `protocol.rs`, so the tests follow a bump.
fn protocol_constant(name: &str) -> u64 {
    let prefix = format!("pub const {name}: u32 = ");
    include_str!("../src/protocol.rs")
        .lines()
        .find_map(|line| {
            line.strip_prefix(prefix.as_str())?
                .strip_suffix(';')?
                .parse()
                .ok()
        })
        .unwrap_or_else(|| panic!("{name} in protocol.rs"))
}

/// A token for a fresh session (a new Y.Doc): `token` itself, or, when a
/// session of this process already took the id it offers, the same claims
/// re-signed with a fresh id. A browser fetches a token per JOIN, so a new
/// Y.Doc never reuses another's id (the server refuses an id offered again,
/// Q213); tests reuse token strings freely.
fn session_token(token: &str) -> String {
    static TAKEN: std::sync::Mutex<std::collections::BTreeSet<u64>> =
        std::sync::Mutex::new(std::collections::BTreeSet::new());
    let Some(offered) = token_client_id(token) else {
        return token.to_owned();
    };
    let mut taken = TAKEN.lock().expect("taken ids");
    if taken.insert(offered) {
        return token.to_owned();
    }
    use base64::Engine;
    let payload = token.split('.').nth(1).expect("claims");
    let mut claims: serde_json::Value = serde_json::from_slice(
        &base64::engine::general_purpose::URL_SAFE_NO_PAD
            .decode(payload)
            .expect("base64"),
    )
    .expect("json");
    let fresh = fresh_client_id();
    taken.insert(fresh);
    claims["clientId"] = fresh.into();
    sign_claims(&claims)
}

/// A JOIN's payload for a fresh session: the room, the token and the client
/// protocol (none from a tab before the version gate), then the session's
/// client id, the one its token offers (Q213).
fn join_payload(room: &str, token: &str, protocol: Option<u64>) -> Vec<u8> {
    let token = session_token(token);
    let client = token_client_id(&token).unwrap_or(0);
    join_payload_as(room, &token, protocol, client)
}

/// A JOIN's payload naming the session's client id `client`, a new session
/// holding no stored version.
fn join_payload_as(room: &str, token: &str, protocol: Option<u64>, client: u64) -> Vec<u8> {
    join_payload_at(room, token, protocol, client, 0)
}

/// A JOIN's payload naming the session's client id and the stored version
/// it holds (in-place collection).
fn join_payload_at(
    room: &str,
    token: &str,
    protocol: Option<u64>,
    client: u64,
    version: u64,
) -> Vec<u8> {
    let mut payload = Vec::new();
    varbytes(&mut payload, room.as_bytes());
    varbytes(&mut payload, token.as_bytes());
    if let Some(protocol) = protocol {
        var(&mut payload, protocol);
        var(&mut payload, client);
        var(&mut payload, version);
    }
    payload
}

/// A JOIN's payload outside a note naming the session's client id and its
/// editing session's id (Q472), as an up-to-date browser sends it.
fn join_payload_in(room: &str, token: &str, client: u64, session: [u8; 16]) -> Vec<u8> {
    let mut payload = join_payload_as(room, token, Some(client_protocol()), client);
    var(&mut payload, 0);
    varbytes(&mut payload, &session);
    payload
}

/// A random editing session id, as a RoomProvider draws one (Q472).
fn session_id() -> [u8; 16] {
    uuid::Uuid::new_v4().into_bytes()
}

fn frame(channel: u64, kind: u8, payload: &[u8]) -> Vec<u8> {
    let mut out = Vec::new();
    var(&mut out, channel);
    out.push(kind);
    varbytes(&mut out, payload);
    out
}

fn sync(kind: u64, body: &[u8]) -> Vec<u8> {
    let mut out = Vec::new();
    var(&mut out, kind);
    varbytes(&mut out, body);
    out
}

#[derive(Debug)]
struct Msg {
    kind: u8,
    payload: Vec<u8>,
}

struct Client {
    ws: WebSocketStream<MaybeTlsStream<TcpStream>>,
    /// The channel it speaks on: a remount opens the next.
    channel: u64,
    doc: Doc,
    inbox: Vec<Msg>,
    /// Every binary frame the room sent, as received.
    received: Vec<u8>,
}

impl Client {
    async fn open(port: u16) -> Self {
        Self::open_at("127.0.0.1", port).await
    }

    async fn open_at(host: &str, port: u16) -> Self {
        let mut request = format!("ws://{host}:{port}/")
            .into_client_request()
            .expect("request");
        request
            .headers_mut()
            .insert("origin", ORIGIN.parse().expect("origin"));
        // A browser takes any frame; the server's ceiling is a whole source
        // state (tungstenite's own default is 16 MiB a frame).
        let limit = Some(sources::MAX_SOURCE_STATE_BYTES + 1024 * 1024);
        let config = tokio_tungstenite::tungstenite::protocol::WebSocketConfig::default()
            .max_frame_size(limit)
            .max_message_size(limit);
        let (ws, _) = tokio_tungstenite::connect_async_with_config(request, Some(config), false)
            .await
            .expect("connect");
        Client {
            ws,
            channel: 1,
            doc: Doc::with_options(ydoc::doc_options(0)),
            inbox: Vec::new(),
            received: Vec::new(),
        }
    }

    async fn send(&mut self, kind: u8, payload: &[u8]) {
        self.ws
            .send(Ws::Binary(frame(self.channel, kind, payload).into()))
            .await
            .expect("send");
    }

    /// Sends JOIN as a browser session does (Q213): a document that wrote
    /// nothing yet takes the token's client id; one that wrote keeps its own.
    async fn join(&mut self, room: &str, token: &str) {
        let own = self.doc.client_id();
        let fresh = self.doc.transact().state_vector().get(&own) == 0;
        let token = if fresh {
            session_token(token)
        } else {
            token.to_owned()
        };
        let token = token.as_str();
        if fresh
            && let Some(offered) = token_client_id(token)
            && offered != own.get()
        {
            let state = self
                .doc
                .transact()
                .encode_state_as_update_v1(&StateVector::default());
            let doc = Doc::with_options(ydoc::doc_options(offered));
            doc.transact_mut()
                .apply_update(Update::decode_v1(&state).expect("state"))
                .expect("apply");
            self.doc = doc;
        }
        let client = self.doc.client_id().get();
        self.send(
            0,
            &join_payload_as(room, token, Some(client_protocol()), client),
        )
        .await;
    }

    /// The session's client id (its document's).
    fn id(&self) -> u64 {
        self.doc.client_id().get()
    }

    /// Leaves its channel as a browser tab does (Q236): `unsent` when it
    /// still holds unsent edits for the document, naming its session. Later
    /// JOINs go on the next channel of the same socket.
    async fn leave(&mut self, unsent: bool) {
        let session = self.id();
        self.leave_naming(unsent, session).await;
    }

    /// A Leave naming the session `session`.
    async fn leave_naming(&mut self, unsent: bool, session: u64) {
        let mut payload = vec![u8::from(unsent)];
        var(&mut payload, session);
        self.send(3, &payload).await;
        self.channel += 1;
        self.inbox.clear();
    }

    /// Reads messages until one of `kind` arrives (applying syncs), or times out.
    async fn until(&mut self, kind: u8) -> Option<Vec<u8>> {
        if let Some(index) = self.inbox.iter().position(|m| m.kind == kind) {
            return Some(self.inbox.remove(index).payload);
        }
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        loop {
            let next = tokio::time::timeout_at(deadline, self.ws.next())
                .await
                .ok()??
                .ok()?;
            let Ws::Binary(bytes) = next else { continue };
            if let Some(found) = self.took(&bytes, kind).await {
                return Some(found);
            }
        }
    }

    /// Takes a frame the room sent: its first message of `kind` comes back,
    /// the rest wait in the inbox, and syncs apply as they arrive (waiting in
    /// the inbox only when asked for).
    async fn took(&mut self, bytes: &[u8], kind: u8) -> Option<Vec<u8>> {
        self.received.extend_from_slice(bytes);
        let mut at = 0;
        let mut found = None;
        while at < bytes.len() {
            let _channel = read_var(bytes, &mut at);
            let message_kind = bytes[at];
            at += 1;
            let len = read_var(bytes, &mut at) as usize;
            let payload = bytes[at..at + len].to_vec();
            at += len;
            if message_kind == 5 {
                self.on_sync(&payload).await;
                if kind != 5 {
                    continue;
                }
            }
            if message_kind == kind && found.is_none() {
                found = Some(payload);
            } else {
                self.inbox.push(Msg {
                    kind: message_kind,
                    payload,
                });
            }
        }
        found
    }

    /// Reads (applying syncs) until `check` holds, for up to 5 s.
    async fn settle(&mut self, check: impl Fn(&Self) -> bool) -> bool {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        while !check(self) {
            // A long setup can leave a control frame ahead of the sync.
            // Keep the original deadline while tungstenite answers pings.
            let bytes = match tokio::time::timeout_at(deadline, self.ws.next()).await {
                Ok(Some(Ok(Ws::Binary(bytes)))) => bytes,
                Ok(Some(Ok(Ws::Ping(_) | Ws::Pong(_)))) => continue,
                _ => return check(self),
            };
            self.received.extend_from_slice(&bytes);
            let mut at = 0;
            while at < bytes.len() {
                let _channel = read_var(&bytes, &mut at);
                let kind = bytes[at];
                at += 1;
                let len = read_var(&bytes, &mut at) as usize;
                let payload = bytes[at..at + len].to_vec();
                at += len;
                if kind == 5 {
                    self.on_sync(&payload).await;
                } else {
                    self.inbox.push(Msg { kind, payload });
                }
            }
        }
        true
    }

    async fn on_sync(&mut self, payload: &[u8]) {
        let mut at = 0;
        let kind = read_var(payload, &mut at);
        let len = read_var(payload, &mut at) as usize;
        let body = payload[at..at + len].to_vec();
        if kind == 0 {
            let sv = StateVector::decode_v1(&body).expect("sv");
            let diff = self.doc.transact().encode_state_as_update_v1(&sv);
            self.send(5, &sync(1, &diff)).await;
        } else {
            self.doc
                .transact_mut()
                .apply_update(Update::decode_v1(&body).expect("update"))
                .expect("apply");
        }
    }

    /// What an editor does when the room refuses its document: a fresh
    /// document joins on a new channel of the same socket, and syncs.
    async fn remount(&mut self, room: &str, token: &str) {
        self.channel += 1;
        self.doc = Doc::with_options(ydoc::doc_options(0));
        self.inbox.clear();
        self.joined(room, token).await;
    }

    /// Joins and syncs; returns the JOINED access byte.
    async fn joined(&mut self, room: &str, token: &str) -> u8 {
        self.join(room, token).await;
        let joined = self.until(1).await.expect("joined");
        let sv = self.doc.transact().state_vector().encode_v1();
        self.send(5, &sync(0, &sv)).await;
        joined[0]
    }

    fn text(&self) -> String {
        let root = self.doc.get_or_insert_text("content");
        let txn = self.doc.transact();
        root.get_string(&txn)
    }

    /// Appends text to the first block (an XmlText inside `content`).
    async fn type_text(&mut self, text: &str) {
        let update = self.typed(text);
        self.send(5, &sync(2, &update)).await;
    }

    /// Inserts `text` at `index` of the first block.
    async fn type_at(&mut self, index: u32, text: &str) {
        let before = self.doc.transact().state_vector();
        {
            let root = self.doc.get_or_insert_text("content");
            let mut txn = self.doc.transact_mut();
            let block = root
                .diff(&txn, yrs::types::text::YChange::identity)
                .into_iter()
                .find_map(|chunk| match chunk.insert {
                    yrs::Out::YXmlText(block) => Some(block),
                    _ => None,
                })
                .expect("a block");
            block.insert(&mut txn, index, text);
        }
        let update = self.doc.transact().encode_state_as_update_v1(&before);
        self.send(5, &sync(2, &update)).await;
    }

    /// Inserts Slate blocks at `index` of the note, as a paste does.
    async fn insert_blocks(&mut self, index: u32, blocks: &[serde_json::Value]) {
        let before = self.doc.transact().state_vector();
        {
            let root = self.doc.get_or_insert_text("content");
            let root = yrs::branch::BranchPtr::from(root.as_ref() as &yrs::branch::Branch);
            notes::slate_yjs::insert_nodes(&mut self.doc.transact_mut(), root, index, blocks);
        }
        let update = self.doc.transact().encode_state_as_update_v1(&before);
        self.send(5, &sync(2, &update)).await;
    }

    /// The top-level block with this id, as Slate JSON.
    fn block(&self, id: &str) -> Option<serde_json::Value> {
        notes::plate::value(&self.doc.transact())
            .expect("projection")
            .into_iter()
            .find(|block| block["id"] == id)
    }

    /// The next stateless message of `kind`, and the others read before it.
    async fn stateless(&mut self, kind: &str) -> (serde_json::Value, Vec<serde_json::Value>) {
        let mut before = Vec::new();
        loop {
            let message: serde_json::Value =
                serde_json::from_str(&text_payload(&self.until(9).await.expect("stateless")))
                    .expect("json");
            if message["type"] == kind {
                return (message, before);
            }
            before.push(message);
        }
    }

    /// An update typing `text` into the first block, not sent.
    fn typed(&mut self, text: &str) -> Vec<u8> {
        let before = self.doc.transact().state_vector();
        {
            let root = self.doc.get_or_insert_text("content");
            let mut txn = self.doc.transact_mut();
            let diff = root.diff(&txn, yrs::types::text::YChange::identity);
            let block = diff
                .into_iter()
                .find_map(|chunk| match chunk.insert {
                    yrs::Out::YXmlText(block) => Some(block),
                    _ => None,
                })
                .expect("a block");
            let len = block.len(&txn);
            block.insert(&mut txn, len, text);
        }
        self.doc.transact().encode_state_as_update_v1(&before)
    }

    fn block_text(&self) -> String {
        let root = self.doc.get_or_insert_text("content");
        let txn = self.doc.transact();
        root.diff(&txn, yrs::types::text::YChange::identity)
            .into_iter()
            .find_map(|chunk| match chunk.insert {
                yrs::Out::YXmlText(block) => Some(block.get_string(&txn)),
                _ => None,
            })
            .unwrap_or_default()
    }
}

fn text_payload(payload: &[u8]) -> String {
    let mut at = 0;
    let len = read_var(payload, &mut at) as usize;
    String::from_utf8(payload[at..at + len].to_vec()).expect("utf8")
}

// ------------------------------------------------------------------- tests

#[tokio::test]
async fn two_clients_converge_without_echo_and_the_store_appends_a_row() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, material) = note(&env, "hello").await;
    let room = format!("material:{material}:schema:1");
    let mut a = Client::open(server.port).await;
    let mut b = Client::open(server.port).await;
    assert_eq!(a.joined(&room, &token(&room, &user, "write")).await, 1);
    assert_eq!(b.joined(&room, &token(&room, &user, "write")).await, 1);
    // Both receive the bootstrapped note.
    assert!(a.settle(|c| c.block_text() == "hello").await);
    assert!(b.settle(|c| c.block_text() == "hello").await);

    a.type_text(" world").await;
    // A hears its ACK, not its own update.
    let ack = a.until(6).await.expect("ack");
    assert!(!ack.is_empty());
    assert!(
        b.settle(|c| c.block_text() == "hello world").await,
        "{}",
        b.block_text()
    );

    // A receipt answers once the store committed.
    let request = serde_json::json!({ "id": "r1", "type": "checkpoint-request" }).to_string();
    let mut payload = Vec::new();
    varbytes(&mut payload, request.as_bytes());
    a.send(9, &payload).await;
    let receipt = loop {
        let message = text_payload(&a.until(9).await.expect("stateless"));
        if message.contains("checkpoint-persisted") {
            break message;
        }
    };
    assert!(receipt.contains("\"r1\""), "{receipt}");
    let client = db(&env).await;
    let rows: i64 = client
        .query_one(
            "SELECT count(*) FROM material_yjs_updates WHERE material_id=$1",
            &[&material],
        )
        .await
        .expect("rows")
        .get(0);
    assert!(rows >= 1);
    let _ = a.text();
}

#[tokio::test]
async fn a_reopened_room_replays_its_log_and_folds_it_once_empty() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, material) = note(&env, "base").await;
    let room = format!("material:{material}:schema:1");
    {
        let mut a = Client::open(server.port).await;
        a.joined(&room, &token(&room, &user, "write")).await;
        assert!(a.settle(|c| c.block_text() == "base").await);
        a.type_text(" plus").await;
        a.until(6).await;
        tokio::time::sleep(Duration::from_millis(1500)).await;
    }
    // The room unloads after its last channel left and folds its log.
    tokio::time::sleep(Duration::from_millis(1500)).await;
    let client = db(&env).await;
    let rows: i64 = client
        .query_one(
            "SELECT log_rows FROM material_yjs_documents WHERE material_id=$1",
            &[&material],
        )
        .await
        .expect("row")
        .get::<_, i32>(0)
        .into();
    assert_eq!(rows, 0);
    // The in-place collection is off by default: no fold stored a window.
    assert_eq!(windows(&env, &material).await, 0);
    let mut c = Client::open(server.port).await;
    c.joined(&room, &token(&room, &user, "write")).await;
    assert!(
        c.settle(|c| c.block_text() == "base plus").await,
        "{}",
        c.block_text()
    );
}

/// How many window snapshots a material's folds keep.
async fn windows(env: &Env, material: &str) -> i64 {
    db(env)
        .await
        .query_one(
            "SELECT count(*) FROM material_yjs_windows WHERE material_id=$1",
            &[&material],
        )
        .await
        .expect("windows")
        .get(0)
}

/// Asks for a receipt and waits for the one naming `id` (other members'
/// receipts reach every channel).
async fn persisted(client: &mut Client, id: &str) {
    checkpoint_requested(client, id).await;
    checkpoint_persisted(client, id).await;
}

/// Asks the room to store now, under checkpoint `id`.
async fn checkpoint_requested(client: &mut Client, id: &str) {
    let request = serde_json::json!({ "id": id, "type": "checkpoint-request" }).to_string();
    let mut payload = Vec::new();
    varbytes(&mut payload, request.as_bytes());
    client.send(9, &payload).await;
}

/// Waits for checkpoint `id`'s receipt.
async fn checkpoint_persisted(client: &mut Client, id: &str) {
    loop {
        let (receipt, _) = client.stateless("checkpoint-persisted").await;
        if receipt["checkpointIds"]
            .as_array()
            .is_some_and(|ids| ids.iter().any(|known| known == id))
        {
            return;
        }
    }
}

/// Waits up to 10 s for a material's log to be folded (empty).
async fn log_folded(env: &Env, material: &str) -> bool {
    let client = db(env).await;
    for _ in 0..100 {
        let rows: i32 = client
            .query_one(
                "SELECT log_rows FROM material_yjs_documents WHERE material_id=$1",
                &[&material],
            )
            .await
            .expect("row")
            .get(0);
        if rows == 0 {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    false
}

/// Whether the stored base holds `unit` collected (no row folded since
/// counts).
async fn collected_in_base(env: &Env, material: &str, unit: yrs::ID) -> bool {
    let state: Vec<u8> = db(env)
        .await
        .query_one(
            "SELECT state FROM material_yjs_documents WHERE material_id=$1",
            &[&material],
        )
        .await
        .expect("base")
        .get(0);
    let doc = Doc::with_options(ydoc::doc_options(0));
    doc.transact_mut()
        .apply_update(Update::decode_v1(&state).expect("base decodes"))
        .expect("base applies");
    collected_in(&doc, unit)
}

/// Whether `doc` holds `unit` collected.
fn collected_in(doc: &Doc, unit: yrs::ID) -> bool {
    matches!(
        doc.transact().store().get_block_range(&unit),
        Some((_, None))
    )
}

/// The material's stored version.
async fn stored_version(env: &Env, material: &str) -> i64 {
    db(env)
        .await
        .query_one(
            "SELECT stored_version FROM material_yjs_documents WHERE material_id=$1",
            &[&material],
        )
        .await
        .expect("document")
        .get(0)
}

/// The material's `collected_window`: the window version of its latest
/// collection.
async fn collected_window(env: &Env, material: &str) -> i64 {
    db(env)
        .await
        .query_one(
            "SELECT collected_window FROM material_yjs_documents WHERE material_id=$1",
            &[&material],
        )
        .await
        .expect("document")
        .get(0)
}

/// The server with the collection on and `extra` settings.
async fn start_collecting(env: &Env, extra: &[(&str, &str)]) -> Server {
    let mut settings = vec![("COLLABORATION_GC_COLLECT", "true")];
    settings.extend_from_slice(extra);
    start_configured(env, env.api.as_deref(), &settings).await
}

/// An editor's Undo over the edits `doc` makes with `origin`.
fn own_undo(doc: &Doc, origin: &str) -> yrs::undo::UndoManager<()> {
    let mut undo = yrs::undo::UndoManager::with_options(yrs::undo::Options {
        capture_timeout_millis: 0,
        tracked_origins: std::collections::HashSet::from([yrs::Origin::from(origin)]),
        ..Default::default()
    });
    undo.expand_scope(doc, &doc.get_or_insert_text("content"));
    undo
}

/// The note's first block (an XmlText inside `content`), read with no
/// transaction open (taking the root may write).
fn first_block(doc: &Doc) -> yrs::XmlTextRef {
    let root = doc.get_or_insert_text("content");
    root.diff(&doc.transact(), yrs::types::text::YChange::identity)
        .into_iter()
        .find_map(|chunk| match chunk.insert {
            yrs::Out::YXmlText(block) => Some(block),
            _ => None,
        })
        .expect("a block")
}

/// Removes `len` units at `index` of the first block in a transaction with
/// `origin` (an editor's own edit, which its Undo tracks).
fn remove_as(doc: &Doc, origin: &str, index: u32, len: u32) {
    let block = first_block(doc);
    block.remove_range(&mut doc.transact_mut_with(origin), index, len);
}

/// Inserts `text` at `index` of the first block, without sending it.
fn insert_unsent(doc: &Doc, index: u32, text: &str) {
    let block = first_block(doc);
    block.insert(&mut doc.transact_mut(), index, text);
}

impl Client {
    /// Acknowledges the room's latest stored version (the room counts it at
    /// most at its own), as a tab holding everything it heard does.
    async fn ack_all(&mut self) {
        self.ack_version(i64::MAX).await;
    }

    /// The unit at visible `index` of the first block.
    fn unit_at(&self, index: u32) -> yrs::ID {
        let block = first_block(&self.doc);
        let _txn = self.doc.transact();
        let mut next = yrs::branch::BranchPtr::from(block.as_ref() as &yrs::branch::Branch).start();
        let mut left = index;
        while let Some(item) = next {
            if !item.is_deleted() && item.is_countable() {
                if left < item.len() {
                    return yrs::ID::new(item.id().client, item.id().clock + left);
                }
                left -= item.len();
            }
            next = item.right();
        }
        panic!("no unit at {index}");
    }
}

/// A tab with its own document `doc` joining `room` again on a new socket
/// (its token offering the document's client id), naming `version`, and
/// syncing: what it typed while away goes in its step 2.
async fn returning(port: u16, doc: Doc, room: &str, user: &str, version: u64) -> Client {
    let mut client = Client::open(port).await;
    let id = doc.client_id().get();
    client.doc = doc;
    client
        .rejoin_at(room, &token_offering(room, user, "write", id), version)
        .await;
    client
}

/// A fresh tab with an offered client id, joined (naming no version) and
/// synced.
async fn tab(port: u16, room: &str, user: &str) -> Client {
    let mut client = Client::open(port).await;
    let id = fresh_client_id();
    client.doc = Doc::with_options(ydoc::doc_options(id));
    client
        .rejoin_at(room, &token_offering(room, user, "write", id), 0)
        .await;
    client
}

/// The in-place collection at a room's folds (switch on, every store folds),
/// with its sessions: while the room stays open, a fold whose window holds a
/// run that an ended session deleted collects the run's middle items, but
/// not a deletion inside a run that a counted session's Undo may restore
/// (held), in the stored base and in the open room's own document (Q401). A
/// tab joining then loads the collected state; the open tab, which keeps its
/// tombstones, and the joined one type next to the run's edge and converge;
/// the counted tab's Undo restores the letter, and the next load holds it
/// all. Fails if nothing is collected, stored or live, or if the held
/// deletion is (the restored letter is then lost).
#[tokio::test]
async fn folds_collect_the_stored_and_open_documents_and_an_undo_after_them_restores_the_text() {
    let Some(env) = env() else { return };
    let (server, logs) = start_logged_with(
        &env,
        &[
            ("COLLABORATION_GC_COLLECT", "true"),
            ("COLLABORATION_FOLD_MAX_ROWS", "1"),
        ],
    )
    .await;
    let (user, material) = note(&env, "base").await;
    let room = format!("material:{material}:schema:1");
    let mut a = tab(server.port, &room, &user).await;
    let mut b = tab(server.port, &room, &user).await;
    assert!(a.settle(|c| c.block_text() == "base").await);
    let mut undo = own_undo(&a.doc, "a");
    // "rtpq", then "s" and "X" typed inside it: items nothing names (the
    // collection takes whole items).
    a.write(|doc| {
        insert_unsent(doc, 4, "rtpq");
        insert_unsent(doc, 5, "s");
        insert_unsent(doc, 8, "X");
    })
    .await;
    persisted(&mut a, "typed").await;
    assert!(log_folded(&env, &material).await);
    a.ack_all().await;
    let (s, x) = (a.unit_at(5), a.unit_at(8));
    // A deletes X, which its Undo may restore.
    a.write(|doc| remove_as(doc, "a", 8, 1)).await;
    persisted(&mut a, "x").await;
    assert!(log_folded(&env, &material).await);
    a.ack_all().await;
    // B deletes the other letters around it; its session then ends.
    assert!(b.settle(|c| c.block_text() == "baserstpq").await);
    b.write(|doc| remove_as(doc, "b", 4, 5)).await;
    persisted(&mut b, "cut").await;
    assert!(log_folded(&env, &material).await);
    b.leave(false).await;
    a.ack_all().await;
    // A types; once it has acknowledged B's cut, a fold's window holds it.
    for mark in ["!", "?"] {
        a.type_at(0, mark).await;
        persisted(&mut a, mark).await;
        assert!(log_folded(&env, &material).await);
        a.ack_all().await;
    }
    assert!(
        collected_in_base(&env, &material, s).await,
        "the ended session's run kept its middle"
    );
    assert!(
        !collected_in_base(&env, &material, x).await,
        "a deletion a counted session may undo was collected"
    );
    // The open room collected its own document too: a tab joining loads it.
    assert!(logs.has(&["live document collected", &material]).await);
    let mut joined = tab(server.port, &room, &user).await;
    assert!(joined.settle(|c| c.block_text() == "?!base").await);
    assert!(
        collected_in(&joined.doc, s),
        "a joining tab got the open room's uncollected document"
    );
    assert!(!collected_in(&joined.doc, x));
    // A (holding the tombstones) and the joined tab type at the end, after
    // q, the last deleted letter (an edge both keep).
    a.type_at(6, "w").await;
    assert!(joined.settle(|c| c.block_text() == "?!basew").await);
    joined.type_at(7, "v").await;
    assert!(a.settle(|c| c.block_text() == "?!basewv").await);
    // A's Undo brings X back, naming X itself and "p", the edge of B's run.
    a.write(|_| assert!(undo.undo_blocking())).await;
    assert_eq!(a.block_text(), "?!baseXwv");
    assert!(
        joined.settle(|c| c.block_text() == "?!baseXwv").await,
        "{}",
        joined.block_text()
    );
    persisted(&mut a, "undo").await;
    assert!(log_folded(&env, &material).await);
    drop((a, joined));
    wait_unloaded(server.port).await;
    let mut fresh = Client::open(server.port).await;
    fresh.joined(&room, &token(&room, &user, "write")).await;
    assert!(
        fresh.settle(|c| c.block_text() == "?!baseXwv").await,
        "{}",
        fresh.block_text()
    );
}

/// Q443 (Epo 2026-10-27, gc_views seed 8462): a session holds only the
/// deletions new to the room, so a tab that deleted offline a letter
/// another tab then deleted first, in a run it cut, holds nothing once it
/// sends; with the cutting tab's session ended, a fold collects the run's
/// middle, and the first tab's Undo restores its letter anchored on that
/// collected history. The room answers the Undo's update late
/// (`collaboration-late`) instead of applying it; the tab's late merge (the
/// late-merge crate, as the browser runs it) places it on the room's current
/// document from a new session, and a reload shows the letter. Fails if the
/// room applies the update (the letter integrates as collected, lost).
#[tokio::test]
async fn an_update_naming_collected_history_is_answered_late_and_merged() {
    let Some(env) = env() else { return };
    let server = start_collecting(&env, &[("COLLABORATION_FOLD_MAX_ROWS", "1")]).await;
    collected_history_answered_late(&env, &server, Back::Live).await;
}

/// The same, with the tab away while the room unloads: it undoes offline
/// and comes back raw, and the next room life, loading the collection's
/// window with the document, answers its step 2 late. Q446 tells collected
/// history (inside that window's deletions) from what yrs dropped under a
/// block deleted since, so this fails if the loaded room reads the
/// collected letter as the latter and applies the Undo.
#[tokio::test]
async fn an_update_naming_collected_history_is_answered_late_after_a_reload() {
    let Some(env) = env() else { return };
    let server = start_collecting(&env, &[("COLLABORATION_FOLD_MAX_ROWS", "1")]).await;
    collected_history_answered_late(&env, &server, Back::Reload).await;
}

/// Q449 (Epo 2026-10-27): the open room's live pass of the collecting fold is
/// refused (debug builds: a material whose id holds `capy-it-refuse-live`),
/// so the room would keep the letter its stored copy collected and admit an
/// update anchored on it. It drain-closes instead: the tab's channel closes
/// as the room is reset, the room unloads, and the next room, loading the
/// collected copy, answers the tab's Undo (its step 2 on coming back) late.
/// Fails if a refused live pass leaves the room open.
#[tokio::test]
async fn a_refused_live_collection_drain_closes_its_room() {
    let Some(env) = env() else { return };
    let server = start_collecting(&env, &[("COLLABORATION_FOLD_MAX_ROWS", "1")]).await;
    collected_history_answered_late(&env, &server, Back::Closed("capy-it-refuse-live")).await;
}

/// Q449: the same with the live pass panicking (`capy-it-panic-live`).
#[tokio::test]
async fn a_panicking_live_collection_drain_closes_its_room() {
    let Some(env) = env() else { return };
    let server = start_collecting(&env, &[("COLLABORATION_FOLD_MAX_ROWS", "1")]).await;
    collected_history_answered_late(&env, &server, Back::Closed("capy-it-panic-live")).await;
}

/// How the undoing tab of `collected_history_answered_late` reaches the room.
#[derive(Clone, Copy, PartialEq)]
enum Back {
    /// Connected: its Undo goes live.
    Live,
    /// Away while the room unloads: its Undo goes as its step 2.
    Reload,
    /// Closed by the room's drain-close after a failed live pass (Q449; the
    /// material id holds the debug hook), then as `Reload`.
    Closed(&'static str),
}

/// `an_update_naming_collected_history_is_answered_late_and_merged`, the tab
/// coming back as `back` says.
async fn collected_history_answered_late(env: &Env, server: &Server, back: Back) {
    let prefix = match back {
        Back::Closed(hook) => hook,
        Back::Live | Back::Reload => "m_it",
    };
    let (user, material) = note_named(env, "base", prefix).await;
    let room = format!("material:{material}:schema:1");
    let mut a = tab(server.port, &room, &user).await;
    let mut b = tab(server.port, &room, &user).await;
    assert!(a.settle(|c| c.block_text() == "base").await);
    let mut undo = own_undo(&a.doc, "a");
    // "rtpq", then "s" and "X" typed inside it: items nothing names.
    a.write(|doc| {
        insert_unsent(doc, 4, "rtpq");
        insert_unsent(doc, 5, "s");
        insert_unsent(doc, 8, "X");
    })
    .await;
    persisted(&mut a, "typed").await;
    assert!(log_folded(env, &material).await);
    a.ack_all().await;
    let x = a.unit_at(8);
    // A deletes X and keeps it unsent; B cuts the run around it, X too,
    // and its session ends.
    remove_as(&a.doc, "a", 8, 1);
    assert!(b.settle(|c| c.block_text() == "baserstpXq").await);
    b.write(|doc| remove_as(doc, "b", 4, 6)).await;
    persisted(&mut b, "cut").await;
    assert!(log_folded(env, &material).await);
    b.leave(false).await;
    // A sends its deletion, which the room holds already: its session
    // holds nothing. Once A acknowledged the cut, a fold collects the
    // run's middle.
    assert!(a.settle(|c| c.block_text() == "base").await);
    for mark in ["!", "?"] {
        a.type_at(0, mark).await;
        persisted(&mut a, mark).await;
        assert!(log_folded(env, &material).await);
        a.ack_all().await;
    }
    assert!(collected_in_base(env, &material, x).await);
    // A's Undo restores X, naming the collected X: answered late, live or
    // as the step 2 of A coming back to the room's next life.
    if let Back::Closed(_) = back {
        let closed = a.until(4).await.expect("the room closes the tab's channel");
        let closed = String::from_utf8_lossy(&closed);
        assert!(closed.contains("being reset"), "{closed}");
    }
    if back != Back::Live {
        let version = stored_version(env, &material).await as u64;
        let doc = a.doc.clone();
        drop(a);
        wait_unloaded(server.port).await;
        assert!(undo.undo_blocking());
        a = returning(server.port, doc, &room, &user, version).await;
    } else {
        a.write(|_| assert!(undo.undo_blocking())).await;
    }
    assert_eq!(a.block_text(), "?!baseX");
    let refusal = a.until(2).await.expect("the room answers the update");
    assert_eq!(text_payload(&refusal), "collaboration-late");
    // The late merge: A's document onto the room's current one, sent from
    // a new session of A's user.
    let mut merged_by = tab(server.port, &room, &user).await;
    assert!(merged_by.settle(|c| c.block_text() == "?!base").await);
    let old = a
        .doc
        .transact()
        .encode_state_as_update_v1(&StateVector::default());
    let current = merged_by
        .doc
        .transact()
        .encode_state_as_update_v1(&StateVector::default());
    let merged = late_merge::merge(&old, &current).expect("the late merge");
    merged_by
        .write(|doc| {
            doc.transact_mut()
                .apply_update(Update::decode_v1(&merged.update).expect("merged"))
                .expect("apply");
        })
        .await;
    assert_eq!(merged_by.block_text(), "?!baseX");
    persisted(&mut merged_by, "merged").await;
    drop((a, merged_by));
    wait_unloaded(server.port).await;
    let mut fresh = Client::open(server.port).await;
    fresh.joined(&room, &token(&room, &user, "write")).await;
    assert!(
        fresh.settle(|c| c.block_text() == "?!baseX").await,
        "{}",
        fresh.block_text()
    );
}

/// A tab away from the room holds the window back at the version it
/// acknowledged: it drops and types offline after a letter in the middle of
/// a run that another session then deletes before it leaves; the
/// folds after that (each store's while the room stays open, or the unload
/// fold's) keep that letter, deleted after the window, so the tab's draft
/// lands when it returns and the next load holds it. Fails if a fold's
/// window passes the away tab (its draft names a collected letter and is
/// lost on load).
async fn an_away_tab_holds_the_window_back(env: &Env, server: &Server, every_store_folds: bool) {
    let (user, material) = note(env, "base").await;
    let room = format!("material:{material}:schema:1");
    let mut t = tab(server.port, &room, &user).await;
    let mut b = tab(server.port, &room, &user).await;
    assert!(b.settle(|c| c.block_text() == "base").await);
    // "wz", then "x" typed between: an item nothing names.
    b.write(|doc| {
        insert_unsent(doc, 4, "wz");
        insert_unsent(doc, 5, "x");
    })
    .await;
    persisted(&mut b, "typed").await;
    // T writes too, so its session has a row and counts in the next room
    // life (one that never wrote counts only in its own).
    assert!(t.settle(|c| c.block_text() == "basewxz").await);
    t.type_at(7, "~").await;
    persisted(&mut t, "own").await;
    t.ack_all().await;
    b.ack_all().await;
    // T drops (no Leave: its session still counts) and types after x.
    let doc = t.doc.clone();
    drop(t);
    insert_unsent(&doc, 6, "T");
    // B deletes the three letters and leaves (the room unloads; the next
    // life loads T's session from its row).
    assert!(b.settle(|c| c.block_text() == "basewxz~").await);
    b.write(|doc| remove_as(doc, "b", 4, 3)).await;
    persisted(&mut b, "cut").await;
    b.leave(false).await;
    // C stores twice, acknowledging each: B's cut would be in a window that
    // ignored T.
    let mut c = tab(server.port, &room, &user).await;
    assert!(c.settle(|c| c.block_text() == "base~").await);
    c.ack_all().await;
    for mark in ["!", "?"] {
        c.type_at(0, mark).await;
        persisted(&mut c, mark).await;
        assert!(!every_store_folds || log_folded(env, &material).await);
        c.ack_all().await;
    }
    // The room unloads with T still away, and folds.
    c.leave(false).await;
    wait_unloaded(server.port).await;
    assert!(log_folded(env, &material).await);
    // T returns: its draft lands.
    let mut t = returning(server.port, doc, &room, &user, 3).await;
    assert!(
        t.settle(|c| c.block_text() == "?!baseT~").await,
        "{}",
        t.block_text()
    );
    persisted(&mut t, "back").await;
    t.leave(false).await;
    wait_unloaded(server.port).await;
    let mut fresh = Client::open(server.port).await;
    fresh.joined(&room, &token(&room, &user, "write")).await;
    assert!(
        fresh.settle(|c| c.block_text() == "?!baseT~").await,
        "{}",
        fresh.block_text()
    );
}

/// `an_away_tab_holds_the_window_back` with every store folding while the
/// room is open.
#[tokio::test]
async fn an_away_tab_holds_the_open_rooms_folds_back() {
    let Some(env) = env() else { return };
    let server = start_collecting(&env, &[("COLLABORATION_FOLD_MAX_ROWS", "1")]).await;
    an_away_tab_holds_the_window_back(&env, &server, true).await;
}

/// `an_away_tab_holds_the_window_back` with the room folding only when it
/// unloads.
#[tokio::test]
async fn an_away_tab_holds_the_unload_fold_back() {
    let Some(env) = env() else { return };
    let server = start_collecting(&env, &[]).await;
    an_away_tab_holds_the_window_back(&env, &server, false).await;
}

/// The unload fold keeps what a tab away from the room may still undo
/// (switch on, folds only at unload): the tab dropped without a Leave, so
/// its session counts and holds its deletion; the next life's unload fold,
/// whose window holds another session's deleted run around that deletion,
/// collects the run's middle items but not the deletion, and the tab's Undo
/// once it returns restores the letter. Fails if the unload fold holds
/// nothing (the letter is lost on load).
#[tokio::test]
async fn an_unload_fold_keeps_what_an_away_tab_may_undo() {
    let Some(env) = env() else { return };
    let server = start_collecting(&env, &[]).await;
    let (user, material) = note(&env, "base").await;
    let room = format!("material:{material}:schema:1");
    let mut a = tab(server.port, &room, &user).await;
    let mut b = tab(server.port, &room, &user).await;
    assert!(a.settle(|c| c.block_text() == "base").await);
    let mut undo = own_undo(&a.doc, "a");
    // "rtpq", then "s" and "X" typed inside it: items nothing names (the
    // collection takes whole items).
    a.write(|doc| {
        insert_unsent(doc, 4, "rtpq");
        insert_unsent(doc, 5, "s");
        insert_unsent(doc, 8, "X");
    })
    .await;
    persisted(&mut a, "typed").await;
    let (s, x) = (a.unit_at(5), a.unit_at(8));
    a.write(|doc| remove_as(doc, "a", 8, 1)).await;
    persisted(&mut a, "x").await;
    assert!(b.settle(|c| c.block_text() == "baserstpq").await);
    b.write(|doc| remove_as(doc, "b", 4, 5)).await;
    persisted(&mut b, "cut").await;
    b.leave(false).await;
    assert!(a.settle(|c| c.block_text() == "base").await);
    a.ack_all().await;
    // A drops; the first unload stores the first window candidate.
    let doc = a.doc.clone();
    drop(a);
    wait_unloaded(server.port).await;
    assert!(log_folded(&env, &material).await);
    // A comes back, types and drops again: this unload's window holds B's cut.
    let mut a = returning(server.port, doc, &room, &user, 4).await;
    assert!(a.settle(|c| c.block_text() == "base").await);
    a.type_at(0, "!").await;
    persisted(&mut a, "bang").await;
    a.ack_all().await;
    let doc = a.doc.clone();
    drop(a);
    wait_unloaded(server.port).await;
    assert!(log_folded(&env, &material).await);
    assert!(
        collected_in_base(&env, &material, s).await,
        "the unload fold kept the ended session's run whole"
    );
    assert!(
        !collected_in_base(&env, &material, x).await,
        "the unload fold collected a deletion an away tab may undo"
    );
    // A returns and undoes its deletion.
    let mut a = returning(server.port, doc, &room, &user, 5).await;
    assert!(a.settle(|c| c.block_text() == "!base").await);
    a.write(|_| assert!(undo.undo_blocking())).await;
    persisted(&mut a, "undo").await;
    a.leave(false).await;
    wait_unloaded(server.port).await;
    let mut fresh = Client::open(server.port).await;
    fresh.joined(&room, &token(&room, &user, "write")).await;
    assert!(
        fresh.settle(|c| c.block_text() == "!baseX").await,
        "{}",
        fresh.block_text()
    );
}

/// The live agent Undo after a fold that collects (switch on, every store
/// folds): what an agent step deleted is held (`sessions.rs`, Q385), so a
/// fold whose window holds the deletion keeps it, and the Undo, which
/// re-creates each deleted item naming the item itself, restores the whole
/// text and the next load holds it. A fourth writer's cut run makes the
/// folds discard something, and the open room, which keeps the agent step,
/// keeps its own document whole meanwhile (Q401: a reload of it would drop
/// the deleted text the step's Undo restores). Fails if the folds do not
/// hold the agent step's deletions (the middle writer's letter is collected
/// and lost on load), or if the open room collects its document while it
/// keeps the step (the Undo restores no text).
#[tokio::test]
async fn an_agent_undo_after_a_collecting_fold_restores_the_text() {
    let Some(env) = env() else { return };
    let server = start_collecting(&env, &[("COLLABORATION_FOLD_MAX_ROWS", "1")]).await;
    let (user, material) = note(&env, "base").await;
    let room = format!("material:{material}:schema:1");
    let mut a = tab(server.port, &room, &user).await;
    // Three writers type a, c, then b between them (three items, the middle
    // one named by nothing), each leaving after its store (kept open: a
    // socket closed with unread messages may lose its Leave).
    let mut middle = None;
    let mut writers = Vec::new();
    for (at, letter, before) in [(4, "a", "base"), (5, "c", "basea"), (5, "b", "baseac")] {
        let mut writer = tab(server.port, &room, &user).await;
        assert!(writer.settle(|c| c.block_text() == before).await);
        writer.type_at(at, letter).await;
        persisted(&mut writer, letter).await;
        assert!(log_folded(&env, &material).await);
        writer.leave(false).await;
        middle = Some(yrs::ID::new(writer.doc.client_id(), 0));
        writers.push(writer);
    }
    let middle = middle.expect("the middle letter");
    // The fourth types "xz" and "y" between in front, cuts them and leaves.
    let mut cutter = tab(server.port, &room, &user).await;
    assert!(cutter.settle(|c| c.block_text() == "baseabc").await);
    cutter
        .write(|doc| {
            insert_unsent(doc, 0, "xz");
            insert_unsent(doc, 1, "y");
        })
        .await;
    persisted(&mut cutter, "xyz").await;
    assert!(log_folded(&env, &material).await);
    let y = cutter.unit_at(1);
    cutter.write(|doc| remove_as(doc, "c", 0, 3)).await;
    persisted(&mut cutter, "cut").await;
    assert!(log_folded(&env, &material).await);
    cutter.leave(false).await;
    writers.push(cutter);
    assert!(a.settle(|c| c.block_text() == "baseabc").await);
    a.ack_all().await;
    let (edit, undo) = (format!("e_{material}"), format!("u_{material}"));
    let (status, receipt) = internal(
        server.port,
        "/internal/documents/edit",
        &serde_json::json!({
            "actorUserId": user,
            "commands": [{ "type": "replace_text", "blockId": "b1", "expectedText": "abc", "text": "Z" }],
            "operation": { "id": edit, "requestHash": edit },
            "room": room,
            "target": { "id": material, "kind": "material" },
        }),
    )
    .await;
    assert_eq!(status, 200, "{receipt}");
    assert_eq!(receipt["effect"]["undo"]["operationId"], edit.as_str());
    assert!(a.settle(|c| c.block_text() == "baseZ").await);
    assert!(log_folded(&env, &material).await);
    // Once A has acknowledged the agent's row, a fold's window holds its
    // deletion.
    for mark in ["!", "?"] {
        a.type_at(0, mark).await;
        persisted(&mut a, mark).await;
        assert!(log_folded(&env, &material).await);
        a.ack_all().await;
    }
    assert!(
        !collected_in_base(&env, &material, middle).await,
        "the agent step's deletion was collected while its Undo is live"
    );
    assert!(collected_in_base(&env, &material, y).await);
    let (status, answer) = internal(
        server.port,
        "/internal/documents/undo",
        &undo_step(&user, &undo, &material, &receipt),
    )
    .await;
    assert_eq!(status, 200, "{answer}");
    assert!(
        a.settle(|c| c.block_text() == "?!baseabc").await,
        "{}",
        a.block_text()
    );
    drop(a);
    wait_unloaded(server.port).await;
    assert!(log_folded(&env, &material).await);
    let mut fresh = Client::open(server.port).await;
    fresh.joined(&room, &token(&room, &user, "write")).await;
    assert!(
        fresh.settle(|c| c.block_text() == "?!baseabc").await,
        "{}",
        fresh.block_text()
    );
}

/// Q432 (agent-edits-room item 3): live collection no longer skips a room
/// holding agent steps. An agent step admitted while a store runs (each
/// store of this note commits a second late, a debug hook) is pending: its
/// row and agent holds come with the next store. The running store's fold
/// collects the cut letters, and the open room collects its own document at
/// that fold's window meanwhile; the step's deletions, newer than any stored
/// window, are kept, and the step's Undo restores the text. Fails if the
/// pending step's deletions are collected.
#[tokio::test]
async fn an_agent_step_pending_its_store_survives_a_live_collection() {
    let Some(env) = env() else { return };
    let (server, logs) = start_logged_with(
        &env,
        &[
            ("COLLABORATION_GC_COLLECT", "true"),
            ("COLLABORATION_FOLD_MAX_ROWS", "1"),
        ],
    )
    .await;
    let (user, material) = note_named(&env, "base", "capy-it-slow-store").await;
    let room = format!("material:{material}:schema:1");
    let mut a = tab(server.port, &room, &user).await;
    // Three writers type a, c, then b between them (the middle one named by
    // nothing), each leaving after its store.
    let mut writers = Vec::new();
    for (at, letter, before) in [(4, "a", "base"), (5, "c", "basea"), (5, "b", "baseac")] {
        let mut writer = tab(server.port, &room, &user).await;
        assert!(writer.settle(|c| c.block_text() == before).await);
        writer.type_at(at, letter).await;
        persisted(&mut writer, letter).await;
        assert!(log_folded(&env, &material).await);
        writer.leave(false).await;
        writers.push(writer);
    }
    // The fourth types "xz" and "y" between in front, cuts them and leaves.
    let mut cutter = tab(server.port, &room, &user).await;
    assert!(cutter.settle(|c| c.block_text() == "baseabc").await);
    cutter
        .write(|doc| {
            insert_unsent(doc, 0, "xz");
            insert_unsent(doc, 1, "y");
        })
        .await;
    persisted(&mut cutter, "xyz").await;
    assert!(log_folded(&env, &material).await);
    let y = cutter.unit_at(1);
    cutter.write(|doc| remove_as(doc, "c", 0, 3)).await;
    persisted(&mut cutter, "cut").await;
    assert!(log_folded(&env, &material).await);
    cutter.leave(false).await;
    writers.push(cutter);
    assert!(a.settle(|c| c.block_text() == "baseabc").await);
    a.ack_all().await;
    assert!(!collected_in_base(&env, &material, y).await);
    // A's store of "!" runs (after the 200 ms debounce); the agent step is
    // admitted meanwhile.
    let live = ["live document collected", material.as_str()];
    let lives = logs.count(&live);
    a.type_at(0, "!").await;
    checkpoint_requested(&mut a, "!").await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    let (edit, undo) = (format!("e_{material}"), format!("u_{material}"));
    let (status, receipt) = internal(
        server.port,
        "/internal/documents/edit",
        &serde_json::json!({
            "actorUserId": user,
            "commands": [{ "type": "replace_text", "blockId": "b1", "expectedText": "abc", "text": "Z" }],
            "operation": { "id": edit, "requestHash": edit },
            "room": room,
            "target": { "id": material, "kind": "material" },
        }),
    )
    .await;
    assert_eq!(status, 200, "{receipt}");
    checkpoint_persisted(&mut a, "!").await;
    for _ in 0..50 {
        if logs.count(&live) > lives {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert!(logs.count(&live) > lives, "the open room collected");
    assert!(collected_in_base(&env, &material, y).await);
    assert_eq!(
        receipts_now(&env, &edit).await,
        0,
        "the live collection ran after the step's store"
    );
    assert!(a.settle(|c| c.block_text() == "!baseZ").await);
    assert!(receipt_stored(&env, &edit).await, "the step's store");
    let (status, answer) = internal(
        server.port,
        "/internal/documents/undo",
        &undo_step(&user, &undo, &material, &receipt),
    )
    .await;
    assert_eq!(status, 200, "{answer}");
    assert!(
        a.settle(|c| c.block_text() == "!baseabc").await,
        "{}",
        a.block_text()
    );
    drop(a);
    wait_unloaded(server.port).await;
    let mut fresh = Client::open(server.port).await;
    fresh.joined(&room, &token(&room, &user, "write")).await;
    assert!(
        fresh.settle(|c| c.block_text() == "!baseabc").await,
        "{}",
        fresh.block_text()
    );
}

/// A collection that panics (debug builds: a material id holding
/// `capy-it-panic-collection`) is a refusal, through the fold itself: every
/// fold still stores the folded document, uncollected, and deletes its rows,
/// and the next load holds the text. Fails if a refused or panicking
/// collection fails the fold (the log is never folded).
#[tokio::test]
async fn a_panicking_collection_still_folds_uncollected() {
    let Some(env) = env() else { return };
    let server = start_collecting(&env, &[("COLLABORATION_FOLD_MAX_ROWS", "1")]).await;
    let (user, material) = note_named(&env, "base", "capy-it-panic-collection").await;
    let room = format!("material:{material}:schema:1");
    let mut a = tab(server.port, &room, &user).await;
    // Three writers' letters (b last, between a and c), each store folded,
    // each writer leaving: from the second fold on a window qualifies and
    // the collection panics.
    let mut middle = None;
    let mut writers = Vec::new();
    for (at, letter, before) in [(4, "a", "base"), (5, "c", "basea"), (5, "b", "baseac")] {
        let mut writer = tab(server.port, &room, &user).await;
        assert!(writer.settle(|c| c.block_text() == before).await);
        writer.type_at(at, letter).await;
        persisted(&mut writer, letter).await;
        assert!(log_folded(&env, &material).await, "the fold after {letter}");
        writer.leave(false).await;
        middle = Some(yrs::ID::new(writer.doc.client_id(), 0));
        writers.push(writer);
    }
    let middle = middle.expect("the middle letter");
    assert!(a.settle(|c| c.block_text() == "baseabc").await);
    a.ack_all().await;
    // A deletes the letters, then types twice: a fold whose window holds
    // the deletion would drop b.
    a.write(|doc| remove_as(doc, "a", 4, 3)).await;
    persisted(&mut a, "cut").await;
    assert!(log_folded(&env, &material).await);
    a.ack_all().await;
    for mark in ["!", "?"] {
        a.type_at(0, mark).await;
        persisted(&mut a, mark).await;
        assert!(log_folded(&env, &material).await);
        a.ack_all().await;
    }
    assert!(windows(&env, &material).await > 0);
    assert_eq!(collected_window(&env, &material).await, 0);
    assert!(
        !collected_in_base(&env, &material, middle).await,
        "a panicking collection stored a collected base"
    );
    a.leave(false).await;
    wait_unloaded(server.port).await;
    assert!(log_folded(&env, &material).await);
    let mut fresh = Client::open(server.port).await;
    fresh.joined(&room, &token(&room, &user, "write")).await;
    assert!(
        fresh.settle(|c| c.block_text() == "?!base").await,
        "{}",
        fresh.block_text()
    );
}

/// The latest collection's window makes older JOINs late (switch on, every
/// store folds): once a fold collected at a window, a session naming a
/// version below it is refused late (`collaboration-late`), in the room that
/// folded (it raised its window for the fold) and after the room reloads (the
/// window is stored with the document), while one naming the window's
/// version joins. Fails if the room's own folds leave its window behind, or
/// the window is not loaded.
#[tokio::test]
async fn a_join_older_than_the_collected_window_is_late() {
    let Some(env) = env() else { return };
    let server = start_collecting(&env, &[("COLLABORATION_FOLD_MAX_ROWS", "1")]).await;
    let (user, material) = note(&env, "base").await;
    let room = format!("material:{material}:schema:1");
    let mut a = tab(server.port, &room, &user).await;
    let mut b = tab(server.port, &room, &user).await;
    assert!(b.settle(|c| c.block_text() == "base").await);
    // B types "xz" and "y" between (version 2), deletes them (3) and leaves.
    b.write(|doc| {
        insert_unsent(doc, 4, "xz");
        insert_unsent(doc, 5, "y");
    })
    .await;
    persisted(&mut b, "typed").await;
    assert!(log_folded(&env, &material).await);
    b.write(|doc| remove_as(doc, "b", 4, 3)).await;
    persisted(&mut b, "cut").await;
    assert!(log_folded(&env, &material).await);
    b.leave(false).await;
    assert!(a.settle(|c| c.block_text() == "base").await);
    a.ack_all().await;
    a.type_text("1").await;
    persisted(&mut a, "1").await;
    assert!(log_folded(&env, &material).await);
    // A fresh note is at version 1: that fold collected B's cut at the
    // window of the cut's store, version 3.
    assert_eq!(collected_window(&env, &material).await, 3);
    let port = server.port;
    let join_at = |version: u64| {
        let (room, user) = (room.clone(), user.clone());
        async move {
            let mut client = Client::open(port).await;
            let id = fresh_client_id();
            let join = token_offering(&room, &user, "write", id);
            client
                .send(
                    0,
                    &join_payload_at(&room, &join, Some(client_protocol()), id, version),
                )
                .await;
            client
        }
    };
    let refusal = |client: Client| async move {
        let mut client = client;
        text_payload(&client.until(2).await.expect("refused"))
    };
    let mut current = join_at(3).await;
    current
        .until(1)
        .await
        .expect("joined at the window's version");
    assert_eq!(
        refusal(join_at(2).await).await,
        "collaboration-late",
        "late in the room that folded"
    );
    for client in [&mut a, &mut current] {
        client.leave(false).await;
    }
    wait_unloaded(server.port).await;
    assert_eq!(
        refusal(join_at(2).await).await,
        "collaboration-late",
        "late after the room reloaded"
    );
}

/// Q436 (Epo 2026-10-27): a late draft group (made below the collected
/// window) is tried clean first. Typing that names a unit the room collected
/// answers `late` (409, counted) before admission, never `hidden` (merge view
/// V-N1: the late check stays first), and nothing of it is admitted; typing
/// that names nothing collected is admitted as an ordinary draft, stored, and
/// a reload shows it. Both groups go to the open room after its own document
/// was collected (Q401). Fails if late groups skip the check, or if a group
/// naming a collected unit is admitted.
#[tokio::test]
async fn a_late_draft_group_is_admitted_clean_unless_it_names_a_collected_unit() {
    let Some(env) = env() else { return };
    let (server, logs) = start_logged_with(
        &env,
        &[
            ("COLLABORATION_GC_COLLECT", "true"),
            ("COLLABORATION_FOLD_MAX_ROWS", "1"),
        ],
    )
    .await;
    let (user, material) = note(&env, "base").await;
    let room = format!("material:{material}:schema:1");
    let mut a = tab(server.port, &room, &user).await;
    let mut b = tab(server.port, &room, &user).await;
    assert!(b.settle(|c| c.block_text() == "base").await);
    // B types "xz" and "y" between (version 2).
    b.write(|doc| {
        insert_unsent(doc, 4, "xz");
        insert_unsent(doc, 5, "y");
    })
    .await;
    persisted(&mut b, "typed").await;
    assert!(log_folded(&env, &material).await);
    let y = b.unit_at(5);
    // Closed tabs offline at version 2, each under its own unrecorded id
    // (granted by its stored token): typing after "y" (which the collection
    // drops below) and typing after "base" (live).
    let offline = |at: u32, text: &str| {
        let id = fresh_client_id();
        let doc = Doc::with_options(ydoc::doc_options(id));
        let state = b
            .doc
            .transact()
            .encode_state_as_update_v1(&StateVector::default());
        doc.transact_mut()
            .apply_update(Update::decode_v1(&state).expect("state"))
            .expect("apply");
        insert_unsent(&doc, at, text);
        let body = doc
            .transact()
            .encode_state_as_update_v1(&StateVector::default());
        (token_offering(&room, &user, "write", id), body)
    };
    let (named_grant, named) = offline(6, "W");
    let (clean_grant, clean) = offline(4, "Q");
    // B deletes "xyz" (version 3) and leaves; A's next store collects "y".
    b.write(|doc| remove_as(doc, "b", 4, 3)).await;
    persisted(&mut b, "cut").await;
    assert!(log_folded(&env, &material).await);
    b.leave(false).await;
    assert!(a.settle(|c| c.block_text() == "base").await);
    a.ack_all().await;
    a.type_text("1").await;
    persisted(&mut a, "1").await;
    assert!(log_folded(&env, &material).await);
    assert_eq!(collected_window(&env, &material).await, 3);
    assert!(collected_in_base(&env, &material, y).await);
    assert!(logs.has(&["live document collected", &material]).await);
    let mut joined = tab(server.port, &room, &user).await;
    assert!(joined.settle(|c| c.block_text().contains("base")).await);
    assert!(collected_in(&joined.doc, y), "the open room collected y");
    let token = token(&room, &user, "write");
    let late = |grant: &str| {
        [
            ("x-capy-grants", grant.to_owned()),
            ("x-capy-version", "2".into()),
        ]
    };
    let headers = late(&named_grant);
    let headers: Vec<(&str, &str)> = headers
        .iter()
        .map(|(name, value)| (*name, value.as_str()))
        .collect();
    let (status, answer) = send_drafts_over(
        server.port,
        &room,
        Some(&token),
        Some(ORIGIN),
        &headers,
        named,
    )
    .await;
    assert_eq!(
        (status, answer["class"].as_str()),
        (409, Some("late")),
        "{answer}"
    );
    let line = "capy_collaboration_draft_refusals_total{class=\"late\"} 1";
    let metrics = metrics_text(server.port).await;
    assert!(
        metrics.lines().any(|known| known == line),
        "{line} in {metrics}"
    );
    let headers = late(&clean_grant);
    let headers: Vec<(&str, &str)> = headers
        .iter()
        .map(|(name, value)| (*name, value.as_str()))
        .collect();
    let (status, answer) = send_drafts_over(
        server.port,
        &room,
        Some(&token),
        Some(ORIGIN),
        &headers,
        clean,
    )
    .await;
    assert_eq!(status, 200, "{answer}");
    assert!(a.settle(|c| c.block_text().contains('Q')).await);
    assert!(!a.block_text().contains('W'));
    for client in [&mut a, &mut joined] {
        client.leave(false).await;
    }
    wait_unloaded(server.port).await;
    let mut reloaded = tab(server.port, &room, &user).await;
    assert!(reloaded.settle(|c| c.block_text().contains('Q')).await);
    assert!(!reloaded.block_text().contains('W'));
}

/// Where an agent Undo meets a collection of the unit it names.
#[derive(Clone, Copy, PartialEq)]
enum UndoRoom {
    /// No room loaded: the stored document is checked (`apply_payload`).
    Unloaded,
    /// The open room, told of the fold that collected 3 s after it
    /// committed (debug builds: a material whose id holds
    /// `capy-it-folded-later`), so it still holds the unit the stored base
    /// dropped: the stored check on the room path. (A refused live pass
    /// drain-closes the room since Q449.)
    FoldedLater,
    /// The open room, collecting between the Undo's snapshot and its
    /// admission (debug builds: `capy-it-slow-compute` computes 3 s late):
    /// the room's check at admission.
    CollectedMeanwhile,
}

/// Q419 (Undo's collected-names check): an agent step deletes three items,
/// the middle one named by nothing; its agent holds then cannot be read, so
/// a fold drops them (Q386) and collects the middle item. The step's Undo,
/// which names it, is refused `undo_unavailable` wherever the collection
/// meets it, and a reload shows the note as it was: never a partial restore.
/// Each case fails with its own check removed.
async fn an_undo_naming_a_collected_unit_is_refused(case: UndoRoom) {
    let Some(env) = env() else { return };
    let (server, logs) = start_logged_with(
        &env,
        &[
            ("COLLABORATION_GC_COLLECT", "true"),
            ("COLLABORATION_FOLD_MAX_ROWS", "1"),
        ],
    )
    .await;
    let prefix = match case {
        UndoRoom::Unloaded => "m_it",
        UndoRoom::FoldedLater => "capy-it-folded-later",
        UndoRoom::CollectedMeanwhile => "capy-it-slow-compute",
    };
    let (user, material) = note_named(&env, "base", prefix).await;
    let room = format!("material:{material}:schema:1");
    // A fold that discarded units (contributor markers too) tells the room
    // 3 s late in the FoldedLater case: a store meanwhile starts no fold, so
    // each waits that out but the last.
    let told = || async {
        if case == UndoRoom::FoldedLater {
            tokio::time::sleep(Duration::from_millis(3500)).await;
        }
    };
    let mut a = tab(server.port, &room, &user).await;
    let mut middle = None;
    let mut writers = Vec::new();
    for (at, letter, before) in [(4, "a", "base"), (5, "c", "basea"), (5, "b", "baseac")] {
        let mut writer = tab(server.port, &room, &user).await;
        assert!(writer.settle(|c| c.block_text() == before).await);
        writer.type_at(at, letter).await;
        persisted(&mut writer, letter).await;
        assert!(log_folded(&env, &material).await);
        told().await;
        writer.leave(false).await;
        middle = Some(yrs::ID::new(writer.doc.client_id(), 0));
        writers.push(writer);
    }
    let middle = middle.expect("the middle letter");
    assert!(a.settle(|c| c.block_text() == "baseabc").await);
    a.ack_all().await;
    let (edit, undo) = (format!("e_{material}"), format!("u_{material}"));
    let (status, receipt) = internal(
        server.port,
        "/internal/documents/edit",
        &serde_json::json!({
            "actorUserId": user,
            "commands": [{ "type": "replace_text", "blockId": "b1", "expectedText": "abc", "text": "Z" }],
            "operation": { "id": edit, "requestHash": edit },
            "room": room,
            "target": { "id": material, "kind": "material" },
        }),
    )
    .await;
    assert_eq!(status, 200, "{receipt}");
    assert!(a.settle(|c| c.block_text() == "baseZ").await);
    assert!(log_folded(&env, &material).await);
    told().await;
    db(&env)
        .await
        .execute(
            "UPDATE material_yjs_documents SET agent_held='	'::bytea WHERE material_id=$1",
            &[&material],
        )
        .await
        .expect("unreadable agent holds");
    let port = server.port;
    let request = undo_step(&user, &undo, &material, &receipt);
    let sent = (case == UndoRoom::CollectedMeanwhile).then(|| {
        let request = request.clone();
        tokio::spawn(async move { internal(port, "/internal/documents/undo", &request).await })
    });
    for mark in ["!", "?"] {
        a.type_at(0, mark).await;
        persisted(&mut a, mark).await;
        assert!(log_folded(&env, &material).await);
        a.ack_all().await;
        if mark == "!" {
            told().await;
        }
    }
    assert!(
        collected_in_base(&env, &material, middle).await,
        "the fold collected the middle letter"
    );
    let live = ["live document collected", material.as_str()];
    if case == UndoRoom::FoldedLater {
        assert_eq!(logs.count(&live), 0, "the open room holds the unit");
    } else {
        assert!(logs.has(&live).await, "the open room collected the unit");
    }
    if case == UndoRoom::Unloaded {
        a.leave(false).await;
        wait_unloaded(server.port).await;
    }
    let (status, refusal) = match sent {
        Some(sent) => sent.await.expect("undo"),
        None => internal(server.port, "/internal/documents/undo", &request).await,
    };
    assert_eq!(
        (status, refusal["code"].as_str()),
        (409, Some("undo_unavailable")),
        "{refusal}"
    );
    if case == UndoRoom::FoldedLater {
        assert!(logs.has(&live).await, "the open room collects once told");
    }
    if case != UndoRoom::Unloaded {
        drop(a);
        wait_unloaded(server.port).await;
    }
    let mut fresh = Client::open(server.port).await;
    fresh.joined(&room, &token(&room, &user, "write")).await;
    assert!(
        fresh.settle(|c| c.block_text() == "?!baseZ").await,
        "{}",
        fresh.block_text()
    );
}

#[tokio::test]
async fn an_undo_naming_a_collected_unit_is_refused_with_no_room() {
    an_undo_naming_a_collected_unit_is_refused(UndoRoom::Unloaded).await;
}

#[tokio::test]
async fn an_undo_naming_a_collected_unit_is_refused_when_collected_after_its_snapshot() {
    an_undo_naming_a_collected_unit_is_refused(UndoRoom::CollectedMeanwhile).await;
}

#[tokio::test]
async fn an_undo_naming_a_collected_unit_is_refused_before_its_room_collects() {
    an_undo_naming_a_collected_unit_is_refused(UndoRoom::FoldedLater).await;
}

/// A fold collects only while no other life of its room is loaded (debug
/// builds: the folds of a material whose id holds `capy-it-fold-later` wait
/// 2 s first): an unload fold running after the next room loaded folds
/// uncollected, since that room checks JOINs against the window it loaded;
/// the next room's own unload fold collects. Fails if the late fold collects
/// anyway (the stored window then passes the one the loaded room holds).
#[tokio::test]
async fn a_fold_collects_nothing_while_a_later_room_life_is_loaded() {
    let Some(env) = env() else { return };
    let server = start_collecting(&env, &[]).await;
    let (user, material) = note_named(&env, "base", "capy-it-fold-later").await;
    let room = format!("material:{material}:schema:1");
    let mut a = tab(server.port, &room, &user).await;
    assert!(a.settle(|c| c.block_text() == "base").await);
    // "xz", then "y" typed between: an item nothing names.
    a.write(|doc| {
        insert_unsent(doc, 4, "xz");
        insert_unsent(doc, 5, "y");
    })
    .await;
    persisted(&mut a, "typed").await;
    let y = a.unit_at(5);
    a.write(|doc| remove_as(doc, "a", 4, 3)).await;
    persisted(&mut a, "cut").await;
    a.leave(false).await;
    // The room unloads; its fold waits while the next room loads.
    wait_unloaded(server.port).await;
    let mut b = tab(server.port, &room, &user).await;
    assert!(b.settle(|c| c.block_text() == "base").await);
    assert!(log_folded(&env, &material).await);
    assert!(!collected_in_base(&env, &material, y).await);
    assert_eq!(collected_window(&env, &material).await, 0);
    // That room's own unload fold collects.
    b.type_at(0, "!").await;
    persisted(&mut b, "bang").await;
    b.leave(false).await;
    wait_unloaded(server.port).await;
    assert!(log_folded(&env, &material).await);
    assert!(collected_in_base(&env, &material, y).await);
    assert!(collected_window(&env, &material).await > 0);
}

/// A note whose id holds `capy-it-store-later` (debug builds: every store
/// waits 3 s): an ended session's run "xyz" with a closed tab's draft group
/// typed inside it before the cut ("D" after x, naming y), and a tab A
/// counted at the cut's version.
/// Debug builds only: a server edit of a material whose id holds this
/// reaches its open room 3 s after its row committed (a gap, audit B1).
const SERVICE_LATER: &str = "capy-it-service-later";

/// A second block, which a replace-block server edit then replaces.
fn second_block(text: &str) -> serde_json::Value {
    serde_json::json!({ "type": "p", "id": "second", "children": [{ "text": text }] })
}

/// Replaces the second block's "second" with "SECOND" by a replace-block
/// server edit (sent to the open room as a service edit), in a task:
/// (status, answer).
fn replace_second(
    port: u16,
    owner: &str,
    material: &str,
    room: &str,
) -> tokio::task::JoinHandle<(u16, serde_json::Value)> {
    let command = serde_json::json!({
        "actorUserId": owner,
        "expectedBlock": second_block("second"),
        "materialId": material,
        "replacementBlock": second_block("SECOND"),
        "room": room,
        "type": "replace-block",
    });
    tokio::spawn(async move { internal(port, "/internal/commands", &command).await })
}

/// A note holding "base" and the second block, whose material id starts
/// with `prefix`.
async fn note_with_second(env: &Env, prefix: &str) -> (String, String) {
    let (user, material) = note_named(env, "base", prefix).await;
    let content = serde_json::json!({
        "schemaVersion": 1,
        "value": [
            { "type": "p", "id": "b1", "children": [{ "text": "base" }] },
            second_block("second"),
        ],
    });
    db(env)
        .await
        .execute(
            "UPDATE materials SET content=$2 WHERE id=$1",
            &[&material, &content],
        )
        .await
        .expect("second block");
    (user, material)
}

/// Whether the room holds the second block as `text`.
fn second_reads(client: &Client, text: &str) -> bool {
    client.block("second") == Some(second_block(text))
}

/// A material's log rows not folded yet.
async fn log_rows(env: &Env, material: &str) -> i32 {
    db(env)
        .await
        .query_one(
            "SELECT log_rows FROM material_yjs_documents WHERE material_id=$1",
            &[&material],
        )
        .await
        .expect("row")
        .get(0)
}

/// Waits up to 3 s for a material's stored version to pass `before`.
async fn stored_past_version(env: &Env, material: &str, before: i64) -> i64 {
    for _ in 0..30 {
        let now = stored_version(env, material).await;
        if now > before {
            return now;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    stored_version(env, material).await
}

struct DraftInCut {
    user: String,
    material: String,
    room: String,
    a: Client,
    /// The group, the stored token that grants its id, and its version.
    group: Vec<u8>,
    grant: String,
    version: i64,
    /// The run's middle letter, which the group names.
    y: yrs::ID,
}

async fn draft_in_a_cut(env: &Env, server: &Server) -> DraftInCut {
    draft_in_a_cut_named(env, server, "capy-it-store-later").await
}

/// [draft_in_a_cut] on a material whose id starts with `prefix`; one a
/// service edit replaces into (`SERVICE_LATER`) holds the second block too.
async fn draft_in_a_cut_named(env: &Env, server: &Server, prefix: &str) -> DraftInCut {
    let (user, material) = if prefix.contains(SERVICE_LATER) {
        note_with_second(env, prefix).await
    } else {
        note_named(env, "base", prefix).await
    };
    let room = format!("material:{material}:schema:1");
    let mut a = tab(server.port, &room, &user).await;
    let mut b = tab(server.port, &room, &user).await;
    assert!(b.settle(|c| c.block_text() == "base").await);
    // "xz", then "y" typed between: an item nothing names.
    b.write(|doc| {
        insert_unsent(doc, 4, "xz");
        insert_unsent(doc, 5, "y");
    })
    .await;
    persisted(&mut b, "typed").await;
    assert!(log_folded(env, &material).await);
    let y = b.unit_at(5);
    let mut d = tab(server.port, &room, &user).await;
    assert!(d.settle(|c| c.block_text() == "basexyz").await);
    let version = stored_version(env, &material).await;
    let id = d.doc.client_id().get();
    let group = drafted(&d.doc, |doc| insert_unsent(doc, 5, "D"));
    d.leave(false).await;
    // B cuts the letters and leaves: nothing holds them. A acknowledges.
    b.write(|doc| remove_as(doc, "b", 4, 3)).await;
    persisted(&mut b, "cut").await;
    assert!(log_folded(env, &material).await);
    b.leave(false).await;
    assert!(a.settle(|c| c.block_text() == "base").await);
    a.ack_all().await;
    DraftInCut {
        grant: token_offering(&room, &user, "write", id),
        user,
        material,
        room,
        a,
        group,
        version,
        y,
    }
}

/// Sends the closed tab's group as the sweep does: (status, answer).
fn send_group(
    port: u16,
    cut: &DraftInCut,
) -> impl Future<Output = (u16, serde_json::Value)> + use<> {
    let (room, write) = (cut.room.clone(), token(&cut.room, &cut.user, "write"));
    let (grant, version, group) = (
        cut.grant.clone(),
        cut.version.to_string(),
        cut.group.clone(),
    );
    async move {
        send_drafts_over(
            port,
            &room,
            Some(&write),
            Some(ORIGIN),
            &[("x-capy-grants", &grant), ("x-capy-version", &version)],
            group,
        )
        .await
    }
}

/// After the group's store: the run's middle letter was never collected, and
/// once the room unloads a fresh load shows `text`, the group's "D" in it.
async fn the_group_survives(env: &Env, server: &Server, cut: DraftInCut, text: &str) {
    assert!(log_folded(env, &cut.material).await);
    assert!(
        !collected_in_base(env, &cut.material, cut.y).await,
        "a fold collected a letter the unstored group names"
    );
    drop(cut.a);
    wait_unloaded(server.port).await;
    let mut fresh = Client::open(server.port).await;
    fresh
        .joined(&cut.room, &token(&cut.room, &cut.user, "write"))
        .await;
    assert!(
        fresh.settle(|c| c.block_text() == text).await,
        "{}",
        fresh.block_text()
    );
}

/// Q400 (review r3 M1): a fold never collects past a draft group the room
/// admitted but has not stored. A's store waits 3 s; the closed tab's group
/// arrives meanwhile, so its row comes after that store's. That store's fold
/// must keep the letter the group names: the room counts no session for the
/// group, and A acknowledged the cut. Fails if the floor is not kept (the
/// fold collects y and a reload loses the group's "D").
#[tokio::test]
async fn a_draft_group_admitted_during_a_store_holds_that_stores_fold_back() {
    let Some(env) = env() else { return };
    let server = start_collecting(&env, &[("COLLABORATION_FOLD_MAX_ROWS", "1")]).await;
    let mut cut = draft_in_a_cut(&env, &server).await;
    cut.a.type_at(0, "!").await;
    tokio::time::sleep(Duration::from_secs(1)).await;
    let (status, answer) = send_group(server.port, &cut).await;
    assert_eq!(status, 200, "{answer}");
    the_group_survives(&env, &server, cut, "!baseD").await;
}

/// The draft floor holds back a service edit's fold too (audit A1). A
/// server edit (a replace-block) computes against the room's live state, so
/// its row carries every group the room admitted before it; the race is a
/// group admitted after the edit read that state and before the edit
/// reaches the room (debug builds: a material whose id holds
/// `capy-it-service-later` hears of a server edit 3 s after its row
/// committed). The group's own store waits 3 s, so the edit's fold comes
/// first, and must not collect past the group. Fails if the floor is not
/// kept, or is consulted only after the room's own stores.
#[tokio::test]
async fn a_draft_group_holds_back_a_service_edits_fold() {
    let Some(env) = env() else { return };
    let server = start_collecting(&env, &[("COLLABORATION_FOLD_MAX_ROWS", "1")]).await;
    if env.api.is_none() {
        return;
    }
    let mut cut = draft_in_a_cut_named(
        &env,
        &server,
        &format!("capy-it-store-later-{SERVICE_LATER}"),
    )
    .await;
    let before = stored_version(&env, &cut.material).await;
    let edit = replace_second(server.port, &cut.user, &cut.material, &cut.room);
    assert_eq!(
        stored_past_version(&env, &cut.material, before).await,
        before + 1
    );
    // The edit's row committed; its room hears of it in 3 s. The group
    // arrives a second later, and its store commits a second after that.
    tokio::time::sleep(Duration::from_secs(1)).await;
    let sent = tokio::spawn(send_group(server.port, &cut));
    let (status, answer) = edit.await.expect("edit");
    assert_eq!(status, 200, "{answer}");
    let (status, answer) = sent.await.expect("sent");
    assert_eq!(status, 200, "{answer}");
    assert!(cut.a.settle(|c| second_reads(c, "SECOND")).await);
    the_group_survives(&env, &server, cut, "baseD").await;
}

/// Audit B1 with Q419: a room never folds while a committed row has not
/// reached it. A replace-block reaches the room only 3 s after its row
/// committed (debug builds: a material whose id holds
/// `capy-it-service-later`); a closed tab's group stored meanwhile commits
/// after it, a gap the room's stored version skips. With no session counted
/// (a viewer keeps the room open), nothing folds while the gap is open; once
/// the row arrives the room folds every stored row, and a reload shows both
/// edits. Fails if a fold runs while the room lacks the row.
#[tokio::test]
async fn a_fold_stops_before_a_row_the_open_room_has_not_applied() {
    let Some(env) = env() else { return };
    let server = start_collecting(&env, &[("COLLABORATION_FOLD_MAX_ROWS", "1")]).await;
    if env.api.is_none() {
        return;
    }
    let (owner, material) = note_with_second(&env, SERVICE_LATER).await;
    let room = format!("material:{material}:schema:1");
    db(&env)
        .await
        .execute(
            "UPDATE materials SET privacy='link' WHERE id=$1",
            &[&material],
        )
        .await
        .expect("link share");
    let reader = user(&env).await;
    redeem(&env, &material, &reader).await;
    let mut viewer = Client::open(server.port).await;
    viewer.joined(&room, &token(&room, &reader, "read")).await;
    assert!(viewer.settle(|c| second_reads(c, "second")).await);
    let before = stored_version(&env, &material).await;
    let edit = replace_second(server.port, &owner, &material, &room);
    assert_eq!(
        stored_past_version(&env, &material, before).await,
        before + 1
    );
    // A closed tab's group, typed at the start, is stored after that row.
    let id = fresh_client_id();
    let from = Doc::with_options(ydoc::doc_options(id));
    from.transact_mut()
        .apply_update(
            Update::decode_v1(
                &viewer
                    .doc
                    .transact()
                    .encode_state_as_update_v1(&StateVector::default()),
            )
            .expect("state"),
        )
        .expect("apply");
    let (status, answer) = send_drafts_over(
        server.port,
        &room,
        Some(&token(&room, &owner, "write")),
        Some(ORIGIN),
        &[
            ("x-capy-grants", &token_offering(&room, &owner, "write", id)),
            ("x-capy-version", &before.to_string()),
        ],
        drafted(&from, |doc| insert_unsent(doc, 0, "!")),
    )
    .await;
    assert_eq!(status, 200, "{answer}");
    // The group's store committed behind the gap: no fold until the row.
    assert_eq!(stored_version(&env, &material).await, before + 2);
    assert!(
        log_rows(&env, &material).await > 0,
        "a fold ran while the room lacked a committed row"
    );
    let (status, answer) = edit.await.expect("edit");
    assert_eq!(status, 200, "{answer}");
    assert!(viewer.settle(|c| second_reads(c, "SECOND")).await);
    assert!(viewer.settle(|c| c.block_text() == "!base").await);
    assert!(log_folded(&env, &material).await);
    drop(viewer);
    wait_unloaded(server.port).await;
    let mut fresh = Client::open(server.port).await;
    fresh.joined(&room, &token(&room, &owner, "write")).await;
    assert!(
        fresh
            .settle(|c| c.block_text() == "!base" && second_reads(c, "SECOND"))
            .await
    );
}

/// Q419 (review r4 M1): a store that commits behind a gap (a committed row
/// the room has not applied) clears the draft floor of the group it holds,
/// so no fold runs until the gap closes; the fold then takes that store's
/// row with the rest. A closed tab's group types "D" inside "xyz", which a
/// counted tab then cuts before it leaves, so no session counts (a viewer
/// keeps the room open). A replace-block of a second block commits a row the
/// room hears of 3 s later (debug builds: a material whose id holds
/// `capy-it-service-later`); the group, sent meanwhile, is stored behind it,
/// at the third row since the last fold. A reload shows "D". Fails if a
/// fold runs up to the gap (it collects y, which the group names, and its
/// row loads collected).
#[tokio::test]
async fn a_store_behind_a_gap_is_folded_with_the_gaps_row() {
    let Some(env) = env() else { return };
    let server = start_collecting(&env, &[("COLLABORATION_FOLD_MAX_ROWS", "3")]).await;
    if env.api.is_none() {
        return;
    }
    let (owner, material) = note_with_second(&env, SERVICE_LATER).await;
    let room = format!("material:{material}:schema:1");
    db(&env)
        .await
        .execute(
            "UPDATE materials SET privacy='link' WHERE id=$1",
            &[&material],
        )
        .await
        .expect("link share");
    let reader = user(&env).await;
    redeem(&env, &material, &reader).await;
    let mut viewer = Client::open(server.port).await;
    viewer.joined(&room, &token(&room, &reader, "read")).await;
    let mut b = tab(server.port, &room, &owner).await;
    assert!(b.settle(|c| c.block_text() == "base").await);
    b.write(|doc| {
        insert_unsent(doc, 4, "xz");
        insert_unsent(doc, 5, "y");
    })
    .await;
    persisted(&mut b, "typed").await;
    let y = b.unit_at(5);
    let mut d = tab(server.port, &room, &owner).await;
    assert!(d.settle(|c| c.block_text() == "basexyz").await);
    let version = stored_version(&env, &material).await;
    let id = d.doc.client_id().get();
    let group = drafted(&d.doc, |doc| insert_unsent(doc, 5, "D"));
    d.leave(false).await;
    b.write(|doc| remove_as(doc, "b", 4, 3)).await;
    persisted(&mut b, "cut").await;
    b.leave(false).await;
    assert!(viewer.settle(|c| c.block_text() == "base").await);
    let before = stored_version(&env, &material).await;
    let edit = replace_second(server.port, &owner, &material, &room);
    assert_eq!(
        stored_past_version(&env, &material, before).await,
        before + 1
    );
    let (status, answer) = send_drafts_over(
        server.port,
        &room,
        Some(&token(&room, &owner, "write")),
        Some(ORIGIN),
        &[
            ("x-capy-grants", &token_offering(&room, &owner, "write", id)),
            ("x-capy-version", &version.to_string()),
        ],
        group,
    )
    .await;
    assert_eq!(status, 200, "{answer}");
    let (status, answer) = edit.await.expect("edit");
    assert_eq!(status, 200, "{answer}");
    assert!(viewer.settle(|c| second_reads(c, "SECOND")).await);
    assert!(
        viewer.settle(|c| c.block_text() == "baseD").await,
        "{}",
        viewer.block_text()
    );
    // The edit's arrival folds every row, the group's store's among them.
    let folded = log_folded(&env, &material).await;
    drop(viewer);
    wait_unloaded(server.port).await;
    let mut fresh = Client::open(server.port).await;
    fresh.joined(&room, &token(&room, &owner, "write")).await;
    fresh.settle(|c| c.block_text() == "baseD").await;
    assert_eq!(
        (folded, fresh.block_text().as_str()),
        (true, "baseD"),
        "folded once the edit arrived; the reload's text"
    );
    assert!(!collected_in_base(&env, &material, y).await);
}

/// Q400 (review r3 L2): window snapshots are kept one per hour, the newest
/// of each, for the latest 25 hours that have one, so a fold reaches back to
/// a tab that acknowledged a version many folds ago. Each fold's snapshot is
/// moved an hour back before the next; once a lagging tab acknowledges the
/// cut's version, five folds later, the next fold collects at that version's
/// window. With thirty older snapshots (two in one hour) the fold keeps 25,
/// one per hour, the cut's among them. Fails if only the newest few are kept
/// (no window at the tab's version is left), or the per-hour or 25-hour rule
/// goes.
#[tokio::test]
async fn window_snapshots_are_kept_hourly_for_a_day() {
    let Some(env) = env() else { return };
    let server = start_collecting(&env, &[("COLLABORATION_FOLD_MAX_ROWS", "1")]).await;
    let (user, material) = note(&env, "base").await;
    let room = format!("material:{material}:schema:1");
    let client = db(&env).await;
    // Every window stored so far moves an hour back.
    async fn an_hour_back(client: &tokio_postgres::Client, material: &str) {
        client
            .execute(
                "UPDATE material_yjs_windows SET created_at=created_at - interval '1 hour'
                 WHERE material_id=$1",
                &[&material],
            )
            .await
            .expect("an hour back");
    }
    // A lags: synced, it acknowledges nothing until told.
    let mut a = tab(server.port, &room, &user).await;
    let mut b = tab(server.port, &room, &user).await;
    assert!(b.settle(|c| c.block_text() == "base").await);
    b.write(|doc| {
        insert_unsent(doc, 4, "xz");
        insert_unsent(doc, 5, "y");
    })
    .await;
    persisted(&mut b, "typed").await;
    assert!(log_folded(&env, &material).await);
    let y = b.unit_at(5);
    b.write(|doc| remove_as(doc, "b", 4, 3)).await;
    persisted(&mut b, "cut").await;
    assert!(log_folded(&env, &material).await);
    b.leave(false).await;
    let cut = stored_version(&env, &material).await;
    an_hour_back(&client, &material).await;
    let mut c = tab(server.port, &room, &user).await;
    assert!(c.settle(|c| c.block_text() == "base").await);
    for mark in ["1", "2", "3", "4", "5"] {
        c.ack_all().await;
        c.type_at(0, mark).await;
        persisted(&mut c, mark).await;
        assert!(log_folded(&env, &material).await);
        an_hour_back(&client, &material).await;
    }
    assert!(!collected_in_base(&env, &material, y).await);
    a.ack_version(cut).await;
    c.ack_all().await;
    let empty = (
        StateVector::default().encode_v1(),
        yrs::IdSet::new().encode_v1(),
    );
    for k in 0i64..31 {
        let (version, hours) = (1_000_000 + k, if k == 30 { 10 } else { 10 + k });
        client
            .execute(
                "INSERT INTO material_yjs_windows
                   (material_id, document, stored_version, state_vector, delete_set, created_at)
                 VALUES ($1, 'content', $2, $3, $4, now() - make_interval(hours => $5::int))",
                &[&material, &version, &empty.0, &empty.1, &(hours as i32)],
            )
            .await
            .expect("an older window");
    }
    c.type_at(0, "6").await;
    persisted(&mut c, "6").await;
    assert!(log_folded(&env, &material).await);
    assert!(
        collected_in_base(&env, &material, y).await,
        "no window at the lagging tab's version was left"
    );
    assert_eq!(collected_window(&env, &material).await, cut);
    let kept = client
        .query_one(
            "SELECT count(*), count(DISTINCT date_trunc('hour', created_at)),
                    count(*) FILTER (WHERE stored_version=$2)
             FROM material_yjs_windows WHERE material_id=$1",
            &[&material, &cut],
        )
        .await
        .expect("windows");
    assert_eq!(
        (
            kept.get::<_, i64>(0),
            kept.get::<_, i64>(1),
            kept.get::<_, i64>(2)
        ),
        (25, 25, 1)
    );
}

/// Q400 (review r3 L1) and Q419: a fold collects nothing while another
/// collaboration process may be live: a heartbeat in the instance registry
/// that cannot be read, or another one within the last minute (the
/// collection requires one process per database). Each value is read on its
/// own, as the source handoff reads them, and each cause is logged (and
/// reported) once, tagged with the note. With such a heartbeat in the
/// server's registry, folds whose window holds an ended session's cut store
/// their windows but collect nothing; once it is gone, the next fold
/// collects. Fails if a fold ignores the other process, if one unreadable
/// value makes the whole registry unreadable, or if the cause goes unsaid,
/// is said at every fold or names no note.
#[tokio::test]
async fn a_fold_collects_nothing_while_another_process_may_be_live() {
    let Some(env) = env() else { return };
    let (server, logs) = start_logged_with(
        &env,
        &[
            ("COLLABORATION_GC_COLLECT", "true"),
            ("COLLABORATION_FOLD_MAX_ROWS", "1"),
        ],
    )
    .await;
    let mut redis = redis_at(&server.redis.as_ref().expect("its own database").url).await;
    let _: () = redis::AsyncCommands::hset(&mut redis, INSTANCE_REGISTRY, "it-other", "soon")
        .await
        .expect("heartbeat");
    let (user, material) = note(&env, "base").await;
    let room = format!("material:{material}:schema:1");
    let mut a = tab(server.port, &room, &user).await;
    let mut b = tab(server.port, &room, &user).await;
    assert!(b.settle(|c| c.block_text() == "base").await);
    b.write(|doc| {
        insert_unsent(doc, 4, "xz");
        insert_unsent(doc, 5, "y");
    })
    .await;
    persisted(&mut b, "typed").await;
    assert!(log_folded(&env, &material).await);
    let y = b.unit_at(5);
    b.write(|doc| remove_as(doc, "b", 4, 3)).await;
    persisted(&mut b, "cut").await;
    assert!(log_folded(&env, &material).await);
    b.leave(false).await;
    assert!(a.settle(|c| c.block_text() == "base").await);
    let now = || {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .expect("clock")
            .as_millis() as u64
    };
    for (mark, cause) in [("!", "heartbeat unreadable"), ("?", "another process live")] {
        a.ack_all().await;
        a.type_at(0, mark).await;
        persisted(&mut a, mark).await;
        assert!(log_folded(&env, &material).await);
        // Tagged with the note whose fold saw it, as Sentry gets it.
        let file = format!("\"file_id\":\"{material}\"");
        assert!(
            logs.has(&["in-place collection withheld", cause, "it-other", &file])
                .await,
            "{cause}"
        );
        let _: () = redis::AsyncCommands::hset(&mut redis, INSTANCE_REGISTRY, "it-other", now())
            .await
            .expect("heartbeat");
    }
    // Three folds saw the unreadable heartbeat: said once.
    assert_eq!(
        logs.count(&["in-place collection withheld", "heartbeat unreadable"]),
        1
    );
    assert!(windows(&env, &material).await > 0);
    assert!(!collected_in_base(&env, &material, y).await);
    assert_eq!(collected_window(&env, &material).await, 0);
    let _: () = redis::AsyncCommands::hdel(&mut redis, INSTANCE_REGISTRY, "it-other")
        .await
        .expect("gone");
    a.ack_all().await;
    a.type_at(0, ".").await;
    persisted(&mut a, ".").await;
    assert!(log_folded(&env, &material).await);
    assert!(collected_in_base(&env, &material, y).await);
}

/// Item rooms keep their whole history (Q274: the collection covers notes
/// only): with the switch on and every store folding, a flashcard set's
/// folds store no window candidate and collect nothing. Fails if an item
/// room's fold takes holds.
#[tokio::test]
async fn item_rooms_fold_without_collecting() {
    let Some(env) = env() else { return };
    let server = start_collecting(&env, &[("COLLABORATION_FOLD_MAX_ROWS", "1")]).await;
    let owner = user(&env).await;
    let set = flashcard_set(&env, &owner, None, &[("c1", "front", "back")]).await;
    let room = format!("material:{set}:schema:1");
    let mut writer = Client::open(server.port).await;
    writer.joined(&room, &token(&room, &owner, "write")).await;
    assert!(writer.settle(|c| !c.cards().is_empty()).await);
    writer
        .write(|doc| {
            let face = card_face(doc, "c1", "front").expect("front");
            face.insert(&mut doc.transact_mut(), 5, "xyz");
        })
        .await;
    persisted(&mut writer, "typed").await;
    assert!(log_folded(&env, &set).await);
    writer
        .write(|doc| {
            let face = card_face(doc, "c1", "front").expect("front");
            face.remove_range(&mut doc.transact_mut(), 5, 3);
        })
        .await;
    persisted(&mut writer, "cut").await;
    assert!(log_folded(&env, &set).await);
    writer.leave(false).await;
    wait_unloaded(server.port).await;
    assert_eq!(windows(&env, &set).await, 0);
    assert_eq!(collected_window(&env, &set).await, 0);
}

/// A stop (SIGTERM, what Docker sends before the compose file's 60 s grace
/// period) stores every room's unsaved edits before the process exits: a new
/// server opens the room with the typed text. The debounce here is a minute,
/// so only the stop's flush can store the edit; fails if the server exits
/// without it.
#[cfg(unix)]
#[tokio::test]
async fn a_stop_stores_each_rooms_unsaved_edits_before_exiting() {
    let Some(env) = env() else { return };
    let mut server = start_configured(
        &env,
        env.api.as_deref(),
        &[
            ("COLLABORATION_DEBOUNCE_MS", "60000"),
            ("COLLABORATION_MAX_DEBOUNCE_MS", "60000"),
        ],
    )
    .await;
    let (user, room, mut client) = writer(&env, server.port, "kept").await;
    client.type_text(" too").await;
    client.until(6).await.expect("ack");
    // Its heartbeat, under an id starting with its process id (Q419).
    async fn beating(url: &str, pid: u32) -> bool {
        let mut redis = redis_at(url).await;
        let ids: Vec<String> = redis::AsyncCommands::hkeys(&mut redis, INSTANCE_REGISTRY)
            .await
            .expect("registry");
        ids.iter().any(|id| id.starts_with(&format!("{pid}-")))
    }
    let pid = server.child.id();
    assert!(beating(&env.redis, pid).await);
    let signalled = Command::new("kill")
        .args(["-TERM", &server.child.id().to_string()])
        .status()
        .expect("kill");
    assert!(signalled.success());
    let mut exited = false;
    for _ in 0..300 {
        if server
            .child
            .try_wait()
            .expect("the server's status")
            .is_some()
        {
            exited = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert!(exited, "the server did not stop");
    assert!(
        !beating(&env.redis, pid).await,
        "the stopped server's heartbeat stayed"
    );
    let again = start(&env).await;
    let mut reader = Client::open(again.port).await;
    reader.joined(&room, &token(&room, &user, "write")).await;
    assert!(
        reader.settle(|c| c.block_text() == "kept too").await,
        "{}",
        reader.block_text()
    );
}

#[tokio::test]
async fn refusals_carry_the_reasons_the_editor_acts_on() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (_owner, material) = note(&env, "x").await;
    let (stranger, _) = note(&env, "y").await;
    let room = format!("material:{material}:schema:1");
    let mut client = Client::open(server.port).await;
    client.join(&room, &token(&room, &stranger, "write")).await;
    let reason = text_payload(&client.until(2).await.expect("refused"));
    assert_eq!(reason, "collaboration-forbidden");
    client.join(&room, "not-a-token").await;
    let reason = text_payload(&client.until(2).await.expect("refused"));
    assert_eq!(reason, "permission-denied");
}

/// A graded quiz's own quiz (`assignment_id`, migration 0174) refuses its read
/// room to every viewer member, open or closed, who take its frozen copy
/// instead; the owner keeps it (Go's materialHiddenSQL). Fails without the
/// `assignment_id` rule in `live_access`.
#[tokio::test]
async fn a_graded_quiz_refuses_viewers_its_room() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let client = db(&env).await;
    let (owner, assignee, other) = (user(&env).await, user(&env).await, user(&env).await);
    let workspace = format!("ws_it_{}", uuid_like());
    client
        .execute(
            "INSERT INTO workspaces (id,user_id,name,kind) VALUES ($1,$2,'IT','class')",
            &[&workspace, &owner],
        )
        .await
        .expect("workspace");
    client
        .execute(
            "INSERT INTO workspace_members (workspace_id,user_id,role) VALUES ($1,$2,'viewer'), ($1,$3,'viewer')",
            &[&workspace, &assignee, &other],
        )
        .await
        .expect("members");
    let quiz = quiz_material(&env, &owner, "private").await;
    client
        .execute(
            "UPDATE materials SET workspace_id=$2, workspace_name='IT' WHERE id=$1",
            &[&quiz, &workspace],
        )
        .await
        .expect("quiz in the class");
    let assignment = format!("as_it_{}", uuid_like());
    client
        .execute(
            "INSERT INTO assignments (id,workspace_id,created_by,kind,title,source_quiz_id,due_at,assign_all,draft,questions)
             VALUES ($1,$2,$3,'marked','IT',$4,now()+interval '1 hour',false,false,'[]')",
            &[&assignment, &workspace, &owner, &quiz],
        )
        .await
        .expect("graded quiz");
    client
        .execute(
            "INSERT INTO assignment_assignees (assignment_id,user_id) VALUES ($1,$2)",
            &[&assignment, &assignee],
        )
        .await
        .expect("assignee");
    client
        .execute(
            "UPDATE materials SET assignment_id=$2 WHERE id=$1",
            &[&quiz, &assignment],
        )
        .await
        .expect("owned");
    let room = format!("material:{quiz}:schema:1");
    let refused = |user: String, why: &'static str| {
        let (room, port) = (room.clone(), server.port);
        async move {
            let mut peer = Client::open(port).await;
            peer.join(&room, &token(&room, &user, "read")).await;
            let reason = text_payload(&peer.until(2).await.expect(why));
            assert_eq!(reason, "collaboration-forbidden", "{why}");
        }
    };
    refused(assignee.clone(), "the assignee").await;
    refused(other.clone(), "a viewer it did not go to").await;
    let mut staff = Client::open(server.port).await;
    assert_eq!(
        staff.joined(&room, &token(&room, &owner, "write")).await,
        1,
        "the owner"
    );
    client
        .execute(
            "UPDATE assignments SET closed_at=now() WHERE id=$1",
            &[&assignment],
        )
        .await
        .expect("close");
    refused(assignee, "the assignee after the close").await;
}

/// A hidden note attached to a posted assignment (Epo 2026-12-24) opens its
/// read room to the member given it, not to another member, nor to either
/// while the assignment is a draft (Go's materialHiddenFromSQL).
#[tokio::test]
async fn an_attached_hidden_note_opens_for_the_member_given_it() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let client = db(&env).await;
    let (owner, note) = note(&env, "read me").await;
    let (assignee, other) = (user(&env).await, user(&env).await);
    let workspace = format!("ws_it_{}", uuid_like());
    let assignment = format!("as_it_{}", uuid_like());
    client
        .execute(
            "INSERT INTO workspaces (id,user_id,name,kind) VALUES ($1,$2,'IT','class')",
            &[&workspace, &owner],
        )
        .await
        .expect("workspace");
    client
        .execute(
            "INSERT INTO workspace_members (workspace_id,user_id,role) VALUES ($1,$2,'viewer'), ($1,$3,'viewer')",
            &[&workspace, &assignee, &other],
        )
        .await
        .expect("members");
    client
        .execute(
            "UPDATE materials SET workspace_id=$2, workspace_name='IT', hidden=true WHERE id=$1",
            &[&note, &workspace],
        )
        .await
        .expect("note in the class");
    client
        .execute(
            "INSERT INTO assignments (id,workspace_id,created_by,kind,title,due_at,assign_all,draft)
             VALUES ($1,$2,$3,'unmarked','IT',now()+interval '1 hour',false,true)",
            &[&assignment, &workspace, &owner],
        )
        .await
        .expect("assignment");
    client
        .execute(
            "INSERT INTO assignment_files (assignment_id,material_id,position) VALUES ($1,$2,0)",
            &[&assignment, &note],
        )
        .await
        .expect("attached");
    client
        .execute(
            "INSERT INTO assignment_assignees (assignment_id,user_id) VALUES ($1,$2)",
            &[&assignment, &assignee],
        )
        .await
        .expect("assignee");
    let room = format!("material:{note}:schema:1");
    let refused = |user: String, why: &'static str| {
        let (room, port) = (room.clone(), server.port);
        async move {
            let mut peer = Client::open(port).await;
            peer.join(&room, &token(&room, &user, "read")).await;
            let reason = text_payload(&peer.until(2).await.expect(why));
            assert_eq!(reason, "collaboration-forbidden", "{why}");
        }
    };
    refused(assignee.clone(), "while a draft").await;
    client
        .execute(
            "UPDATE assignments SET draft=false WHERE id=$1",
            &[&assignment],
        )
        .await
        .expect("post");
    refused(other, "a member it was not given to").await;
    let mut reader = Client::open(server.port).await;
    reader.joined(&room, &token(&room, &assignee, "read")).await;
    assert!(reader.settle(|c| c.block_text() == "read me").await);
}

/// The version gate: a JOIN or draft send without the client protocol (a tab
/// from before the gate), below its family's minimum (`MIN_MATERIAL`,
/// `MIN_SOURCE`, read from `protocol.rs`) or above the server's own (a
/// rollback) is refused as `collaboration-outdated` before any lookup; the
/// family's minimum itself still joins a material room. A refused draft send
/// stores nothing and is counted by family.
#[tokio::test]
async fn a_client_outside_the_protocol_range_is_refused_as_outdated() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, material) = note(&env, "base").await;
    let room = format!("material:{material}:schema:1");
    let write = token(&room, &user, "write");
    let mut client = Client::open(server.port).await;
    for protocol in [
        None,
        Some(protocol_constant("MIN_MATERIAL") - 1),
        Some(client_protocol() + 1),
    ] {
        client.send(0, &join_payload(&room, &write, protocol)).await;
        let reason = text_payload(&client.until(2).await.expect("refused"));
        assert_eq!(reason, "collaboration-outdated", "{protocol:?}");
    }
    // Before the gateway is asked about a file it does not know.
    let source = "source:file_outdated:epoch:1";
    for protocol in [None, Some(protocol_constant("MIN_SOURCE") - 1)] {
        client
            .send(
                0,
                &join_payload(source, &token(source, &user, "write"), protocol),
            )
            .await;
        let reason = text_payload(&client.until(2).await.expect("refused"));
        assert_eq!(reason, "collaboration-outdated", "{protocol:?}");
    }
    let mut previous = Client::open(server.port).await;
    let protocol = protocol_constant("MIN_MATERIAL");
    previous
        .send(0, &join_payload(&room, &write, Some(protocol)))
        .await;
    let material_refusals = if protocol >= protocol_constant("MIN_MATERIAL") {
        assert!(
            previous.until(1).await.is_some(),
            "protocol {protocol} joins a material room"
        );
        4
    } else {
        let reason = text_payload(&previous.until(2).await.expect("refused"));
        assert_eq!(reason, "collaboration-outdated", "protocol {protocol}");
        5
    };
    // The current protocol joins.
    assert_eq!(client.joined(&room, &write).await, 1);
    assert!(client.settle(|c| c.block_text() == "base").await);

    let response = reqwest::Client::new()
        .post(format!("http://127.0.0.1:{}/drafts", server.port))
        .header("content-type", "application/octet-stream")
        .header("x-capy-room", &room)
        .header("origin", ORIGIN)
        .bearer_auth(&write)
        .body(drafted(&client.doc, typed_into_note(" stale")))
        .send()
        .await
        .expect("draft send");
    assert_eq!(response.status().as_u16(), 426);
    assert_eq!(
        response.json::<serde_json::Value>().await.expect("answer"),
        serde_json::json!({ "class": "outdated" })
    );
    assert!(
        !client.settle(|c| c.block_text() != "base").await,
        "the refused send reached the room: {}",
        client.block_text()
    );
    let metrics = metrics_text(server.port).await;
    for line in [
        format!(
            "capy_collaboration_outdated_refusals_total{{family=\"material\"}} {material_refusals}"
        ),
        "capy_collaboration_outdated_refusals_total{family=\"source\"} 2".to_owned(),
        "capy_collaboration_draft_refusals_total{class=\"outdated\"} 1".to_owned(),
    ] {
        assert!(
            metrics.lines().any(|known| known == line),
            "{line} in {metrics}"
        );
    }
}

/// Security regression (Epo 2026-10-16): a suspended owner's note is not
/// found for a reader or a workspace editor, as a deleted owner's is, even
/// with tokens minted before the suspension, while the owner joining is
/// refused as a locked account (their drafts kept). Fails if the room still
/// admits the others, or answers the owner not found.
#[tokio::test]
async fn a_suspended_owners_note_is_not_found_for_its_readers() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let client = db(&env).await;
    let (owner, editor, reader) = (user(&env).await, user(&env).await, user(&env).await);
    let workspace = format!("ws_it_{}", uuid_like());
    client
        .execute(
            "INSERT INTO workspaces (id,user_id,name,privacy) VALUES ($1,$2,'IT','public')",
            &[&workspace, &owner],
        )
        .await
        .expect("workspace");
    client
        .execute(
            "INSERT INTO workspace_members (workspace_id,user_id,role) VALUES ($1,$2,'editor')",
            &[&workspace, &editor],
        )
        .await
        .expect("member");
    let material = format!("m_it_{}", uuid_like());
    let content = serde_json::json!({
        "schemaVersion": 1,
        "value": [{ "type": "p", "id": "b1", "children": [{ "text": "shared" }] }],
    });
    client
        .execute(
            "INSERT INTO materials (id, created_by, workspace_id, workspace_name, kind, title, content) VALUES ($1, $2, $3, 'IT', 'note', 'IT', $4)",
            &[&material, &owner, &workspace, &content],
        )
        .await
        .expect("material");
    let room = format!("material:{material}:schema:1");
    let read = token(&room, &reader, "read");
    let write = token(&room, &editor, "write");
    let mut before = Client::open(server.port).await;
    assert_eq!(before.joined(&room, &read).await, 0);
    let mut writer = Client::open(server.port).await;
    assert_eq!(writer.joined(&room, &write).await, 1);
    client
        .execute(
            "UPDATE users SET suspended_at=now(), suspended_reason='it' WHERE id=$1",
            &[&owner],
        )
        .await
        .expect("suspend");
    for (who, joining, want) in [
        ("reader", read, "collaboration-not-found"),
        ("editor", write, "collaboration-not-found"),
        (
            "owner",
            token(&room, &owner, "write"),
            "collaboration-forbidden",
        ),
    ] {
        let mut after = Client::open(server.port).await;
        after.join(&room, &joining).await;
        let reason = text_payload(&after.until(2).await.expect("refused"));
        assert_eq!(reason, want, "{who}");
    }
}

/// Security regression (migration 0194): suspending a workspace's owner
/// discards the room of a note another member made there and pays for, as it
/// does the owner's own, so its writer and its reader close at once and the
/// reader's rejoin is not found. Fails if the owner's lock evicts only what
/// the owner pays for, leaving the member's room open.
#[tokio::test]
async fn a_suspended_owners_workspace_closes_a_members_note_room() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (owner, editor, owners_room) = shared_note(&env, "shared").await;
    let owners_note = material_of(&owners_room);
    let client = db(&env).await;
    let reader = user(&env).await;
    client
        .execute(
            "INSERT INTO workspace_members (workspace_id,user_id,role)
             SELECT workspace_id, $2, 'viewer' FROM materials WHERE id=$1",
            &[&owners_note, &reader],
        )
        .await
        .expect("viewer");
    let material = format!("m_it_{}", uuid_like());
    client
        .execute(
            "INSERT INTO materials (id, created_by, workspace_id, workspace_name, kind, title, content)
             SELECT $1, $2, workspace_id, 'IT', 'note', 'IT', content FROM materials WHERE id=$3",
            &[&material, &editor, &owners_note],
        )
        .await
        .expect("the member's note");
    let room = format!("material:{material}:schema:1");
    let mut writer = Client::open(server.port).await;
    assert_eq!(
        writer.joined(&room, &token(&room, &editor, "write")).await,
        1
    );
    let read = token(&room, &reader, "read");
    let mut watcher = Client::open(server.port).await;
    assert_eq!(watcher.joined(&room, &read).await, 0);
    client
        .execute(
            "UPDATE users SET suspended_at=now(), suspended_reason='it' WHERE id=$1",
            &[&owner],
        )
        .await
        .expect("suspend");
    deliver_evictions(&env, &room).await;
    for tab in [&mut writer, &mut watcher] {
        tab.until(4).await.expect("closed");
    }
    assert_eq!(
        refused_join(&mut watcher, &room, &read).await,
        "collaboration-not-found"
    );
}

/// Security regression (uploader-pays review M4, N4): an agent edit charges
/// the note's payer (its creator), so it stops once only the payer is being
/// deleted, the workspace owner and the actor staying healthy. Fails if the
/// edit lands on the deleting payer.
#[tokio::test]
async fn an_agent_edit_stops_for_a_deleting_payer() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let client = db(&env).await;
    let (owner, payer) = (user(&env).await, user(&env).await);
    let workspace = format!("ws_it_{}", uuid_like());
    client
        .execute(
            "INSERT INTO workspaces (id,user_id,name) VALUES ($1,$2,'IT')",
            &[&workspace, &owner],
        )
        .await
        .expect("workspace");
    client
        .execute(
            "INSERT INTO workspace_members (workspace_id,user_id,role) VALUES ($1,$2,'editor')",
            &[&workspace, &payer],
        )
        .await
        .expect("member");
    let material = format!("m_it_{}", uuid_like());
    let content = serde_json::json!({
        "schemaVersion": 1,
        "value": [{ "type": "p", "id": "b1", "children": [{ "text": "hello world" }] }],
    });
    client
        .execute(
            "INSERT INTO materials (id, created_by, workspace_id, workspace_name, kind, title, content) VALUES ($1, $2, $3, 'IT', 'note', 'IT', $4)",
            &[&material, &payer, &workspace, &content],
        )
        .await
        .expect("material");
    let room = format!("material:{material}:schema:1");
    let edit = |id: &str, expected: &str, text: &str| {
        serde_json::json!({
            "actorUserId": owner,
            "commands": [{ "type": "replace_text", "blockId": "b1", "expectedText": expected, "text": text }],
            "operation": { "id": format!("{id}_{material}"), "requestHash": id, "toolVersion": 1 },
            "room": room,
            "target": { "id": material, "kind": "material" },
        })
    };
    let (status, receipt) = internal(
        server.port,
        "/internal/documents/edit",
        &edit("op1", "world", "there"),
    )
    .await;
    assert_eq!(status, 200, "{receipt}");
    // The deletion request holds the payer's row while the edit arrives: the
    // edit waits on that row (lock_boundary locks the payer), then sees the
    // payer locked. Without the lock it would land and charge the payer while
    // the deletion commits.
    let deleting = db(&env).await;
    deleting.batch_execute("BEGIN").await.expect("begin");
    deleting
        .execute(
            "UPDATE users SET deletion_requested_at=now(), purge_after=now()+interval '30 days' WHERE id=$1",
            &[&payer],
        )
        .await
        .expect("deletion");
    let late = edit("op2", "there", "again");
    let port = server.port;
    let edited =
        tokio::spawn(async move { internal(port, "/internal/documents/edit", &late).await });
    tokio::time::sleep(Duration::from_millis(500)).await;
    deleting.batch_execute("COMMIT").await.expect("commit");
    let (status, refusal) = edited.await.expect("edit");
    assert_ne!(status, 200, "{refusal}");
    let landed: i64 = client
        .query_one(
            "SELECT count(*) FROM agent_operations WHERE id=$1",
            &[&format!("op2_{material}")],
        )
        .await
        .expect("receipts")
        .get(0);
    assert_eq!(landed, 0, "the late edit left no receipt");
}

/// `viewer` presented the link of a link-shared standalone material once
/// (POST /api/share/redeem): a link reaches a signed-in nonmember only then
/// (Sam 2026-10-18).
async fn redeem(env: &Env, material: &str, viewer: &str) {
    db(env)
        .await
        .execute(
            "INSERT INTO material_link_grants (material_id, user_id) VALUES ($1, $2)",
            &[&material, &viewer],
        )
        .await
        .expect("link grant");
}

/// Security regression (uploader-pays review N4, B5): a locked owner, payer or
/// actor refuses an agent edit before it waits on the material row, which a
/// purge of that account holds while it waits on the account's row. With the
/// material row held elsewhere, the refusal still answers at once. Fails if the
/// check moves after the material lock (the edit would wait for the holder).
#[tokio::test]
async fn a_locked_account_refuses_before_the_material_lock() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let client = db(&env).await;
    for locked in ["payer", "actor"] {
        let (owner, payer, editor) = (user(&env).await, user(&env).await, user(&env).await);
        let workspace = format!("ws_it_{}", uuid_like());
        client
            .execute(
                "INSERT INTO workspaces (id,user_id,name) VALUES ($1,$2,'IT')",
                &[&workspace, &owner],
            )
            .await
            .expect("workspace");
        client
            .execute(
                "INSERT INTO workspace_members (workspace_id,user_id,role) VALUES ($1,$2,'editor'),($1,$3,'editor')",
                &[&workspace, &payer, &editor],
            )
            .await
            .expect("members");
        let material = format!("m_it_{}", uuid_like());
        let content = serde_json::json!({
            "schemaVersion": 1,
            "value": [{ "type": "p", "id": "b1", "children": [{ "text": "hello world" }] }],
        });
        client
            .execute(
                "INSERT INTO materials (id, created_by, workspace_id, workspace_name, kind, title, content) VALUES ($1, $2, $3, 'IT', 'note', 'IT', $4)",
                &[&material, &payer, &workspace, &content],
            )
            .await
            .expect("material");
        let account = if locked == "payer" { &payer } else { &editor };
        client
            .execute(
                "UPDATE users SET deletion_requested_at=now(), purge_after=now()+interval '30 days' WHERE id=$1",
                &[account],
            )
            .await
            .expect("deletion");
        let holder = db(&env).await;
        holder.batch_execute("BEGIN").await.expect("begin");
        holder
            .execute(
                "SELECT 1 FROM materials WHERE id=$1 FOR UPDATE",
                &[&material],
            )
            .await
            .expect("hold the material");
        let edit = serde_json::json!({
            "actorUserId": editor,
            "commands": [{ "type": "replace_text", "blockId": "b1", "expectedText": "world", "text": "there" }],
            "operation": { "id": format!("op_{material}"), "requestHash": "h", "toolVersion": 1 },
            "room": format!("material:{material}:schema:1"),
            "target": { "id": material, "kind": "material" },
        });
        let answered = tokio::time::timeout(
            Duration::from_secs(5),
            internal(server.port, "/internal/documents/edit", &edit),
        )
        .await;
        holder.batch_execute("ROLLBACK").await.expect("release");
        let (status, refusal) =
            answered.unwrap_or_else(|_| panic!("{locked}: the edit waited on the material"));
        assert_ne!(status, 200, "{locked}: {refusal}");
    }
}

/// Security regression (cutover-reset REVIEW1 L1): a material without a Yjs
/// row lives at room schema 1 + trash_restores. A token naming an older room
/// (minted before a trash and restore, or before the cutover reset raised the
/// floor) is refused without seeding a row; the floor's room opens.
#[tokio::test]
async fn a_token_below_the_room_floor_seeds_no_lineage() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, material) = note(&env, "floor").await;
    let client = db(&env).await;
    client
        .execute(
            "UPDATE materials SET trash_restores=1 WHERE id=$1",
            &[&material],
        )
        .await
        .expect("floor");
    let old = format!("material:{material}:schema:1");
    let mut stale = Client::open(server.port).await;
    stale.join(&old, &token(&old, &user, "write")).await;
    let reason = text_payload(&stale.until(2).await.expect("refused"));
    assert_eq!(reason, "permission-denied");
    let rows: i64 = client
        .query_one(
            "SELECT count(*) FROM material_yjs_documents WHERE material_id=$1",
            &[&material],
        )
        .await
        .expect("rows")
        .get(0);
    assert_eq!(rows, 0, "the old room seeded a row");

    let room = format!("material:{material}:schema:2");
    let mut current = Client::open(server.port).await;
    assert_eq!(
        current.joined(&room, &token(&room, &user, "write")).await,
        1
    );
    assert!(current.settle(|c| c.block_text() == "floor").await);
}

#[tokio::test]
async fn a_read_only_channel_that_writes_is_closed() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, material) = note(&env, "read").await;
    let room = format!("material:{material}:schema:1");
    let mut client = Client::open(server.port).await;
    assert_eq!(client.joined(&room, &token(&room, &user, "read")).await, 0);
    assert!(client.settle(|c| c.block_text() == "read").await);
    client.type_text("!").await;
    let closed = client.until(4).await.expect("closed");
    assert!(String::from_utf8_lossy(&closed).contains("read-only"));
}

/// Decision 5 (Epo 2026-10-13): a stored note holding a block the embed
/// catalog does not list stays readable while no writer edits it. A writer
/// joins read-only and hears why (`room-read-only` with the code the browser
/// shows), a draft and an update from it are refused, and a reader reads the
/// note. Fails if the room loads such a note writable.
#[tokio::test]
async fn a_note_holding_a_block_this_version_cannot_edit_loads_read_only() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, material) = note(&env, "kept").await;
    let content = serde_json::json!({ "schemaVersion": 1, "value": [
        { "type": "p", "id": "b1", "children": [{ "text": "kept" }] },
        { "type": "toggle", "id": "t1", "children": [{ "text": "Later" }] },
    ] });
    db(&env)
        .await
        .execute(
            "UPDATE materials SET content = $2 WHERE id = $1",
            &[&material, &content],
        )
        .await
        .expect("content");
    let room = format!("material:{material}:schema:1");
    let write = token(&room, &user, "write");
    let mut writer = Client::open(server.port).await;
    assert_eq!(writer.joined(&room, &write).await, 0);
    let (notice, _) = writer.stateless("room-read-only").await;
    assert_eq!(notice["code"], "unsupported_block", "{notice}");
    assert!(writer.settle(|c| c.block_text() == "kept").await);
    let (status, answer) = send_drafts(
        server.port,
        &room,
        Some(&write),
        Some(ORIGIN),
        drafted(&writer.doc, typed_into_note("!")),
    )
    .await;
    assert_eq!(answer["class"], "permission", "{status} {answer}");
    writer.type_text("!").await;
    let closed = writer.until(4).await.expect("closed");
    assert!(String::from_utf8_lossy(&closed).contains("read-only"));
    let mut reader = Client::open(server.port).await;
    assert_eq!(reader.joined(&room, &token(&room, &user, "read")).await, 0);
    assert!(reader.settle(|c| c.block_text() == "kept").await);
}

/// Security regression (live-items REVIEW5, now failing closed as Go does):
/// a stored note whose reference still carries an imported fence body (the
/// quiz's answer keys) is never served. A reader's join is refused and no
/// frame it receives holds the body. Fails if the room strips nothing and
/// loads it.
#[tokio::test]
async fn a_stored_fence_body_is_never_served() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, material) = note(&env, "kept").await;
    let content = serde_json::json!({ "schemaVersion": 1, "value": [
        { "type": "p", "id": "b1", "children": [{ "text": "kept" }] },
        { "type": "material_ref", "id": "f1", "materialId": "", "refKind": "quiz",
          "pending": "answer: SECRET-KEY", "children": [{ "text": "" }] },
    ] });
    db(&env)
        .await
        .execute(
            "UPDATE materials SET content = $2 WHERE id = $1",
            &[&material, &content],
        )
        .await
        .expect("content");
    let room = format!("material:{material}:schema:1");
    let mut reader = Client::open(server.port).await;
    reader.join(&room, &token(&room, &user, "read")).await;
    assert!(reader.until(2).await.is_some(), "the join is refused");
    assert!(
        !String::from_utf8_lossy(&reader.received).contains("SECRET-KEY"),
        "a frame holds the fence body"
    );
}

/// Security regression: a writer may not write the contributor markers the
/// server keeps in the document (who edited is the server's record).
#[tokio::test]
async fn a_writer_that_edits_the_contributor_markers_is_closed() {
    use yrs::Map;
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, material) = note(&env, "marked").await;
    let room = format!("material:{material}:schema:1");
    let mut client = Client::open(server.port).await;
    client.joined(&room, &token(&room, &user, "write")).await;
    assert!(client.settle(|c| c.block_text() == "marked").await);
    let before = client.doc.transact().state_vector();
    client
        .doc
        .get_or_insert_map(ydoc::CONTRIBUTORS_ROOT)
        .insert(&mut client.doc.transact_mut(), "forged", "someone else");
    let update = client.doc.transact().encode_state_as_update_v1(&before);
    client.send(5, &sync(2, &update)).await;
    let closed = client.until(4).await.expect("closed");
    assert!(
        String::from_utf8_lossy(&closed).contains("collaboration metadata"),
        "{}",
        String::from_utf8_lossy(&closed)
    );
}

/// One struct under `client` (the writer's own id, from its first clock)
/// after a unit no one holds: an update the room cannot place.
fn unplaceable(client: u64) -> Vec<u8> {
    use yrs::encoding::write::Write;
    let mut update: Vec<u8> = Vec::new();
    update.write_var(1u32);
    update.write_var(1u32);
    update.write_var(client);
    update.write_var(0u32);
    update.write_u8(0x80 | 4);
    update.write_var(998u64);
    update.write_var(3u32);
    update.write_string("x");
    update.write_var(0u32);
    update
}

/// Security regression (edit-incidents REVIEW2 m-A): a client whose sync
/// step 2 the room cannot place is closed after two tries, and the incident
/// is written once per user and room, however often it reconnects.
#[tokio::test]
async fn an_unplaceable_step_2_is_recorded_once_per_user_and_room() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, material) = note(&env, "placed").await;
    let room = format!("material:{material}:schema:1");
    for _ in 0..3 {
        let mut client = Client::open(server.port).await;
        client.joined(&room, &token(&room, &user, "write")).await;
        let unplaceable = unplaceable(client.id());
        for _ in 0..2 {
            client.send(5, &sync(1, &unplaceable)).await;
        }
        let closed = client.until(4).await.expect("closed after two tries");
        assert!(
            String::from_utf8_lossy(&closed).contains("cannot be placed"),
            "{}",
            String::from_utf8_lossy(&closed)
        );
    }
    let db = db(&env).await;
    let count = || async {
        db.query_one(
            "SELECT count(*) FROM edit_incidents WHERE file_id=$1 AND kind='step2_unplaced'",
            &[&material],
        )
        .await
        .expect("incidents")
        .get::<_, i64>(0)
    };
    // The write is spawned: wait for the first, then make sure no other follows.
    for _ in 0..50 {
        if count().await > 0 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(count().await, 1);
}

#[tokio::test]
async fn an_update_that_panics_yrs_costs_neither_the_process_nor_the_room() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, material) = note(&env, "kept").await;
    let room = format!("material:{material}:schema:1");
    let mut a = Client::open(server.port).await;
    a.join(&room, &token(&room, &user, "write")).await;
    // The debug build's stand-in for an update that panics yrs: the
    // hardened fork answers REVIEW1's inputs (an empty client, a deep Any)
    // without panicking, and a 30k-mutation fuzz found no other.
    a.send(5, &sync(2, b"capy-it-panic")).await;
    let closed = a.until(4).await.expect("the sender's channel closes");
    assert!(
        String::from_utf8_lossy(&closed).contains("update cannot be checked"),
        "{}",
        String::from_utf8_lossy(&closed)
    );
    // The room stays usable: a fresh client joins (once a discard, if the
    // panic came in the apply, has unloaded it) and its typing is acknowledged.
    let mut b = Client::open(server.port).await;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        b.join(&room, &token(&room, &user, "write")).await;
        let answered = b
            .settle(|c| c.inbox.iter().any(|m| m.kind == 1 || m.kind == 2))
            .await;
        assert!(answered, "no answer to the join");
        let joined = b.inbox.iter().any(|m| m.kind == 1);
        b.inbox.clear();
        if joined {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "the room never reopened"
        );
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
    let sv = b.doc.transact().state_vector().encode_v1();
    b.send(5, &sync(0, &sv)).await;
    assert!(
        b.settle(|c| c.block_text() == "kept").await,
        "{}",
        b.block_text()
    );
    b.type_text(" still").await;
    assert!(b.until(6).await.is_some());
}

/// A panic discards the room and moves its lineage; the old lineage's
/// sessions end with it (review r2 L3: their tabs never rejoin the new one).
#[tokio::test]
async fn a_panic_inside_a_transaction_discards_the_room_and_moves_its_lineage() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, material) = note(&env, "xdurable").await;
    let room = format!("material:{material}:schema:1");
    let mut a = Client::open(server.port).await;
    a.joined(&room, &token(&room, &user, "write")).await;
    assert!(a.settle(|c| c.block_text() == "xdurable").await);
    let answered = a.stored_past(0).await;
    a.delete_in_block(0, 1, true).await;
    a.stored_past(answered).await;
    assert!(session_row(&env, &material, a.id()).await.1);
    // The debug build's panic inside an open write transaction, outside the
    // sync path: the room is discarded, not left dead in the registry.
    let request = serde_json::json!({ "type": "capy-it-panic" }).to_string();
    let mut payload = Vec::new();
    varbytes(&mut payload, request.as_bytes());
    a.send(9, &payload).await;
    let rejected = loop {
        let message = text_payload(&a.until(9).await.expect("a rejection"));
        if message.contains("document-rejected") {
            break message;
        }
    };
    assert!(rejected.contains("invalid_document"), "{rejected}");
    // Security regression (edit-incidents REVIEW2 m-B): editors hear the
    // rejection without the incident other instances read.
    assert!(!rejected.contains("incident"), "{rejected}");
    assert!(a.until(4).await.is_some(), "the channel closes");
    // The process lives on and the note opens on its next lineage.
    let next = format!("material:{material}:schema:2");
    let mut b = Client::open(server.port).await;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    loop {
        b.join(&next, &token(&next, &user, "write")).await;
        let answered = b
            .settle(|c| c.inbox.iter().any(|m| m.kind == 1 || m.kind == 2))
            .await;
        assert!(answered, "no answer to the join");
        let joined = b.inbox.iter().any(|m| m.kind == 1);
        b.inbox.clear();
        if joined {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "the next lineage never opened"
        );
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
    let sv = b.doc.transact().state_vector().encode_v1();
    b.send(5, &sync(0, &sv)).await;
    assert!(
        b.settle(|c| c.block_text() == "durable").await,
        "{}",
        b.block_text()
    );
    let (_, seen, held) = session_row(&env, &material, a.id()).await;
    assert_eq!((seen, held.is_empty()), (false, true));
}

#[tokio::test]
async fn a_note_room_caps_a_sync_message_at_4_mib_and_takes_a_near_2_mib_reconnect() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, material) = note(&env, "cap").await;
    let room = format!("material:{material}:schema:1");
    // An offline editor's reconnect: up to 2 MiB of unsaved edits in one
    // step 2 goes in.
    let mut a = Client::open(server.port).await;
    a.joined(&room, &token(&room, &user, "write")).await;
    assert!(a.settle(|c| c.block_text() == "cap").await);
    a.type_text(&"x".repeat(1_900_000)).await;
    // A second editor receives it from the room.
    let mut b = Client::open(server.port).await;
    b.joined(&room, &token(&room, &user, "write")).await;
    assert!(
        b.settle(|c| c.block_text().len() == 1_900_003).await,
        "{} bytes",
        b.block_text().len()
    );
    // One byte past 4 MiB is refused before it is read (y-sync step 2: its
    // type, a 4-byte length and the body).
    let body = vec![0u8; 4 * 1024 * 1024 - 4];
    let message = sync(2, &body);
    assert_eq!(message.len(), 4 * 1024 * 1024 + 1);
    b.send(5, &message).await;
    let closed = b.until(4).await.expect("the channel closes");
    assert!(
        String::from_utf8_lossy(&closed).contains("malformed update"),
        "{}",
        String::from_utf8_lossy(&closed)
    );
}

/// A small update allowance (40 messages, then 20 a second; the 8 MiB byte
/// burst, refilled 1 byte a second), so a test can spend it.
const SMALL_ALLOWANCE: [(&str, &str); 4] = [
    ("COLLABORATION_UPDATE_BURST", "40"),
    ("COLLABORATION_UPDATES_PER_SECOND", "20"),
    ("COLLABORATION_UPDATE_BURST_BYTES", "8388608"),
    ("COLLABORATION_UPDATE_BYTES_PER_SECOND", "1"),
];

/// The same burst refilled one message a second: what a test spent stays
/// spent for its few seconds.
const SLOW_ALLOWANCE: [(&str, &str); 4] = [
    ("COLLABORATION_UPDATE_BURST", "40"),
    ("COLLABORATION_UPDATES_PER_SECOND", "1"),
    ("COLLABORATION_UPDATE_BURST_BYTES", "8388608"),
    ("COLLABORATION_UPDATE_BYTES_PER_SECOND", "1"),
];

/// A writer of a fresh note of its own, joined and synced: (user, room, client).
async fn writer(env: &Env, port: u16, text: &str) -> (String, String, Client) {
    let (user, material) = note(env, text).await;
    let room = format!("material:{material}:schema:1");
    let mut client = Client::open(port).await;
    client.joined(&room, &token(&room, &user, "write")).await;
    assert!(client.settle(|c| c.block_text() == text).await);
    (user, room, client)
}

impl Client {
    /// Sends `count` one-letter updates at once.
    async fn flood(&mut self, count: usize) {
        for _ in 0..count {
            let update = self.typed("b");
            self.send(5, &sync(2, &update)).await;
        }
    }

    /// The next `update-timeout` notice: its time left in ms. It says
    /// nothing else (never the allowance's numbers).
    async fn timeout_notice(&mut self) -> u64 {
        let (notice, _) = self.stateless("update-timeout").await;
        let keys: Vec<&String> = notice.as_object().expect("an object").keys().collect();
        assert_eq!(keys, ["remainingMs", "type"], "{notice}");
        notice["remainingMs"].as_u64().expect("the time left")
    }
}

/// Security regression (Epo 2026-10-18): a user past their allowance is put
/// in a timeout instead of disconnected. Every socket of theirs hears it,
/// with only the time left; nothing of theirs reaches the room until it
/// ends; a channel joining meanwhile hears it instead of joining; afterwards
/// a channel joined again on the same socket resyncs what its client held. Another
/// user typing at a person's pace is untouched. Fails if the allowance is
/// not enforced, if a timeout reaches only the socket that began it, or if
/// updates sent during it are applied.
#[tokio::test]
async fn a_user_past_their_allowance_is_timed_out_on_every_socket() {
    let Some(env) = env() else { return };
    let server = start_configured(&env, env.api.as_deref(), &SMALL_ALLOWANCE).await;
    let (typist_user, typist_room, mut typist) = writer(&env, server.port, "rate").await;
    // Ten keys a second for three seconds: under the sustained rate.
    for _ in 0..30 {
        typist.type_text("a").await;
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert!(
        typist
            .settle(|c| c.block_text().ends_with(&"a".repeat(30)))
            .await
    );

    // Another user's two sockets (each join takes three: JOIN, step 1, step
    // 2); a flood of small updates on the first runs out of the 40-message
    // burst.
    let (user, room, mut first) = writer(&env, server.port, "flood").await;
    let mut second = Client::open(server.port).await;
    second.joined(&room, &token(&room, &user, "write")).await;
    assert!(second.settle(|c| c.block_text() == "flood").await);
    first.flood(300).await;
    let remaining = first.timeout_notice().await;
    assert!((1..=3000).contains(&remaining), "{remaining}");
    assert!((1..=3000).contains(&second.timeout_notice().await));
    // The second socket's edit meanwhile is dropped (it never resyncs), and
    // so is its checkpoint request: no receipt answers it.
    second.type_text("z").await;
    let request = serde_json::json!({ "id": "in-timeout", "type": "checkpoint-request" });
    let mut payload = Vec::new();
    varbytes(&mut payload, request.to_string().as_bytes());
    second.send(9, &payload).await;
    let quiet = tokio::time::Instant::now() + Duration::from_secs(1);
    while let Ok(Some(Ok(Ws::Binary(bytes)))) =
        tokio::time::timeout_at(quiet, second.ws.next()).await
    {
        assert!(
            !String::from_utf8_lossy(&bytes).contains("in-timeout"),
            "a checkpoint request went on in the timeout"
        );
    }
    let mut third = Client::open(server.port).await;
    third.join(&room, &token(&room, &user, "write")).await;
    assert!((1..=3000).contains(&third.timeout_notice().await));
    assert!(third.inbox.iter().all(|message| message.kind != 1));

    // Once it ends, the first socket joins its room again and resyncs the
    // whole flood; a reader sees it, and no "z".
    tokio::time::sleep(Duration::from_millis(remaining + 200)).await;
    first.drain().await;
    first.joined(&room, &token(&room, &user, "write")).await;
    // Its step 2 answers the room's step 1, and is acknowledged.
    assert!(first.until(6).await.is_some(), "the resync is acknowledged");
    let mut reader = Client::open(server.port).await;
    reader.joined(&room, &token(&room, &user, "read")).await;
    let flooded = format!("flood{}", "b".repeat(300));
    assert!(
        reader.settle(|c| c.block_text() == flooded).await,
        "{}",
        reader.block_text()
    );

    // The typist was never timed out: its next update reaches a reader.
    typist.type_text("c").await;
    let mut typist_reader = Client::open(server.port).await;
    typist_reader
        .joined(&typist_room, &token(&typist_room, &typist_user, "read"))
        .await;
    assert!(
        typist_reader
            .settle(|c| c.block_text().ends_with('c'))
            .await
    );
    let metrics = metrics_text(server.port).await;
    assert!(
        metrics
            .lines()
            .any(|line| line == "capy_collaboration_timeouts_total 1"),
        "{metrics}"
    );
}

/// Security regression (Epo 2026-10-18): the allowance is the user's, not
/// the socket's. A socket that spent most of it, closed, leaves its user a
/// reconnect that goes on from what was left: the second socket is timed out
/// within a few updates, not after a fresh burst. Fails if each socket (or
/// each reconnect) gets its own allowance.
#[tokio::test]
async fn a_users_allowance_is_shared_by_their_sockets_and_reconnects() {
    let Some(env) = env() else { return };
    let server = start_configured(&env, env.api.as_deref(), &SLOW_ALLOWANCE).await;
    let (user, room, mut first) = writer(&env, server.port, "shared").await;
    // Its join took three (JOIN, step 1, step 2); 34 more leave three.
    first.flood(34).await;
    assert!(first.until(6).await.is_some());
    drop(first);
    let mut second = Client::open(server.port).await;
    second.joined(&room, &token(&room, &user, "write")).await;
    assert!(
        second
            .settle(|c| c.block_text().starts_with("shared"))
            .await
    );
    // A fresh allowance would take 30 more after the join's three.
    second.flood(30).await;
    assert!(second.timeout_notice().await > 0);
}

/// Security regression (Epo 2026-10-18): a draft send takes from the same
/// allowance as its user's sockets, and is refused while the user is in a
/// timeout: 429 `too_fast` with the time left, counted; nothing reaches the
/// room. Fails if draft sends bypass the allowance or the timeout.
#[tokio::test]
async fn a_draft_send_takes_from_the_users_allowance() {
    let Some(env) = env() else { return };
    let server = start_configured(&env, env.api.as_deref(), &SLOW_ALLOWANCE).await;
    let (user, room, mut editor) = writer(&env, server.port, "drafts").await;
    editor.flood(100).await;
    assert!(editor.timeout_notice().await > 0);
    let (status, answer) = send_drafts(
        server.port,
        &room,
        Some(&token(&room, &user, "write")),
        Some(ORIGIN),
        drafted(&editor.doc, typed_into_note(" late")),
    )
    .await;
    assert_eq!(
        (status, &answer["class"]),
        (429, &serde_json::json!("too_fast"))
    );
    let remaining = answer["remainingMs"].as_u64().expect("the time left");
    assert!((1..=300_000).contains(&remaining), "{answer}");
    let metrics = metrics_text(server.port).await;
    assert!(
        metrics
            .lines()
            .any(|line| line == "capy_collaboration_draft_refusals_total{class=\"too_fast\"} 1"),
        "{metrics}"
    );
}

/// Epo 2026-10-24 (Q321): a draft group the room already holds in full is
/// accepted as a no-op, with no allowance charge and no store, so the page
/// sweep, an opening editor and other tabs may send it without a lock. With
/// an allowance of five messages, the writer's join takes three: the same
/// group sent back to back and then again goes in every time, as one row.
/// Fails if a held group is charged (the third send would be refused as too
/// fast) or stored again.
#[tokio::test]
async fn a_draft_group_the_room_holds_is_stored_and_charged_once() {
    let Some(env) = env() else { return };
    let allowance = [
        ("COLLABORATION_UPDATE_BURST", "5"),
        ("COLLABORATION_UPDATES_PER_SECOND", "1"),
    ];
    let server = start_configured(&env, env.api.as_deref(), &allowance).await;
    let (user, room, editor) = writer(&env, server.port, "drafts").await;
    let material = material_of(&room).to_owned();
    let rows = || async {
        db(&env)
            .await
            .query_one(
                "SELECT count(*) FROM material_yjs_updates WHERE material_id=$1",
                &[&material],
            )
            .await
            .expect("rows")
            .get::<_, i64>(0)
    };
    let before = rows().await;
    let group = drafted(&editor.doc, typed_into_note(" once"));
    let send = || {
        let (room, write, body) = (room.clone(), token(&room, &user, "write"), group.clone());
        async move { send_drafts(server.port, &room, Some(&write), Some(ORIGIN), body).await }
    };
    let (first, second) = tokio::join!(send(), send());
    assert_eq!((first.0, second.0), (200, 200), "{} {}", first.1, second.1);
    let (again, answer) = send().await;
    assert_eq!(again, 200, "a held group is charged nothing: {answer}");
    assert_eq!(rows().await, before + 1, "stored once");
}

/// Epo 2026-10-25 (Q360, r4 B1): a duplicate draft send answers only once
/// the room's pending store of that group committed, since the browser
/// deletes its rows on the answer. With the updates table locked, neither of
/// two back-to-back sends of a group answers; once the lock goes both do,
/// stored once. Fails if the duplicate's no-op answers before the store.
#[tokio::test]
async fn a_duplicate_draft_send_answers_only_after_the_store_commits() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, room, editor) = writer(&env, server.port, "drafts").await;
    let material = material_of(&room).to_owned();
    let rows = || async {
        db(&env)
            .await
            .query_one(
                "SELECT count(*) FROM material_yjs_updates WHERE material_id=$1",
                &[&material],
            )
            .await
            .expect("rows")
            .get::<_, i64>(0)
    };
    let before = rows().await;
    let group = drafted(&editor.doc, typed_into_note(" held"));
    let mut lock = db(&env).await;
    let held = lock.transaction().await.expect("transaction");
    held.batch_execute("LOCK TABLE material_yjs_updates IN EXCLUSIVE MODE")
        .await
        .expect("lock");
    let send = || {
        let (room, write, body) = (room.clone(), token(&room, &user, "write"), group.clone());
        let port = server.port;
        tokio::spawn(
            async move { send_drafts(port, &room, Some(&write), Some(ORIGIN), body).await },
        )
    };
    let started = std::time::Instant::now();
    let (first, second) = (send(), send());
    // The admitted send's store waits on the lock; the other send, started
    // with it, has had as long again to reach the room (r5 N7).
    let deadline = started + Duration::from_secs(30);
    loop {
        let waiting = db(&env)
            .await
            .query_one(
                "SELECT count(*) FROM pg_stat_activity WHERE wait_event_type = 'Lock' \
                 AND query ILIKE '%material_yjs_updates%'",
                &[],
            )
            .await
            .expect("activity")
            .get::<_, i64>(0);
        if waiting > 0 {
            break;
        }
        assert!(
            std::time::Instant::now() < deadline,
            "the store never reached the lock"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    tokio::time::sleep(started.elapsed().max(Duration::from_millis(500))).await;
    assert!(
        !first.is_finished() && !second.is_finished(),
        "no answer before the store commits"
    );
    held.rollback().await.expect("release");
    let (first, second) = (first.await.expect("first"), second.await.expect("second"));
    assert_eq!((first.0, second.0), (200, 200), "{} {}", first.1, second.1);
    assert_eq!(rows().await, before + 1, "stored once");
}

/// Security regression (Epo 2026-10-25, Q360, r4 S2): a user's draft sends
/// are limited to 60 a minute apart from the byte charge, which a group the
/// room holds skips (Q321): the 61st send of one group within the minute is
/// answered 429 `too_fast` before any lookup. Fails if the request limit is
/// removed (every send would go in as a no-op).
#[tokio::test]
async fn a_users_61st_draft_send_in_a_minute_is_refused_too_fast() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, room, editor) = writer(&env, server.port, "drafts").await;
    let group = drafted(&editor.doc, typed_into_note(" again"));
    let write = token(&room, &user, "write");
    for sent in 0..60 {
        let (status, answer) = send_drafts(
            server.port,
            &room,
            Some(&write),
            Some(ORIGIN),
            group.clone(),
        )
        .await;
        assert_eq!(status, 200, "send {sent}: {answer}");
    }
    let (status, answer) = send_drafts(server.port, &room, Some(&write), Some(ORIGIN), group).await;
    assert_eq!(
        (status, answer["class"].as_str()),
        (429, Some("too_fast")),
        "{answer}"
    );
}

/// Security regression (Epo 2026-10-18): no room takes an update over 8 MiB;
/// its sender is timed out. A socket sending one hears the timeout (and stays
/// open) before the room reads it, and a text source's draft send over it is
/// answered 413 `too_large` (never sendable as it is, so the page stops
/// retrying it, rate-limit review r3 S8) before the body is read past the
/// cap, its user timed out too. Fails if either cap is removed (a note room
/// would answer its own 4 MiB refusal on the channel; the source send would
/// reach the room).
#[tokio::test]
async fn an_update_over_8_mib_times_its_user_out_and_a_draft_over_it_answers_too_large() {
    let Some(env) = env() else { return };
    let gateway = gateway(&env).await;
    // A byte burst past the cap, so the cap alone refuses the update.
    let server = start_configured(
        &env,
        Some(&gateway.url),
        &[("COLLABORATION_UPDATE_BURST_BYTES", "67108864")],
    )
    .await;
    let (_, _, mut sender) = writer(&env, server.port, "cap").await;
    sender
        .send(5, &sync(2, &vec![0u8; 8 * 1024 * 1024 + 1]))
        .await;
    assert!((1..=3000).contains(&sender.timeout_notice().await));
    let (user, file) = text_file(&env, &gateway, "hello").await;
    let room = format!("source:{file}:epoch:1");
    let (status, answer) = send_drafts(
        server.port,
        &room,
        Some(&token(&room, &user, "write")),
        Some(ORIGIN),
        vec![0u8; 8 * 1024 * 1024 + 1],
    )
    .await;
    assert_eq!(
        (status, &answer["class"]),
        (413, &serde_json::json!("too_large"))
    );
    let metrics = metrics_text(server.port).await;
    assert!(
        metrics
            .lines()
            .any(|line| line == "capy_collaboration_timeouts_total 2"),
        "{metrics}"
    );
}

/// Security regression (Epo 2026-10-19): awareness updates and awareness
/// queries take from their user's allowance like SYNC messages: a flood of
/// either times the user out. Fails if either is forwarded uncounted.
#[tokio::test]
async fn awareness_and_its_queries_take_from_the_users_allowance() {
    let Some(env) = env() else { return };
    let server = start_configured(&env, env.api.as_deref(), &SMALL_ALLOWANCE).await;
    let (_, _, mut presence) = writer(&env, server.port, "presence").await;
    let id = presence.id();
    for clock in 1..=100 {
        presence
            .send(7, &awareness_update(id, clock, "{\"s\":\"AA==\"}"))
            .await;
    }
    assert!(presence.timeout_notice().await > 0);
    let (_, _, mut asker) = writer(&env, server.port, "asker").await;
    for _ in 0..100 {
        asker.send(8, &[]).await;
    }
    assert!(asker.timeout_notice().await > 0);
}

/// What came of asking for a room's whole state.
#[derive(Debug, PartialEq)]
enum Answer {
    Answered,
    TimedOut,
    Silent,
}

impl Client {
    /// Asks for the room's whole state (a step 1 with an empty state vector)
    /// and waits up to `wait` for its step 2 or a timeout notice.
    async fn whole_state_within(&mut self, wait: Duration) -> Answer {
        self.send(5, &sync(0, &StateVector::default().encode_v1()))
            .await;
        let deadline = tokio::time::Instant::now() + wait;
        loop {
            let Ok(Some(Ok(Ws::Binary(bytes)))) =
                tokio::time::timeout_at(deadline, self.ws.next()).await
            else {
                return Answer::Silent;
            };
            let mut at = 0;
            while at < bytes.len() {
                let _channel = read_var(&bytes, &mut at);
                let kind = bytes[at];
                at += 1;
                let len = read_var(&bytes, &mut at) as usize;
                let payload = &bytes[at..at + len];
                at += len;
                if kind == 9 && text_payload(payload).contains("update-timeout") {
                    return Answer::TimedOut;
                }
                if kind == 5 && payload.first() == Some(&1) {
                    return Answer::Answered;
                }
            }
        }
    }

    /// Reads (applying syncs) until nothing arrives for 300 ms, then forgets
    /// what was read.
    async fn drain(&mut self) {
        while let Ok(Some(Ok(Ws::Binary(bytes)))) =
            tokio::time::timeout(Duration::from_millis(300), self.ws.next()).await
        {
            let mut at = 0;
            while at < bytes.len() {
                let _channel = read_var(&bytes, &mut at);
                let kind = bytes[at];
                at += 1;
                let len = read_var(&bytes, &mut at) as usize;
                let payload = bytes[at..at + len].to_vec();
                at += len;
                if kind == 5 {
                    self.on_sync(&payload).await;
                }
            }
        }
        self.inbox.clear();
    }
}

/// The byte allowance refilled 1 byte a second, and an 8 MiB open budget
/// full again over 84 s (about 0.1 MB a second).
const OPEN_BUDGET: [(&str, &str); 4] = [
    ("COLLABORATION_UPDATE_BURST_BYTES", "8388608"),
    ("COLLABORATION_UPDATE_BYTES_PER_SECOND", "1"),
    ("COLLABORATION_OPEN_BYTES", "8388608"),
    ("COLLABORATION_OPEN_REFILL_SECONDS", "84"),
];

/// Security regression (Epo 2026-10-19): full-document answers (a step 1's)
/// draw on their user's open budget by their bytes, not on the update
/// allowance. With a 1.5 MB note and an 8 MiB budget the join's answer and
/// five more go at once; the next waits until the budget is back (slowed,
/// never refused), and the user is never timed out. Fails if answers go
/// uncharged (the sixth answers at once) or are charged to the update
/// allowance (a timeout).
#[tokio::test]
async fn full_document_answers_draw_on_the_open_budget_and_slow_when_it_is_spent() {
    let Some(env) = env() else { return };
    let server = start_configured(&env, env.api.as_deref(), &OPEN_BUDGET).await;
    let text = "w".repeat(1_500_000);
    let (_, _, mut asker) = writer(&env, server.port, &text).await;
    for answer in 1..=5 {
        assert_eq!(
            asker.whole_state_within(Duration::from_secs(5)).await,
            Answer::Answered,
            "answer {answer}"
        );
    }
    let asked = tokio::time::Instant::now();
    assert_eq!(
        asker.whole_state_within(Duration::from_secs(20)).await,
        Answer::Answered
    );
    assert!(
        asked.elapsed() >= Duration::from_millis(500),
        "{:?}",
        asked.elapsed()
    );
}

impl Client {
    /// Sends `count` step 1s with an empty state vector in one frame (the
    /// socket reads them all before the room answers the first).
    async fn ask_whole_state(&mut self, count: usize) {
        let message = frame(1, 5, &sync(0, &StateVector::default().encode_v1()));
        let burst: Vec<u8> = message.repeat(count);
        self.ws.send(Ws::Binary(burst.into())).await.expect("send");
    }

    /// When each step 2 arrived in the next `window`, and the stateless
    /// messages read meanwhile.
    async fn step2_arrivals(&mut self, window: Duration) -> (Vec<Duration>, Vec<String>) {
        let start = tokio::time::Instant::now();
        let deadline = start + window;
        let (mut arrivals, mut notices) = (Vec::new(), Vec::new());
        while let Ok(Some(Ok(Ws::Binary(bytes)))) =
            tokio::time::timeout_at(deadline, self.ws.next()).await
        {
            let mut at = 0;
            while at < bytes.len() {
                let _channel = read_var(&bytes, &mut at);
                let kind = bytes[at];
                at += 1;
                let len = read_var(&bytes, &mut at) as usize;
                let payload = &bytes[at..at + len];
                at += len;
                if kind == 5 && payload.first() == Some(&1) {
                    arrivals.push(start.elapsed());
                }
                if kind == 9 {
                    notices.push(text_payload(payload));
                }
            }
        }
        (arrivals, notices)
    }
}

/// Another note of `user`'s: its material id.
async fn note_of(env: &Env, user: &str, text: &str) -> String {
    let material = format!("m_it_{}", uuid_like());
    let content = serde_json::json!({
        "schemaVersion": 1,
        "value": [{ "type": "p", "id": "b1", "children": [{ "text": text }] }],
    });
    db(env)
        .await
        .execute(
            "INSERT INTO materials (id, created_by, kind, title, content) VALUES ($1, $2, 'note', 'IT', $3)",
            &[&material, &user, &content],
        )
        .await
        .expect("material");
    material
}

/// Another note of `user`'s, joined and synced on a socket of its own.
async fn second_note(env: &Env, port: u16, user: &str, text: &str) -> Client {
    let material = note_of(env, user, text).await;
    let room = format!("material:{material}:schema:1");
    let mut client = Client::open(port).await;
    client.joined(&room, &token(&room, user, "write")).await;
    assert!(client.settle(|c| c.block_text() == text).await);
    client
}

/// Security regression (rate-limit review r4 B1, Epo 2026-10-20): the open
/// budget is checked where the answer is charged, so a burst of step 1s
/// read before the first answer is charged is not answered in full each.
/// With 1 MB of a 2.5 MB budget left, 20 whole-state step 1s at once get
/// one answer, then, the budget spent, wait as one (the channel's latest)
/// and hear that the open is slowed. Fails if the budget is checked only
/// before the room (20 answers) or waiting step 1s are not merged (a third
/// answer).
#[tokio::test]
async fn a_burst_of_step_1s_gets_one_answer_while_the_open_budget_is_spent() {
    let Some(env) = env() else { return };
    let server = start_configured(
        &env,
        env.api.as_deref(),
        &[
            ("COLLABORATION_OPEN_BYTES", "2500000"),
            ("COLLABORATION_OPEN_REFILL_SECONDS", "3"),
        ],
    )
    .await;
    let (_, _, mut asker) = writer(&env, server.port, &"w".repeat(1_500_000)).await;
    asker.ask_whole_state(20).await;
    let (arrivals, notices) = asker.step2_arrivals(Duration::from_secs(4)).await;
    assert_eq!(arrivals.len(), 2, "{arrivals:?}");
    assert!(
        arrivals[1] - arrivals[0] >= Duration::from_millis(300),
        "{arrivals:?}"
    );
    assert!(
        notices.iter().any(|notice| notice.contains("open-slowed")),
        "{notices:?}"
    );
}

/// Security regression (Epo 2026-10-20): a step 1 whose answer is under
/// 256 KiB (a returning member's resync) skips the wait on a spent open
/// budget while its user owes less than a full budget, while a whole-state
/// one waits. Fails if small answers wait too (the resync would wait about
/// 150 s) or a spent budget lets the whole state through.
#[tokio::test]
async fn a_resync_skips_the_wait_within_a_full_budget_of_debt() {
    let Some(env) = env() else { return };
    let server = start_configured(
        &env,
        env.api.as_deref(),
        &[
            ("COLLABORATION_OPEN_BYTES", "1000000"),
            ("COLLABORATION_OPEN_REFILL_SECONDS", "300"),
        ],
    )
    .await;
    // The join's answer spent the budget: 0.5 MB below zero.
    let (_, _, mut asker) = writer(&env, server.port, &"w".repeat(1_500_000)).await;
    let held = asker.doc.transact().state_vector().encode_v1();
    asker.send(5, &sync(0, &held)).await;
    let (arrivals, _) = asker.step2_arrivals(Duration::from_secs(2)).await;
    assert_eq!(arrivals.len(), 1, "the resync answered at once");
    assert_eq!(
        asker.whole_state_within(Duration::from_secs(2)).await,
        Answer::Silent
    );
}

/// Security regression (rate-limit review r5 B-1, Epo 2026-10-20): answers
/// under 256 KiB are charged and skip the wait only while their user owes
/// less than a full budget. With 0.5 MB of a 1 MB budget owed, six resyncs
/// each answered by the note's last 200 KB get three answers (the third
/// takes the debt past 1 MB) and the rest wait, slowed. Fails if small
/// answers never wait.
#[tokio::test]
async fn a_burst_of_small_answers_waits_past_a_full_budget_of_debt() {
    let Some(env) = env() else { return };
    let server = start_configured(
        &env,
        env.api.as_deref(),
        &[
            ("COLLABORATION_OPEN_BYTES", "1000000"),
            ("COLLABORATION_OPEN_REFILL_SECONDS", "300"),
        ],
    )
    .await;
    // The join's answer spent the budget: 0.5 MB below zero.
    let (_, _, mut asker) = writer(&env, server.port, &"w".repeat(1_500_000)).await;
    let held = asker.doc.transact().state_vector();
    let (author, clock) = held
        .iter()
        .map(|(client, clock)| (*client, *clock))
        .max_by_key(|(_, clock)| *clock)
        .expect("the note's text");
    let since: StateVector = held
        .iter()
        .map(|(client, at)| {
            (
                *client,
                if *client == author {
                    clock - 200_000
                } else {
                    *at
                },
            )
        })
        .collect();
    let step1 = sync(0, &since.encode_v1());
    for _ in 0..6 {
        asker.send(5, &step1).await;
    }
    let (arrivals, notices) = asker.step2_arrivals(Duration::from_secs(3)).await;
    assert_eq!(arrivals.len(), 3, "{arrivals:?}");
    assert!(
        notices.iter().any(|notice| notice.contains("open-slowed")),
        "{notices:?}"
    );
}

/// Security regression (rate-limit review r4 B1, Epo 2026-10-20): large
/// answers waiting in two rooms for one user's budget are released one at a
/// time as it refills, each charged before the next is looked at. Fails if
/// both go once the budget is back above zero.
#[tokio::test]
async fn waiting_large_answers_are_released_one_at_a_time() {
    let Some(env) = env() else { return };
    let server = start_configured(
        &env,
        env.api.as_deref(),
        &[
            ("COLLABORATION_OPEN_BYTES", "2000000"),
            ("COLLABORATION_OPEN_REFILL_SECONDS", "4"),
        ],
    )
    .await;
    let text = "w".repeat(1_500_000);
    let (user, _, mut first) = writer(&env, server.port, &text).await;
    // Two joins' answers: 1 MB below zero, about 2 s to refill.
    let mut second = second_note(&env, server.port, &user, &text).await;
    first.ask_whole_state(1).await;
    second.ask_whole_state(1).await;
    let (a, b) = tokio::join!(
        first.step2_arrivals(Duration::from_secs(4)),
        second.step2_arrivals(Duration::from_secs(4)),
    );
    assert_eq!(a.0.len() + b.0.len(), 1, "{a:?} {b:?}");
}

/// Security regression (rate-limit review r3 S5): the awareness a JOIN sends
/// draws on the joiner's open budget like an awareness query, so joining
/// again and again does not fetch a crowded room's presence for free. Two
/// more joins of a room holding about 16 KB of presence (four full states)
/// spend a 20 KB budget, and the user's next query waits. Fails if the
/// join's awareness is sent uncharged (the query answers at once).
#[tokio::test]
async fn the_awareness_sent_on_join_draws_on_the_open_budget() {
    let Some(env) = env() else { return };
    let server = start_configured(
        &env,
        env.api.as_deref(),
        &[
            ("COLLABORATION_OPEN_BYTES", "20000"),
            ("COLLABORATION_OPEN_REFILL_SECONDS", "1000000"),
            ("COLLABORATION_CONNECTIONS_PER_DOCUMENT", "100"),
        ],
    )
    .await;
    let (user, room, mut client) = writer(&env, server.port, "crowd").await;
    let state = full_presence();
    // Four sessions' presence (a channel writes only its session's id),
    // joined while the room holds none.
    let mut sessions = vec![(1, client.id())];
    for channel in 2..=4 {
        let session = token(&room, &user, "write");
        client
            .send_on(
                channel,
                0,
                &join_payload(&room, &session, Some(client_protocol())),
            )
            .await;
        assert!(client.until(1).await.is_some(), "channel {channel} joined");
        sessions.push((channel, token_client_id(&session).expect("client id")));
    }
    for (channel, id) in sessions {
        client
            .send_on(channel, 7, &awareness_update(id, 1, &state))
            .await;
    }
    let write = token(&room, &user, "write");
    for channel in 5..=6 {
        client
            .send_on(
                channel,
                0,
                &join_payload(&room, &write, Some(client_protocol())),
            )
            .await;
        assert!(client.until(1).await.is_some(), "channel {channel} joined");
    }
    client.drain().await;
    client.send_on(1, 8, &[]).await;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
    while let Ok(Some(Ok(Ws::Binary(bytes)))) =
        tokio::time::timeout_at(deadline, client.ws.next()).await
    {
        let mut at = 0;
        while at < bytes.len() {
            let _channel = read_var(&bytes, &mut at);
            let kind = bytes[at];
            at += 1;
            let len = read_var(&bytes, &mut at) as usize;
            at += len;
            assert_ne!(kind, 7, "the query answered at once");
        }
    }
}

/// Security regression (Epo 2026-10-20, rate-limit review r6 S-1): the
/// awareness a JOIN sends counts against the open budget and, past the
/// small-answer floor, waits like an awareness query. Two re-JOINs of a room
/// holding about 31 KB of presence (eight full states on another socket) take
/// a 20 KB budget 23 KB past its floor (20 KB owed); the next re-JOIN joins
/// but hears no awareness until the budget refills (6.7 KB a second), and its
/// step 1, waiting with it, hears that the open is slowed (review r7 S-1).
/// Fails if the JOIN's awareness never waits, or its wait keeps the notice
/// from the step 1.
#[tokio::test]
async fn re_joins_past_the_floor_hear_no_awareness_until_the_budget_refills() {
    let Some(env) = env() else { return };
    let server = start_configured(
        &env,
        env.api.as_deref(),
        &[
            ("COLLABORATION_OPEN_BYTES", "20000"),
            ("COLLABORATION_OPEN_REFILL_SECONDS", "3"),
            ("COLLABORATION_CONNECTIONS_PER_DOCUMENT", "100"),
            ("COLLABORATION_JOINED_PER_USER", "100"),
        ],
    )
    .await;
    let (user, room, mut client) = writer(&env, server.port, "crowd").await;
    let write = token(&room, &user, "write");
    // Channel 2's session: each re-JOIN names its id with a token that
    // offers it again (Q236: it never wrote).
    let rejoin = token(&room, &user, "write");
    let rejoined = token_client_id(&rejoin).expect("client id");
    let join = || {
        join_payload_as(
            &room,
            &token_offering(&room, &user, "write", rejoined),
            Some(client_protocol()),
            rejoined,
        )
    };
    let mut first = Some(join_payload(&room, &rejoin, Some(client_protocol())));
    // A second socket of eight presence sessions (a channel writes only its
    // session's id), its first synced (so its channels serve) while the room
    // holds none.
    let mut other = Client::open(server.port).await;
    other.joined(&room, &write).await;
    assert!(other.settle(|c| c.block_text() == "crowd").await);
    let mut sessions = vec![(1, other.id())];
    for channel in 2..=8 {
        let session = token(&room, &user, "write");
        other
            .send_on(
                channel,
                0,
                &join_payload(&room, &session, Some(client_protocol())),
            )
            .await;
        assert!(other.until(1).await.is_some(), "channel {channel} joined");
        sessions.push((channel, token_client_id(&session).expect("client id")));
    }
    let state = full_presence();
    // All eight in one frame: once the first reaches this client, the room
    // holds all of them.
    let mut batch = Vec::new();
    for (channel, id) in sessions {
        batch.extend(frame(channel, 7, &awareness_update(id, 1, &state)));
    }
    other.ws.send(Ws::Binary(batch.into())).await.expect("send");
    assert!(client.heard_within(1, 7, Duration::from_secs(5)).await);
    for round in 0..2 {
        client
            .send_on(2, 0, &first.take().unwrap_or_else(join))
            .await;
        assert!(
            client
                .awareness_after_join(2, Duration::from_secs(2))
                .await
                .0,
            "re-JOIN {round} hears the presence"
        );
    }
    client.send_on(2, 0, &join()).await;
    // A client's step 1 follows its JOIN.
    client
        .send_on(2, 5, &sync(0, &StateVector::default().encode_v1()))
        .await;
    let (heard, notices) = client.awareness_after_join(2, Duration::from_secs(2)).await;
    assert!(!heard, "past the floor the JOIN's awareness waits");
    assert!(
        notices.iter().any(|notice| notice.contains("open-slowed")),
        "{notices:?}"
    );
    assert!(
        client.heard_within(2, 7, Duration::from_secs(12)).await,
        "and comes once the budget refills"
    );
}

/// Security regression (Epo 2026-10-20, rate-limit review r6 N-5): the server
/// pings every socket and closes one that sends nothing for the silent
/// window (here 1 s pings and 2 s of silence), freeing its places; any frame
/// counts, a pong too. With two connections to a note allowed, a socket that
/// stops reading is closed while one that only answers pings stays open, and
/// a third connection then closes nothing. Fails if silent sockets keep their
/// places (the third connection closes the oldest) or pongs do not count.
#[tokio::test]
async fn a_silent_socket_closes_and_frees_its_places_while_an_answering_one_stays() {
    let Some(env) = env() else { return };
    let server = start_configured(
        &env,
        env.api.as_deref(),
        &[
            ("COLLABORATION_PING_SECONDS", "1"),
            ("COLLABORATION_SILENT_SECONDS", "2"),
            ("COLLABORATION_CONNECTIONS_PER_DOCUMENT", "2"),
        ],
    )
    .await;
    let (user, room, mut answering) = writer(&env, server.port, "pinged").await;
    let write = token(&room, &user, "write");
    let mut silent = Client::open(server.port).await;
    silent.joined(&room, &write).await;
    // The silent socket reads nothing from here on; the answering one only
    // reads, so pongs are all it sends.
    assert!(
        answering.still_open(Duration::from_millis(3500)).await,
        "a socket that answers pings stays open"
    );
    let mut third = Client::open(server.port).await;
    third.joined(&room, &write).await;
    let closes = answering.closes_within(Duration::from_millis(500)).await;
    assert!(closes.is_empty(), "{closes:?}");
    assert!(
        !silent.still_open(Duration::from_secs(2)).await,
        "the silent socket was closed"
    );
}

/// Security regression (rate-limit review r7 B-1): a join the per-document
/// cap makes room for by closing an embed's channel, which holds no place
/// among the user's joined documents, still closes their oldest joined
/// document. With two of each allowed, a user holding note N with set S in
/// it (S's oldest connection) and S on its own opens S on its own again: the
/// embed closes, and so does N. Fails if any per-document close skips the
/// joined cap's (a user could then hold any number of documents).
#[tokio::test]
async fn a_join_that_closes_an_embed_still_closes_the_users_oldest_document() {
    let Some(env) = env() else { return };
    let server = start_configured(
        &env,
        env.api.as_deref(),
        &[
            ("COLLABORATION_JOINED_PER_USER", "2"),
            ("COLLABORATION_CONNECTIONS_PER_DOCUMENT", "2"),
        ],
    )
    .await;
    let (user, room, mut note) = writer(&env, server.port, "a note").await;
    let material = material_of(&room).to_owned();
    let [set] = embedded_sets(&env, &user, &material, 1)
        .await
        .try_into()
        .expect("one set");
    let embed = embed_token(&set, &user, &material);
    assert_eq!(note.join_embed(2, &set, &embed).await.0, 1);
    // Two tabs, so two sessions: each its own token and client id.
    let alone = || join_payload(&set, &token(&set, &user, "write"), Some(client_protocol()));
    let mut first = Client::open(server.port).await;
    first.send(0, &alone()).await;
    assert!(first.until(1).await.is_some(), "joined on its own");
    let mut second = Client::open(server.port).await;
    second.send(0, &alone()).await;
    assert!(second.until(1).await.is_some(), "joined on its own again");
    let closes = note.closes_within(Duration::from_secs(1)).await;
    let closed: Vec<u64> = closes.iter().map(|(channel, _)| *channel).collect();
    assert!(closed.contains(&2), "the embed closes: {closes:?}");
    assert!(closed.contains(&1), "and the oldest document: {closes:?}");
    let closes = first.closes_within(Duration::from_millis(300)).await;
    assert!(closes.is_empty(), "{closes:?}");
}

/// Security regression (Epo 2026-10-20, rate-limit review r7): a socket
/// whose send moves no bytes for the silent window (here 2 s) closes, freeing
/// its places, though a send has no total time limit (`seats.rs` tests a slow
/// peer). With two connections to a 1.5 MB note allowed, a socket that asks
/// for the whole state 20 times and reads none of it (far more than the
/// buffers between them hold) is closed, so a third connection closes
/// nothing. Fails if a stalled send holds the socket open.
#[tokio::test]
async fn a_socket_whose_send_moves_no_bytes_closes_and_frees_its_place() {
    let Some(env) = env() else { return };
    let server = start_configured(
        &env,
        env.api.as_deref(),
        &[
            ("COLLABORATION_PING_SECONDS", "1"),
            ("COLLABORATION_SILENT_SECONDS", "2"),
            ("COLLABORATION_CONNECTIONS_PER_DOCUMENT", "2"),
            ("COLLABORATION_OPEN_BYTES", "500000000"),
        ],
    )
    .await;
    let (user, room, mut reader) = writer(&env, server.port, &"w".repeat(1_500_000)).await;
    let write = token(&room, &user, "write");
    let mut stopped = Client::open(server.port).await;
    stopped.joined(&room, &write).await;
    stopped.ask_whole_state(20).await;
    assert!(
        reader.still_open(Duration::from_secs(5)).await,
        "the reading socket stays open"
    );
    let mut third = Client::open(server.port).await;
    third.joined(&room, &write).await;
    let closes = reader.closes_within(Duration::from_millis(500)).await;
    assert!(closes.is_empty(), "{closes:?}");
}

/// Security regression (Epo 2026-10-19): a JOIN costs one message of its
/// user's allowance, so a join loop runs into a timeout like any other flood
/// (a JOIN on a joined channel leaves and joins again, reloading what the
/// room sends a joiner). Fails if JOINs go uncounted.
#[tokio::test]
async fn a_join_costs_one_message_of_the_users_allowance() {
    let Some(env) = env() else { return };
    let server = start_configured(&env, env.api.as_deref(), &SLOW_ALLOWANCE).await;
    let (user, room, mut client) = writer(&env, server.port, "joins").await;
    // One session joining again and again, its id with a token that offers
    // it again each time (Q236: it never wrote).
    let first = token(&room, &user, "write");
    let id = token_client_id(&first).expect("client id");
    let mut first = Some(join_payload(&room, &first, Some(client_protocol())));
    let mut timed_out = false;
    'joins: for _ in 0..100 {
        let join = first.take().unwrap_or_else(|| {
            join_payload_as(
                &room,
                &token_offering(&room, &user, "write", id),
                Some(client_protocol()),
                id,
            )
        });
        client.send_on(2, 0, &join).await;
        // Its answer, read as it comes: nothing else is sent (no step 2).
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        loop {
            let Ok(Some(Ok(Ws::Binary(bytes)))) =
                tokio::time::timeout_at(deadline, client.ws.next()).await
            else {
                panic!("no answer to a JOIN");
            };
            let (mut at, mut joined) = (0, false);
            while at < bytes.len() {
                let _channel = read_var(&bytes, &mut at);
                let kind = bytes[at];
                at += 1;
                let len = read_var(&bytes, &mut at) as usize;
                let payload = &bytes[at..at + len];
                at += len;
                if kind == 9 && text_payload(payload).contains("update-timeout") {
                    timed_out = true;
                    break 'joins;
                }
                joined |= kind == 1;
            }
            if joined {
                break;
            }
        }
    }
    assert!(timed_out, "a hundred JOINs went uncounted");
}

/// A note in a workspace of `owner`'s that `editor` edits too: (owner,
/// editor, room).
async fn shared_note(env: &Env, text: &str) -> (String, String, String) {
    shared_note_named(env, text, "m_it").await
}

/// [shared_note] whose id starts with `prefix`.
async fn shared_note_named(env: &Env, text: &str, prefix: &str) -> (String, String, String) {
    let client = db(env).await;
    let (owner, editor) = (user(env).await, user(env).await);
    let workspace = format!("ws_it_{}", uuid_like());
    client
        .execute(
            "INSERT INTO workspaces (id,user_id,name,privacy) VALUES ($1,$2,'IT','private')",
            &[&workspace, &owner],
        )
        .await
        .expect("workspace");
    client
        .execute(
            "INSERT INTO workspace_members (workspace_id,user_id,role) VALUES ($1,$2,'editor')",
            &[&workspace, &editor],
        )
        .await
        .expect("member");
    let material = format!("{prefix}_{}", uuid_like());
    let content = serde_json::json!({
        "schemaVersion": 1,
        "value": [{ "type": "p", "id": "b1", "children": [{ "text": text }] }],
    });
    client
        .execute(
            "INSERT INTO materials (id, created_by, workspace_id, workspace_name, kind, title, content) VALUES ($1, $2, $3, 'IT', 'note', 'IT', $4)",
            &[&material, &owner, &workspace, &content],
        )
        .await
        .expect("material");
    (owner, editor, format!("material:{material}:schema:1"))
}

impl Client {
    async fn send_on(&mut self, channel: u64, kind: u8, payload: &[u8]) {
        self.ws
            .send(Ws::Binary(frame(channel, kind, payload).into()))
            .await
            .expect("send");
    }

    /// Asks the room for its awareness states: (client, state) of each.
    async fn awareness_states(&mut self, channel: u64) -> Vec<(u64, String)> {
        self.drain().await;
        self.send_on(channel, 8, &[]).await;
        awareness_entries(&self.until(7).await.expect("awareness states"))
    }
}

/// Security regression (Q213, Epo 2026-10-23): a channel's awareness goes
/// only under the client id its JOIN bound. Another member can neither set
/// nor remove that id's entry, nor write any other id. Fails if a channel
/// may write awareness under an id its JOIN did not bind.
#[tokio::test]
async fn a_member_writes_awareness_only_under_its_own_client_id() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (owner, editor, room) = shared_note(&env, "presence").await;
    let mut victim = Client::open(server.port).await;
    victim.joined(&room, &token(&room, &owner, "write")).await;
    assert!(victim.settle(|c| c.block_text() == "presence").await);
    victim.type_text("!").await;
    victim.until(6).await.expect("ack");
    let victim_id = victim.doc.client_id().get();
    let mut claimer = Client::open(server.port).await;
    claimer.joined(&room, &token(&room, &editor, "write")).await;
    let claimer_id = claimer.doc.client_id().get();
    claimer
        .send(7, &awareness_update(victim_id, 9, "{\"s\":\"claimer\"}"))
        .await;
    claimer
        .send(7, &awareness_update(4242, 1, "{\"s\":\"stray\"}"))
        .await;
    claimer
        .send(7, &awareness_update(claimer_id, 1, "{\"s\":\"own\"}"))
        .await;
    // Ordered after the claimer's messages on the room's queue.
    claimer.awareness_states(1).await;
    victim
        .send(7, &awareness_update(victim_id, 1, "{\"s\":\"victim\"}"))
        .await;
    victim.awareness_states(1).await;
    claimer
        .send(7, &awareness_update(victim_id, 10, "null"))
        .await;
    claimer.awareness_states(1).await;
    let mut watcher = Client::open(server.port).await;
    watcher.joined(&room, &token(&room, &owner, "write")).await;
    let mut states = watcher.awareness_states(1).await;
    states.sort();
    let mut expected = vec![
        (victim_id, "{\"s\":\"victim\"}".to_owned()),
        (claimer_id, "{\"s\":\"own\"}".to_owned()),
    ];
    expected.sort();
    assert_eq!(states, expected);
}

/// Security regression (Q213, Q236): a Y.Doc that wrote keeps its client id
/// across reconnects: naming it with a fresh token, or with a token that
/// offers it again (a reconnect presenting its previous token), binds it
/// unchanged, and the next edit lands. Fails if a reconnect of a writer
/// needs a new id.
#[tokio::test]
async fn a_session_keeps_its_client_id_across_reconnects() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, material) = note(&env, "kept").await;
    let room = format!("material:{material}:schema:1");
    let mut session = Client::open(server.port).await;
    session.joined(&room, &token(&room, &user, "write")).await;
    assert!(session.settle(|c| c.block_text() == "kept").await);
    session.type_text("-a").await;
    session.until(6).await.expect("ack");
    let kept = session.id();
    // A reconnect with a fresh token names the kept id.
    session.leave(true).await;
    assert_eq!(
        session.joined(&room, &token(&room, &user, "write")).await,
        1
    );
    assert_eq!(session.id(), kept);
    session.type_text("-b").await;
    session.until(6).await.expect("ack after the reconnect");
    // A reconnect whose token offers the kept id again.
    session.leave(true).await;
    assert_eq!(
        session
            .joined(&room, &token_offering(&room, &user, "write", kept))
            .await,
        1
    );
    session.type_text("-c").await;
    session
        .until(6)
        .await
        .expect("ack after the second reconnect");
    let mut reader = Client::open(server.port).await;
    reader.joined(&room, &token(&room, &user, "write")).await;
    assert!(
        reader.settle(|c| c.block_text() == "kept-a-b-c").await,
        "{}",
        reader.block_text()
    );
}

/// Security regression (Q236): a session's id is recorded at the first
/// accepted write under it, not at its JOIN. Fails if a JOIN records it, or
/// a write does not.
#[tokio::test]
async fn a_client_id_is_recorded_at_its_first_accepted_write_not_at_join() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, room, mut writer) = writer(&env, server.port, "base").await;
    let id = writer.id();
    // A JOIN alone: its writable join and sync went through, nothing written.
    let mut other = Client::open(server.port).await;
    other.joined(&room, &token(&room, &user, "write")).await;
    assert!(other.settle(|c| c.block_text() == "base").await);
    assert_eq!(id_rows(&env, &room, id).await, 0, "a JOIN records nothing");
    writer.type_text("-a").await;
    writer.until(6).await.expect("ack");
    assert!(
        id_rows_reach(&env, &room, id, 1).await,
        "the first accepted write records the id"
    );
    assert_eq!(id_rows(&env, &room, other.id()).await, 0);
}

/// Security regression (r2 S1): an update the room refuses (here its
/// validator) records nothing, even under the writer's own bound id: an id
/// is recorded once an update is accepted and applied. Fails if a refused
/// write records its id.
#[tokio::test]
async fn a_refused_update_records_no_client_id() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, room, mut refused) = writer(&env, server.port, "hello").await;
    refused
        .write(|doc| {
            let root = doc.get_or_insert_text("content");
            let mut txn = doc.transact_mut();
            let diff = root.diff(&txn, yrs::types::text::YChange::identity);
            let Some(yrs::Out::YXmlText(block)) = diff.into_iter().map(|chunk| chunk.insert).next()
            else {
                panic!("no block");
            };
            let mut attrs = yrs::types::Attrs::new();
            attrs.insert("type".into(), yrs::Any::from("timeline"));
            block.format(&mut txn, 0, 2, attrs);
        })
        .await;
    let (rejected, _) = refused.stateless("document-rejected").await;
    assert_eq!(rejected["code"], "invalid_document");
    // A room writes its rows in order: once a later write's row is in, a
    // refused write's would be too.
    let mut later = Client::open(server.port).await;
    later.joined(&room, &token(&room, &user, "write")).await;
    assert!(later.settle(|c| c.block_text() == "hello").await);
    later.type_text("-b").await;
    later.until(6).await.expect("ack");
    assert!(id_rows_reach(&env, &room, later.id(), 1).await);
    assert_eq!(id_rows(&env, &room, refused.id()).await, 0);
}

/// r2 S3 (Q322 N1): a client-id row write the database refuses is tried
/// again: the first insert fails once (a trigger on this note's rows) and
/// the row lands on the retry. Fails if the room writes its rows once.
#[tokio::test]
async fn a_client_id_row_write_that_fails_lands_on_its_retry() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (_, room, mut session) = writer(&env, server.port, "base").await;
    let material = material_of(&room).to_owned();
    let tag = material.replace(|c: char| !c.is_ascii_alphanumeric(), "_");
    let admin = db(&env).await;
    admin
        .batch_execute(&format!(
            "CREATE SEQUENCE once_{tag};
             CREATE FUNCTION once_{tag}() RETURNS trigger LANGUAGE plpgsql AS $$
             BEGIN
               IF NEW.material_id = '{material}' AND nextval('once_{tag}') = 1 THEN
                 RAISE EXCEPTION 'refused once';
               END IF;
               RETURN NEW;
             END $$;
             CREATE TRIGGER once_{tag} BEFORE INSERT ON material_yjs_client_ids
               FOR EACH ROW EXECUTE FUNCTION once_{tag}();"
        ))
        .await
        .expect("trigger");
    session.type_text("-a").await;
    session.until(6).await.expect("ack");
    let landed = id_rows_reach(&env, &room, session.id(), 1).await;
    admin
        .batch_execute(&format!(
            "DROP TRIGGER once_{tag} ON material_yjs_client_ids;
             DROP FUNCTION once_{tag}();
             DROP SEQUENCE once_{tag};"
        ))
        .await
        .expect("cleanup");
    assert!(landed, "the row landed on its retry");
}

/// r2 S3: a room writes its client-id rows in order and unloads only once
/// they are in: a room its last session left right after a first write
/// stays loaded while the row waits on the database, and the row lands.
/// Fails if a room may unload with rows unwritten.
#[tokio::test]
async fn a_room_left_right_after_a_first_write_unloads_once_its_row_is_in() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (_, room, mut session) = writer(&env, server.port, "base").await;
    let mut locker = db(&env).await;
    let lock = locker.transaction().await.expect("transaction");
    lock.batch_execute("LOCK TABLE material_yjs_client_ids IN EXCLUSIVE MODE")
        .await
        .expect("lock");
    session.type_text("-a").await;
    session.until(6).await.expect("ack");
    let id = session.id();
    drop(session);
    for _ in 0..30 {
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert_eq!(
            active_rooms(server.port).await,
            1,
            "unloaded before its row"
        );
    }
    lock.rollback().await.expect("unlock");
    wait_unloaded(server.port).await;
    assert_eq!(id_rows(&env, &room, id).await, 1);
    // Its session, which the store passed over while the row was queued, is
    // written once the row is in (review r1: no deadlock with that insert).
    assert!(session_row(&env, material_of(&room), id).await.1);
}

/// Security regression (r2 S4): a channel stays its user's: a token refresh
/// naming another user, even one who may edit the same room, is refused,
/// and the channel closes at its token's expiry. Fails if a refresh may
/// change a channel's user.
#[tokio::test]
async fn a_token_refresh_naming_another_user_is_refused() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (owner, editor, room) = shared_note(&env, "base").await;
    let mut client = Client::open(server.port).await;
    client
        .joined(&room, &token_for(&room, &owner, "write", 2))
        .await;
    client.until(10).await.expect("a token request");
    let mut refresh = Vec::new();
    varbytes(&mut refresh, token(&room, &editor, "write").as_bytes());
    client.send(11, &refresh).await;
    let closed = client.until(4).await.expect("closed at expiry");
    assert!(
        String::from_utf8_lossy(&closed).contains("token expired"),
        "{}",
        String::from_utf8_lossy(&closed)
    );
}

/// r2 N6: a clean Leave expires only the ids its token offered: a channel
/// that bound another tab's recorded id (its user's) leaves it bindable.
/// Fails if a clean Leave expires an id its token did not offer.
#[tokio::test]
async fn a_clean_leave_keeps_an_id_its_token_did_not_offer() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, room, mut first) = writer(&env, server.port, "base").await;
    first.type_text("-a").await;
    first.until(6).await.expect("ack");
    let id = first.id();
    assert!(id_rows_reach(&env, &room, id, 1).await);
    // Another channel of the user names the tab's id; its token offers
    // another.
    let join = join_payload_as(
        &room,
        &token(&room, &user, "write"),
        Some(client_protocol()),
        id,
    );
    let mut second = Client::open(server.port).await;
    second.send(0, &join).await;
    assert_eq!(second.until(1).await.expect("binds the tab's id"), [1]);
    second.leave(false).await;
    second.send(0, &join).await;
    assert_eq!(
        second.until(1).await.expect("the id still binds"),
        [1],
        "the clean Leave expired another tab's id"
    );
}

/// Security regression (Q236): an Office session (its editor's id, and a
/// DOCX layout worker's) that wrote nothing keeps both ids after its room
/// unloaded when its reconnect's token offers them again, as Go re-grants
/// them from the previous token, so the editor needs no reload; the edits
/// under both land and record them. Fails if such a reconnect is refused or
/// its edits are.
#[tokio::test]
async fn a_session_that_never_wrote_keeps_its_regranted_ids_after_its_room_unloaded() {
    let Some(env) = env() else { return };
    let gateway = gateway(&env).await;
    let server = start_with(&env, Some(&gateway.url)).await;
    let (user, file) = text_file(&env, &gateway, "base").await;
    let room = format!("source:{file}:epoch:1");
    let (client_id, worker) = (fresh_client_id(), fresh_client_id());
    let mut first = Client::open(server.port).await;
    let grant = token_with_worker(&room, &user, client_id, worker);
    assert_eq!(first.joined(&room, &grant).await, 1);
    assert!(first.settle(|c| source_text(c) == "base").await);
    assert_eq!(first.id(), client_id);
    drop(first);
    wait_unloaded(server.port).await;
    let mut back = Client::open(server.port).await;
    back.send(
        0,
        &join_payload_as(
            &room,
            &token_with_worker(&room, &user, client_id, worker),
            Some(client_protocol()),
            client_id,
        ),
    )
    .await;
    assert_eq!(back.until(1).await.expect("the reconnect joins"), [1]);
    let sv = back.doc.transact().state_vector().encode_v1();
    back.send(5, &sync(0, &sv)).await;
    assert!(back.settle(|c| source_text(c) == "base").await);
    for (id, text) in [(worker, "w-"), (client_id, "c-")] {
        let edit = typed_as(&back, id, text);
        back.doc
            .transact_mut()
            .apply_update(Update::decode_v1(&edit).expect("edit"))
            .expect("apply");
        back.send(5, &sync(2, &edit)).await;
        back.until(6).await.expect("the edit is acknowledged");
        assert!(id_rows_reach(&env, &room, id, 1).await, "{text} recorded");
    }
    let mut reader = Client::open(server.port).await;
    assert_eq!(reader.joined(&room, &token(&room, &user, "write")).await, 1);
    assert!(
        reader.settle(|c| source_text(c) == "c-w-base").await,
        "{}",
        source_text(&reader)
    );
}

/// Security regression (Q236): a session that typed but never had a write
/// accepted, reconnecting after its room unloaded, gets its id back with a
/// token that offers it again and its edit lands; with a fresh token instead
/// (its previous one too old or refused) its JOIN is refused as
/// `collaboration-unassigned-id`, never retried. Fails if either answer
/// changes.
#[tokio::test]
async fn a_typed_but_unaccepted_session_gets_its_id_back_only_with_a_regrant() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, room, mut session) = writer(&env, server.port, "base").await;
    let id = session.id();
    let unsent = session.typed("-offline");
    session.leave(true).await;
    wait_unloaded(server.port).await;
    let fresh = token(&room, &user, "write");
    session
        .send(
            0,
            &join_payload_as(&room, &fresh, Some(client_protocol()), id),
        )
        .await;
    let reason = text_payload(&session.until(2).await.expect("refused"));
    assert_eq!(reason, "collaboration-unassigned-id");
    session.channel += 1;
    session.inbox.clear();
    assert_eq!(
        session
            .joined(&room, &token_offering(&room, &user, "write", id))
            .await,
        1
    );
    assert_eq!(session.id(), id);
    session.send(5, &sync(2, &unsent)).await;
    session.until(6).await.expect("the offline edit lands");
    let mut reader = Client::open(server.port).await;
    reader.joined(&room, &token(&room, &user, "write")).await;
    assert!(
        reader.settle(|c| c.block_text() == "base-offline").await,
        "{}",
        reader.block_text()
    );
}

/// Security regression (Q236, Q472): two sessions presenting the same
/// previous token are offered the same unrecorded id; the first JOIN binds
/// it and the second is refused as `collaboration-client-id` while the first
/// is live, so two documents never write under one id: whether neither
/// names an editing session id (older clients), only the second does, or
/// they name different ones. Fails if both bind.
#[tokio::test]
async fn one_regranted_id_binds_one_live_session() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, material) = note(&env, "base").await;
    let room = format!("material:{material}:schema:1");
    let id = fresh_client_id();
    let grant = token_offering(&room, &user, "write", id);
    let mut first = Client::open(server.port).await;
    first
        .send(
            0,
            &join_payload_as(&room, &grant, Some(client_protocol()), id),
        )
        .await;
    assert_eq!(first.until(1).await.expect("the first joins"), [1]);
    let port = server.port;
    let refused = move |payload: Vec<u8>| async move {
        let mut second = Client::open(port).await;
        second.send(0, &payload).await;
        text_payload(&second.until(2).await.expect("refused"))
    };
    let older = join_payload_as(&room, &grant, Some(client_protocol()), id);
    assert_eq!(refused(older).await, "collaboration-client-id");
    let named = join_payload_in(&room, &grant, id, session_id());
    assert_eq!(refused(named).await, "collaboration-client-id");
    // Two sessions naming different ids.
    let id = fresh_client_id();
    let grant = token_offering(&room, &user, "write", id);
    first.channel += 1;
    first
        .send(0, &join_payload_in(&room, &grant, id, session_id()))
        .await;
    assert_eq!(first.until(1).await.expect("the first joins"), [1]);
    let other = join_payload_in(&room, &grant, id, session_id());
    assert_eq!(refused(other).await, "collaboration-client-id");
}

/// Security regression (Q472): a session whose socket dropped without the
/// server seeing it close rejoins at once: its JOIN, naming the same
/// editing session id, binds its ids (its DOCX worker's too) while the old
/// channel is still open, the old channel hears CLOSED and leaves the room,
/// and the ids are the new channel's alone: another session's JOIN is
/// refused while the new channel holds them and binds once it left. Fails if
/// the rejoin waits for the old channel's close or the old channel keeps
/// its ids.
#[tokio::test]
async fn a_sessions_rejoin_takes_over_its_stale_channel_at_once() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, material) = note(&env, "base").await;
    let room = format!("material:{material}:schema:1");
    let (id, worker) = (fresh_client_id(), fresh_client_id());
    let grant = token_with_worker(&room, &user, id, worker);
    let session = session_id();
    let mut old = Client::open(server.port).await;
    old.send(0, &join_payload_in(&room, &grant, id, session))
        .await;
    assert_eq!(old.until(1).await.expect("the session joins"), [1]);
    // Its socket drops unseen: the old one stays open, and the session
    // joins again on a new one.
    let mut new = Client::open(server.port).await;
    new.send(0, &join_payload_in(&room, &grant, id, session))
        .await;
    assert_eq!(new.until(1).await.expect("the rejoin binds at once"), [1]);
    let closed = old.until(4).await.expect("the stale channel closes");
    assert!(String::from_utf8_lossy(&closed).contains("collaboration-rejoined"));
    // Another session, on the new socket's next channel.
    let other = join_payload_in(&room, &grant, id, session_id());
    new.channel = 2;
    new.send(0, &other).await;
    let reason = text_payload(&new.until(2).await.expect("refused"));
    assert_eq!(reason, "collaboration-client-id");
    new.channel = 1;
    new.leave(true).await;
    new.send(0, &other).await;
    assert_eq!(new.until(1).await.expect("bindable once it left"), [1]);
}

/// A client `id` of a new session joined to `room` with `token` and its
/// editing session id, synced to the note's "base".
async fn session_on(port: u16, room: &str, token: &str, id: u64, session: [u8; 16]) -> Client {
    let mut client = Client::open(port).await;
    client.doc = Doc::with_options(ydoc::doc_options(id));
    client
        .send(0, &join_payload_in(room, token, id, session))
        .await;
    assert_eq!(client.until(1).await.expect("the session joins"), [1]);
    let sv = client.doc.transact().state_vector().encode_v1();
    client.send(5, &sync(0, &sv)).await;
    assert!(client.settle(|c| c.block_text() == "base").await);
    client
}

/// Security regression (Q472): the editing session id is the client's own
/// word, so another user's JOIN naming a session's id, with a token offering
/// that session's live id, never takes its channel over: it is refused as
/// `collaboration-client-id`, and the session's channel stays and its edit
/// lands. Fails if the session id alone lets a JOIN take a channel over.
#[tokio::test]
async fn another_users_join_naming_a_session_id_never_takes_it_over() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (owner, editor, room) = shared_note(&env, "base").await;
    let id = fresh_client_id();
    let session = session_id();
    let own = token_offering(&room, &owner, "write", id);
    let mut victim = session_on(server.port, &room, &own, id, session).await;
    let mut other = Client::open(server.port).await;
    let taken = token_offering(&room, &editor, "write", id);
    other
        .send(0, &join_payload_in(&room, &taken, id, session))
        .await;
    let reason = text_payload(&other.until(2).await.expect("refused"));
    assert_eq!(reason, "collaboration-client-id");
    victim.type_text("-a").await;
    victim.until(6).await.expect("the session's edit lands");
}

/// Security regression (Q472): a takeover reaches only channels that joined
/// before the JOIN. A late JOIN from the session's older socket (its dead
/// socket's JOIN finishing after the session rejoined) is refused while the
/// newer channel is live, and the newer channel stays open and its edit
/// lands. Fails if a JOIN may take over a channel that joined after it.
#[tokio::test]
async fn a_late_join_from_an_older_socket_never_takes_over_the_newer_channel() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, material) = note(&env, "base").await;
    let room = format!("material:{material}:schema:1");
    let id = fresh_client_id();
    let grant = token_offering(&room, &user, "write", id);
    let session = session_id();
    // The older socket is served first: it joins another note.
    let mut older = Client::open(server.port).await;
    let elsewhere = format!("material:{}:schema:1", note_for(&env, &user, "other").await);
    older
        .joined(&elsewhere, &token(&elsewhere, &user, "write"))
        .await;
    let mut newer = session_on(server.port, &room, &grant, id, session).await;
    older.channel = 2;
    older
        .send(0, &join_payload_in(&room, &grant, id, session))
        .await;
    let reason = text_payload(&older.until(2).await.expect("refused"));
    assert_eq!(reason, "collaboration-client-id");
    newer.type_text("-a").await;
    newer
        .until(6)
        .await
        .expect("the newer channel's edit lands");
}

/// Security regression (Q472): a takeover binds a recorded id too. A
/// session whose editor id is recorded (it wrote) and whose DOCX layout
/// worker id is not rejoins at once after an unseen drop, and its stale
/// channel closes; before Q472 the stale channel's live worker id held the
/// rejoin until the silent close. Fails if the stale channel's ids still
/// count as live or the stale channel stays open.
#[tokio::test]
async fn a_takeover_binds_a_recorded_id_with_an_unrecorded_worker_id() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, material) = note(&env, "base").await;
    let room = format!("material:{material}:schema:1");
    let (id, worker) = (fresh_client_id(), fresh_client_id());
    let grant = token_with_worker(&room, &user, id, worker);
    let session = session_id();
    let mut old = session_on(server.port, &room, &grant, id, session).await;
    old.type_text("-a").await;
    old.until(6).await.expect("the editor's write is accepted");
    assert!(
        id_rows_reach(&env, &room, id, 1).await,
        "the editor id recorded"
    );
    assert_eq!(id_rows(&env, &room, worker).await, 0);
    let mut new = Client::open(server.port).await;
    new.send(0, &join_payload_in(&room, &grant, id, session))
        .await;
    assert_eq!(new.until(1).await.expect("the rejoin binds at once"), [1]);
    let closed = old.until(4).await.expect("the stale channel closes");
    assert!(String::from_utf8_lossy(&closed).contains("collaboration-rejoined"));
}

/// Q477: a same-session takeover hands the stale channel's cursor to the new
/// channel. A collaborator keeps the user's last cursor, hears no removal
/// across the takeover, and sees the rejoined session's next change, one
/// clock past the state it resent unchanged. Fails if the takeover removes
/// the stale channel's awareness entry.
#[tokio::test]
async fn a_takeover_keeps_the_sessions_cursor_for_collaborators() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (owner, editor, room) = shared_note(&env, "base").await;
    let id = fresh_client_id();
    let session = session_id();
    let grant = token_offering(&room, &owner, "write", id);
    let mut old = session_on(server.port, &room, &grant, id, session).await;
    let mut peer = Client::open(server.port).await;
    peer.joined(&room, &token(&room, &editor, "write")).await;
    old.send(7, &awareness_update(id, 1, r#"{"s":"AQ=="}"#))
        .await;
    peer.states_of(id, |state| state.contains("AQ==")).await;
    // The socket drops unseen; the session rejoins, resends its state at the
    // same clock (as `joined()` does), then moves its cursor.
    let mut new = Client::open(server.port).await;
    new.send(0, &join_payload_in(&room, &grant, id, session))
        .await;
    assert_eq!(new.until(1).await.expect("the rejoin binds"), [1]);
    new.send(7, &awareness_update(id, 1, r#"{"s":"AQ=="}"#))
        .await;
    new.send(7, &awareness_update(id, 2, r#"{"s":"Ag=="}"#))
        .await;
    let seen = peer.states_of(id, |state| state.contains("Ag==")).await;
    assert!(!seen.iter().any(|state| state == "null"), "{seen:?}");
}

/// Security regression (Q236): a clean Leave (the tab holds no unsent edits)
/// expires the session's row, so its id never binds again and the next room
/// load clears the row; a Leave with unsent edits keeps it. Fails if a clean
/// Leave leaves the id bindable or its row in place, or if an unclean one
/// expires it.
#[tokio::test]
async fn a_clean_leave_expires_the_sessions_row() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, room, mut clean) = writer(&env, server.port, "base").await;
    clean.type_text("-a").await;
    clean.until(6).await.expect("ack");
    let mut kept = Client::open(server.port).await;
    kept.joined(&room, &token(&room, &user, "write")).await;
    assert!(kept.settle(|c| c.block_text() == "base-a").await);
    kept.type_text("-b").await;
    kept.until(6).await.expect("ack");
    let (gone, stays) = (clean.id(), kept.id());
    assert!(id_rows_reach(&env, &room, gone, 1).await);
    assert!(id_rows_reach(&env, &room, stays, 1).await);
    clean.leave(false).await;
    kept.leave(true).await;
    // The expired id no longer binds, even offered again.
    clean
        .send(
            0,
            &join_payload_as(
                &room,
                &token_offering(&room, &user, "write", gone),
                Some(client_protocol()),
                gone,
            ),
        )
        .await;
    let reason = text_payload(&clean.until(2).await.expect("refused"));
    assert_eq!(reason, "collaboration-unassigned-id");
    assert_eq!(
        kept.joined(&room, &token(&room, &user, "write")).await,
        1,
        "a Leave with unsent edits keeps the id"
    );
    kept.leave(true).await;
    wait_unloaded(server.port).await;
    let mut opener = Client::open(server.port).await;
    opener.joined(&room, &token(&room, &user, "read")).await;
    assert!(opener.settle(|c| c.block_text() == "base-a-b").await);
    assert_eq!(
        id_rows(&env, &room, gone).await,
        0,
        "the expired row cleared"
    );
    assert_eq!(id_rows(&env, &room, stays).await, 1);
}

/// An update over `from`'s state appending `text` to its first block under
/// `client`.
fn forged(from: &Doc, client: u64, text: &str) -> Vec<u8> {
    let doc = Doc::with_options(ydoc::doc_options(client));
    let state = from
        .transact()
        .encode_state_as_update_v1(&StateVector::default());
    doc.transact_mut()
        .apply_update(Update::decode_v1(&state).expect("state"))
        .expect("apply");
    typed_into_note(text)(&doc);
    doc.transact()
        .encode_state_as_update_v1(&from.transact().state_vector())
}

/// Security regression (Q213, Epo 2026-10-23): an update under a client id
/// the server did not assign to the writer's user is refused, and the next
/// edit of the session the id was assigned to lands. Fails if a connection
/// may write under any client id.
#[tokio::test]
async fn a_writer_cannot_write_under_another_writers_client_id() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (owner, editor, room) = shared_note(&env, "base").await;
    let mut victim = Client::open(server.port).await;
    victim.joined(&room, &token(&room, &owner, "write")).await;
    assert!(victim.settle(|c| c.block_text() == "base").await);
    victim.type_text("-a").await;
    victim.until(6).await.expect("ack");
    let mut forger = Client::open(server.port).await;
    forger.joined(&room, &token(&room, &editor, "write")).await;
    assert!(forger.settle(|c| c.block_text() == "base-a").await);
    // An update under another user's id is refused; the edit the id's own
    // session made meanwhile lands.
    let pending = victim.typed("-b");
    let forgery = forged(&forger.doc, victim.doc.client_id().get(), "-forged");
    forger.send(5, &sync(2, &forgery)).await;
    let closed = forger.until(4).await.expect("the forger's channel closes");
    assert!(
        String::from_utf8_lossy(&closed).contains("client id"),
        "{}",
        String::from_utf8_lossy(&closed)
    );
    let (rejected, _) = forger.stateless("document-rejected").await;
    assert_eq!(rejected["code"], "unassigned");
    victim.send(5, &sync(2, &pending)).await;
    victim.until(6).await.expect("ack");
    let mut reader = Client::open(server.port).await;
    reader.joined(&room, &token(&room, &owner, "write")).await;
    assert!(
        reader.settle(|c| c.block_text() == "base-a-b").await,
        "{}",
        reader.block_text()
    );
}

/// Epo 2026-10-24 (L3): edits made before a document had its assigned id,
/// under an id nobody was assigned, are refused as they are with the
/// `unassigned` code, and the room is not left stuck: another session of
/// the user joins and writes. The id is never recorded, and a JOIN naming it
/// hears `collaboration-unassigned-id`, so no retry binds it. Fails if such
/// edits are admitted or the refusal loses its code.
#[tokio::test]
async fn edits_under_an_unassigned_client_id_are_refused_with_their_own_code() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, room, mut early) = writer(&env, server.port, "base").await;
    let unassigned = fresh_client_id();
    early
        .send(5, &sync(2, &forged(&early.doc, unassigned, "-early")))
        .await;
    let closed = early.until(4).await.expect("the channel closes");
    assert!(
        String::from_utf8_lossy(&closed).contains("client id"),
        "{}",
        String::from_utf8_lossy(&closed)
    );
    let (rejected, _) = early.stateless("document-rejected").await;
    assert_eq!(rejected["code"], "unassigned");
    let mut next = Client::open(server.port).await;
    assert_eq!(next.joined(&room, &token(&room, &user, "write")).await, 1);
    assert!(next.settle(|c| c.block_text() == "base").await);
    next.type_text("-next").await;
    next.until(6).await.expect("the next session writes");
    let rows: i64 = db(&env)
        .await
        .query_one(
            "SELECT count(*) FROM material_yjs_client_ids WHERE material_id=$1 AND client_id=$2",
            &[&material_of(&room), &(unassigned as i64)],
        )
        .await
        .expect("count")
        .get(0);
    assert_eq!(rows, 0, "an unassigned id is never recorded");
    let mut retry = Client::open(server.port).await;
    retry
        .send(
            0,
            &join_payload_as(
                &room,
                &token(&room, &user, "write"),
                Some(client_protocol()),
                unassigned,
            ),
        )
        .await;
    let reason = text_payload(&retry.until(2).await.expect("refused"));
    assert_eq!(reason, "collaboration-unassigned-id");
}

/// Security regression (Q226, binding review M2): every JOIN guard of the
/// client-id binding refuses: a JOIN naming an id a live read channel holds,
/// or a write token whose worker id one holds, as `collaboration-client-id`,
/// and an id stored as another user's or one its token does not offer that
/// no user holds as `collaboration-unassigned-id`. Fails if any of those
/// guards is removed.
#[tokio::test]
async fn every_join_guard_refuses_a_client_id_it_may_not_bind() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (owner, editor, room) = shared_note(&env, "base").await;
    let mut first = Client::open(server.port).await;
    first.joined(&room, &token(&room, &owner, "write")).await;
    assert!(first.settle(|c| c.block_text() == "base").await);
    first.type_text("-a").await;
    first.until(6).await.expect("ack");
    let owners = first.id();
    let refused_as = async |payload: Vec<u8>, why: &str, expected: &str| {
        let mut client = Client::open(server.port).await;
        client.send(0, &payload).await;
        let reason = text_payload(&client.until(2).await.expect(why));
        assert_eq!(reason, expected, "{why}");
    };
    let refused = async |payload: Vec<u8>, why: &str| {
        refused_as(payload, why, "collaboration-client-id").await
    };
    // Another user's stored id, named with the joiner's own fresh token.
    let editors = token(&room, &editor, "write");
    refused_as(
        join_payload_as(&room, &editors, Some(client_protocol()), owners),
        "another user's id",
        "collaboration-unassigned-id",
    )
    .await;
    // A free id other than the one the token offers.
    refused_as(
        join_payload_as(&room, &editors, Some(client_protocol()), fresh_client_id()),
        "an id the token does not offer",
        "collaboration-unassigned-id",
    )
    .await;
    // An id a live read channel holds, though a token offers it.
    let mut reader = Client::open(server.port).await;
    assert_eq!(
        reader.joined(&room, &token(&room, &editor, "read")).await,
        0
    );
    let readers = reader.id();
    refused(
        join_payload_as(
            &room,
            &token_offering(&room, &editor, "write", readers),
            Some(client_protocol()),
            readers,
        ),
        "a read channel's id",
    )
    .await;
    // A worker id that is taken (here the live read channel's).
    let session = fresh_client_id();
    refused(
        join_payload_as(
            &room,
            &token_with_worker(&room, &owner, session, readers),
            Some(client_protocol()),
            session,
        ),
        "a taken worker id",
    )
    .await;
}

/// Security regression (Q226, binding review M1): a channel that joined
/// with a read token and whose refreshed token is writable writes under its
/// bound id, its first write records it, and a reconnect naming the id
/// joins. Fails if the refreshed channel's edits are refused.
#[tokio::test]
async fn a_channel_whose_token_turns_writable_stores_its_id_and_its_edits_land() {
    let Some(env) = env() else { return };
    let gateway = gateway(&env).await;
    let server = start_with(&env, Some(&gateway.url)).await;
    let (user, file) = text_file(&env, &gateway, "base").await;
    let room = format!("source:{file}:epoch:1");
    let mut client = Client::open(server.port).await;
    assert_eq!(client.joined(&room, &token(&room, &user, "read")).await, 0);
    assert!(client.settle(|c| source_text(c) == "base").await);
    let id = client.id();
    let mut refresh = Vec::new();
    varbytes(&mut refresh, token(&room, &user, "write").as_bytes());
    client.send(11, &refresh).await;
    // The refresh lands before the edit.
    tokio::time::sleep(Duration::from_millis(500)).await;
    let before = client.doc.transact().state_vector();
    client
        .doc
        .get_or_insert_text("source")
        .insert(&mut client.doc.transact_mut(), 0, "w-");
    let edit = client.doc.transact().encode_state_as_update_v1(&before);
    client.send(5, &sync(2, &edit)).await;
    client.until(6).await.expect("the edit is acknowledged");
    // A reconnect names the stored id with a fresh token.
    client.channel += 1;
    client.inbox.clear();
    client
        .send(
            0,
            &join_payload_as(
                &room,
                &token(&room, &user, "write"),
                Some(client_protocol()),
                id,
            ),
        )
        .await;
    assert_eq!(client.until(1).await.expect("the reconnect joins"), [1]);
    let mut reader = Client::open(server.port).await;
    assert_eq!(reader.joined(&room, &token(&room, &user, "write")).await, 1);
    assert!(
        reader.settle(|c| source_text(c) == "w-base").await,
        "{}",
        source_text(&reader)
    );
}

/// Security regression (Q226, binding review M4; Q236): a session's id is
/// recorded at its first accepted write off the room's task, so while that
/// insert waits on the database (held here by a table lock) the write is
/// acknowledged and reaches the room's other members, and the row appears
/// once the lock goes. Fails if the room waits on the insert.
#[tokio::test]
async fn a_held_client_id_insert_stalls_no_channel() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (owner, editor, room) = shared_note(&env, "base").await;
    let mut a = Client::open(server.port).await;
    a.joined(&room, &token(&room, &owner, "write")).await;
    assert!(a.settle(|c| c.block_text() == "base").await);
    let mut b = Client::open(server.port).await;
    b.joined(&room, &token(&room, &editor, "write")).await;
    assert!(b.settle(|c| c.block_text() == "base").await);
    let lock = db(&env).await;
    lock.batch_execute("BEGIN; LOCK TABLE material_yjs_client_ids IN SHARE MODE")
        .await
        .expect("lock");
    a.type_text("-a").await;
    a.until(6).await.expect("ack while the insert waits");
    assert!(
        b.settle(|c| c.block_text() == "base-a").await,
        "{}",
        b.block_text()
    );
    assert_eq!(id_rows(&env, &room, a.id()).await, 0);
    lock.batch_execute("ROLLBACK").await.expect("unlock");
    assert!(id_rows_reach(&env, &room, a.id(), 1).await);
}

/// Security regression (Q226 M3, Epo 2026-10-24): a room's first write
/// under an id refreshes its row's last write time, a room load clears rows
/// unwritten for 7 days, and an id in the document's history is never bound
/// again though its row is gone. Fails if the first write leaves the row's
/// time alone (a writing session's row would be cleared), if a load clears
/// nothing, or if a cleared id can be bound.
#[tokio::test]
async fn unused_client_id_rows_clear_at_a_room_load_and_their_ids_stay_taken() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (owner, editor, room) = shared_note(&env, "base").await;
    let material = material_of(&room).to_owned();
    let pg = db(&env).await;
    let age = async |id: u64| {
        pg.execute(
            "UPDATE material_yjs_client_ids SET last_write_at = now() - interval '8 days'
             WHERE material_id=$1 AND client_id=$2",
            &[&material, &(id as i64)],
        )
        .await
        .expect("age the row");
    };
    let reload = async || {
        wait_unloaded(server.port).await;
        let mut opener = Client::open(server.port).await;
        opener.joined(&room, &token(&room, &editor, "read")).await;
        assert!(opener.settle(|c| c.block_text().starts_with("base")).await);
    };
    let mut first = Client::open(server.port).await;
    first.joined(&room, &token(&room, &owner, "write")).await;
    assert!(first.settle(|c| c.block_text() == "base").await);
    let id = first.id();
    first.type_text("-a").await;
    first.until(6).await.expect("ack");
    assert!(id_rows_reach(&env, &room, id, 1).await);
    first.leave(true).await;
    reload().await;
    // Aged while the room is loaded, the row is refreshed by its first write
    // in this room life.
    first.joined(&room, &token(&room, &owner, "write")).await;
    assert!(first.settle(|c| c.block_text() == "base-a").await);
    age(id).await;
    first.type_text("-b").await;
    first.until(6).await.expect("ack");
    first.leave(true).await;
    reload().await;
    assert_eq!(
        id_rows(&env, &room, id).await,
        1,
        "a row written to in its room's life is kept"
    );
    // Unwritten for 8 days: the next load clears it.
    age(id).await;
    reload().await;
    assert_eq!(
        id_rows(&env, &room, id).await,
        0,
        "a row unwritten for 7 days is cleared"
    );
    // Its id stays in the document's history: no JOIN binds it again,
    // whether its token offers it or not.
    for (user, offer) in [
        (&editor, token_offering(&room, &editor, "write", id)),
        (&owner, token(&room, &owner, "write")),
    ] {
        let mut later = Client::open(server.port).await;
        later
            .send(
                0,
                &join_payload_as(&room, &offer, Some(client_protocol()), id),
            )
            .await;
        let reason = text_payload(&later.until(2).await.expect("refused"));
        assert_eq!(reason, "collaboration-unassigned-id", "{user}");
    }
}

/// A client id in the range reserved for override-seed copies (M5).
const RESERVED_ID: u64 = (1 << 32) + 7;

/// Security regression (r2 N8): until override-seed copies exist, no room
/// admits structs under the range reserved for them (2^32 up to the PPTX
/// bootstrap id), not even from a source file's editor: the source room
/// refuses them as under any unassigned id, and so does a note room. Fails if
/// either room admits a reserved id.
#[tokio::test]
async fn reserved_copy_ids_are_refused_until_override_seeds_exist() {
    let Some(env) = env() else { return };
    let gateway = gateway(&env).await;
    let server = start_with(&env, Some(&gateway.url)).await;
    let (user, file) = text_file(&env, &gateway, "base").await;
    let room = format!("source:{file}:epoch:1");
    let mut editor = Client::open(server.port).await;
    assert_eq!(editor.joined(&room, &token(&room, &user, "write")).await, 1);
    assert!(editor.settle(|c| source_text(c) == "base").await);
    editor
        .send(5, &sync(2, &typed_as(&editor, RESERVED_ID, "r-")))
        .await;
    let closed = editor.until(4).await.expect("the editor's write closes");
    assert!(
        String::from_utf8_lossy(&closed).contains("client id"),
        "{}",
        String::from_utf8_lossy(&closed)
    );
    let (failed, _) = editor.stateless("source-checkpoint-failed").await;
    assert_eq!(failed["code"], "unassigned");
    let (_, _, mut writer) = writer(&env, server.port, "note").await;
    writer
        .send(5, &sync(2, &forged(&writer.doc, RESERVED_ID, "-copy")))
        .await;
    let closed = writer.until(4).await.expect("the note refuses it");
    assert!(
        String::from_utf8_lossy(&closed).contains("client id"),
        "{}",
        String::from_utf8_lossy(&closed)
    );
}

/// Security regression (Epo 2026-10-19): a room keeps at most 256 awareness
/// client ids: 257 sessions, each writing its own id, leave 256 in its
/// states. A removed id counts until its removal went out (rate-limit review
/// r3 S6): a removal and a new session's id in one frame leave 255. Fails if
/// the room keeps every id its members send, or counts only live ids.
#[tokio::test]
async fn a_room_keeps_at_most_256_awareness_client_ids() {
    let Some(env) = env() else { return };
    // One user's 258 channels, past the 22 joined documents a user holds and
    // the 4 connections to one document.
    let server = start_configured(
        &env,
        env.api.as_deref(),
        &[
            ("COLLABORATION_JOINED_PER_USER", "300"),
            ("COLLABORATION_CONNECTIONS_PER_DOCUMENT", "300"),
        ],
    )
    .await;
    let (user, room, mut client) = writer(&env, server.port, "crowd").await;
    let mut sessions = vec![(1, client.id())];
    for channel in 2..=258u64 {
        let session = token(&room, &user, "write");
        client
            .send_on(
                channel,
                0,
                &join_payload(&room, &session, Some(client_protocol())),
            )
            .await;
        assert!(client.until(1).await.is_some(), "channel {channel} joined");
        sessions.push((channel, token_client_id(&session).expect("client id")));
    }
    for (channel, id) in &sessions[..257] {
        let entry = awareness_update(*id, 1, "{}");
        client.send_on(*channel, 7, &entry).await;
    }
    assert_eq!(client.awareness_states(1).await.len(), 256);
    let ((removed_channel, removed), (new_channel, new)) = (sessions[1], sessions[257]);
    let mut churn = frame(removed_channel, 7, &awareness_update(removed, 2, "null"));
    churn.extend(frame(new_channel, 7, &awareness_update(new, 1, "{}")));
    client
        .ws
        .send(Ws::Binary(churn.into()))
        .await
        .expect("send");
    assert_eq!(client.awareness_states(1).await.len(), 255);
}

/// Security regression (Epo 2026-10-19): a socket that has joined no room
/// within about 10 s is closed, while one that joined stays open. Fails if
/// an idle socket is kept.
#[tokio::test]
async fn a_socket_that_joins_no_room_closes() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (_, _, mut joined) = writer(&env, server.port, "joined").await;
    let mut idle = Client::open(server.port).await;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(15);
    let closed = loop {
        match tokio::time::timeout_at(deadline, idle.ws.next()).await {
            Ok(Some(Ok(Ws::Close(frame)))) => {
                break frame.map(|frame| (u16::from(frame.code), frame.reason.to_string()));
            }
            Ok(Some(Ok(_))) => {}
            _ => break None,
        }
    };
    assert_eq!(closed, Some((1008, "no room joined".into())));
    joined.type_text("!").await;
    assert!(
        joined.until(6).await.is_some(),
        "the joined socket still serves"
    );
}

/// A socket from 127.0.0.1, or from `address` behind Cloudflare.
async fn connect(
    port: u16,
    address: Option<&str>,
) -> Result<WebSocketStream<MaybeTlsStream<TcpStream>>, tokio_tungstenite::tungstenite::Error> {
    let mut request = format!("ws://127.0.0.1:{port}/")
        .into_client_request()
        .expect("request");
    request
        .headers_mut()
        .insert("origin", ORIGIN.parse().expect("origin"));
    if let Some(address) = address {
        request
            .headers_mut()
            .insert("cf-connecting-ip", address.parse().expect("address"));
    }
    tokio_tungstenite::connect_async(request)
        .await
        .map(|(ws, _)| ws)
}

/// Security regression (Epo 2026-10-19): a client address holds a capped
/// number of sockets (Cloudflare's `CF-Connecting-IP` when present); one more
/// is refused before the upgrade, and a closed one frees its place. Fails if
/// sockets are not counted per address.
#[tokio::test]
async fn a_client_address_holds_a_capped_number_of_sockets() {
    let Some(env) = env() else { return };
    let server = start_configured(
        &env,
        env.api.as_deref(),
        &[("COLLABORATION_SOCKETS_PER_ADDRESS", "2")],
    )
    .await;
    let first = connect(server.port, None).await.expect("first");
    let _second = connect(server.port, None).await.expect("second");
    let refused = connect(server.port, None).await;
    assert!(
        matches!(
            &refused,
            Err(tokio_tungstenite::tungstenite::Error::Http(response))
                if response.status() == 429
        ),
        "{refused:?}"
    );
    assert!(connect(server.port, Some("203.0.113.7")).await.is_ok());
    drop(first);
    let mut reopened = None;
    for _ in 0..50 {
        if let Ok(ws) = connect(server.port, None).await {
            reopened = Some(ws);
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert!(reopened.is_some(), "a closed socket frees its place");
}

/// Security regression (Epo 2026-10-20, rate-limit review r5 S-a): a user
/// holds at most four connections to one document over all their sockets; a
/// fifth closes their oldest one to it (`collaboration-oldest-closed`) and
/// the other four stay. Fails without the per-document cap.
#[tokio::test]
async fn a_fifth_connection_to_one_note_closes_the_users_oldest_to_it() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, room, mut oldest) = writer(&env, server.port, "connections").await;
    let write = token(&room, &user, "write");
    let mut others = Vec::new();
    for _ in 0..4 {
        let mut client = Client::open(server.port).await;
        client.joined(&room, &write).await;
        others.push(client);
    }
    let closed = oldest.until(4).await.expect("the oldest closes");
    assert!(
        String::from_utf8_lossy(&closed).contains("collaboration-oldest-closed"),
        "{}",
        String::from_utf8_lossy(&closed)
    );
    for client in &mut others {
        let closes = client.closes_within(Duration::from_millis(300)).await;
        assert!(closes.is_empty(), "{closes:?}");
    }
}

/// Security regression (Epo 2026-10-20): embed channels count toward their
/// own room's four connections, apart from their note's. Four sockets each
/// holding the note and its set inside it keep all eight channels; a fifth
/// connection to the set (a token naming no note, joined on its own) closes
/// the user's oldest embed channel of it, not that socket's note channel.
/// Fails if embed channels are not counted.
#[tokio::test]
async fn embed_channels_count_toward_their_own_rooms_four_connections() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, room, mut first) = writer(&env, server.port, "a note").await;
    let note = material_of(&room).to_owned();
    let [set] = embedded_sets(&env, &user, &note, 1)
        .await
        .try_into()
        .expect("one set");
    let write = token(&room, &user, "write");
    let embed = embed_token(&set, &user, &note);
    assert_eq!(first.join_embed(2, &set, &embed).await.0, 1);
    let mut others = Vec::new();
    for _ in 0..3 {
        let mut client = Client::open(server.port).await;
        client.joined(&room, &write).await;
        assert_eq!(client.join_embed(2, &set, &embed).await.0, 1);
        others.push(client);
    }
    let closes = first.closes_within(Duration::from_millis(300)).await;
    assert!(closes.is_empty(), "{closes:?}");
    let mut fifth = Client::open(server.port).await;
    fifth
        .send(
            0,
            &join_payload(&set, &token(&set, &user, "write"), Some(client_protocol())),
        )
        .await;
    assert!(fifth.until(1).await.is_some(), "the fifth connection joins");
    let closes = first.closes_within(Duration::from_secs(1)).await;
    assert_eq!(closes.len(), 1, "{closes:?}");
    assert_eq!(closes[0].0, 2);
    assert!(
        closes[0].1.contains("collaboration-oldest-closed"),
        "{closes:?}"
    );
}

/// Rate-limit review r6 S-3: a join closes only what its caps need. A note's
/// second copy of a set closes the first (its twin) before taking a place
/// among the user's connections to the set, so with four connections to it
/// (two tabs and a phone on their own, the first copy in the note) only the
/// first copy closes. Fails if the twin closes after the places are taken
/// (the oldest tab's connection closes too).
#[tokio::test]
async fn a_twin_embed_closes_before_its_places_are_taken() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, room, mut note) = writer(&env, server.port, "a note").await;
    let material = material_of(&room).to_owned();
    let [set] = embedded_sets(&env, &user, &material, 1)
        .await
        .try_into()
        .expect("one set");
    let alone = token(&set, &user, "write");
    let join_alone = |client: Client| {
        let (set, alone) = (set.clone(), alone.clone());
        async move {
            let mut client = client;
            client
                .send(0, &join_payload(&set, &alone, Some(client_protocol())))
                .await;
            assert!(client.until(1).await.is_some(), "joined on its own");
            client
        }
    };
    let mut tabs = vec![
        join_alone(Client::open(server.port).await).await,
        join_alone(Client::open(server.port).await).await,
    ];
    let embed = embed_token(&set, &user, &material);
    assert_eq!(note.join_embed(2, &set, &embed).await.0, 1);
    tabs.push(join_alone(Client::open(server.port).await).await);
    let mut payload = join_payload(&set, &embed, Some(client_protocol()));
    var(&mut payload, 1);
    note.send_on(3, 0, &payload).await;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    let mut closes = Vec::new();
    'joined: loop {
        for (heard, kind, payload) in note.raw_until(deadline).await {
            if kind == 4 {
                closes.push((heard, String::from_utf8_lossy(&payload).into_owned()));
            }
            if heard == 3 && kind == 1 {
                break 'joined;
            }
        }
    }
    closes.extend(note.closes_within(Duration::from_millis(300)).await);
    assert_eq!(closes.len(), 1, "{closes:?}");
    assert_eq!(closes[0].0, 2);
    assert!(
        closes[0].1.contains("collaboration-embed-closed"),
        "{closes:?}"
    );
    for tab in &mut tabs {
        let closes = tab.closes_within(Duration::from_millis(300)).await;
        assert!(closes.is_empty(), "{closes:?}");
    }
}

/// Rate-limit review r6 S-3: a join past both caps closes one channel. With
/// three joined documents allowed and two connections to one document, a
/// user holding another note and two connections to note N who opens N a
/// third time closes their oldest connection to N, which frees a place among
/// their documents too, so the other note stays. Fails if the joined-documents
/// cap also closes its oldest.
#[tokio::test]
async fn a_join_past_both_caps_closes_only_the_oldest_connection_to_its_document() {
    let Some(env) = env() else { return };
    let server = start_configured(
        &env,
        env.api.as_deref(),
        &[
            ("COLLABORATION_JOINED_PER_USER", "3"),
            ("COLLABORATION_CONNECTIONS_PER_DOCUMENT", "2"),
        ],
    )
    .await;
    let (user, _, mut other) = writer(&env, server.port, "another note").await;
    let note = note_of(&env, &user, "note n").await;
    let room = format!("material:{note}:schema:1");
    let write = token(&room, &user, "write");
    let mut connections = Vec::new();
    for _ in 0..3 {
        let mut client = Client::open(server.port).await;
        client.joined(&room, &write).await;
        connections.push(client);
    }
    let closed = connections[0]
        .until(4)
        .await
        .expect("the oldest to N closes");
    assert!(
        String::from_utf8_lossy(&closed).contains("collaboration-oldest-closed"),
        "{}",
        String::from_utf8_lossy(&closed)
    );
    let closes = other.closes_within(Duration::from_millis(500)).await;
    assert!(closes.is_empty(), "{closes:?}");
}

/// Security regression (Epo 2026-10-19): a user holds a capped number of
/// joined documents over all their sockets (22); one more join closes their
/// oldest joined channel instead of being refused, and a channel left frees
/// its place. Fails if joined channels are not counted per user.
#[tokio::test]
async fn a_join_past_the_users_cap_closes_their_oldest_channel() {
    let Some(env) = env() else { return };
    let server = start_configured(
        &env,
        env.api.as_deref(),
        &[("COLLABORATION_JOINED_PER_USER", "2")],
    )
    .await;
    let (user, room, mut oldest) = writer(&env, server.port, "channels").await;
    let write = token(&room, &user, "write");
    let mut other = Client::open(server.port).await;
    other.joined(&room, &write).await;
    other
        .send_on(2, 0, &join_payload(&room, &write, Some(client_protocol())))
        .await;
    assert!(other.until(1).await.is_some(), "the new join goes in");
    let closed = oldest.until(4).await.expect("the oldest closes");
    assert!(
        String::from_utf8_lossy(&closed).contains("collaboration-oldest-closed"),
        "{}",
        String::from_utf8_lossy(&closed)
    );
    // The other socket's two channels are the user's two: leaving one makes
    // room for a third without closing the other.
    other.send_on(2, 3, &[]).await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    oldest.joined(&room, &write).await;
    assert!(
        oldest.settle(|c| c.block_text() == "channels").await,
        "joined again"
    );
    other.drain().await;
    assert!(other.inbox.iter().all(|message| message.kind != 4));
    let metrics = metrics_text(server.port).await;
    assert!(
        metrics
            .lines()
            .any(|line| line == "capy_collaboration_oldest_closed_total 1"),
        "{metrics}"
    );
}

impl Client {
    /// Joins `room` for writing on `channel` of this socket, on a document it
    /// never syncs: a page's many rooms on its one socket.
    async fn holds(&mut self, channel: u64, room: &str, token: &str) {
        let token = session_token(token);
        let client = token_client_id(&token).expect("a client id");
        let join = join_payload_as(room, &token, Some(client_protocol()), client);
        self.send_on(channel, 0, &join).await;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        loop {
            for (heard, kind, payload) in self.raw_until(deadline).await {
                if (heard, kind) == (channel, 1) {
                    assert_eq!(payload[0], 1, "{room} joined for writing");
                    return;
                }
            }
        }
    }
}

/// Channels 1 to `channels` of this socket each close with 4403, and no Stateless
/// frame arrives on any of them first.
async fn channels_close_quietly(socket: &mut Client, channels: u64) {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    let mut open: std::collections::BTreeSet<u64> = (1..=channels).collect();
    while !open.is_empty() {
        for (channel, kind, payload) in socket.raw_until(deadline).await {
            assert_ne!(kind, 9, "{channel} heard {}", text_payload(&payload));
            if kind == 4 {
                let mut at = 0;
                assert_eq!(read_var(&payload, &mut at), 4403, "channel {channel}");
                assert!(open.remove(&channel), "channel {channel} closed twice");
            }
        }
    }
}

/// Security regression (Q634, pair review): one person holds a note, a quiz's
/// content and keys, a flashcard set and a Mermaid diagram on one socket, the
/// owner on each room beside them. Removing them closes every one of their
/// channels with 4403 and no Stateless frame first, and a write rejoin of each is
/// refused on that socket; the owner hears nothing and keeps typing in each room,
/// past the recheck, and the edits store. Fails if a revoke leaves a kind of room
/// out, tells anyone, or takes a room from under its owner.
#[tokio::test]
async fn a_removed_persons_rooms_of_every_kind_on_one_socket_close_and_the_owner_keeps_typing() {
    let Some(env) = env() else { return };
    let server = start_rechecked(&env, env.api.as_deref()).await;
    let (owner, removed, note_room) = shared_note(&env, "note").await;
    let note = material_of(&note_room).to_owned();
    let quiz = quiz_material(&env, &owner, "private").await;
    let set = flashcard_set(&env, &owner, None, &[("c1", "Cell", "")]).await;
    let drawing = diagram_of(&env, &owner, "graph TD").await;
    let client = db(&env).await;
    for material in [&quiz, &set, &drawing] {
        client
            .execute(
                "UPDATE materials SET workspace_id=(SELECT workspace_id FROM materials WHERE id=$2)
                 WHERE id=$1",
                &[material, &note],
            )
            .await
            .expect("filed");
        drop_queued_evictions(&env, &format!("material:{material}:schema:1")).await;
    }
    let (content, keys, set_room, drawing_room) = (
        format!("material:{quiz}:schema:1"),
        format!("keys:{quiz}:schema:1"),
        format!("material:{set}:schema:1"),
        format!("material:{drawing}:schema:1"),
    );
    let rooms = [&note_room, &content, &keys, &set_room, &drawing_room];

    let mut tabs = Vec::new();
    for room in rooms {
        let mut tab = Client::open(server.port).await;
        assert_eq!(tab.joined(room, &token(room, &owner, "write")).await, 1);
        tabs.push(tab);
    }
    let [
        mut note_tab,
        mut content_tab,
        mut keys_tab,
        mut set_tab,
        mut drawing_tab,
    ] = tabs.try_into().ok().expect("five");
    assert!(note_tab.settle(|c| c.block_text() == "note").await);
    let option = [
        "questions",
        "q1",
        "parts",
        "q1-p",
        "answer",
        "options",
        "o0",
    ];
    assert!(
        content_tab
            .settle(|c| map_at(&c.doc, &option).is_some())
            .await
    );
    let ticks = ["keys", "q1-p", "correct"];
    assert!(keys_tab.settle(|c| map_at(&c.doc, &ticks).is_some()).await);
    assert!(set_tab.settle(|c| c.cards().len() == 1).await);
    assert!(drawing_tab.settle(|c| c.source() == "graph TD").await);

    let mut socket = Client::open(server.port).await;
    let mut channel = 0;
    for room in rooms {
        channel += 1;
        socket
            .holds(channel, room, &token(room, &removed, "write"))
            .await;
    }
    // What joining sent, the presence at most a second later: anything from here
    // on follows the removal.
    while let Ok(Some(Ok(_))) =
        tokio::time::timeout(Duration::from_millis(1100), socket.ws.next()).await
    {}

    client
        .execute(
            "DELETE FROM workspace_members WHERE user_id=$1",
            &[&removed],
        )
        .await
        .expect("removed");
    for room in [&note_room, &content, &set_room, &drawing_room] {
        deliver_evictions(&env, room).await;
    }
    channels_close_quietly(&mut socket, channel).await;
    socket.channel = channel;
    for room in rooms {
        assert_eq!(
            refused_join(&mut socket, room, &token(room, &removed, "write")).await,
            "collaboration-forbidden",
            "{room}"
        );
    }

    let stored = [
        ("material_yjs_updates", &note),
        ("material_yjs_updates", &quiz),
        ("material_yjs_key_updates", &quiz),
        ("material_yjs_updates", &set),
        ("material_yjs_updates", &drawing),
    ];
    let mut before = Vec::new();
    for (table, material) in stored {
        before.push(update_rows(&env, table, material).await);
    }
    // At once, and again past the recheck.
    for (round, mark) in ["+", "-"].into_iter().enumerate() {
        note_tab.type_text(mark).await;
        content_tab
            .write(|doc| {
                use yrs::Map;
                let option = map_at(doc, &option).expect("option");
                let Some(yrs::Out::YText(text)) = option.get(&doc.transact(), "text") else {
                    panic!("text")
                };
                text.insert(&mut doc.transact_mut(), 0, mark);
            })
            .await;
        keys_tab
            .write(|doc| {
                use yrs::Map;
                let ticks = map_at(doc, &ticks).expect("ticks");
                let mut txn = doc.transact_mut();
                if round == 0 {
                    ticks.insert(&mut txn, "o1", true);
                } else {
                    ticks.remove(&mut txn, "o0");
                }
            })
            .await;
        set_tab
            .write(|doc| {
                let front = card_face(doc, "c1", "front").expect("front");
                yrs::Text::insert(&front, &mut doc.transact_mut(), 0, mark);
            })
            .await;
        let typed = drawing_tab.type_source(0, mark);
        drawing_tab.send(5, &sync(2, &typed)).await;
        let tabs = [
            &mut note_tab,
            &mut content_tab,
            &mut keys_tab,
            &mut set_tab,
            &mut drawing_tab,
        ];
        for tab in tabs {
            assert!(tab.until(6).await.is_some(), "{mark} acknowledged");
            assert_no_notice(tab);
        }
        tokio::time::sleep(PAST_RECHECK).await;
    }
    let tabs = [
        &mut note_tab,
        &mut content_tab,
        &mut keys_tab,
        &mut set_tab,
        &mut drawing_tab,
    ];
    for tab in tabs {
        persisted(tab, "typed").await;
        stays_connected(tab).await;
    }
    for ((table, material), before) in stored.into_iter().zip(before) {
        let now = update_rows(&env, table, material).await;
        assert!(now > before, "{table} of {material}: {before} then {now}");
    }
}

impl Client {
    /// Joins an embedded set's room on `channel` inside the note channel 1
    /// (Epo 2026-10-20), and waits for the answer to that channel: JOINED
    /// (1), REFUSED (2) or CLOSED (4), with its payload. Nothing read is
    /// applied: the embeds' documents are not this client's.
    async fn join_embed(&mut self, channel: u64, room: &str, token: &str) -> (u8, Vec<u8>) {
        let mut payload = join_payload(room, token, Some(client_protocol()));
        var(&mut payload, 1);
        self.send_on(channel, 0, &payload).await;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        loop {
            for (heard, kind, payload) in self.raw_until(deadline).await {
                if heard == channel && matches!(kind, 1 | 2 | 4) {
                    return (kind, payload);
                }
            }
        }
    }

    /// The next frame's messages as (channel, kind, payload), unapplied;
    /// panics at `deadline`.
    async fn raw_until(&mut self, deadline: tokio::time::Instant) -> Vec<(u64, u8, Vec<u8>)> {
        let Ok(Some(Ok(Ws::Binary(bytes)))) =
            tokio::time::timeout_at(deadline, self.ws.next()).await
        else {
            panic!("nothing arrived in time");
        };
        let (mut at, mut messages) = (0, Vec::new());
        while at < bytes.len() {
            let channel = read_var(&bytes, &mut at);
            let kind = bytes[at];
            at += 1;
            let len = read_var(&bytes, &mut at) as usize;
            messages.push((channel, kind, bytes[at..at + len].to_vec()));
            at += len;
        }
        messages
    }

    /// Whether a `kind` message arrives on `channel` within `window`
    /// (answering pings meanwhile).
    async fn heard_within(&mut self, channel: u64, kind: u8, window: Duration) -> bool {
        let deadline = tokio::time::Instant::now() + window;
        loop {
            let Ok(Some(Ok(message))) = tokio::time::timeout_at(deadline, self.ws.next()).await
            else {
                return false;
            };
            let Ws::Binary(bytes) = message else { continue };
            let mut at = 0;
            while at < bytes.len() {
                let heard = read_var(&bytes, &mut at);
                let heard_kind = bytes[at];
                at += 1;
                let len = read_var(&bytes, &mut at) as usize;
                at += len;
                if (heard, heard_kind) == (channel, kind) {
                    return true;
                }
            }
        }
    }

    /// After a JOIN on `channel`: whether awareness reaches it within `window`
    /// of its JOINED, and the stateless notices it heard after the JOINED
    /// meanwhile; what came before the JOINED (an earlier join's) is skipped.
    async fn awareness_after_join(
        &mut self,
        channel: u64,
        window: Duration,
    ) -> (bool, Vec<String>) {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        let mut joined: Option<tokio::time::Instant> = None;
        let mut notices = Vec::new();
        loop {
            let limit = joined.map_or(deadline, |at| at + window);
            let Ok(Some(Ok(message))) = tokio::time::timeout_at(limit, self.ws.next()).await else {
                assert!(joined.is_some(), "channel {channel} joined");
                return (false, notices);
            };
            let Ws::Binary(bytes) = message else { continue };
            let mut at = 0;
            while at < bytes.len() {
                let heard = read_var(&bytes, &mut at);
                let kind = bytes[at];
                at += 1;
                let len = read_var(&bytes, &mut at) as usize;
                let payload = &bytes[at..at + len];
                at += len;
                if heard != channel {
                    continue;
                }
                if kind == 1 {
                    joined = Some(tokio::time::Instant::now());
                } else if kind == 7 && joined.is_some() {
                    return (true, notices);
                } else if kind == 9 && joined.is_some() {
                    notices.push(text_payload(payload));
                }
            }
        }
    }

    /// Whether the socket stays open for `window`, reading (and so answering
    /// pings) meanwhile.
    async fn still_open(&mut self, window: Duration) -> bool {
        let deadline = tokio::time::Instant::now() + window;
        loop {
            match tokio::time::timeout_at(deadline, self.ws.next()).await {
                Err(_) => return true,
                Ok(Some(Ok(Ws::Close(_)))) | Ok(Some(Err(_))) | Ok(None) => return false,
                Ok(Some(Ok(_))) => {}
            }
        }
    }

    /// Every CLOSED heard in the next `window`, as (channel, payload)
    /// (answering pings meanwhile).
    async fn closes_within(&mut self, window: Duration) -> Vec<(u64, String)> {
        let deadline = tokio::time::Instant::now() + window;
        let mut closes = Vec::new();
        while let Ok(Some(Ok(message))) = tokio::time::timeout_at(deadline, self.ws.next()).await {
            let Ws::Binary(bytes) = message else { continue };
            let mut at = 0;
            while at < bytes.len() {
                let channel = read_var(&bytes, &mut at);
                let kind = bytes[at];
                at += 1;
                let len = read_var(&bytes, &mut at) as usize;
                if kind == 4 {
                    closes.push((
                        channel,
                        String::from_utf8_lossy(&bytes[at..at + len]).into_owned(),
                    ));
                }
                at += len;
            }
        }
        closes
    }
}

/// `count` sets embedded in `note`, owned by `user`: their room names.
async fn embedded_sets(env: &Env, user: &str, note: &str, count: usize) -> Vec<String> {
    let mut rooms = Vec::new();
    for _ in 0..count {
        let set = flashcard_set(env, user, Some(note), &[("c1", "front", "back")]).await;
        rooms.push(format!("material:{set}:schema:1"));
    }
    rooms
}

/// The material id in a `material:<id>:schema:<n>` room name.
fn material_of(room: &str) -> &str {
    room.split(':').nth(1).expect("a material room")
}

/// Security regression (Epo 2026-10-20): an embedded quiz's or set's channel
/// joins inside its note's channel on the same socket and takes no place
/// among the user's joined documents. With a cap of two, a note with 30
/// embeds joined and another document joined keep the note's channel open.
/// Fails if embed channels count toward the cap (the note closes as the
/// oldest).
#[tokio::test]
async fn a_note_with_30_embeds_never_closes_its_own_channel() {
    let Some(env) = env() else { return };
    let server = start_configured(
        &env,
        env.api.as_deref(),
        &[("COLLABORATION_JOINED_PER_USER", "2")],
    )
    .await;
    let (user, room, mut client) = writer(&env, server.port, "a note").await;
    let note = material_of(&room).to_owned();
    for (at, set) in embedded_sets(&env, &user, &note, 30)
        .await
        .iter()
        .enumerate()
    {
        let (kind, payload) = client
            .join_embed(at as u64 + 2, set, &embed_token(set, &user, &note))
            .await;
        assert_eq!(kind, 1, "embed {at}: {}", String::from_utf8_lossy(&payload));
    }
    // The user's second document, on a socket of their own: two with the note.
    let _second = second_note(&env, server.port, &user, "second").await;
    let closes = client.closes_within(Duration::from_secs(1)).await;
    assert!(closes.is_empty(), "{closes:?}");
}

/// Security regression (Epo 2026-10-20): the server checks from an embed's
/// token that its material belongs to the note whose channel it names. An
/// embed of another note is refused as forbidden, and naming a channel that
/// is not a joined note is refused as `collaboration-note-closed`. Fails if
/// the token's note is not compared with the channel's.
#[tokio::test]
async fn an_embed_token_for_another_note_is_refused() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, _, mut client) = writer(&env, server.port, "a note").await;
    let other_note = note_of(&env, &user, "another note").await;
    let [set] = embedded_sets(&env, &user, &other_note, 1)
        .await
        .try_into()
        .expect("one set");
    let (kind, payload) = client
        .join_embed(2, &set, &embed_token(&set, &user, &other_note))
        .await;
    assert_eq!(kind, 2);
    assert!(String::from_utf8_lossy(&payload).contains("collaboration-forbidden"));
    // Its own note's channel is not joined here: not a note channel.
    let mut payload = join_payload(
        &set,
        &embed_token(&set, &user, &other_note),
        Some(client_protocol()),
    );
    var(&mut payload, 9);
    client.send_on(3, 0, &payload).await;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    let refused = loop {
        if let Some((_, _, payload)) = client
            .raw_until(deadline)
            .await
            .into_iter()
            .find(|(channel, kind, _)| *channel == 3 && *kind == 2)
        {
            break payload;
        }
    };
    assert!(String::from_utf8_lossy(&refused).contains("collaboration-note-closed"));
}

/// Security regression (rate-limit review r5 S-b): an embed whose note's
/// channel leaves after the embed authenticated but while its room loads is
/// refused `collaboration-note-closed` when the load ends, never joined
/// without its note (it would take no place among the user's documents and
/// never close with a note). The test holds the set's material lock so the
/// load waits. Fails without the note re-check after the load.
#[tokio::test]
async fn an_embed_whose_note_leaves_while_its_room_loads_is_refused() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, room, mut client) = writer(&env, server.port, "a note").await;
    let note = material_of(&room).to_owned();
    let [set] = embedded_sets(&env, &user, &note, 1)
        .await
        .try_into()
        .expect("one set");
    let mut db = db(&env).await;
    let lock = db.transaction().await.expect("transaction");
    lock.execute(
        "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
        &[&material_of(&set)],
    )
    .await
    .expect("lock");
    let mut payload = join_payload(
        &set,
        &embed_token(&set, &user, &note),
        Some(client_protocol()),
    );
    var(&mut payload, 1);
    client.send_on(2, 0, &payload).await;
    // The embed authenticated once its room's load waits on the lock.
    let mut waiting = false;
    for _ in 0..250 {
        let row = lock
            .query_one(
                "SELECT count(*) FROM pg_locks
                 WHERE locktype = 'advisory' AND NOT granted AND objsubid = 1
                   AND ((classid::bigint << 32) | objid::bigint) = hashtextextended($1, 0)",
                &[&material_of(&set)],
            )
            .await
            .expect("locks");
        if row.get::<_, i64>(0) > 0 {
            waiting = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert!(waiting, "the embed's room load waits on the lock");
    // The note leaves; a junk JOIN after it answers once the LEAVE is read.
    client.send_on(1, 3, &[]).await;
    client
        .send_on(3, 0, &join_payload(&set, "junk", Some(client_protocol())))
        .await;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    let mut heard = Vec::new();
    while !heard.iter().any(|(channel, _, _)| *channel == 3) {
        heard.extend(client.raw_until(deadline).await);
    }
    lock.rollback().await.expect("unlock");
    // The room may announce JOINED before the socket hears that the load
    // ended; the socket then refuses the channel.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    let refusal = loop {
        if let Some((_, _, payload)) = heard
            .iter()
            .find(|(channel, kind, _)| *channel == 2 && matches!(kind, 2 | 4))
        {
            break Some(String::from_utf8_lossy(payload).into_owned());
        }
        let Ok(Some(Ok(Ws::Binary(bytes)))) =
            tokio::time::timeout_at(deadline, client.ws.next()).await
        else {
            break None;
        };
        let mut at = 0;
        while at < bytes.len() {
            let channel = read_var(&bytes, &mut at);
            let kind = bytes[at];
            at += 1;
            let len = read_var(&bytes, &mut at) as usize;
            heard.push((channel, kind, bytes[at..at + len].to_vec()));
            at += len;
        }
    };
    let refusal = refusal.expect("the embed is refused once its room loaded");
    assert!(refusal.contains("collaboration-note-closed"), "{refusal}");
}

/// Security regression (rate-limit review r5 S-a): a note channel holds an
/// embed's room once. Joining the same set again under it closes the earlier
/// channel (`collaboration-embed-closed`, the client joins it again when near
/// the screen), so one note channel cannot take a room's updates many times
/// over. Fails if both channels stay joined.
#[tokio::test]
async fn joining_an_embed_again_under_its_note_closes_the_earlier_channel() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, room, mut client) = writer(&env, server.port, "a note").await;
    let note = material_of(&room).to_owned();
    let [set] = embedded_sets(&env, &user, &note, 1)
        .await
        .try_into()
        .expect("one set");
    let embed = embed_token(&set, &user, &note);
    assert_eq!(client.join_embed(2, &set, &embed).await.0, 1);
    let mut payload = join_payload(&set, &embed, Some(client_protocol()));
    var(&mut payload, 1);
    client.send_on(3, 0, &payload).await;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    let mut closes = Vec::new();
    'joined: loop {
        for (heard, kind, payload) in client.raw_until(deadline).await {
            if kind == 4 {
                closes.push((heard, String::from_utf8_lossy(&payload).into_owned()));
            }
            if heard == 3 && kind == 1 {
                break 'joined;
            }
        }
    }
    closes.extend(client.closes_within(Duration::from_millis(500)).await);
    assert_eq!(closes.len(), 1, "{closes:?}");
    assert_eq!(closes[0].0, 2);
    assert!(
        closes[0].1.contains("collaboration-embed-closed"),
        "{closes:?}"
    );
}

/// Security regression (Epo 2026-10-20): a note channel holds at most 64
/// embed channels: the 65th closes its oldest (`collaboration-embed-closed`,
/// the client joins it again when near the screen), and leaving the note
/// closes every embed channel it holds (`collaboration-note-closed`). Fails
/// without the per-note cap or if embeds outlive their note.
#[tokio::test]
async fn a_notes_65th_embed_closes_its_oldest_and_leaving_the_note_closes_them_all() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, room, mut client) = writer(&env, server.port, "a note").await;
    let note = material_of(&room).to_owned();
    let sets = embedded_sets(&env, &user, &note, 65).await;
    let mut closes = Vec::new();
    for (at, set) in sets.iter().enumerate() {
        let channel = at as u64 + 2;
        let mut payload = join_payload(
            set,
            &embed_token(set, &user, &note),
            Some(client_protocol()),
        );
        var(&mut payload, 1);
        client.send_on(channel, 0, &payload).await;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        'joined: loop {
            for (heard, kind, payload) in client.raw_until(deadline).await {
                if kind == 4 {
                    closes.push((heard, String::from_utf8_lossy(&payload).into_owned()));
                }
                if heard == channel && kind == 1 {
                    break 'joined;
                }
            }
        }
    }
    closes.extend(client.closes_within(Duration::from_millis(500)).await);
    assert_eq!(closes.len(), 1, "{closes:?}");
    assert_eq!(closes[0].0, 2);
    assert!(
        closes[0].1.contains("collaboration-embed-closed"),
        "{closes:?}"
    );
    client.send_on(1, 3, &[]).await;
    let mut closed: Vec<u64> = client
        .closes_within(Duration::from_secs(2))
        .await
        .into_iter()
        .inspect(|(_, reason)| assert!(reason.contains("collaboration-note-closed"), "{reason}"))
        .map(|(channel, _)| channel)
        .collect();
    closed.sort_unstable();
    assert_eq!(closed, (3..=66).collect::<Vec<u64>>());
}

/// Security regression (rate-limit review r3 S9): a JOIN's token is checked
/// before any lookup, so a junk token costs no Redis round trip (a room under
/// its eviction lease answers a bad token as a bad token, not as busy; a
/// draft send too), and a socket sending only such JOINs still closes at the
/// join deadline. Fails if the lease is looked up first (the source answers
/// `source-publishing`, the draft send 503).
#[tokio::test]
async fn a_join_with_a_bad_token_is_refused_before_any_lookup() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let room = "source:junk:epoch:1";
    let redis = redis::Client::open(env.redis.as_str()).expect("redis");
    let mut connection = redis
        .get_multiplexed_async_connection()
        .await
        .expect("redis connection");
    let lease = format!("capy:collaboration:evicting:{room}");
    let _: () = redis::cmd("SET")
        .arg(&lease)
        .arg("test")
        .arg("EX")
        .arg(60)
        .query_async(&mut connection)
        .await
        .expect("lease");
    let mut socket = Client::open(server.port).await;
    let junk = join_payload(room, "junk", Some(client_protocol()));
    socket.send(0, &junk).await;
    let refused = text_payload(&socket.until(2).await.expect("refused"));
    // A draft send runs the same checks.
    let (status, answer) =
        send_drafts(server.port, room, Some("junk"), Some(ORIGIN), vec![0]).await;
    let _: i64 = redis::cmd("DEL")
        .arg(&lease)
        .query_async(&mut connection)
        .await
        .expect("release");
    assert_eq!(refused, "permission-denied");
    assert_eq!(
        (status, &answer["class"]),
        (403, &serde_json::json!("permission"))
    );
    // Junk JOINs every half second do not hold the deadline open.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(14);
    let closed = loop {
        socket.send(0, &junk).await;
        match tokio::time::timeout(Duration::from_millis(500), socket.ws.next()).await {
            Ok(Some(Ok(Ws::Close(frame)))) => {
                break frame.map(|frame| u16::from(frame.code));
            }
            Ok(Some(Ok(_))) | Err(_) => {}
            Ok(_) => break None,
        }
        assert!(tokio::time::Instant::now() < deadline, "still open");
    };
    assert_eq!(closed, Some(1008));
}
#[tokio::test]
async fn redis_comments_and_user_evictions_reach_the_room() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, material) = note(&env, "c").await;
    let room = format!("material:{material}:schema:1");
    let mut client = Client::open(server.port).await;
    client.joined(&room, &token(&room, &user, "write")).await;
    client.until(6).await;
    let redis = redis::Client::open(env.redis.as_str()).expect("redis");
    let mut connection = redis
        .get_multiplexed_async_connection()
        .await
        .expect("redis connection");
    let comments = serde_json::json!({ "room": room, "threadId": "t1" }).to_string();
    let _: i64 = redis::cmd("PUBLISH")
        .arg("capy:collaboration:comments")
        .arg(&comments)
        .query_async(&mut connection)
        .await
        .expect("publish");
    let message = loop {
        let message = text_payload(&client.until(9).await.expect("stateless"));
        if message.contains("comments-invalidated") {
            break message;
        }
    };
    assert!(message.contains("t1"));
    let evict = serde_json::json!({ "mode": "discard", "userId": user }).to_string();
    let _: i64 = redis::cmd("PUBLISH")
        .arg("capy:collaboration:user-evict")
        .arg(&evict)
        .query_async(&mut connection)
        .await
        .expect("publish");
    let closed = client.until(4).await.expect("closed");
    let mut at = 0;
    assert_eq!(read_var(&closed, &mut at), 4403);
}

/// Delivers what an access change queued for `room`, as the API's worker does
/// (a worker that got there first delivers it the same).
async fn deliver_evictions(env: &Env, room: &str) {
    let rows = db(env)
        .await
        .query(
            "DELETE FROM collaboration_eviction_outbox WHERE payload->>'room'=$1
             RETURNING channel, payload::text",
            &[&room],
        )
        .await
        .expect("outbox");
    let mut redis = redis_at(&env.redis).await;
    for row in rows {
        let _: i64 = redis::cmd("PUBLISH")
            .arg(row.get::<_, String>(0))
            .arg(row.get::<_, String>(1))
            .query_async(&mut redis)
            .await
            .expect("publish");
    }
}

/// The server closes this channel with 4403, no notice before it.
async fn closes_quietly(client: &mut Client) {
    let closed = client.until(4).await.expect("closed");
    assert_no_notice(client);
    let mut at = 0;
    let code = read_var(&closed, &mut at);
    assert_eq!(code, 4403, "{}", String::from_utf8_lossy(&closed));
}

/// Nothing this client read told it of an eviction or a discard.
fn assert_no_notice(client: &Client) {
    for message in client.inbox.iter().filter(|message| message.kind == 9) {
        let text = text_payload(&message.payload);
        assert!(
            !text.contains("evictionId")
                && !text.contains("authorization-revoked")
                && !text.contains("room-read-only"),
            "{text}"
        );
    }
}

/// Stays connected for a second and hears no notice.
async fn stays_connected(client: &mut Client) {
    assert!(!client.hears(4, 1000).await, "closed");
    assert_no_notice(client);
}

/// A JOIN of `room` with `token` on a new channel: the refusal's reason.
async fn refused_join(client: &mut Client, room: &str, token: &str) -> String {
    client.channel += 1;
    client.join(room, token).await;
    text_payload(&client.until(2).await.expect("refused"))
}

/// Security regression (Q634, Epo 2026-11-05): removing a member closes that
/// person's connections, both tabs, with 4403 and no notice, and nobody else's;
/// the others keep editing, and the room stores the person's last admitted edit
/// rather than discarding itself under them. Fails if the removal goes back to a
/// discard or a drain (the others close and hear it), closes nobody (no 4403), or
/// a store refuses the person's edit (the others hear `authorization-revoked`).
#[tokio::test]
async fn a_removed_members_connections_close_and_the_others_keep_editing() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (owner, editor, room) = shared_note(&env, "hello").await;
    let third = member(&env, &room, "editor").await;
    let mut olive = Client::open(server.port).await;
    olive.joined(&room, &token(&room, &owner, "write")).await;
    let mut cal = Client::open(server.port).await;
    cal.joined(&room, &token(&room, &third, "write")).await;
    let mut desk = Client::open(server.port).await;
    desk.joined(&room, &token(&room, &editor, "write")).await;
    let mut phone = Client::open(server.port).await;
    phone.joined(&room, &token(&room, &editor, "read")).await;
    assert!(desk.settle(|c| c.block_text() == "hello").await);
    // Its last edit, the store a moment away.
    desk.type_text("!").await;
    desk.until(6).await.expect("ack");
    assert!(olive.settle(|c| c.block_text() == "hello!").await);

    db(&env)
        .await
        .execute("DELETE FROM workspace_members WHERE user_id=$1", &[&editor])
        .await
        .expect("removed");
    deliver_evictions(&env, &room).await;

    closes_quietly(&mut desk).await;
    closes_quietly(&mut phone).await;
    stays_connected(&mut olive).await;
    olive.type_text("?").await;
    olive.until(6).await.expect("ack");
    assert!(cal.settle(|c| c.block_text() == "hello!?").await);
    stays_connected(&mut cal).await;
    persisted(&mut olive, "after-the-removal").await;
    stays_connected(&mut olive).await;
}

/// Security regression (Q634): a token held from before the removal joins
/// nothing and sends no draft, whatever access it names. Fails if a join or a
/// draft send trusts the token instead of the database.
#[tokio::test]
async fn a_held_token_cannot_rejoin_after_removal() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (_, editor, room) = shared_note(&env, "hello").await;
    let (write, read) = (
        token(&room, &editor, "write"),
        token(&room, &editor, "read"),
    );
    let mut desk = Client::open(server.port).await;
    desk.joined(&room, &write).await;
    assert!(desk.settle(|c| c.block_text() == "hello").await);
    db(&env)
        .await
        .execute("DELETE FROM workspace_members WHERE user_id=$1", &[&editor])
        .await
        .expect("removed");
    deliver_evictions(&env, &room).await;
    closes_quietly(&mut desk).await;
    for held in [&write, &read] {
        assert_eq!(
            refused_join(&mut desk, &room, held).await,
            "collaboration-forbidden"
        );
    }
    let (status, _) = send_drafts(
        server.port,
        &room,
        Some(&write),
        Some(ORIGIN),
        drafted(&desk.doc, typed_into_note("!")),
    )
    .await;
    assert_eq!(status, 403);
}

/// Security regression (Q634): a lowered editor's open connection stops writing.
/// Its channel closes with 4403 once the change is delivered, a rejoin with the
/// write token it holds is refused, and the read token it gets instead comes
/// back read-only, where an update closes it. Others stay. Fails if the channel
/// stays open, the held token rejoins, or a read channel can write.
#[tokio::test]
async fn a_lowered_editor_stops_writing_and_a_rejoin_comes_back_read_only() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (owner, editor, room) = shared_note(&env, "hello").await;
    let mut olive = Client::open(server.port).await;
    olive.joined(&room, &token(&room, &owner, "write")).await;
    let write = token(&room, &editor, "write");
    let mut desk = Client::open(server.port).await;
    assert_eq!(desk.joined(&room, &write).await, 1);
    assert!(desk.settle(|c| c.block_text() == "hello").await);

    db(&env)
        .await
        .execute(
            "UPDATE workspace_members SET role='viewer' WHERE user_id=$1",
            &[&editor],
        )
        .await
        .expect("lowered");
    deliver_evictions(&env, &room).await;
    closes_quietly(&mut desk).await;
    stays_connected(&mut olive).await;

    assert_eq!(
        refused_join(&mut desk, &room, &write).await,
        "collaboration-read-only"
    );
    let mut back = Client::open(server.port).await;
    assert_eq!(back.joined(&room, &token(&room, &editor, "read")).await, 0);
    assert!(back.settle(|c| c.block_text() == "hello").await);
    olive.type_text("!").await;
    assert!(back.settle(|c| c.block_text() == "hello!").await);
    back.type_text("?").await;
    let closed = back.until(4).await.expect("closed");
    assert!(String::from_utf8_lossy(&closed).contains("read-only"));
    assert!(!olive.settle(|c| c.block_text().contains('?')).await);
}

/// Security regression (Q634, review F3): a lowered editor's write stops even
/// if the outbox never delivers: the writer's recheck reads the database every
/// 30 s (scaled down here), and closes as the revoke would (4403, no strip, no
/// incident). So what the lowering leaves is at most the edits of that window.
/// Fails if an update past the recheck is admitted, or the close differs from
/// the revoke's.
#[tokio::test]
async fn a_lowered_editor_stops_writing_at_the_recheck_with_nothing_delivered() {
    let Some(env) = env() else { return };
    let server = start_rechecked(&env, env.api.as_deref()).await;
    let (owner, editor, room) = shared_note(&env, "hello").await;
    let mut olive = Client::open(server.port).await;
    olive.joined(&room, &token(&room, &owner, "write")).await;
    let mut desk = Client::open(server.port).await;
    desk.joined(&room, &token(&room, &editor, "write")).await;
    assert!(desk.settle(|c| c.block_text() == "hello").await);
    desk.type_text("!").await;
    desk.until(6).await.expect("ack");
    db(&env)
        .await
        .execute(
            "UPDATE workspace_members SET role='viewer' WHERE user_id=$1",
            &[&editor],
        )
        .await
        .expect("lowered");
    tokio::time::sleep(PAST_RECHECK).await;
    desk.type_text("?").await;
    closes_quietly(&mut desk).await;
    assert!(olive.settle(|c| c.block_text() == "hello!").await);
    assert!(!olive.settle(|c| c.block_text().contains('?')).await);
    assert_eq!(file_incidents(&env, material_of(&room)).await, 0);
}

/// Security regression (Q634, review F3): someone removed while typing closes
/// the same way whichever arrives first, their next update at the recheck or the
/// outbox's revoke: 4403, no notice, no strip, no incident. Fails if the recheck
/// closes with another code, or records the person's last update as lost.
#[tokio::test]
async fn a_removed_person_typing_closes_with_4403_whichever_arrives_first() {
    let Some(env) = env() else { return };
    let server = start_rechecked(&env, env.api.as_deref()).await;
    let (owner, editor, room) = shared_note(&env, "hello").await;
    let third = member(&env, &room, "editor").await;
    let mut olive = synced(server.port, &room, &owner, "hello").await;
    let mut desk = synced(server.port, &room, &editor, "hello").await;
    let mut cal = synced(server.port, &room, &third, "hello").await;
    for (typist, text) in [(&mut desk, "!"), (&mut cal, "+")] {
        typist.type_text(text).await;
        typist.until(6).await.expect("ack");
    }
    let removed = "DELETE FROM workspace_members WHERE user_id=$1";
    let client = db(&env).await;

    // The recheck first: nothing delivered yet.
    client.execute(removed, &[&editor]).await.expect("removed");
    tokio::time::sleep(PAST_RECHECK).await;
    desk.type_text("?").await;
    closes_quietly(&mut desk).await;

    // The revoke first: their next update finds the channel gone.
    client.execute(removed, &[&third]).await.expect("removed");
    deliver_evictions(&env, &room).await;
    closes_quietly(&mut cal).await;
    cal.type_text("-").await;

    stays_connected(&mut olive).await;
    assert!(!olive.settle(|c| c.block_text().contains(['?', '-'])).await);
    assert_eq!(file_incidents(&env, material_of(&room)).await, 0);
}

/// Types into a source room, as `Client::type_text` does into a note.
async fn type_source(client: &mut Client, text: &str) {
    let before = client.doc.transact().state_vector();
    client
        .doc
        .get_or_insert_text("source")
        .insert(&mut client.doc.transact_mut(), 0, text);
    let edit = client.doc.transact().encode_state_as_update_v1(&before);
    client.send(5, &sync(2, &edit)).await;
}

/// Security regression (Q634, review F3): a source writer's recheck tells a lost
/// role from everything else. Go's `role_lost` closes with 4403 and no incident;
/// a file gone keeps its plain close, and the storage limit or a frozen account
/// its `room-read-only`, the strip. Fails if a lost role closes otherwise, or a
/// refusal that is not one closes as if it were.
#[tokio::test]
async fn a_source_writers_recheck_closes_a_lost_role_with_4403_and_keeps_the_strip() {
    let Some(env) = env() else { return };
    let gateway = gateway(&env).await;
    let server = start_rechecked(&env, Some(&gateway.url)).await;
    let (owner, file) = text_file(&env, &gateway, "hello").await;
    let room = format!("source:{file}:epoch:1");
    let (lost, gone, frozen) = (user(&env).await, user(&env).await, user(&env).await);
    let mut olive = Client::open(server.port).await;
    olive.joined(&room, &token(&room, &owner, "write")).await;
    let mut writers = Vec::new();
    for writer in [&lost, &gone, &frozen] {
        let mut client = Client::open(server.port).await;
        client.joined(&room, &token(&room, writer, "write")).await;
        assert!(client.settle(|c| source_text(c).contains("hello")).await);
        type_source(&mut client, "a").await;
        client.until(6).await.expect("ack");
        writers.push(client);
    }
    let [mut lost_tab, mut gone_tab, mut frozen_tab] = writers.try_into().ok().expect("three");
    gateway
        .no_access
        .lock()
        .expect("no access")
        .push((lost.clone(), true));
    gateway.access_answers.lock().expect("answers").extend([
        (gone.clone(), 404, ""),
        (frozen.clone(), 403, "account_over_quota"),
    ]);
    tokio::time::sleep(PAST_RECHECK).await;

    type_source(&mut lost_tab, "b").await;
    closes_quietly(&mut lost_tab).await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(file_incidents(&env, &file).await, 0);

    type_source(&mut gone_tab, "c").await;
    let closed = gone_tab.until(4).await.expect("closed");
    let mut at = 0;
    assert_eq!(read_var(&closed, &mut at), 0);

    type_source(&mut frozen_tab, "d").await;
    let (notice, _) = frozen_tab.stateless("room-read-only").await;
    assert_eq!(notice["room"], room.as_str());
    let closed = frozen_tab.until(4).await.expect("closed");
    let mut at = 0;
    assert_eq!(read_var(&closed, &mut at), 0);
    stays_connected(&mut olive).await;
}

/// Security regression (Q634): a source revoke closes only a lost role: a writer
/// the gateway answers frozen or at the limit, and a room whose epoch moved (a
/// 409, whatever moved it closes the room), stay as they were. Fails if a revoke
/// closes a writer for being read-only, or for a stale epoch.
#[tokio::test]
async fn a_source_revoke_keeps_a_frozen_writer_and_a_moved_epoch() {
    let Some(env) = env() else { return };
    let gateway = gateway(&env).await;
    let server = start_with(&env, Some(&gateway.url)).await;
    let (_, file) = text_file(&env, &gateway, "hello").await;
    let room = format!("source:{file}:epoch:1");
    let (frozen, full, moved, lost) = (
        user(&env).await,
        user(&env).await,
        user(&env).await,
        user(&env).await,
    );
    let mut tabs = Vec::new();
    for writer in [&frozen, &full, &moved, &lost] {
        let mut client = Client::open(server.port).await;
        client.joined(&room, &token(&room, writer, "write")).await;
        client.drain().await;
        tabs.push(client);
    }
    gateway.access_answers.lock().expect("answers").extend([
        (frozen.clone(), 403, "account_over_quota"),
        (full.clone(), 403, "storage_quota_exceeded"),
        (moved.clone(), 409, "epoch_changed"),
    ]);
    gateway
        .no_access
        .lock()
        .expect("no access")
        .push((lost.clone(), true));
    let event = serde_json::json!({
        "evictionId": format!("cev_{}", uuid_like()),
        "fileId": file,
        "mode": "revoke",
        "room": room,
        "type": "access-changed",
    });
    assert!(acknowledged(&env, &event).await);
    let mut lost_tab = tabs.pop().expect("the lost role's");
    closes_quietly(&mut lost_tab).await;
    for tab in &mut tabs {
        stays_connected(tab).await;
    }
}

/// Security regression (Q634): a source room's visitor and a reader of a file
/// hidden from them close at a revoke, on the gateway's answer, which Go's
/// `TestCheckSourceAccessNamesALostRole` pins for them; the trigger's own row
/// reaches the room. A member it still admits stays. Fails if a read channel
/// escapes a source room's revoke.
#[tokio::test]
async fn a_source_rooms_visitor_and_hidden_reader_close_at_a_revoke() {
    let Some(env) = env() else { return };
    let gateway = gateway(&env).await;
    let server = start_with(&env, Some(&gateway.url)).await;
    let (owner, file) = text_file(&env, &gateway, "hello").await;
    let room = format!("source:{file}:epoch:1");
    let client = db(&env).await;
    let share = "UPDATE workspaces SET privacy=$2
                 WHERE id=(SELECT workspace_id FROM files WHERE id=$1)";
    client
        .execute(share, &[&file, &"public"])
        .await
        .expect("public");
    let (visitor, hidden, stays) = (user(&env).await, user(&env).await, user(&env).await);
    let mut olive = Client::open(server.port).await;
    olive.joined(&room, &token(&room, &owner, "write")).await;
    let mut passing = Client::open(server.port).await;
    assert_eq!(
        passing.joined(&room, &token(&room, &visitor, "read")).await,
        0
    );
    let mut reader = Client::open(server.port).await;
    assert_eq!(
        reader.joined(&room, &token(&room, &hidden, "read")).await,
        0
    );
    let mut member = Client::open(server.port).await;
    assert_eq!(member.joined(&room, &token(&room, &stays, "read")).await, 0);
    gateway
        .no_access
        .lock()
        .expect("no access")
        .extend([(visitor.clone(), false), (hidden.clone(), false)]);
    client
        .execute(share, &[&file, &"private"])
        .await
        .expect("narrowed");
    deliver_evictions(&env, &room).await;
    closes_quietly(&mut passing).await;
    closes_quietly(&mut reader).await;
    stays_connected(&mut member).await;
    stays_connected(&mut olive).await;
}

/// Security regression (Q634): a lowered share role closes the visitors it took
/// editing from, a write channel and an editor's reading tab, with no row naming
/// them; the write token they hold is refused and they read on at the lower role.
/// Members stay. Fails if a share role's narrowing leaves a visitor writing.
#[tokio::test]
async fn a_lowered_share_role_closes_the_visitors_it_took_editing_from() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (owner, editor, room) = shared_note(&env, "shared").await;
    let material = material_of(&room).to_owned();
    let client = db(&env).await;
    let share = "UPDATE workspaces SET privacy='public', share_role=$2
                 WHERE id=(SELECT workspace_id FROM materials WHERE id=$1)";
    client
        .execute(share, &[&material, &"editor"])
        .await
        .expect("public for editing");
    let visitor = user(&env).await;
    let write = token(&room, &visitor, "write");
    let mut desk = Client::open(server.port).await;
    assert_eq!(desk.joined(&room, &write).await, 1);
    desk.drain().await;
    let mut tab = Client::open(server.port).await;
    assert_eq!(tab.joined(&room, &token(&room, &visitor, "read")).await, 0);
    let mut olive = synced(server.port, &room, &owner, "shared").await;
    let mut eddie = synced(server.port, &room, &editor, "shared").await;
    client
        .execute(share, &[&material, &"viewer"])
        .await
        .expect("lowered");
    deliver_evictions(&env, &room).await;
    closes_quietly(&mut desk).await;
    closes_quietly(&mut tab).await;
    stays_connected(&mut olive).await;
    stays_connected(&mut eddie).await;
    assert_eq!(
        refused_join(&mut desk, &room, &write).await,
        "collaboration-read-only"
    );
    let mut back = Client::open(server.port).await;
    assert_eq!(back.joined(&room, &token(&room, &visitor, "read")).await, 0);
}

/// Security regression (Q634): an ownership transfer, as `TransferWorkspace`
/// writes it, closes nobody, since nobody loses a role: the old owner stays an
/// editor and keeps writing past the recheck. Fails if a transfer goes back to
/// closing the room, or the old owner counts as having lost it.
#[tokio::test]
async fn an_ownership_transfer_closes_nobody() {
    let Some(env) = env() else { return };
    let server = start_rechecked(&env, env.api.as_deref()).await;
    let (owner, editor, room) = shared_note(&env, "hello").await;
    let mut olive = synced(server.port, &room, &owner, "hello").await;
    let mut eddie = synced(server.port, &room, &editor, "hello").await;
    let workspace: String = db(&env)
        .await
        .query_one(
            "SELECT workspace_id FROM materials WHERE id=$1",
            &[&material_of(&room)],
        )
        .await
        .expect("workspace")
        .get(0);
    db(&env)
        .await
        .batch_execute(&format!(
            "UPDATE workspaces SET user_id='{editor}' WHERE id='{workspace}';
             UPDATE workspace_members SET role='owner' WHERE workspace_id='{workspace}' AND user_id='{editor}';
             INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ('{workspace}', '{owner}', 'editor')
             ON CONFLICT (workspace_id, user_id) DO UPDATE SET role='editor'"
        ))
        .await
        .expect("transferred");
    deliver_evictions(&env, &room).await;
    stays_connected(&mut olive).await;
    stays_connected(&mut eddie).await;
    tokio::time::sleep(PAST_RECHECK).await;
    olive.type_text("!").await;
    olive.until(6).await.expect("the old owner's ack");
    eddie.type_text("?").await;
    eddie.until(6).await.expect("the new owner's ack");
    stays_connected(&mut olive).await;
}

/// Security regression (Q634): a revoke leaves a writer whose role holds, frozen
/// or at the limit: they hear nothing until their next update past the recheck,
/// the read-only strip. Fails if a revoke closes them for what their account
/// allows, not their role, or takes the strip from them.
#[tokio::test]
async fn a_full_or_frozen_writer_is_a_bystander_of_a_revoke() {
    for frozen in [false, true] {
        let Some(env) = env() else { return };
        let server = start_rechecked(&env, env.api.as_deref()).await;
        let (owner, editor, room) = shared_note(&env, "hello").await;
        let mut olive = synced(server.port, &room, &owner, "hello").await;
        let mut desk = synced(server.port, &room, &editor, "hello").await;
        olive.type_text("!").await;
        olive.until(6).await.expect("ack");
        let client = db(&env).await;
        client
            .execute("SELECT ensure_user_storage_row($1)", &[&owner])
            .await
            .expect("storage row");
        client
            .execute(
                "UPDATE user_storage SET used_bytes=1000000000000 WHERE user_id=$1",
                &[&owner],
            )
            .await
            .expect("at the limit");
        if frozen {
            client
                .execute(
                    "INSERT INTO user_subscriptions (user_id, stripe_subscription_id, status, plan_tier, ended_at)
                     VALUES ($1, 'sub_' || $1, 'canceled', 'pro', now() - interval '30 days')",
                    &[&owner],
                )
                .await
                .expect("a Pro period closed long ago");
        }
        client
            .execute("DELETE FROM workspace_members WHERE user_id=$1", &[&editor])
            .await
            .expect("removed");
        deliver_evictions(&env, &room).await;
        closes_quietly(&mut desk).await;
        stays_connected(&mut olive).await;
        tokio::time::sleep(PAST_RECHECK).await;
        olive.type_text("?").await;
        let (notice, _) = olive.stateless("room-read-only").await;
        assert_eq!(notice["room"], room.as_str());
        let closed = olive.until(4).await.expect("closed");
        let mut at = 0;
        assert_eq!(read_var(&closed, &mut at), 0);
    }
}

/// A draft send whose headers go now: the server checks them and waits for the
/// `len` bytes of its body.
async fn held_draft(port: u16, room: &str, token: &str, len: usize) -> TcpStream {
    use tokio::io::AsyncWriteExt;
    let mut stream = TcpStream::connect(("127.0.0.1", port))
        .await
        .expect("connect");
    let head = format!(
        "POST /drafts HTTP/1.1\r\nhost: 127.0.0.1\r\nconnection: close\r\norigin: {ORIGIN}\r\n\
         content-type: application/octet-stream\r\nx-capy-room: {room}\r\nx-capy-protocol: {}\r\n\
         x-capy-version: 1\r\nauthorization: Bearer {token}\r\ncontent-length: {len}\r\n\r\n",
        client_protocol()
    );
    stream.write_all(head.as_bytes()).await.expect("headers");
    tokio::time::sleep(Duration::from_millis(300)).await;
    stream
}

/// What a held draft send answered: its status and body.
async fn held_answer(stream: &mut TcpStream) -> (u16, serde_json::Value) {
    use tokio::io::AsyncReadExt;
    let mut answer = Vec::new();
    stream.read_to_end(&mut answer).await.expect("the answer");
    let answer = String::from_utf8_lossy(&answer);
    let status = answer
        .split(' ')
        .nth(1)
        .and_then(|status| status.parse().ok())
        .expect("a status");
    let body = answer.split("\r\n\r\n").nth(1).unwrap_or_default();
    (
        status,
        serde_json::from_str(body).unwrap_or(serde_json::Value::Null),
    )
}

/// Security regression (Q634, review F1): a draft body held back past its
/// sender's removal is refused and nothing is stored, where one that lands while
/// they keep the role goes in; the role is checked again once the body is here,
/// since the store no longer asks. Fails if a send checks access only before its
/// body arrives.
#[tokio::test]
async fn a_draft_body_held_across_a_removal_is_refused_and_nothing_is_stored() {
    use tokio::io::AsyncWriteExt;
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (owner, editor, room) = shared_note(&env, "base").await;
    let material = material_of(&room).to_owned();
    let mut olive = synced(server.port, &room, &owner, "base").await;
    let mut desk = synced(server.port, &room, &editor, "base").await;
    let write = token(&room, &editor, "write");
    let kept = drafted(&desk.doc, typed_into_note(" kept"));
    let mut held = held_draft(server.port, &room, &write, kept.len()).await;
    held.write_all(&kept).await.expect("the body");
    let (status, answer) = held_answer(&mut held).await;
    assert_eq!(status, 200, "{answer}");
    assert!(olive.settle(|c| c.block_text() == "base kept").await);
    assert!(desk.settle(|c| c.block_text() == "base kept").await);
    let stored = stored_version(&env, &material).await;

    let late = drafted(&desk.doc, typed_into_note(" late"));
    let mut held = held_draft(server.port, &room, &write, late.len()).await;
    db(&env)
        .await
        .execute("DELETE FROM workspace_members WHERE user_id=$1", &[&editor])
        .await
        .expect("removed");
    held.write_all(&late).await.expect("the body");
    let (status, answer) = held_answer(&mut held).await;
    assert_eq!(
        (status, answer["class"].as_str()),
        (403, Some("permission")),
        "{answer}"
    );
    assert!(!olive.settle(|c| c.block_text().contains("late")).await);
    assert_eq!(stored_version(&env, &material).await, stored);
}

/// Security regression (review F1): a draft body is held no longer than its
/// token lives, so a connection cannot sit in a send. Fails if the body's read
/// has no deadline.
#[tokio::test]
async fn a_draft_body_is_held_no_longer_than_its_token_lives() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (_, editor, room) = shared_note(&env, "base").await;
    let mut held = held_draft(
        server.port,
        &room,
        &token_for(&room, &editor, "write", 2),
        10,
    )
    .await;
    let (status, answer) = tokio::time::timeout(Duration::from_secs(10), held_answer(&mut held))
        .await
        .expect("answered once the token expired");
    assert_eq!(
        (status, answer["class"].as_str()),
        (403, Some("permission")),
        "{answer}"
    );
}

/// Security regression (Q634, review F2): a note's agent edit whose actor is
/// removed while it computes is refused with the refusal of its first check, and
/// nothing lands, since the store no longer asks about the role. Fails if the
/// room admits it.
#[tokio::test]
async fn an_agent_edit_whose_actor_is_removed_while_it_computes_is_refused() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (owner, editor, room) =
        shared_note_named(&env, "hello world", "capy-it-slow-compute").await;
    let material = material_of(&room).to_owned();
    let mut olive = synced(server.port, &room, &owner, "hello world").await;
    let operation = format!("e_{material}");
    let body = note_edit(
        &editor,
        &material,
        &operation,
        serde_json::json!([{ "type": "replace_text", "blockId": "b1", "expectedText": "world", "text": "there" }]),
    );
    let port = server.port;
    let edit = tokio::spawn(async move { internal(port, "/internal/documents/edit", &body).await });
    tokio::time::sleep(Duration::from_secs(1)).await;
    db(&env)
        .await
        .execute("DELETE FROM workspace_members WHERE user_id=$1", &[&editor])
        .await
        .expect("removed");
    let (status, refusal) = edit.await.expect("the edit");
    assert_eq!(
        (
            status,
            refusal["code"].as_str(),
            refusal["message"].as_str()
        ),
        (
            403,
            Some("lifecycle_rejected"),
            Some("material access was revoked")
        ),
        "{refusal}"
    );
    assert!(!olive.settle(|c| c.block_text().contains("there")).await);
    assert_eq!(receipts_now(&env, &operation).await, 0);
}

/// Security regression (Q634, review F2): a source's agent edit whose actor loses
/// the role during the engine's call is refused with the words an actor without
/// it hears, word for word, since a model reads them, and nothing lands. Fails
/// if the room admits it, or the words change.
#[tokio::test]
async fn a_source_agent_edit_whose_actor_is_removed_while_it_computes_is_refused() {
    let Some(env) = env() else { return };
    let gateway = gateway(&env).await;
    let server = start_with(&env, Some(&gateway.url)).await;
    let (owner, file) =
        text_file_named(&env, &gateway, "hello world", "capy-it-slow-compute").await;
    let room = format!("source:{file}:epoch:1");
    let mut olive = Client::open(server.port).await;
    olive.joined(&room, &token(&room, &owner, "write")).await;
    assert!(olive.settle(|c| source_text(c) == "hello world").await);
    let actor = user(&env).await;
    let operation = format!("e_{file}");
    let body = source_edit(
        &actor,
        &file,
        &operation,
        serde_json::json!([{ "type": "replace_text", "expectedText": "world", "text": "there" }]),
    );
    let port = server.port;
    let edit = tokio::spawn(async move { internal(port, "/internal/documents/edit", &body).await });
    tokio::time::sleep(Duration::from_secs(1)).await;
    gateway
        .no_access
        .lock()
        .expect("no access")
        .push((actor.clone(), false));
    let (status, refusal) = edit.await.expect("the edit");
    assert_eq!(
        (status, refusal["message"].as_str()),
        (403, Some("Source is not editable by this actor")),
        "{refusal}"
    );
    assert!(!olive.settle(|c| source_text(c).contains("there")).await);
    assert_eq!(receipts_now(&env, &operation).await, 0);
}

/// Security regression (review test gap): an open source room refuses an agent
/// edit by someone whose session reads `read`, in the words a model reads, before
/// it computes. Fails if the live path stops checking the session.
#[tokio::test]
async fn an_open_source_room_refuses_an_agent_edit_by_a_reader() {
    let Some(env) = env() else { return };
    let gateway = gateway(&env).await;
    let server = start_with(&env, Some(&gateway.url)).await;
    let (owner, file) = text_file(&env, &gateway, "hello world").await;
    let room = format!("source:{file}:epoch:1");
    let mut olive = Client::open(server.port).await;
    olive.joined(&room, &token(&room, &owner, "write")).await;
    assert!(olive.settle(|c| source_text(c) == "hello world").await);
    let reader = user(&env).await;
    gateway
        .no_access
        .lock()
        .expect("no access")
        .push((reader.clone(), true));
    let operation = format!("e_{file}");
    let body = source_edit(
        &reader,
        &file,
        &operation,
        serde_json::json!([{ "type": "replace_text", "expectedText": "world", "text": "there" }]),
    );
    let (status, refusal) = internal(server.port, "/internal/documents/edit", &body).await;
    assert_eq!(
        (status, refusal["message"].as_str()),
        (403, Some("Source is not editable by this actor")),
        "{refusal}"
    );
    assert_eq!(receipts_now(&env, &operation).await, 0);
}

/// Security regression (Q634): a link viewer, who no row names, is closed when
/// the link goes, on a standalone note and on a workspace, and a narrowed
/// workspace keeps those it still reaches: a member, a visitor holding the link.
/// Fails if a nonmember stays connected past the link, or anyone it still
/// reaches is closed.
#[tokio::test]
async fn a_link_viewer_is_closed_when_the_link_goes() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (owner, material) = note(&env, "shared").await;
    let room = format!("material:{material}:schema:1");
    let client = db(&env).await;
    client
        .execute(
            "UPDATE materials SET privacy='link' WHERE id=$1",
            &[&material],
        )
        .await
        .expect("link share");
    let viewer = user(&env).await;
    redeem(&env, &material, &viewer).await;
    let mut olive = Client::open(server.port).await;
    olive.joined(&room, &token(&room, &owner, "write")).await;
    let read = token(&room, &viewer, "read");
    let mut reader = Client::open(server.port).await;
    assert_eq!(reader.joined(&room, &read).await, 0);
    client
        .execute(
            "UPDATE materials SET privacy='private' WHERE id=$1",
            &[&material],
        )
        .await
        .expect("the link goes");
    deliver_evictions(&env, &room).await;
    closes_quietly(&mut reader).await;
    stays_connected(&mut olive).await;
    assert_eq!(
        refused_join(&mut reader, &room, &read).await,
        "collaboration-forbidden"
    );

    // A public workspace, whose visitors hold no row at all.
    let (_, editor, room) = shared_note(&env, "shared").await;
    let material = material_of(&room).to_owned();
    client
        .execute(
            "UPDATE workspaces SET privacy='public'
             WHERE id=(SELECT workspace_id FROM materials WHERE id=$1)",
            &[&material],
        )
        .await
        .expect("public");
    let (linked, visitor) = (user(&env).await, user(&env).await);
    client
        .execute(
            "INSERT INTO workspace_link_grants (workspace_id, user_id)
             SELECT workspace_id, $2 FROM materials WHERE id=$1",
            &[&material, &linked],
        )
        .await
        .expect("grant");
    let mut ed = Client::open(server.port).await;
    ed.joined(&room, &token(&room, &editor, "write")).await;
    let mut holder = Client::open(server.port).await;
    assert_eq!(
        holder.joined(&room, &token(&room, &linked, "read")).await,
        0
    );
    let mut passing = Client::open(server.port).await;
    assert_eq!(
        passing.joined(&room, &token(&room, &visitor, "read")).await,
        0
    );
    let narrow = "UPDATE workspaces SET privacy=$2
                  WHERE id=(SELECT workspace_id FROM materials WHERE id=$1)";
    client
        .execute(narrow, &[&material, &"link"])
        .await
        .expect("public to link");
    deliver_evictions(&env, &room).await;
    closes_quietly(&mut passing).await;
    stays_connected(&mut holder).await;
    stays_connected(&mut ed).await;
    client
        .execute(narrow, &[&material, &"private"])
        .await
        .expect("the link goes");
    deliver_evictions(&env, &room).await;
    closes_quietly(&mut holder).await;
    stays_connected(&mut ed).await;
}

/// Security regression (Q634, Epo 2026-10-10: keys go only to editors who can
/// write): a lowered editor's keys channel closes with its content channel,
/// though the event names only the content room, and neither token rejoins the
/// keys. The owner keeps both. Fails if a viewer keeps a keys room, or can join
/// one.
#[tokio::test]
async fn a_lowered_editors_keys_room_ends_with_its_content_room() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (owner, editor, note_room) = shared_note(&env, "note").await;
    let quiz = quiz_material(&env, &owner, "private").await;
    let client = db(&env).await;
    client
        .execute(
            "UPDATE materials SET workspace_id=(SELECT workspace_id FROM materials WHERE id=$2)
             WHERE id=$1",
            &[&quiz, &material_of(&note_room)],
        )
        .await
        .expect("filed");
    let (keys, content) = (
        format!("keys:{quiz}:schema:1"),
        format!("material:{quiz}:schema:1"),
    );
    drop_queued_evictions(&env, &content).await;
    let keys_write = token(&keys, &editor, "write");
    let mut key_tab = Client::open(server.port).await;
    assert_eq!(key_tab.joined(&keys, &keys_write).await, 1);
    let mut content_tab = Client::open(server.port).await;
    assert_eq!(
        content_tab
            .joined(&content, &token(&content, &editor, "write"))
            .await,
        1
    );
    let mut olive = Client::open(server.port).await;
    assert_eq!(olive.joined(&keys, &token(&keys, &owner, "write")).await, 1);
    // Their sync replies go out while they edit (the recheck reads each update).
    key_tab.drain().await;
    content_tab.drain().await;

    client
        .execute(
            "UPDATE workspace_members SET role='viewer' WHERE user_id=$1",
            &[&editor],
        )
        .await
        .expect("lowered");
    deliver_evictions(&env, &content).await;
    closes_quietly(&mut key_tab).await;
    closes_quietly(&mut content_tab).await;
    stays_connected(&mut olive).await;
    for held in [&keys_write, &token(&keys, &editor, "read")] {
        assert_eq!(
            refused_join(&mut key_tab, &keys, held).await,
            "collaboration-read-only"
        );
    }
}

/// Security regression (Q634): a note's embedded item goes with it: the link
/// going closes a viewer's channel on the note's set, though the event names
/// only the note. Fails if the item's room is left out.
#[tokio::test]
async fn a_notes_embedded_item_closes_with_the_note() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (owner, note) = note(&env, "shared").await;
    let client = db(&env).await;
    client
        .execute("UPDATE materials SET privacy='link' WHERE id=$1", &[&note])
        .await
        .expect("link share");
    let set = flashcard_set(&env, &owner, Some(&note), &[("c1", "Cell", "")]).await;
    let viewer = user(&env).await;
    redeem(&env, &note, &viewer).await;
    let set_room = format!("material:{set}:schema:1");
    let mut reader = Client::open(server.port).await;
    assert_eq!(
        reader
            .joined(&set_room, &token(&set_room, &viewer, "read"))
            .await,
        0
    );
    let mut olive = Client::open(server.port).await;
    olive
        .joined(&set_room, &token(&set_room, &owner, "write"))
        .await;
    client
        .execute(
            "UPDATE materials SET privacy='private' WHERE id=$1",
            &[&note],
        )
        .await
        .expect("the link goes");
    deliver_evictions(&env, &format!("material:{note}:schema:1")).await;
    closes_quietly(&mut reader).await;
    stays_connected(&mut olive).await;
}

/// Security regression (Q634): a source room closes as a material room does, for
/// whoever the gateway no longer admits for what they hold: a removed reader, a
/// lowered writer, and nobody else; a held token is refused. Fails if a source
/// room's revoke closes the wrong people or none.
#[tokio::test]
async fn a_source_room_closes_only_those_who_lost_it() {
    let Some(env) = env() else { return };
    let gateway = gateway(&env).await;
    let server = start_with(&env, Some(&gateway.url)).await;
    let (owner, file) = text_file(&env, &gateway, "hello").await;
    let room = format!("source:{file}:epoch:1");
    let (lowered, removed, stays) = (user(&env).await, user(&env).await, user(&env).await);
    let client = db(&env).await;
    client
        .execute(
            "INSERT INTO workspace_members (workspace_id,user_id,role)
             SELECT workspace_id, $2, 'editor' FROM files WHERE id=$1",
            &[&file, &lowered],
        )
        .await
        .expect("member");
    let mut olive = Client::open(server.port).await;
    olive.joined(&room, &token(&room, &owner, "write")).await;
    let lowered_write = token(&room, &lowered, "write");
    let mut writer = Client::open(server.port).await;
    assert_eq!(writer.joined(&room, &lowered_write).await, 1);
    let removed_read = token(&room, &removed, "read");
    let mut reader = Client::open(server.port).await;
    assert_eq!(reader.joined(&room, &removed_read).await, 0);
    let mut still = Client::open(server.port).await;
    assert_eq!(still.joined(&room, &token(&room, &stays, "read")).await, 0);
    writer.drain().await;

    {
        let mut refused = gateway.no_access.lock().expect("no access");
        refused.push((lowered.clone(), true));
        refused.push((removed.clone(), false));
    }
    client
        .execute(
            "UPDATE workspace_members SET role='viewer' WHERE user_id=$1",
            &[&lowered],
        )
        .await
        .expect("lowered");
    deliver_evictions(&env, &room).await;
    closes_quietly(&mut writer).await;
    closes_quietly(&mut reader).await;
    stays_connected(&mut olive).await;
    stays_connected(&mut still).await;
    assert_eq!(
        refused_join(&mut reader, &room, &removed_read).await,
        "collaboration-not-found"
    );
    assert_eq!(
        refused_join(&mut writer, &room, &lowered_write).await,
        "collaboration-not-found"
    );
    let mut back = Client::open(server.port).await;
    assert_eq!(back.joined(&room, &token(&room, &lowered, "read")).await, 0);
}

/// One delivery of `event`: what this server acknowledged.
async fn acknowledged(env: &Env, event: &serde_json::Value) -> bool {
    let mut acks = redis::Client::open(env.redis.as_str())
        .expect("redis url")
        .get_async_pubsub()
        .await
        .expect("pub/sub");
    acks.subscribe("capy:collaboration:eviction-delivered")
        .await
        .expect("subscribe");
    let mut redis = redis_at(&env.redis).await;
    let _: i64 = redis::cmd("PUBLISH")
        .arg("capy:collaboration:evict")
        .arg(event.to_string())
        .query_async(&mut redis)
        .await
        .expect("publish");
    let mut messages = acks.on_message();
    loop {
        let message = tokio::time::timeout(Duration::from_secs(15), messages.next())
            .await
            .expect("an acknowledgement")
            .expect("a message");
        let ack: serde_json::Value =
            serde_json::from_str(&message.get_payload::<String>().expect("payload")).expect("json");
        if ack["evictionId"] == event["evictionId"] {
            return ack["ok"] == true;
        }
    }
}

/// Security regression (Q634): a revoke that cannot check someone answers
/// negatively so the outbox retries, and the retry of the same eviction id runs
/// again and closes them. A room on no server acknowledges (nobody to close), and
/// someone with tabs on two servers loses both. Fails if a failed check
/// acknowledges (they would keep the room) or a retry is deduplicated away.
#[tokio::test]
async fn a_revoke_retries_until_it_can_check_and_reaches_every_server() {
    let Some(env) = env() else { return };
    let gateway = gateway(&env).await;
    let server = start_with(&env, Some(&gateway.url)).await;
    let other = start_with(&env, Some(&gateway.url)).await;
    let (owner, file) = text_file(&env, &gateway, "hello").await;
    let room = format!("source:{file}:epoch:1");
    let removed = user(&env).await;
    let mut here = Client::open(server.port).await;
    here.joined(&room, &token(&room, &removed, "read")).await;
    let mut there = Client::open(other.port).await;
    there.joined(&room, &token(&room, &removed, "read")).await;
    let mut olive = Client::open(server.port).await;
    olive.joined(&room, &token(&room, &owner, "write")).await;
    gateway
        .no_access
        .lock()
        .expect("no access")
        .push((removed.clone(), false));
    let event = serde_json::json!({
        "evictionId": format!("cev_{}", uuid_like()),
        "fileId": file,
        "mode": "revoke",
        "room": room,
        "type": "access-changed",
    });
    gateway
        .fail_access
        .store(true, std::sync::atomic::Ordering::Relaxed);
    assert!(!acknowledged(&env, &event).await, "a failed check");
    assert!(!here.hears(4, 300).await, "closed on a failed check");
    gateway
        .fail_access
        .store(false, std::sync::atomic::Ordering::Relaxed);
    assert!(acknowledged(&env, &event).await, "the retry");
    closes_quietly(&mut here).await;
    closes_quietly(&mut there).await;
    stays_connected(&mut olive).await;
    let nowhere = serde_json::json!({
        "evictionId": format!("cev_{}", uuid_like()),
        "fileId": "f_nowhere",
        "mode": "revoke",
        "room": "source:f_nowhere:epoch:1",
        "type": "access-changed",
    });
    assert!(acknowledged(&env, &nowhere).await, "a room on no server");
}

/// Security regression (Q634): a lapsed plan queues nothing and closes nobody
/// until a writer's next update, which hears `room-read-only` and closes as at the
/// storage limit, the same strip; the owner's rooms go read-only because the
/// lapse put it over the Free limit. A reader stays, and a rejoin with the held
/// write token is refused. Fails if a lapse queues a discard again, or an owner
/// over the limit keeps writing.
#[tokio::test]
async fn a_plan_lapse_turns_the_rooms_read_only_at_the_next_update() {
    let Some(env) = env() else { return };
    let server = start_rechecked(&env, env.api.as_deref()).await;
    let (owner, material) = note(&env, "hello").await;
    let room = format!("material:{material}:schema:1");
    let client = db(&env).await;
    let free: i64 = client
        .query_one(
            "SELECT storage_limit_bytes FROM plan_limits WHERE plan_tier='free'",
            &[],
        )
        .await
        .expect("limit")
        .get(0);
    client
        .execute(
            "UPDATE users SET plan_tier='pro', subscription_status='active' WHERE id=$1",
            &[&owner],
        )
        .await
        .expect("pro");
    client
        .execute(
            "INSERT INTO user_storage (user_id, used_bytes) VALUES ($1, $2)
             ON CONFLICT (user_id) DO UPDATE SET used_bytes=user_storage.used_bytes + $2",
            &[&owner, &free],
        )
        .await
        .expect("over the free limit");
    client
        .execute(
            "UPDATE materials SET privacy='link' WHERE id=$1",
            &[&material],
        )
        .await
        .expect("link share");
    let queued = "payload->>'room'=$1 OR payload->>'userId'=$2";
    client
        .execute(
            &format!("DELETE FROM collaboration_eviction_outbox WHERE {queued}"),
            &[&room, &owner],
        )
        .await
        .expect("buying the plan's restoration");
    let viewer = user(&env).await;
    redeem(&env, &material, &viewer).await;
    let mut reader = Client::open(server.port).await;
    reader.joined(&room, &token(&room, &viewer, "read")).await;
    let write = token(&room, &owner, "write");
    let mut desk = Client::open(server.port).await;
    assert_eq!(desk.joined(&room, &write).await, 1);
    assert!(desk.settle(|c| c.block_text() == "hello").await);
    desk.type_text("!").await;
    desk.until(6).await.expect("ack");

    client
        .execute(
            "UPDATE users SET plan_tier='free', subscription_status='canceled' WHERE id=$1",
            &[&owner],
        )
        .await
        .expect("lapsed");
    let lapse_queued: i64 = client
        .query_one(
            &format!("SELECT count(*) FROM collaboration_eviction_outbox WHERE {queued}"),
            &[&room, &owner],
        )
        .await
        .expect("outbox")
        .get(0);
    assert_eq!(lapse_queued, 0, "the lapse queued something");
    stays_connected(&mut desk).await;

    tokio::time::sleep(PAST_RECHECK).await;
    desk.type_text("?").await;
    let (notice, _) = desk.stateless("room-read-only").await;
    assert_eq!(notice["room"], room.as_str());
    desk.until(4).await.expect("closed");
    assert!(reader.settle(|c| c.block_text() == "hello!").await);
    assert!(!reader.settle(|c| c.block_text().contains('?')).await);
    stays_connected(&mut reader).await;
    assert_eq!(
        refused_join(&mut desk, &room, &write).await,
        "collaboration-read-only"
    );
}

/// POSTs an internal route with the service secret.
async fn internal(port: u16, path: &str, body: &serde_json::Value) -> (u16, serde_json::Value) {
    let response = reqwest::Client::new()
        .post(format!("http://127.0.0.1:{port}{path}"))
        .header("x-collaboration-secret", SECRET)
        .json(body)
        .send()
        .await
        .expect("internal request");
    let status = response.status().as_u16();
    (
        status,
        response.json().await.unwrap_or(serde_json::Value::Null),
    )
}

#[tokio::test]
async fn an_agent_edit_commits_its_row_reaches_the_live_room_and_replays_by_operation() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, material) = note(&env, "hello world").await;
    let room = format!("material:{material}:schema:1");
    let mut client = Client::open(server.port).await;
    client.joined(&room, &token(&room, &user, "write")).await;
    assert!(client.settle(|c| c.block_text() == "hello world").await);
    // The writer types first: the edit merges the live room, not the stale row.
    client.type_text("!").await;
    client.until(6).await.expect("ack");

    let edit = serde_json::json!({
        "actorUserId": user,
        "commands": [{ "type": "replace_text", "blockId": "b1", "expectedText": "world", "text": "there" }],
        "operation": { "id": format!("op_{material}"), "requestHash": "h1", "toolVersion": 1 },
        "room": room,
        "target": { "id": material, "kind": "material" },
    });
    let (status, receipt) = internal(server.port, "/internal/documents/edit", &edit).await;
    assert_eq!(status, 200, "{receipt}");
    assert_eq!(receipt["kind"], "edit_document");
    assert_eq!(receipt["effect"]["undo"]["status"], "available");
    assert!(
        client.settle(|c| c.block_text() == "hello there!").await,
        "{}",
        client.block_text()
    );
    // The same operation answers its receipt again without a second change.
    let (status, again) = internal(server.port, "/internal/documents/edit", &edit).await;
    assert_eq!(status, 200);
    assert_eq!(again["operationId"], receipt["operationId"]);
    // A stale target refuses with its code.
    let stale = serde_json::json!({
        "actorUserId": user,
        "commands": [{ "type": "replace_text", "blockId": "b1", "expectedText": "world", "text": "x" }],
        "operation": { "id": format!("op2_{material}"), "requestHash": "h2" },
        "room": room,
        "target": { "id": material, "kind": "material" },
    });
    let (status, refusal) = internal(server.port, "/internal/documents/edit", &stale).await;
    assert_eq!(status, 409, "{refusal}");
    // ... and the block as it reads now, for the agent's retry.
    assert_eq!(refusal["code"], "stale_target");
    assert_eq!(
        refusal["details"],
        serde_json::json!({ "block": { "id": "b1", "text": "hello there!", "type": "p" } }),
        "{refusal}"
    );
    // An insert after a block that is gone lands at the end, and the receipt
    // says where.
    let late = serde_json::json!({
        "actorUserId": user,
        "commands": [{
            "type": "insert_block",
            "afterBlockId": "gone",
            "blocks": [{ "type": "p", "id": "b9", "children": [{ "text": "more" }] }],
        }],
        "operation": { "id": format!("op3_{material}"), "requestHash": "h3" },
        "room": room,
        "target": { "id": material, "kind": "material" },
    });
    let (status, landed) = internal(server.port, "/internal/documents/edit", &late).await;
    assert_eq!(status, 200, "{landed}");
    assert_eq!(
        landed["effect"]["relocated"],
        serde_json::json!([{ "after": "b1", "anchor": "gone", "end": true }]),
        "{landed}"
    );
    // Its Undo takes the relocated block out of the live room again.
    assert!(client.settle(|c| c.block("b9").is_some()).await);
    let (status, undone) = internal(
        server.port,
        "/internal/documents/undo",
        &undo_step(&user, &format!("op4_{material}"), &material, &landed),
    )
    .await;
    assert_eq!(status, 200, "{undone}");
    assert!(client.settle(|c| c.block("b9").is_none()).await);

    // replace-block replaces the block in the live room the same way; it
    // answers once the projection landed, so it needs the API.
    if env.api.is_none() {
        return;
    }
    let command = serde_json::json!({
        "actorUserId": user,
        "expectedBlock": { "type": "p", "id": "b1", "children": [{ "text": "hello there!" }] },
        "materialId": material,
        "replacementBlock": { "type": "p", "id": "b1", "children": [{ "text": "replaced" }] },
        "room": room,
        "type": "replace-block",
    });
    let (status, answer) = internal(server.port, "/internal/commands", &command).await;
    assert_eq!(status, 200, "{answer}");
    assert!(
        client.settle(|c| c.block_text() == "replaced").await,
        "{}",
        client.block_text()
    );
    // The inspect view reads the stored rows and the live room.
    let inspect = serde_json::json!({
        "actorUserId": user,
        "room": room,
        "target": { "id": material, "kind": "material" },
    });
    let (status, view) = internal(server.port, "/internal/documents/inspect", &inspect).await;
    assert_eq!(status, 200, "{view}");
    assert_eq!(view["blocks"][0]["text"], "replaced", "{view}");
}

/// The Undo (or Redo) Go sends once the payload's signature checked: the
/// actor, the new step's id, the step it reverses and the document (a
/// material's room), with the payload `step` carried (the edit's receipt or
/// the last Undo's answer, each with its `undoPayload`).
fn undo_request(
    user: &str,
    id: &str,
    kind: &str,
    target: &str,
    step: &serde_json::Value,
) -> serde_json::Value {
    let undo_of = step["operationId"].as_str().expect("the step's id");
    sent_back(user, id, undo_of, kind, target, &step["undoPayload"])
}

/// [undo_request] with a payload of the test's own: this internal route
/// comes after the gateway's signature check, which these tests bypass.
fn sent_back(
    user: &str,
    id: &str,
    undo_of: &str,
    kind: &str,
    target: &str,
    payload: &serde_json::Value,
) -> serde_json::Value {
    let mut body = serde_json::json!({
        "actorUserId": user,
        "operation": { "id": id, "requestHash": id },
        "target": { "id": target, "kind": kind },
        "undo": payload,
        "undoOf": undo_of,
    });
    if kind == "material" {
        body["room"] = serde_json::json!(format!("material:{target}:schema:1"));
    }
    body
}

/// A note's step: [undo_request] for the material.
fn undo_step(user: &str, id: &str, material: &str, step: &serde_json::Value) -> serde_json::Value {
    undo_request(user, id, "material", material, step)
}

/// Unix seconds now.
fn unix_now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .expect("time")
        .as_secs() as i64
}

/// Waits until the server holds no room: the last editor left and the room
/// stored, folded its log and unloaded.
async fn unloaded(port: u16) {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(15);
    while active_rooms(port).await != 0 {
        assert!(
            tokio::time::Instant::now() < deadline,
            "a room stayed loaded"
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

/// A note's blocks as the agent reads them (stored state, and a live room's
/// when loaded): (id, text) in order.
async fn note_blocks(port: u16, user: &str, material: &str) -> Vec<(String, String)> {
    let inspect = serde_json::json!({
        "actorUserId": user,
        "room": format!("material:{material}:schema:1"),
        "target": { "id": material, "kind": "material" },
    });
    let (status, view) = internal(port, "/internal/documents/inspect", &inspect).await;
    assert_eq!(status, 200, "{view}");
    view["blocks"]
        .as_array()
        .expect("blocks")
        .iter()
        .map(|block| {
            let text = |key: &str| block[key].as_str().unwrap_or_default().to_owned();
            (text("id"), text("text"))
        })
        .collect()
}

/// An agent edit of a note as Go sends it.
fn note_edit(
    user: &str,
    material: &str,
    id: &str,
    commands: serde_json::Value,
) -> serde_json::Value {
    serde_json::json!({
        "actorUserId": user,
        "commands": commands,
        "operation": { "id": id, "requestHash": id },
        "room": format!("material:{material}:schema:1"),
        "target": { "id": material, "kind": "material" },
    })
}

/// Epo 2026-10-20: an agent edit's Undo reverts exactly its own Yjs items,
/// as the editor's undo does: a person's typing inside the agent's text and
/// beside it stays, both peers converge, and Redo puts the agent's text back.
/// The Undo is the payload the edit's receipt carried (Epo 2026-10-21); the
/// stored receipt holds its ref only. A payload sent twice changes nothing
/// the second time. Fails if Undo applies inverse commands under guards
/// again (the typing inside would refuse it).
#[tokio::test]
async fn an_agent_edit_undo_keeps_a_persons_typing_and_redo_restores_it() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, material) = note(&env, "hello world").await;
    let room = format!("material:{material}:schema:1");
    let mut agent_view = Client::open(server.port).await;
    agent_view
        .joined(&room, &token(&room, &user, "write"))
        .await;
    let mut person = Client::open(server.port).await;
    person.joined(&room, &token(&room, &user, "write")).await;
    assert!(person.settle(|c| c.block_text() == "hello world").await);
    let (edit, undo, redo) = (
        format!("e_{material}"),
        format!("u_{material}"),
        format!("r_{material}"),
    );
    let (status, receipt) = internal(
        server.port,
        "/internal/documents/edit",
        &note_edit(
            &user,
            &material,
            &edit,
            serde_json::json!([{ "type": "replace_text", "blockId": "b1", "expectedText": "world", "text": "there" }]),
        ),
    )
    .await;
    assert_eq!(status, 200, "{receipt}");
    assert_eq!(receipt["effect"]["undo"]["operationId"], edit.as_str());
    let payload = receipt["undoPayload"].clone();
    assert_eq!(payload["epoch"], 1, "{receipt}");
    let update = payload["updates"]["content"]
        .as_str()
        .expect("the content update")
        .to_owned();
    // Editor 2026-10-22: the payload passes through; the receipt row keeps
    // the ref alone (written by the room's store, Q402).
    assert!(receipt_stored(&env, &edit).await);
    let stored: String = db(&env)
        .await
        .query_one(
            "SELECT row_to_json(a)::text FROM agent_operations a WHERE id=$1",
            &[&edit],
        )
        .await
        .expect("receipt")
        .get(0);
    assert!(
        !stored.contains(&update) && !stored.contains("undoPayload"),
        "{stored}"
    );
    assert!(person.settle(|c| c.block_text() == "hello there").await);
    person.type_at(8, "X").await;
    person.type_at(0, "Hi ").await;
    assert!(
        agent_view
            .settle(|c| c.block_text() == "Hi hello thXere")
            .await,
        "{}",
        agent_view.block_text()
    );

    let (status, answer) = internal(
        server.port,
        "/internal/documents/undo",
        &undo_step(&user, &undo, &material, &receipt),
    )
    .await;
    assert_eq!(status, 200, "{answer}");
    assert_eq!(answer["kind"], "undo_edit", "{answer}");
    assert_eq!(answer["effect"]["operation"], "edit_undone", "{answer}");
    let undone = |c: &Client| {
        let text = c.block_text();
        text.contains('X') && text.replace('X', "") == "Hi hello world"
    };
    assert!(person.settle(undone).await, "{}", person.block_text());
    assert!(
        agent_view.settle(undone).await,
        "{}",
        agent_view.block_text()
    );
    // Review r1 M2: the step again under another request (a retry whose
    // answer was lost) answers with the receipt its Undo committed and
    // changes nothing.
    let (status, again) = internal(
        server.port,
        "/internal/documents/undo",
        &undo_step(&user, &format!("u2_{material}"), &material, &receipt),
    )
    .await;
    assert_eq!(
        (status, again["operationId"].as_str()),
        (200, Some(undo.as_str())),
        "{again}"
    );
    let _ = person.hears(200, 300).await;
    assert!(undone(&person), "{}", person.block_text());

    let (status, answer) = internal(
        server.port,
        "/internal/documents/undo",
        &undo_step(&user, &redo, &material, &answer),
    )
    .await;
    assert_eq!(status, 200, "{answer}");
    assert_eq!(answer["effect"]["operation"], "edited", "{answer}");
    let redone = |c: &Client| c.block_text().replace('X', "") == "Hi hello there";
    assert!(person.settle(redone).await, "{}", person.block_text());
    assert!(agent_view.settle(redone).await);
    assert_eq!(agent_view.block_text(), person.block_text());
}

/// Epo 2026-10-21 and 2026-10-22: an agent edit's Undo survives the room
/// closing, and an edit of a note nobody has open gets one too. An insert
/// made with no editor in the note is undone through storage; a removal made
/// in a live room is undone after the room stored, folded its log (the
/// removed block's content collected, its tombstone kept) and unloaded, and
/// that Undo's Redo payload removes it again with no room loaded. Fails if
/// the Undo needs the room that took the edit.
#[tokio::test]
async fn an_agent_edit_undo_survives_the_room_closing() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let p = |id: &str, text: &str| serde_json::json!({ "type": "p", "id": id, "children": [{ "text": text }] });
    let (user, material) = note_with(
        &env,
        serde_json::json!([p("b1", "first"), p("b2", "second")]),
    )
    .await;
    let ids = |blocks: Vec<(String, String)>| -> Vec<String> {
        blocks.into_iter().map(|(id, _)| id).collect()
    };

    // Nobody has the note open: the insert still offers its payload, and its
    // Undo reads and writes the stored state.
    let insert = format!("e1_{material}");
    let (status, receipt) = internal(
        server.port,
        "/internal/documents/edit",
        &note_edit(
            &user,
            &material,
            &insert,
            serde_json::json!([{ "type": "insert_block", "afterBlockId": "b1", "blocks": [p("n1", "inserted")] }]),
        ),
    )
    .await;
    assert_eq!(status, 200, "{receipt}");
    assert_eq!(receipt["effect"]["undo"]["operationId"], insert.as_str());
    assert_eq!(
        ids(note_blocks(server.port, &user, &material).await),
        ["b1", "n1", "b2"]
    );
    let (status, answer) = internal(
        server.port,
        "/internal/documents/undo",
        &undo_step(&user, &format!("u1_{material}"), &material, &receipt),
    )
    .await;
    assert_eq!(status, 200, "{answer}");
    assert_eq!(
        ids(note_blocks(server.port, &user, &material).await),
        ["b1", "b2"]
    );
    // Review r1 M2, L9: an insert-only edit's payload has nothing left to do
    // once applied; the step's retry still answers its Undo's receipt.
    let (status, again) = internal(
        server.port,
        "/internal/documents/undo",
        &undo_step(&user, &format!("u1b_{material}"), &material, &receipt),
    )
    .await;
    assert_eq!(
        (status, again["operationId"].as_str()),
        (200, Some(format!("u1_{material}").as_str())),
        "{again}"
    );

    // A removal in a live room, then the room closes.
    let room = format!("material:{material}:schema:1");
    let removal = format!("e2_{material}");
    let payload = {
        let mut editor = Client::open(server.port).await;
        editor.joined(&room, &token(&room, &user, "write")).await;
        assert!(editor.settle(|c| c.block("b2").is_some()).await);
        let (status, receipt) = internal(
            server.port,
            "/internal/documents/edit",
            &note_edit(
                &user,
                &material,
                &removal,
                serde_json::json!([{ "type": "remove_block", "blockId": "b2", "expectedText": "second" }]),
            ),
        )
        .await;
        assert_eq!(status, 200, "{receipt}");
        assert!(editor.settle(|c| c.block("b2").is_none()).await);
        receipt
    };
    unloaded(server.port).await;
    // The fold runs after the unload.
    let client = db(&env).await;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(15);
    loop {
        let rows: i32 = client
            .query_one(
                "SELECT log_rows FROM material_yjs_documents WHERE material_id=$1",
                &[&material],
            )
            .await
            .expect("row")
            .get(0);
        if rows == 0 {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "the log stayed unfolded"
        );
        tokio::time::sleep(Duration::from_millis(200)).await;
    }

    let (status, answer) = internal(
        server.port,
        "/internal/documents/undo",
        &undo_step(&user, &format!("u2_{material}"), &material, &payload),
    )
    .await;
    assert_eq!(status, 200, "{answer}");
    let mut reader = Client::open(server.port).await;
    reader.joined(&room, &token(&room, &user, "write")).await;
    assert!(
        reader
            .settle(|c| c
                .block("b2")
                .is_some_and(|block| block["children"][0]["text"] == "second"))
            .await,
        "the removed block came back"
    );
    drop(reader);
    unloaded(server.port).await;

    // Redo after the durable Undo, with no room loaded.
    let (status, redone) = internal(
        server.port,
        "/internal/documents/undo",
        &undo_step(&user, &format!("r2_{material}"), &material, &answer),
    )
    .await;
    assert_eq!(status, 200, "{redone}");
    assert_eq!(
        ids(note_blocks(server.port, &user, &material).await),
        ["b1"]
    );
}

/// Q122 (Epo 2026-10-22): today's compaction rebuilds a note with new ids
/// in the next room schema, so a payload made before it is refused with
/// `undo_unavailable` (the chat hides its Undo), sent under the old room or
/// the new one, and the note stays as it is. Fails if the lineage check goes.
#[tokio::test]
async fn a_payload_from_before_a_compaction_is_refused() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, material) = note(&env, "hello world").await;
    let edit = format!("e_{material}");
    let (status, receipt) = internal(
        server.port,
        "/internal/documents/edit",
        &note_edit(
            &user,
            &material,
            &edit,
            serde_json::json!([{ "type": "replace_text", "blockId": "b1", "expectedText": "world", "text": "there" }]),
        ),
    )
    .await;
    assert_eq!(status, 200, "{receipt}");
    db(&env)
        .await
        .execute(
            "UPDATE material_yjs_documents SET room_schema=2 WHERE material_id=$1",
            &[&material],
        )
        .await
        .expect("next schema");
    for room in [1, 2] {
        let mut undo = undo_step(&user, &format!("u{room}_{material}"), &material, &receipt);
        undo["room"] = serde_json::json!(format!("material:{material}:schema:{room}"));
        let (status, refusal) = internal(server.port, "/internal/documents/undo", &undo).await;
        assert_eq!(
            (status, refusal["code"].as_str()),
            (409, Some("undo_unavailable")),
            "schema {room}: {refusal}"
        );
    }
}

/// Security regression (durable Undo, Epo 2026-10-21): a payload comes back
/// from the browser, so the server takes nothing from it on trust beyond its
/// signature (checked in Go). One naming items this note does not hold
/// (the same user's other note's payload, so the step's actor check passes,
/// Q432; changed ids) is refused as unheld and nothing is
/// written; one over the 8 MiB update cap is refused before it is read; one
/// that is not base64 is invalid. Fails if a payload is applied unchecked
/// (it would leave the stored note pending, unloadable).
#[tokio::test]
async fn a_tampered_or_oversized_payload_is_refused() {
    use base64::Engine;
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, material) = note(&env, "hello world").await;
    let other = note_for(&env, &user, "hello world").await;
    let (status, receipt) = internal(
        server.port,
        "/internal/documents/edit",
        &note_edit(
            &user,
            &other,
            &format!("e_{other}"),
            serde_json::json!([{ "type": "replace_text", "blockId": "b1", "expectedText": "hello", "text": "howdy" }]),
        ),
    )
    .await;
    assert_eq!(status, 200, "{receipt}");
    let encode = |bytes: &[u8]| base64::engine::general_purpose::STANDARD.encode(bytes);
    let now = unix_now();
    let cases = [
        (
            "another note's",
            receipt["undoPayload"].clone(),
            409,
            "undo_unavailable",
        ),
        (
            "oversized",
            serde_json::json!({ "epoch": 1, "issuedAt": now, "updates": { "content": encode(&vec![0; ydoc::MAX_UPDATE_BYTES + 1]) } }),
            409,
            "undo_unavailable",
        ),
        (
            "not base64",
            serde_json::json!({ "epoch": 1, "issuedAt": now, "updates": { "content": "%%%" } }),
            400,
            "invalid_input",
        ),
        (
            "another document's name",
            serde_json::json!({ "epoch": 1, "issuedAt": now, "updates": { "source": encode(b"x") } }),
            400,
            "invalid_input",
        ),
    ];
    for (case, payload, status, code) in cases {
        let (answer, refusal) = internal(
            server.port,
            "/internal/documents/undo",
            &sent_back(
                &user,
                &format!("u_{case}_{material}"),
                &format!("e_{other}"),
                "material",
                &material,
                &payload,
            ),
        )
        .await;
        assert_eq!(
            (answer, refusal["code"].as_str()),
            (status, Some(code)),
            "{case}: {refusal}"
        );
    }
    assert_eq!(
        note_blocks(server.port, &user, &material).await,
        [("b1".to_owned(), "hello world".to_owned())]
    );
    let rows: i64 = db(&env)
        .await
        .query_one(
            "SELECT count(*) FROM material_yjs_updates WHERE material_id=$1",
            &[&material],
        )
        .await
        .expect("rows")
        .get(0);
    assert_eq!(rows, 0, "a refused payload wrote nothing");
}

/// Security regression (durable Undo, Epo 2026-10-21): an Undo is written as
/// an edit by its actor, under the actor's current access. An editor whose
/// agent edit offered a payload, then made a viewer, is refused, and the
/// note keeps the edit. Fails if the Undo skips the edit's access check.
#[tokio::test]
async fn an_undo_by_an_actor_who_lost_edit_access_is_refused() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (_, editor, room) = shared_note(&env, "hello world").await;
    let material = material_of(&room).to_owned();
    let (status, receipt) = internal(
        server.port,
        "/internal/documents/edit",
        &note_edit(
            &editor,
            &material,
            &format!("e_{material}"),
            serde_json::json!([{ "type": "replace_text", "blockId": "b1", "expectedText": "world", "text": "there" }]),
        ),
    )
    .await;
    assert_eq!(status, 200, "{receipt}");
    db(&env)
        .await
        .execute(
            "UPDATE workspace_members SET role='viewer' WHERE user_id=$1",
            &[&editor],
        )
        .await
        .expect("demoted");
    let (status, refusal) = internal(
        server.port,
        "/internal/documents/undo",
        &undo_step(&editor, &format!("u_{material}"), &material, &receipt),
    )
    .await;
    assert_eq!(
        (status, refusal["code"].as_str()),
        (403, Some("lifecycle_rejected")),
        "{refusal}"
    );
    assert_eq!(
        note_blocks(server.port, &editor, &material).await,
        [("b1".to_owned(), "hello there".to_owned())]
    );
}

/// A source edit as Go sends it.
fn source_edit(user: &str, file: &str, id: &str, commands: serde_json::Value) -> serde_json::Value {
    serde_json::json!({
        "actorUserId": user,
        "commands": commands,
        "operation": { "id": id, "requestHash": id },
        "target": { "id": file, "kind": "source_file" },
    })
}

/// A source's saved checkpoint.
async fn stored_checkpoint(env: &Env, file: &str) -> i64 {
    db(env)
        .await
        .query_one(
            "SELECT checkpoint FROM source_documents WHERE file_id=$1",
            &[&file],
        )
        .await
        .expect("source row")
        .get(0)
}

/// A receipt's stored Undo ref.
async fn stored_undo(env: &Env, operation: &str) -> Option<String> {
    db(env)
        .await
        .query_one(
            "SELECT effect->'undo'->>'operationId' FROM agent_operations WHERE id=$1",
            &[&operation],
        )
        .await
        .expect("receipt")
        .get(0)
}

/// A source step's Undo: [undo_request] for the file.
fn source_undo(user: &str, id: &str, file: &str, step: &serde_json::Value) -> serde_json::Value {
    undo_request(user, id, "source_file", file, step)
}

/// Review r2 M2, kept for the payload (Epo 2026-10-21): a text source's
/// Undo is written as an edit, through the checkpoint, while a person keeps
/// typing and every store moves the checkpoint (each takes 700 ms here). It
/// lands, and the person's typing stays. Fails if an Undo cannot commit past
/// a busy room.
#[tokio::test]
async fn a_source_undo_lands_while_a_person_keeps_typing() {
    use std::sync::atomic::Ordering::Relaxed;
    let Some(env) = env() else { return };
    let gateway = gateway(&env).await;
    let server = start_with(&env, Some(&gateway.url)).await;
    let (user, file) = text_file(&env, &gateway, "hello world").await;
    let room = format!("source:{file}:epoch:1");
    let mut client = Client::open(server.port).await;
    client.joined(&room, &token(&room, &user, "write")).await;
    assert!(client.settle(|c| source_text(c) == "hello world").await);
    let edit = format!("e_{file}");
    let commands = serde_json::json!([
        { "type": "replace_text", "expectedText": "world", "text": "there" }
    ]);
    let (status, receipt) = internal(
        server.port,
        "/internal/documents/edit",
        &source_edit(&user, &file, &edit, commands),
    )
    .await;
    assert_eq!(status, 200, "{receipt}");
    // The room's checkpoint writes the receipt with its ref (Q402).
    assert!(receipt_stored(&env, &edit).await);
    assert_eq!(
        (
            receipt["effect"]["undo"]["operationId"].as_str(),
            stored_undo(&env, &edit).await.as_deref()
        ),
        (Some(edit.as_str()), Some(edit.as_str())),
        "{receipt}"
    );
    assert_eq!(receipt["undoPayload"]["epoch"], 1, "{receipt}");
    assert!(client.settle(|c| source_text(c) == "hello there").await);

    gateway.checkpoint_delay.store(700, Relaxed);
    let (port, body) = (
        server.port,
        source_undo(&user, &format!("u_{file}"), &file, &receipt),
    );
    let undo = tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(500)).await;
        internal(port, "/internal/documents/undo", &body).await
    });
    let started = std::time::Instant::now();
    while !undo.is_finished() && started.elapsed() < Duration::from_secs(15) {
        type_at_start(&mut client, "x").await;
        tokio::time::sleep(Duration::from_millis(150)).await;
    }
    let (status, answer) = undo.await.expect("the Undo request");
    gateway.checkpoint_delay.store(0, Relaxed);
    assert_eq!(status, 200, "{answer}");
    assert!(
        client
            .settle(|c| source_text(c).trim_start_matches('x') == "hello world")
            .await,
        "{}",
        source_text(&client)
    );
}

/// Epo 2026-10-21: an agent edit whose Undo would send more than the room
/// may take offers no Undo, judged by its commands' estimate
/// (`sources::undo_cost`: three bytes per byte removed or inserted). A
/// removal is a small update whose Undo brings the text back: here past a
/// source room's admission headroom. An edit whose Undo fitted when it
/// landed is refused once a person filled the room past the payload's own
/// size (the payload is checked as an edit is); one that does not fit when
/// it lands gets no Undo ref and no payload. Fails if the estimate is not
/// checked at the edit or the payload's size at the Undo.
#[tokio::test]
async fn an_undo_too_large_for_the_room_is_not_offered() {
    let Some(env) = env() else { return };
    let gateway = gateway(&env).await;
    let server = start_with(&env, Some(&gateway.url)).await;
    // 600 KiB of room past the write reserve; the agent removes a 150 KB span
    // (its Undo estimated at 450 KB), then a 140 KB one (420 KB).
    let first = format!("<{}>", "x".repeat(150_000));
    let second = format!("{{{}}}", "y".repeat(140_000));
    let growth = sources::STATE_WRITE_RESERVE_BYTES as usize + 600 * 1024;
    let rest = TEXT_FILE_CAP as usize - growth - first.len() - second.len();
    let base = format!("{first}{second}{}", "a".repeat(rest));
    let (user, file) = text_file(&env, &gateway, &base).await;
    let room = format!("source:{file}:epoch:1");
    let mut client = Client::open(server.port).await;
    client.joined(&room, &token(&room, &user, "write")).await;
    assert!(client.settle(|c| source_text(c).len() == base.len()).await);
    let remove = |id: &str, span: &str| {
        let commands = serde_json::json!([
            { "type": "replace_text", "expectedText": span, "text": "" }
        ]);
        source_edit(&user, &file, id, commands)
    };
    let edit = format!("e1_{file}");
    let (status, receipt) = internal(
        server.port,
        "/internal/documents/edit",
        &remove(&edit, &first),
    )
    .await;
    assert_eq!(status, 200, "{receipt}");
    assert_eq!(
        receipt["effect"]["undo"]["operationId"],
        edit.as_str(),
        "{receipt}"
    );
    // The removal freed its 150 KB; a person's 680 KiB fits the room after
    // it and leaves about 66 KiB, less than the 150 KB the Undo brings back.
    type_at_start(&mut client, &"p".repeat(680 * 1024)).await;
    source_receipt(&mut client, "filled")
        .await
        .expect("the person's text stored");
    let (status, refusal) = internal(
        server.port,
        "/internal/documents/undo",
        &source_undo(&user, &format!("u_{file}"), &file, &receipt),
    )
    .await;
    assert_eq!(
        (status, refusal["code"].as_str()),
        (409, Some("undo_unavailable")),
        "{refusal}"
    );
    let late = format!("e2_{file}");
    let (status, receipt) = internal(
        server.port,
        "/internal/documents/edit",
        &remove(&late, &second),
    )
    .await;
    assert_eq!(status, 200, "{receipt}");
    assert!(
        receipt["effect"]["undo"].is_null() && receipt["undoPayload"].is_null(),
        "{receipt}"
    );
    assert!(
        client
            .settle(|c| source_text(c).trim_start_matches('p').len() == rest)
            .await
    );
}

/// Epo 2026-10-21, a DOCX end to end through the room: an agent's
/// insert_paragraph reaches the open editor; the editor leaves and the room
/// unloads; the Undo, from the payload alone, takes the paragraph out of the
/// stored file; its Redo payload puts it back. Fails if an Office Undo needs
/// the room that took the edit.
#[tokio::test]
async fn a_docx_undo_and_redo_survive_the_room_closing() {
    let Some(env) = env() else { return };
    let gateway = gateway(&env).await;
    let server = start_with(&env, Some(&gateway.url)).await;
    const INSERTED: &str = "Inserted by the agent";
    let (user, file, _) = office_file(&env, &gateway, "docx").await;
    let room = format!("source:{file}:epoch:1");
    let inspect = serde_json::json!({
        "actorUserId": user,
        "office": { "start": 0, "count": 200 },
        "target": { "id": file, "kind": "source_file" },
    });
    let (_, before) = office_entries(server.port, &inspect).await;
    let (anchor, _) = before
        .iter()
        .find(|(_, text)| text.starts_with("Owner sentence"))
        .cloned()
        .expect("the owner sentence");
    let texts = |entries: &[(String, String)]| -> Vec<String> {
        entries.iter().map(|(_, text)| text.clone()).collect()
    };
    let payload = {
        let mut client = Client::open(server.port).await;
        assert_eq!(client.joined(&room, &token(&room, &user, "write")).await, 1);
        let (status, receipt) = internal(
            server.port,
            "/internal/documents/edit",
            &source_edit(
                &user,
                &file,
                &format!("e_{file}"),
                serde_json::json!([{ "type": "insert_paragraph", "afterId": anchor, "text": INSERTED }]),
            ),
        )
        .await;
        assert_eq!(status, 200, "{receipt}");
        assert!(
            client
                .settle(|c| String::from_utf8_lossy(&c.received).contains(INSERTED))
                .await,
            "the writer receives the inserted paragraph"
        );
        receipt
    };
    unloaded(server.port).await;
    let (_, edited) = office_entries(server.port, &inspect).await;
    assert!(texts(&edited).contains(&INSERTED.to_owned()));

    let (status, answer) = internal(
        server.port,
        "/internal/documents/undo",
        &source_undo(&user, &format!("u_{file}"), &file, &payload),
    )
    .await;
    assert_eq!(status, 200, "{answer}");
    let (_, undone) = office_entries(server.port, &inspect).await;
    assert_eq!(
        texts(&undone),
        texts(&before),
        "the Undo takes the paragraph out"
    );

    let (status, redone) = internal(
        server.port,
        "/internal/documents/undo",
        &source_undo(&user, &format!("r_{file}"), &file, &answer),
    )
    .await;
    assert_eq!(status, 200, "{redone}");
    let (_, again) = office_entries(server.port, &inspect).await;
    assert_eq!(texts(&again), texts(&edited), "the Redo puts it back");
}

/// Review M2, kept for the payload: a quiz edit writes its content and keys
/// documents, and its payload reverts both in one commit, after both rooms
/// unloaded. Fails if a quiz's Undo leaves a document behind.
#[tokio::test]
async fn a_quiz_undo_reverts_both_its_documents_after_the_rooms_close() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let owner = user(&env).await;
    let quiz = quiz_material(&env, &owner, "private").await;
    let content_room = format!("material:{quiz}:schema:1");
    let keys_room = format!("keys:{quiz}:schema:1");
    let has_q3 = |c: &Client| map_at(&c.doc, &["questions", "q3"]).is_some();
    let has_keys = |c: &Client| map_at(&c.doc, &["keys", "q3-p"]).is_some();
    let question = serde_json::json!({
        "type": "quiz_question", "id": "q3", "children": [{ "text": "" }],
        "question": {
            "id": "q3", "layout": "paper", "labels": "letters", "stem": [],
            "parts": [{
                "id": "q3-p", "blocks": [{ "type": "text", "text": "Order these." }],
                "answer": { "type": "ordering", "items": ["a", "b"] }, "marks": 1, "solution": [],
            }],
        },
    });
    let payload = {
        let mut content = Client::open(server.port).await;
        let mut keys = Client::open(server.port).await;
        content
            .joined(&content_room, &token(&content_room, &owner, "write"))
            .await;
        keys.joined(&keys_room, &token(&keys_room, &owner, "write"))
            .await;
        let (status, receipt) = internal(
            server.port,
            "/internal/documents/edit",
            &note_edit(
                &owner,
                &quiz,
                &format!("e_{quiz}"),
                serde_json::json!([{ "type": "insert_child", "parentType": "quiz", "afterNodeId": "q2", "node": question }]),
            ),
        )
        .await;
        assert_eq!(status, 200, "{receipt}");
        assert!(content.settle(has_q3).await);
        assert!(keys.settle(has_keys).await);
        let payload = &receipt["undoPayload"];
        assert!(
            payload["updates"]["content"].is_string()
                && payload["updates"]["keys"].is_string()
                && payload["issuedAt"].is_i64(),
            "{receipt}"
        );
        receipt
    };
    unloaded(server.port).await;
    let (status, answer) = internal(
        server.port,
        "/internal/documents/undo",
        &undo_step(&owner, &format!("u_{quiz}"), &quiz, &payload),
    )
    .await;
    assert_eq!(status, 200, "{answer}");
    let mut content = Client::open(server.port).await;
    let mut keys = Client::open(server.port).await;
    content
        .joined(&content_room, &token(&content_room, &owner, "write"))
        .await;
    keys.joined(&keys_room, &token(&keys_room, &owner, "write"))
        .await;
    assert!(
        content
            .settle(|c| map_at(&c.doc, &["questions", "q2"]).is_some() && !has_q3(c))
            .await
    );
    assert!(
        keys.settle(|c| map_at(&c.doc, &["keys", "q2-p"]).is_some() && !has_keys(c))
            .await
    );
}

/// A note holding `value`, owned by a fresh user; returns (user, material).
async fn note_with(env: &Env, value: serde_json::Value) -> (String, String) {
    let (user, material) = note(env, "").await;
    db(env)
        .await
        .execute(
            "UPDATE materials SET content=$2 WHERE id=$1",
            &[
                &material,
                &serde_json::json!({ "schemaVersion": 1, "value": value }),
            ],
        )
        .await
        .expect("content");
    (user, material)
}

/// Review M4, kept for the payload: an Undo whose result the note's check
/// would refuse (an earlier removal of an interactive block undone after a
/// client's raw insert, as a merge or a hand-made client leaves a note,
/// brought it back to twice the cap, 20, the most a merge may leave; Epo
/// 2026-11-22) answers `invalid_input`, writes nothing,
/// and the same payload lands once the note has room again. An Undo is no
/// writer's edit, so up to twice the cap it goes in.
#[tokio::test]
async fn an_undo_the_note_check_refuses_writes_nothing() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let embed = |id: &str| {
        serde_json::json!({
            "id": id, "type": "html_embed", "caption": "Snippet",
            "html": "<div>snippet</div>", "children": [{ "text": "" }],
        })
    };
    let most = notes::limits::merged_cap(notes::catalog::HTML_EMBED_MAX_COUNT);
    let mut value: Vec<serde_json::Value> = (0..most).map(|n| embed(&format!("h{n}"))).collect();
    value.push(serde_json::json!({ "type": "p", "id": "p1", "children": [{ "text": "end" }] }));
    let (user, material) = note_with(&env, serde_json::Value::Array(value)).await;
    let room = format!("material:{material}:schema:1");
    let mut client = Client::open(server.port).await;
    client.joined(&room, &token(&room, &user, "write")).await;
    let last = format!("h{}", most - 1);
    assert!(client.settle(|c| c.block(&last).is_some()).await);
    let text = |blocks: Vec<(String, String)>, id: &str| {
        blocks
            .into_iter()
            .find(|(block, _)| block == id)
            .map(|(_, text)| text)
            .expect("block")
    };
    let (status, removal) = internal(
        server.port,
        "/internal/documents/edit",
        &note_edit(
            &user,
            &material,
            &format!("e1_{material}"),
            serde_json::json!([{
                "type": "remove_block", "blockId": "h0",
                "expectedText": text(note_blocks(server.port, &user, &material).await, "h0"),
            }]),
        ),
    )
    .await;
    assert_eq!(status, 200, "{removal}");
    assert!(client.settle(|c| c.block("h0").is_none()).await);
    // A client's raw insert (the browser's paste guard would drop it) takes
    // the note back to twice the cap.
    client
        .insert_blocks(most as u32 - 1, &[embed("h-pasted")])
        .await;
    assert!(client.settle(|c| c.block("h-pasted").is_some()).await);
    let pasted = text(note_blocks(server.port, &user, &material).await, "h-pasted");

    let (status, refusal) = internal(
        server.port,
        "/internal/documents/undo",
        &undo_step(&user, &format!("u1_{material}"), &material, &removal),
    )
    .await;
    assert_eq!(
        (status, refusal["code"].as_str()),
        (409, Some("invalid_input")),
        "{refusal}"
    );
    let _ = client.hears(200, 500).await;
    assert!(client.block("h0").is_none() && client.block("h-pasted").is_some());

    let (status, answer) = internal(
        server.port,
        "/internal/documents/edit",
        &note_edit(
            &user,
            &material,
            &format!("e2_{material}"),
            serde_json::json!([{ "type": "remove_block", "blockId": "h-pasted", "expectedText": pasted }]),
        ),
    )
    .await;
    assert_eq!(status, 200, "{answer}");
    let (status, answer) = internal(
        server.port,
        "/internal/documents/undo",
        &undo_step(&user, &format!("u2_{material}"), &material, &removal),
    )
    .await;
    assert_eq!(status, 200, "{answer}");
    assert!(
        client
            .settle(|c| c.block("h0").is_some() && c.block("h-pasted").is_none())
            .await
    );
}

#[tokio::test]
async fn an_edit_of_a_rebuilt_material_lists_its_blocks() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, material) = note(&env, "hello world").await;
    let edit = |operation: &str| {
        serde_json::json!({
            "actorUserId": user,
            "commands": [{ "type": "replace_text", "blockId": "b1", "expectedText": "hello", "text": "hi" }],
            "operation": { "id": format!("{operation}_{material}"), "requestHash": operation },
            "room": format!("material:{material}:schema:1"),
            "target": { "id": material, "kind": "material" },
        })
    };
    let (status, receipt) = internal(server.port, "/internal/documents/edit", &edit("op1")).await;
    assert_eq!(status, 200, "{receipt}");
    db(&env)
        .await
        .execute(
            "UPDATE material_yjs_documents SET room_schema=2 WHERE material_id=$1",
            &[&material],
        )
        .await
        .expect("rebuild");
    let (status, refusal) = internal(server.port, "/internal/documents/edit", &edit("op2")).await;
    assert_eq!(status, 409, "{refusal}");
    assert_eq!(refusal["code"], "stale_target", "{refusal}");
    assert_eq!(
        refusal["details"],
        serde_json::json!({ "blocks": [{ "id": "b1", "text": "hi world", "type": "p" }], "total": 1 }),
        "{refusal}"
    );
}

/// Nothing stores while a test runs: typing stays in the live room.
const UNSAVED: [(&str, &str); 4] = [
    ("COLLABORATION_DEBOUNCE_MS", "60000"),
    ("COLLABORATION_MAX_DEBOUNCE_MS", "60000"),
    ("COLLABORATION_SOURCE_DEBOUNCE_MS", "60000"),
    ("COLLABORATION_SOURCE_MAX_DEBOUNCE_MS", "60000"),
];

/// The agent's read sees what the editors see (Epo 2026-10-13): a writer's
/// unsaved typing is in the inspect view, the live room merged into the
/// stored rows as an edit reads them. A replica holding no room (a second
/// server process) reads the stored document alone. Fails with the merge
/// removed from `inspect_material`.
#[tokio::test]
async fn an_agent_read_of_a_note_shows_unsaved_typing_and_the_stored_note_without_a_room() {
    let Some(env) = env() else { return };
    let server = start_configured(&env, env.api.as_deref(), &UNSAVED).await;
    let other = start_configured(&env, env.api.as_deref(), &UNSAVED).await;
    let (user, material) = note(&env, "hello world").await;
    let room = format!("material:{material}:schema:1");
    let mut client = Client::open(server.port).await;
    client.joined(&room, &token(&room, &user, "write")).await;
    assert!(client.settle(|c| c.block_text() == "hello world").await);
    client.type_text(" live").await;
    client.until(6).await.expect("ack");

    let inspect = serde_json::json!({
        "actorUserId": user,
        "room": room,
        "target": { "id": material, "kind": "material" },
    });
    let (status, view) = internal(server.port, "/internal/documents/inspect", &inspect).await;
    assert_eq!(status, 200, "{view}");
    assert_eq!(view["blocks"][0]["text"], "hello world live", "{view}");
    let (status, view) = internal(other.port, "/internal/documents/inspect", &inspect).await;
    assert_eq!(status, 200, "{view}");
    assert_eq!(view["blocks"][0]["text"], "hello world", "{view}");
}

/// The same for a source: the inspect view of a text source holds a
/// writer's unsaved typing; a replica with no room reads the stored text.
/// Fails with the merge removed from `Sources::inspect`.
#[tokio::test]
async fn an_agent_read_of_a_source_shows_unsaved_typing_and_the_stored_text_without_a_room() {
    let Some(env) = env() else { return };
    let gateway = gateway(&env).await;
    let server = start_configured(&env, Some(&gateway.url), &UNSAVED).await;
    let other = start_configured(&env, Some(&gateway.url), &UNSAVED).await;
    let (user, file) = text_file(&env, &gateway, "hello").await;
    let room = format!("source:{file}:epoch:1");
    let mut a = Client::open(server.port).await;
    assert_eq!(a.joined(&room, &token(&room, &user, "write")).await, 1);
    assert!(a.settle(|c| source_text(c) == "hello").await);
    let before = a.doc.transact().state_vector();
    {
        let text = a.doc.get_or_insert_text("source");
        let mut txn = a.doc.transact_mut();
        let end = text.len(&txn);
        text.insert(&mut txn, end, " live");
    }
    let update = a.doc.transact().encode_state_as_update_v1(&before);
    a.send(5, &sync(2, &update)).await;
    a.until(6).await.expect("ack");

    let inspect = serde_json::json!({
        "actorUserId": user,
        "target": { "id": file, "kind": "source_file" },
    });
    let (status, view) = internal(server.port, "/internal/documents/inspect", &inspect).await;
    assert_eq!(status, 200, "{view}");
    assert_eq!(view["text"], "hello live", "{view}");
    let (status, view) = internal(other.port, "/internal/documents/inspect", &inspect).await;
    assert_eq!(status, 200, "{view}");
    assert_eq!(view["text"], "hello", "{view}");
}

/// A text source's edit whose expected text occurs more than once refuses
/// with the line of each occurrence, through the sources crate to the
/// gateway (Epo 2026-10-14).
#[tokio::test]
async fn an_ambiguous_text_source_edit_lists_its_lines() {
    let Some(env) = env() else { return };
    let gateway = gateway(&env).await;
    let server = start_with(&env, Some(&gateway.url)).await;
    let (user, file) = text_file(&env, &gateway, "the cat\nthe dog\n").await;
    let edit = serde_json::json!({
        "actorUserId": user,
        "commands": [{ "type": "replace_text", "expectedText": "the", "text": "a" }],
        "operation": { "id": format!("op_{file}"), "requestHash": "h1" },
        "target": { "id": file, "kind": "source_file" },
    });
    let (status, refusal) = internal(server.port, "/internal/documents/edit", &edit).await;
    assert_eq!(status, 409, "{refusal}");
    assert_eq!(refusal["code"], "invalid_input", "{refusal}");
    assert_eq!(
        refusal["details"],
        serde_json::json!({ "lines": [
            { "start": 0, "text": "the cat" },
            { "start": 8, "text": "the dog" },
        ] }),
        "{refusal}"
    );
}

// ------------------------------------------------------------ source rooms

/// An actor, and the status and code the access check answers them.
type AccessAnswer = (String, u16, &'static str);

/// A stand-in for the Go API's internal source routes: the session, access,
/// the base bytes and the delta-save checkpoint (an Office save's seed SHA
/// too).
#[derive(Clone)]
struct Gateway {
    database: String,
    url: String,
    blobs: std::sync::Arc<std::sync::Mutex<std::collections::HashMap<String, Vec<u8>>>>,
    /// How long a base download takes (a slow room load).
    delay: std::sync::Arc<std::sync::atomic::AtomicU64>,
    /// Base downloads started.
    downloads: std::sync::Arc<std::sync::atomic::AtomicU64>,
    /// How long a checkpoint takes (a slow store), and the ones started.
    checkpoint_delay: std::sync::Arc<std::sync::atomic::AtomicU64>,
    checkpoints: std::sync::Arc<std::sync::atomic::AtomicU64>,
    /// The workspace each checkpoint named (Q459).
    saved_in: std::sync::Arc<std::sync::Mutex<Vec<String>>>,
    /// Checkpoints answer 503 while set (a busy Go, Q456).
    fail_checkpoints: std::sync::Arc<std::sync::atomic::AtomicBool>,
    /// Checkpoints answer 413 while set, as Go answers a state over its limit.
    oversized: std::sync::Arc<std::sync::atomic::AtomicBool>,
    /// The next checkpoints answer 409 `checkpoint_moved` (a save that met
    /// another writer's), one each.
    conflicts: std::sync::Arc<std::sync::atomic::AtomicU64>,
    /// Actors the session refuses, as Go refuses one outside the file's
    /// current workspace.
    refused: std::sync::Arc<std::sync::Mutex<Vec<String>>>,
    /// Actors the access check refuses as Go refuses a lost role, for writing
    /// only when `true` (a lowered role, whose session reads `read`) or for
    /// reading too (a removed one).
    no_access: std::sync::Arc<std::sync::Mutex<Vec<(String, bool)>>>,
    /// What the access check answers an actor otherwise.
    access_answers: std::sync::Arc<std::sync::Mutex<Vec<AccessAnswer>>>,
    /// The access check answers 503 while set (a busy Go).
    fail_access: std::sync::Arc<std::sync::atomic::AtomicBool>,
}

async fn gateway_db(gateway: &Gateway) -> tokio_postgres::Client {
    let (client, connection) = tokio_postgres::connect(&gateway.database, tokio_postgres::NoTls)
        .await
        .expect("postgres");
    tokio::spawn(connection);
    client
}

async fn gateway_get(
    axum::extract::State(gateway): axum::extract::State<Gateway>,
    axum::extract::Path((id, endpoint)): axum::extract::Path<(String, String)>,
    axum::extract::Query(query): axum::extract::Query<std::collections::HashMap<String, String>>,
) -> axum::response::Response {
    use axum::response::IntoResponse;
    use base64::Engine;
    if endpoint == "access" {
        if gateway
            .fail_access
            .load(std::sync::atomic::Ordering::Relaxed)
        {
            return axum::http::StatusCode::SERVICE_UNAVAILABLE.into_response();
        }
        let actor = query.get("actorId").map(String::as_str).unwrap_or_default();
        let edit = query.get("edit").is_some_and(|edit| edit == "true");
        let answer = gateway
            .access_answers
            .lock()
            .expect("answers")
            .iter()
            .find(|(user, ..)| user == actor)
            .map(|(_, status, code)| (*status, *code));
        let refused = gateway
            .no_access
            .lock()
            .expect("no access")
            .iter()
            .any(|(user, writing)| user == actor && (edit || !*writing));
        let answer = answer.or(refused.then_some((404, "role_lost")));
        return match answer {
            Some((status, code)) => (
                axum::http::StatusCode::from_u16(status).expect("status"),
                axum::Json(serde_json::json!({ "errors": [{ "message": code }] })),
            )
                .into_response(),
            None => axum::http::StatusCode::NO_CONTENT.into_response(),
        };
    }
    if endpoint != "bootstrap" {
        return axum::http::StatusCode::NOT_FOUND.into_response();
    }
    let actor = query.get("actorId").map(String::as_str).unwrap_or_default();
    if gateway
        .refused
        .lock()
        .expect("refused")
        .iter()
        .any(|refused| refused == actor)
    {
        return axum::http::StatusCode::NOT_FOUND.into_response();
    }
    let row = gateway_db(&gateway)
        .await
        .query_one(
            "SELECT d.format,d.epoch,d.checkpoint,d.indexed_checkpoint,d.base_revision,d.base_source_sha256,d.state,d.state_seed_sha256,d.pending_effects,d.net_tokens,d.rebuild_pending,f.workspace_id FROM source_documents d JOIN files f ON f.id=d.file_id WHERE d.file_id=$1",
            &[&id],
        )
        .await
        .expect("source row");
    let epoch: i64 = row.get(1);
    let state: Option<Vec<u8>> = row.get(6);
    let lowered = gateway
        .no_access
        .lock()
        .expect("no access")
        .iter()
        .any(|(user, writing)| user == actor && *writing);
    axum::Json(serde_json::json!({
        "access": if lowered { "read" } else { "write" },
        "baseRevision": row.get::<_, i64>(4),
        "baseSourceSHA256": row.get::<_, String>(5),
        "checkpoint": row.get::<_, i64>(2),
        "epoch": epoch,
        "fileId": id,
        "format": row.get::<_, String>(0),
        "indexedCheckpoint": row.get::<_, i64>(3),
        "netTokens": row.get::<_, i64>(9),
        "pendingEffects": row.get::<_, serde_json::Value>(8),
        "rebuildPending": row.get::<_, bool>(10),
        "room": format!("source:{id}:epoch:{epoch}"),
        "sourceURL": format!("{}/blob/{id}", gateway.url),
        "state": state.map(|state| base64::engine::general_purpose::STANDARD.encode(state)),
        "stateSeedSHA256": row.get::<_, Option<String>>(7),
        "workspaceId": row.get::<_, String>(11),
    }))
    .into_response()
}

/// Go's SaveSourceCheckpoint under the delta-save contract.
async fn gateway_post(
    axum::extract::State(gateway): axum::extract::State<Gateway>,
    axum::extract::Path((id, endpoint)): axum::extract::Path<(String, String)>,
    axum::Json(body): axum::Json<serde_json::Value>,
) -> axum::response::Response {
    use axum::response::IntoResponse;
    use base64::Engine;
    if endpoint != "checkpoint" {
        return axum::http::StatusCode::NOT_FOUND.into_response();
    }
    gateway
        .checkpoints
        .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    gateway
        .saved_in
        .lock()
        .expect("saved in")
        .push(body["workspaceId"].as_str().unwrap_or("<none>").to_owned());
    if gateway
        .fail_checkpoints
        .load(std::sync::atomic::Ordering::Relaxed)
    {
        return axum::http::StatusCode::SERVICE_UNAVAILABLE.into_response();
    }
    if gateway.oversized.load(std::sync::atomic::Ordering::Relaxed) {
        let refusal = serde_json::json!({ "errors": [{ "message": "Source checkpoint exceeds byte limit" }] });
        return (
            axum::http::StatusCode::PAYLOAD_TOO_LARGE,
            axum::Json(refusal),
        )
            .into_response();
    }
    if gateway
        .conflicts
        .try_update(
            std::sync::atomic::Ordering::Relaxed,
            std::sync::atomic::Ordering::Relaxed,
            |left| left.checked_sub(1),
        )
        .is_ok()
    {
        let refusal = serde_json::json!({ "errors": [{ "message": "checkpoint_moved" }] });
        return (axum::http::StatusCode::CONFLICT, axum::Json(refusal)).into_response();
    }
    let delay = gateway
        .checkpoint_delay
        .load(std::sync::atomic::Ordering::Relaxed);
    tokio::time::sleep(Duration::from_millis(delay)).await;
    let mut client = gateway_db(&gateway).await;
    let txn = client.transaction().await.expect("transaction");
    let row = txn
        .query_one(
            "SELECT epoch,checkpoint FROM source_documents WHERE file_id=$1 FOR UPDATE",
            &[&id],
        )
        .await
        .expect("source row");
    let (epoch, checkpoint): (i64, i64) = (row.get(0), row.get(1));
    // A direct edit's operation stored already: its receipt answers, and
    // nothing is saved (Go's replay, review r2 M1).
    if let Some(id) = body["operation"]["receipt"]["id"].as_str()
        && let Some(stored) = txn
            .query_opt(
                "SELECT kind, effect FROM agent_operations WHERE id=$1",
                &[&id],
            )
            .await
            .expect("receipt")
    {
        let saved = serde_json::json!({
            "checkpoint": checkpoint,
            "operation": {
                "effect": stored.get::<_, serde_json::Value>(1),
                "kind": stored.get::<_, String>(0),
                "operationId": id,
                "outcome": "succeeded",
            },
            "replayed": true,
        });
        return axum::Json(saved).into_response();
    }
    if checkpoint != body["expectedCheckpoint"].as_i64().unwrap_or(-1) {
        let refusal = serde_json::json!({ "errors": [{ "message": "checkpoint_moved" }] });
        return (axum::http::StatusCode::CONFLICT, axum::Json(refusal)).into_response();
    }
    let update = base64::engine::general_purpose::STANDARD
        .decode(body["update"].as_str().unwrap_or_default())
        .expect("update");
    let next = checkpoint + 1;
    txn.execute(
        "INSERT INTO source_document_updates(file_id,epoch,checkpoint,update) VALUES($1,$2,$3,$4)",
        &[&id, &epoch, &next, &update],
    )
    .await
    .expect("row");
    txn.execute(
        "UPDATE source_documents SET checkpoint=$2,pending_effects=$3,net_tokens=$4,log_bytes=log_bytes+$5,log_rows=log_rows+1,seed_bytes=COALESCE($6,seed_bytes),base_source_sha256=COALESCE($7,base_source_sha256),state_seed_sha256=COALESCE($8,state_seed_sha256),last_edited_at=now() WHERE file_id=$1",
        &[
            &id,
            &next,
            &body["pendingEffects"],
            &body["netTokens"].as_i64().unwrap_or(0),
            &(update.len() as i64),
            &body["seedBytes"].as_i64(),
            &body["baseSourceSHA256"].as_str(),
            &body["stateSeedSHA256"].as_str(),
        ],
    )
    .await
    .expect("checkpoint");
    // A text save's list-card text, as Go writes it.
    if let Some(preview) = body["preview"].as_str() {
        txn.execute(
            "UPDATE files SET preview=jsonb_build_object('text',$2::text) WHERE id=$1",
            &[&id, &preview],
        )
        .await
        .expect("preview");
    }
    // An agent edit's receipt commits with its checkpoint and comes back
    // with it, as Go stores it (no Undo ref: the collaboration service adds
    // it with the payload); an Undo's names the step it reverses (r1 M2).
    let mut saved = serde_json::json!({ "checkpoint": next });
    // A room save's agent steps (Q402) go in as the direct edit's does, each
    // with its Undo ref; one stored already is passed over.
    let mut operations: Vec<&serde_json::Value> = body["operations"]
        .as_array()
        .map(|operations| operations.iter().collect())
        .unwrap_or_default();
    let direct = body
        .get("operation")
        .filter(|operation| !operation.is_null());
    operations.extend(direct);
    for operation_body in operations {
        let receipt = &operation_body["receipt"];
        let operation = receipt["id"].as_str().unwrap_or_default().to_owned();
        let undo_of = operation_body["undoOf"].as_str();
        let (kind, done) = match undo_of {
            Some(step) => {
                let undone: Option<String> = txn
                    .query_one(
                        "SELECT effect->>'operation' FROM agent_operations WHERE id=$1",
                        &[&step],
                    )
                    .await
                    .expect("step")
                    .get(0);
                let done = if undone.as_deref() == Some("edit_undone") {
                    "edited"
                } else {
                    "edit_undone"
                };
                ("undo_edit", done)
            }
            None => ("edit_document", "edited"),
        };
        let mut effect = serde_json::json!({
            "operation": done, "operationId": operation,
            "resource": { "id": id, "kind": "source_file" },
        });
        if !operation_body["undo"].is_null() {
            effect["undo"] = operation_body["undo"].clone();
        }
        txn.execute(
            "INSERT INTO agent_operations (id,kind,request_hash,actor_user_id,outcome,effect,undo_of)
             VALUES ($1,$2,$3,$4,'succeeded',$5,$6) ON CONFLICT DO NOTHING",
            &[
                &operation,
                &kind,
                &receipt["requestHash"].as_str().unwrap_or_default(),
                &receipt["actorUserId"].as_str(),
                &effect,
                &undo_of,
            ],
        )
        .await
        .expect("receipt");
        if direct == Some(operation_body) {
            saved["operation"] = serde_json::json!({
                "effect": effect, "kind": kind, "operationId": operation,
                "outcome": "succeeded",
            });
        }
    }
    txn.commit().await.expect("commit");
    axum::Json(saved).into_response()
}

async fn gateway_blob(
    axum::extract::State(gateway): axum::extract::State<Gateway>,
    axum::extract::Path(id): axum::extract::Path<String>,
) -> axum::response::Response {
    use axum::response::IntoResponse;
    gateway
        .downloads
        .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let delay = gateway.delay.load(std::sync::atomic::Ordering::Relaxed);
    tokio::time::sleep(Duration::from_millis(delay)).await;
    let bytes = gateway.blobs.lock().expect("blobs").get(&id).cloned();
    match bytes {
        Some(bytes) => bytes.into_response(),
        None => axum::http::StatusCode::NOT_FOUND.into_response(),
    }
}

/// The stand-in gateway, listening.
async fn gateway(env: &Env) -> Gateway {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("listen");
    let gateway = Gateway {
        database: env.database.clone(),
        url: format!("http://{}", listener.local_addr().expect("address")),
        blobs: Default::default(),
        delay: Default::default(),
        downloads: Default::default(),
        checkpoint_delay: Default::default(),
        checkpoints: Default::default(),
        saved_in: Default::default(),
        fail_checkpoints: Default::default(),
        oversized: Default::default(),
        conflicts: Default::default(),
        refused: Default::default(),
        no_access: Default::default(),
        access_answers: Default::default(),
        fail_access: Default::default(),
    };
    let app = axum::Router::new()
        .route(
            "/internal/collaboration/files/{id}/{endpoint}",
            axum::routing::get(gateway_get).post(gateway_post),
        )
        .route("/blob/{id}", axum::routing::get(gateway_blob))
        // Go takes a save's body up to its internal cap, past axum's 2 MB.
        .layer(axum::extract::DefaultBodyLimit::disable())
        .with_state(gateway.clone());
    tokio::spawn(async move { axum::serve(listener, app).await.expect("serve") });
    gateway
}

/// Q459 (Epo 2026-10-28, with Q447): a source room's save names the
/// workspace its room opened the file in, which Go checks every contributor
/// against. A Move (the file's row names another workspace) and its drain:
/// the tab hears `file-moved` with the target workspace before its channel
/// closes (Q454), the final save, the only one under a minute's debounce,
/// still names the old workspace, and the room reopens on the new one with
/// the edit. Fails if a save names the file's current workspace or none, or
/// the tab never hears the move.
#[tokio::test]
async fn a_moved_files_drain_save_names_the_workspace_its_room_opened() {
    let Some(env) = env() else { return };
    let gateway = gateway(&env).await;
    let server = start_configured(
        &env,
        Some(&gateway.url),
        &[
            ("COLLABORATION_SOURCE_DEBOUNCE_MS", "60000"),
            ("COLLABORATION_SOURCE_MAX_DEBOUNCE_MS", "60000"),
        ],
    )
    .await;
    let (user, file) = text_file(&env, &gateway, "base").await;
    let client_db = db(&env).await;
    let opened: String = client_db
        .query_one("SELECT workspace_id FROM files WHERE id=$1", &[&file])
        .await
        .expect("file")
        .get(0);
    let room = format!("source:{file}:epoch:1");
    let mut writer = Client::open(server.port).await;
    assert_eq!(writer.joined(&room, &token(&room, &user, "write")).await, 1);
    assert!(writer.settle(|c| source_text(c) == "base").await);
    let edit = typed_as(&writer, writer.id(), "moved-");
    writer
        .doc
        .transact_mut()
        .apply_update(Update::decode_v1(&edit).expect("edit"))
        .expect("apply");
    writer.send(5, &sync(2, &edit)).await;
    writer.until(6).await.expect("the edit is acknowledged");
    let target = format!("ws_it_moved_{}", uuid_like());
    client_db
        .execute(
            "INSERT INTO workspaces (id,user_id,name,privacy) VALUES ($1,$2,'IT','private')",
            &[&target, &user],
        )
        .await
        .expect("target");
    client_db
        .execute(
            "UPDATE files SET workspace_id=$2 WHERE id=$1",
            &[&file, &target],
        )
        .await
        .expect("moved");
    let redis = redis::Client::open(env.redis.as_str()).expect("redis");
    let mut connection = redis
        .get_multiplexed_async_connection()
        .await
        .expect("redis connection");
    let event = serde_json::json!({
        "evictionId": format!("cev_{}", uuid_like()),
        "fileId": file,
        "room": room,
        "type": "file-moved",
        "mode": "drain",
        "workspaceId": target,
    });
    let _: i64 = redis::cmd("PUBLISH")
        .arg("capy:collaboration:evict")
        .arg(event.to_string())
        .query_async(&mut connection)
        .await
        .expect("publish");
    // Q454: the tab hears the move, with the target workspace, on its
    // channel, so before the drain closes it (a closed channel hears nothing).
    let (moved, _) = writer.stateless("file-moved").await;
    assert_eq!(
        (moved["workspaceId"].as_str(), moved["fileId"].as_str()),
        (Some(target.as_str()), Some(file.as_str())),
        "{moved}"
    );
    let mut saved = Vec::new();
    for _ in 0..100 {
        saved = gateway.saved_in.lock().expect("saved in").clone();
        if !saved.is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert_eq!(saved, vec![opened], "the drain's save");
    wait_unloaded(server.port).await;
    let mut reader = Client::open(server.port).await;
    assert_eq!(reader.joined(&room, &token(&room, &user, "write")).await, 1);
    assert!(
        reader.settle(|c| source_text(c) == "moved-base").await,
        "{}",
        source_text(&reader)
    );
}

/// Q459 on a retried save: after a Move, a save that meets a moved
/// checkpoint (409) reads the file again and retries, still naming the
/// workspace its room opened the file in. The writer is not in the target,
/// so Go refuses the writer's own session there; the retry reads the file's
/// session as its owner's, and the checkpoint checks the writer. The room's
/// first save (the one with the seed) lands before the Move; the moved edit
/// stores on the debounce or in the drain, whichever comes first. Fails if a
/// retry asks the writer's session in the file's current workspace.
#[tokio::test]
async fn a_moved_files_drain_save_retried_after_a_conflict_still_stores() {
    let Some(env) = env() else { return };
    let gateway = gateway(&env).await;
    let server = start_configured(
        &env,
        Some(&gateway.url),
        &[
            ("COLLABORATION_SOURCE_DEBOUNCE_MS", "200"),
            ("COLLABORATION_SOURCE_MAX_DEBOUNCE_MS", "400"),
        ],
    )
    .await;
    let (writer_id, file) = text_file(&env, &gateway, "base").await;
    let client_db = db(&env).await;
    let opened: String = client_db
        .query_one("SELECT workspace_id FROM files WHERE id=$1", &[&file])
        .await
        .expect("file")
        .get(0);
    let room = format!("source:{file}:epoch:1");
    let mut writer = Client::open(server.port).await;
    assert_eq!(
        writer
            .joined(&room, &token(&room, &writer_id, "write"))
            .await,
        1
    );
    assert!(writer.settle(|c| source_text(c) == "base").await);
    let first = typed_as(&writer, writer.id(), "first-");
    writer
        .doc
        .transact_mut()
        .apply_update(Update::decode_v1(&first).expect("first"))
        .expect("apply");
    writer.send(5, &sync(2, &first)).await;
    writer
        .until(6)
        .await
        .expect("the first edit is acknowledged");
    let mut stored = false;
    for _ in 0..100 {
        if stored_checkpoint(&env, &file).await >= 1 {
            stored = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert!(stored, "the first save never landed");
    let owner = user(&env).await;
    let target = format!("ws_it_moved_{}", uuid_like());
    client_db
        .execute(
            "INSERT INTO workspaces (id,user_id,name,privacy) VALUES ($1,$2,'IT','private')",
            &[&target, &owner],
        )
        .await
        .expect("target");
    client_db
        .execute(
            "UPDATE files SET workspace_id=$2 WHERE id=$1",
            &[&file, &target],
        )
        .await
        .expect("moved");
    gateway
        .refused
        .lock()
        .expect("refused")
        .push(writer_id.clone());
    gateway
        .conflicts
        .store(1, std::sync::atomic::Ordering::Relaxed);
    let edit = typed_as(&writer, writer.id(), "moved-");
    writer
        .doc
        .transact_mut()
        .apply_update(Update::decode_v1(&edit).expect("edit"))
        .expect("apply");
    writer.send(5, &sync(2, &edit)).await;
    writer
        .until(6)
        .await
        .expect("the moved edit is acknowledged");
    let redis = redis::Client::open(env.redis.as_str()).expect("redis");
    let mut connection = redis
        .get_multiplexed_async_connection()
        .await
        .expect("redis connection");
    let event = serde_json::json!({
        "evictionId": format!("cev_{}", uuid_like()),
        "fileId": file,
        "room": room,
        "type": "file-moved",
        "mode": "drain",
        "workspaceId": target,
    });
    let _: i64 = redis::cmd("PUBLISH")
        .arg("capy:collaboration:evict")
        .arg(event.to_string())
        .query_async(&mut connection)
        .await
        .expect("publish");
    // The first save, then the moved edit's refused save and its retry.
    let mut saved = Vec::new();
    for _ in 0..100 {
        saved = gateway.saved_in.lock().expect("saved in").clone();
        if saved.len() >= 3 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert!(
        saved.len() >= 3 && saved.iter().all(|named| named == &opened),
        "{saved:?}"
    );
    wait_unloaded(server.port).await;
    let mut reader = Client::open(server.port).await;
    assert_eq!(
        reader.joined(&room, &token(&room, &owner, "write")).await,
        1
    );
    assert!(
        reader
            .settle(|c| source_text(c) == "moved-first-base")
            .await,
        "{}",
        source_text(&reader)
    );
}

/// A text file owned by a fresh user; returns (user, file id).
async fn text_file(env: &Env, gateway: &Gateway, text: &str) -> (String, String) {
    text_file_named(env, gateway, text, "f_it").await
}

/// [text_file] whose id starts with `prefix`.
async fn text_file_named(
    env: &Env,
    gateway: &Gateway,
    text: &str,
    prefix: &str,
) -> (String, String) {
    let client = db(env).await;
    let suffix = uuid_like();
    let (user, workspace, file) = (
        format!("u_it_{suffix}"),
        format!("ws_it_{suffix}"),
        format!("{prefix}_{suffix}"),
    );
    client
        .execute("INSERT INTO users (id, name) VALUES ($1, 'IT')", &[&user])
        .await
        .expect("user");
    client
        .execute(
            "INSERT INTO workspaces (id,user_id,name,privacy) VALUES ($1,$2,'IT','private')",
            &[&workspace, &user],
        )
        .await
        .expect("workspace");
    let sha: String = {
        use sha2::Digest;
        sha2::Sha256::digest(text.as_bytes())
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect()
    };
    client
        .execute(
            "INSERT INTO files (id,workspace_id,user_id,name,kind,size_bytes,status,blob_path) VALUES ($1,$2,$3,'it.md','text',$4,'ready','p/'||$1)",
            &[&file, &workspace, &user, &(text.len() as i64)],
        )
        .await
        .expect("file");
    client
        .execute(
            "INSERT INTO source_documents (file_id,user_id,format,base_revision,base_blob_path,base_source_sha256) VALUES ($1,$2,'text',1,'p/'||$1,$3)",
            &[&file, &user, &sha],
        )
        .await
        .expect("source document");
    gateway
        .blobs
        .lock()
        .expect("blobs")
        .insert(file.clone(), text.as_bytes().to_vec());
    (user, file)
}

/// The flat text cap a text room's export cap reads (`plan_limits`, Q629, Q630).
const TEXT_FILE_CAP: i64 = 2 * 1024 * 1024;

/// A text source of `growth` bytes of room under the text cap, joined by a
/// writer; returns the writer, user and file.
async fn capped_text_source(
    env: &Env,
    gateway: &Gateway,
    server: &Server,
    growth: usize,
) -> (Client, String, String, String) {
    let base = format!("{}END", "a".repeat(TEXT_FILE_CAP as usize - growth - 3));
    let (user, file) = text_file(env, gateway, &base).await;
    let room = format!("source:{file}:epoch:1");
    let mut client = Client::open(server.port).await;
    assert_eq!(client.joined(&room, &token(&room, &user, "write")).await, 1);
    assert!(client.settle(|c| source_text(c).len() == base.len()).await);
    (client, user, file, base)
}

/// Types `text` at the start of the writer's source and sends it.
async fn type_at_start(client: &mut Client, text: &str) {
    let before = client.doc.transact().state_vector();
    client
        .doc
        .get_or_insert_text("source")
        .insert(&mut client.doc.transact_mut(), 0, text);
    let update = client.doc.transact().encode_state_as_update_v1(&before);
    client.send(5, &sync(2, &update)).await;
}

fn closed_for_size(closed: Option<Vec<u8>>) {
    let closed = closed.expect("closed");
    assert!(
        String::from_utf8_lossy(&closed).contains("exceeds byte limit"),
        "{}",
        String::from_utf8_lossy(&closed)
    );
}

/// Epo 2026-10-17, Q629, Q630: a source room grows by at most the export cap
/// (a text room's flat text cap) less its base file, not up to the ceiling every
/// room shares. A base that leaves no room refuses the first keystroke.
/// Q827 A: the refusal names the size limit, for the tab's recovery banner.
#[tokio::test]
async fn a_source_room_refuses_growth_past_its_export_cap() {
    let Some(env) = env() else { return };
    let gateway = gateway(&env).await;
    let server = start_with(&env, Some(&gateway.url)).await;
    let (mut client, ..) = capped_text_source(&env, &gateway, &server, 0).await;
    type_at_start(&mut client, "x").await;
    closed_for_size(client.until(4).await);
    let (failed, _) = client.stateless("source-checkpoint-failed").await;
    assert_eq!(
        (&failed["recoverable"], &failed["reason"]),
        (
            &serde_json::json!(false),
            &serde_json::json!("source_state_bytes")
        ),
        "{failed}"
    );
}

/// Q827 A: a source save refused for the file's size (a 413, as Go answers a
/// state over its limit) resets the room, and the `source-checkpoint-failed`
/// before the reset names the size limit for the tab's recovery banner.
/// Fails without the reason.
#[tokio::test]
async fn a_source_save_refused_for_size_names_the_size_limit() {
    let Some(env) = env() else { return };
    let gateway = gateway(&env).await;
    let server = start_with(&env, Some(&gateway.url)).await;
    let (user, file) = text_file(&env, &gateway, "base").await;
    let room = format!("source:{file}:epoch:1");
    let mut client = Client::open(server.port).await;
    assert_eq!(client.joined(&room, &token(&room, &user, "write")).await, 1);
    assert!(client.settle(|c| source_text(c) == "base").await);
    gateway
        .oversized
        .store(true, std::sync::atomic::Ordering::Relaxed);
    type_at_start(&mut client, "x").await;
    let request = serde_json::json!({ "flush": true, "id": "big", "type": "checkpoint-request" });
    let mut payload = Vec::new();
    varbytes(&mut payload, request.to_string().as_bytes());
    client.send(9, &payload).await;
    let (failed, _) = client.stateless("source-checkpoint-failed").await;
    assert_eq!(
        (&failed["recoverable"], &failed["reason"]),
        (
            &serde_json::json!(false),
            &serde_json::json!("source_state_bytes")
        ),
        "{failed}"
    );
    let (reset, _) = client.stateless("authorization-revoked").await;
    assert_eq!(reset["room"], room.as_str(), "{reset}");
}

/// Epo 2026-11-06: a text file under the cap stays editable, as a text room has
/// no margin under its export cap: a 1.5 MiB base opens for a writer, takes
/// typing and saves it. Fails with the 1 MiB margin back, which closes the
/// writer at the first keystroke.
#[tokio::test]
async fn a_text_file_under_the_cap_takes_typing() {
    let Some(env) = env() else { return };
    let gateway = gateway(&env).await;
    let server = start_with(&env, Some(&gateway.url)).await;
    let (mut client, ..) = capped_text_source(&env, &gateway, &server, 512 * 1024).await;
    type_at_start(&mut client, "x").await;
    source_receipt(&mut client, "typed")
        .await
        .expect("the typing is saved");
    assert!(source_text(&client).starts_with("xa"));
}

/// Security regression (Q213): a source room admits structs only under the
/// writer's assigned client ids, like a note. An update under an id nobody
/// was assigned closes the writer's channel, the room reports its checkpoint
/// failed for good (the page shows recovery instead of sending it again) and
/// keeps nothing of it. Fails if a source room skips the binding.
#[tokio::test]
async fn a_source_room_refuses_an_update_under_an_unassigned_client_id() {
    let Some(env) = env() else { return };
    let gateway = gateway(&env).await;
    let server = start_with(&env, Some(&gateway.url)).await;
    let (user, file) = text_file(&env, &gateway, "base").await;
    let room = format!("source:{file}:epoch:1");
    let mut client = Client::open(server.port).await;
    assert_eq!(client.joined(&room, &token(&room, &user, "write")).await, 1);
    assert!(client.settle(|c| source_text(c) == "base").await);
    let stray = Doc::with_options(ydoc::doc_options(fresh_client_id()));
    let state = client
        .doc
        .transact()
        .encode_state_as_update_v1(&StateVector::default());
    stray
        .transact_mut()
        .apply_update(Update::decode_v1(&state).expect("state"))
        .expect("apply");
    stray
        .get_or_insert_text("source")
        .insert(&mut stray.transact_mut(), 0, "x");
    let update = stray
        .transact()
        .encode_state_as_update_v1(&client.doc.transact().state_vector());
    client.send(5, &sync(2, &update)).await;
    let closed = client.until(4).await.expect("the writer's channel closes");
    assert!(
        String::from_utf8_lossy(&closed).contains("client id"),
        "{}",
        String::from_utf8_lossy(&closed)
    );
    let (failed, _) = client.stateless("source-checkpoint-failed").await;
    assert_eq!(failed["recoverable"], false);
    let mut reader = Client::open(server.port).await;
    assert_eq!(reader.joined(&room, &token(&room, &user, "write")).await, 1);
    assert!(
        reader.settle(|c| source_text(c) == "base").await,
        "{}",
        source_text(&reader)
    );
}

/// `client`'s source text with `text` typed at its start under `id`, as an
/// update over `client`'s state.
fn typed_as(client: &Client, id: u64, text: &str) -> Vec<u8> {
    let doc = Doc::with_options(ydoc::doc_options(id));
    let state = client
        .doc
        .transact()
        .encode_state_as_update_v1(&StateVector::default());
    doc.transact_mut()
        .apply_update(Update::decode_v1(&state).expect("state"))
        .expect("apply");
    doc.get_or_insert_text("source")
        .insert(&mut doc.transact_mut(), 0, text);
    doc.transact()
        .encode_state_as_update_v1(&client.doc.transact().state_vector())
}

/// Security regression (Q219, Q236): a DOCX session's second id, for its
/// editor's resident layout worker, binds with the session's own at its
/// JOIN, so the worker's edits land, and its first write records it while
/// the session's id, unwritten, stays unrecorded. Fails if a worker's edits
/// are refused (every DOCX keystroke) or its id is not recorded.
#[tokio::test]
async fn a_sessions_worker_client_id_binds_with_its_own_and_is_recorded_when_it_writes() {
    let Some(env) = env() else { return };
    let gateway = gateway(&env).await;
    let server = start_with(&env, Some(&gateway.url)).await;
    let (user, file) = text_file(&env, &gateway, "base").await;
    let room = format!("source:{file}:epoch:1");
    let (client_id, worker) = (fresh_client_id(), fresh_client_id());
    let mut client = Client::open(server.port).await;
    let first = token_with_worker(&room, &user, client_id, worker);
    assert_eq!(client.joined(&room, &first).await, 1);
    assert!(client.settle(|c| source_text(c) == "base").await);
    assert_eq!(client.id(), client_id);
    let edit = typed_as(&client, worker, "w-");
    client
        .doc
        .transact_mut()
        .apply_update(Update::decode_v1(&edit).expect("edit"))
        .expect("apply");
    client.send(5, &sync(2, &edit)).await;
    client
        .until(6)
        .await
        .expect("the worker's edit is acknowledged");
    assert!(id_rows_reach(&env, &room, worker, 1).await);
    assert_eq!(id_rows(&env, &room, client_id).await, 0);
    let mut reader = Client::open(server.port).await;
    assert_eq!(reader.joined(&room, &token(&room, &user, "write")).await, 1);
    assert!(
        reader.settle(|c| source_text(c) == "w-base").await,
        "{}",
        source_text(&reader)
    );
}

/// Epo 2026-10-17: an agent's edit counts toward the room's running size, so
/// a writer's update that fits only beside an uncounted agent edit takes the
/// exact measure and is refused.
#[tokio::test]
async fn an_agent_edit_counts_toward_a_source_rooms_cap() {
    let Some(env) = env() else { return };
    let gateway = gateway(&env).await;
    let server = start_with(&env, Some(&gateway.url)).await;
    // 100 KiB of room past the write reserve.
    let growth = sources::STATE_WRITE_RESERVE_BYTES as usize + 100 * 1024;
    let (mut client, user, file, base) = capped_text_source(&env, &gateway, &server, growth).await;
    let appended = "b".repeat(80 * 1024);
    let edit = serde_json::json!({
        "actorUserId": user,
        "commands": [{
            "type": "replace_text",
            "expectedText": "END",
            "offset": base.len() - 3,
            "text": format!("END{appended}"),
        }],
        "operation": { "id": format!("op_{file}"), "requestHash": "h1" },
        "target": { "id": file, "kind": "source_file" },
    });
    let (status, receipt) = internal(server.port, "/internal/documents/edit", &edit).await;
    assert_eq!(status, 200, "{receipt}");
    let grown = base.len() + appended.len();
    assert!(client.settle(|c| source_text(c).len() == grown).await);
    type_at_start(&mut client, &"x".repeat(40 * 1024)).await;
    closed_for_size(client.until(4).await);
}

/// What each side of the Q826 A text races adds: alone either fits a text
/// room with [RACE_ROOM] of growth left (with the write reserve), together
/// they pass its cap.
const RACE_GROWTH: usize = 150_000;
const RACE_ROOM: usize = 256 * 1024;

/// A no-room agent edit appending [RACE_GROWTH] after the text's `END`.
fn appending_edit(user: &str, file: &str) -> serde_json::Value {
    source_edit(
        user,
        file,
        &format!("op_{file}"),
        serde_json::json!([{
            "type": "replace_text",
            "expectedText": "END",
            "text": format!("END{}", "b".repeat(RACE_GROWTH)),
        }]),
    )
}

/// Waits until the no-room edit of `room` is held after its snapshot (the
/// debug hook `capy-it-hold-no-room` says so in Redis; bounded).
async fn held(env: &Env, room: &str) {
    let mut redis = redis_at(&env.redis).await;
    let key = format!("capy-it-hold-no-room:{room}:held");
    for _ in 0..600 {
        let held: Option<String> = redis::AsyncCommands::get(&mut redis, &key)
            .await
            .expect("the hold");
        if held.is_some() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("the edit of {room} was never held");
}

/// Lets the held no-room edit of `room` go on.
async fn release(env: &Env, room: &str) {
    let mut redis = redis_at(&env.redis).await;
    let key = format!("capy-it-hold-no-room:{room}:release");
    let _: () = redis::AsyncCommands::set_ex(&mut redis, key, 1, 600)
        .await
        .expect("the release");
}

/// Waits until `counter` reaches `count` (bounded).
async fn counted(counter: &std::sync::atomic::AtomicU64, count: u64) {
    for _ in 0..600 {
        if counter.load(std::sync::atomic::Ordering::Relaxed) >= count {
            return;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("never counted {count}");
}

/// Q826 A: an agent edit computed with no room open goes through the room
/// that opened before it committed, like a person's edit. The edit, held
/// after its snapshot (a debug hook) until the writer's update is in, fits
/// the stored file alone; a writer opening the file meanwhile adds more than
/// the write reserve, so the room's admission refuses the edit (413) and the
/// room grows by the writer's text only, within its cap. Fails if the edit
/// commits past the room (a 200 and growth past the cap).
#[tokio::test]
async fn an_agent_edit_held_while_a_room_opens_goes_through_its_admission() {
    let Some(env) = env() else { return };
    let gateway = gateway(&env).await;
    let server = start_with(&env, Some(&gateway.url)).await;
    let base = format!("{}END", "a".repeat(TEXT_FILE_CAP as usize - RACE_ROOM - 3));
    let (user, file) = text_file_named(&env, &gateway, &base, "capy-it-hold-no-room").await;
    let edit = appending_edit(&user, &file);
    let port = server.port;
    let edited =
        tokio::spawn(async move { internal(port, "/internal/documents/edit", &edit).await });
    let room = format!("source:{file}:epoch:1");
    held(&env, &room).await;
    let mut writer = Client::open(server.port).await;
    assert_eq!(writer.joined(&room, &token(&room, &user, "write")).await, 1);
    assert!(writer.settle(|c| source_text(c).len() == base.len()).await);
    type_at_start(&mut writer, &"x".repeat(RACE_GROWTH)).await;
    writer
        .until(6)
        .await
        .expect("the writer's update is admitted");
    release(&env, &room).await;
    let (status, refusal) = edited.await.expect("the edit");
    assert_eq!(status, 413, "{refusal}");
    let grown = base.len() + RACE_GROWTH;
    assert!(!writer.settle(|c| source_text(c).len() != grown).await);
    source_receipt(&mut writer, "typed")
        .await
        .expect("the writer's text is saved");
}

/// Q826 A: a room loading while a no-room agent edit commits (each checkpoint
/// takes 3 s here) waits for the commit, so it holds the edit before a
/// writer's first update, and a writer adding more than the room has left is
/// refused for size. Fails if the room loads first: the writer's update is
/// admitted beside the commit, which then reaches the room unadmitted.
#[tokio::test]
async fn a_room_loading_during_a_no_room_agent_commit_waits_for_it() {
    let Some(env) = env() else { return };
    let gateway = gateway(&env).await;
    let server = start_with(&env, Some(&gateway.url)).await;
    let base = format!("{}END", "a".repeat(TEXT_FILE_CAP as usize - RACE_ROOM - 3));
    let (user, file) = text_file(&env, &gateway, &base).await;
    gateway
        .checkpoint_delay
        .store(3000, std::sync::atomic::Ordering::Relaxed);
    let edit = appending_edit(&user, &file);
    let port = server.port;
    let edited =
        tokio::spawn(async move { internal(port, "/internal/documents/edit", &edit).await });
    counted(&gateway.checkpoints, 1).await;
    let room = format!("source:{file}:epoch:1");
    let mut writer = Client::open(server.port).await;
    assert_eq!(writer.joined(&room, &token(&room, &user, "write")).await, 1);
    assert!(writer.settle(|c| source_text(c).len() >= base.len()).await);
    type_at_start(&mut writer, &"x".repeat(RACE_GROWTH)).await;
    closed_for_size(writer.until(4).await);
    let (status, receipt) = edited.await.expect("the edit");
    assert_eq!(status, 200, "{receipt}");
}

/// Q829 A: an agent edit of a file whose room is loaded but answers no
/// snapshot within 10 s (a debug hook) is refused (503) before anything
/// applies, rather than written past the room. Fails if it is written
/// directly: a 200, the writer sees it, the row is stored.
#[tokio::test]
async fn an_agent_edit_whose_room_answers_no_snapshot_is_refused() {
    let Some(env) = env() else { return };
    let gateway = gateway(&env).await;
    let server = start_with(&env, Some(&gateway.url)).await;
    let (user, file) =
        text_file_named(&env, &gateway, "hello world", "capy-it-slow-snapshot").await;
    let room = format!("source:{file}:epoch:1");
    let mut writer = Client::open(server.port).await;
    assert_eq!(writer.joined(&room, &token(&room, &user, "write")).await, 1);
    assert!(writer.settle(|c| source_text(c) == "hello world").await);
    let operation = format!("e_{file}");
    let edit = source_edit(
        &user,
        &file,
        &operation,
        serde_json::json!([{ "type": "replace_text", "expectedText": "world", "text": "there" }]),
    );
    let (status, refusal) = internal(server.port, "/internal/documents/edit", &edit).await;
    assert_eq!(
        (status, refusal["code"].as_str()),
        (503, Some("unavailable_target")),
        "{refusal}"
    );
    assert!(!writer.settle(|c| source_text(c).contains("there")).await);
    assert_eq!(receipts_now(&env, &operation).await, 0);
    assert_eq!(stored_checkpoint(&env, &file).await, 0);
}

/// Q829 A: an agent edit whose rooms keep opening and unloading before it
/// commits (a debug hook: its file looks loaded at each no-room round's last
/// look and is never loaded for a room's admission) is refused (503) after
/// three rounds, each of which read the base, before anything applies. Fails
/// if the edit commits after its first round or never answers.
#[tokio::test]
async fn an_agent_edit_whose_rooms_keep_opening_and_unloading_is_refused() {
    let Some(env) = env() else { return };
    let gateway = gateway(&env).await;
    let server = start_with(&env, Some(&gateway.url)).await;
    let (user, file) = text_file_named(&env, &gateway, "hello world", "capy-it-room-flaps").await;
    let operation = format!("e_{file}");
    let edit = source_edit(
        &user,
        &file,
        &operation,
        serde_json::json!([{ "type": "replace_text", "expectedText": "world", "text": "there" }]),
    );
    let (status, refusal) = tokio::time::timeout(
        Duration::from_secs(60),
        internal(server.port, "/internal/documents/edit", &edit),
    )
    .await
    .expect("an answer");
    assert_eq!(
        (status, refusal["code"].as_str()),
        (503, Some("unavailable_target")),
        "{refusal}"
    );
    assert_eq!(
        gateway.downloads.load(std::sync::atomic::Ordering::Relaxed),
        3
    );
    assert_eq!(
        gateway
            .checkpoints
            .load(std::sync::atomic::Ordering::Relaxed),
        0
    );
    assert_eq!(receipts_now(&env, &operation).await, 0);
    assert_eq!(stored_checkpoint(&env, &file).await, 0);
}

/// A text source the agent edited before its room ever saved: the edit's
/// checkpoint carried the seed, so the room's own first save (a person typing
/// inside the agent's text) must not carry it again. Fails if the room still
/// counts itself unsaved: that save merges the seed, refers to the edit's
/// items the seed lacks and discards the room, so no receipt comes.
#[tokio::test]
async fn a_text_sources_first_save_after_an_agent_edit_carries_no_seed() {
    let Some(env) = env() else { return };
    let gateway = gateway(&env).await;
    let server = start_with(&env, Some(&gateway.url)).await;
    let (user, file) = text_file(&env, &gateway, "hello world").await;
    let room = format!("source:{file}:epoch:1");
    let mut client = Client::open(server.port).await;
    client.joined(&room, &token(&room, &user, "write")).await;
    assert!(client.settle(|c| source_text(c) == "hello world").await);
    let edit = serde_json::json!({
        "actorUserId": user,
        "commands": [{ "type": "replace_text", "expectedText": "world", "text": "there" }],
        "operation": { "id": format!("op_{file}"), "requestHash": "h1" },
        "target": { "id": file, "kind": "source_file" },
    });
    let (status, receipt) = internal(server.port, "/internal/documents/edit", &edit).await;
    assert_eq!(status, 200, "{receipt}");
    assert!(client.settle(|c| source_text(c) == "hello there").await);
    let before = client.doc.transact().state_vector();
    client
        .doc
        .get_or_insert_text("source")
        .insert(&mut client.doc.transact_mut(), 8, "X");
    let update = client.doc.transact().encode_state_as_update_v1(&before);
    client.send(5, &sync(2, &update)).await;
    source_receipt(&mut client, "inside")
        .await
        .expect("the room's first save stored");
    assert_eq!(source_text(&client), "hello thXere");
}

/// Sends a checkpoint request and waits for the receipt naming it.
async fn source_receipt(client: &mut Client, id: &str) -> Option<serde_json::Value> {
    let request = serde_json::json!({ "flush": true, "id": id, "type": "checkpoint-request" });
    let mut payload = Vec::new();
    varbytes(&mut payload, request.to_string().as_bytes());
    client.send(9, &payload).await;
    loop {
        let message = text_payload(&client.until(9).await?);
        let receipt: serde_json::Value = serde_json::from_str(&message).ok()?;
        if receipt["type"] == "checkpoint-persisted"
            && receipt["checkpointIds"]
                .as_array()
                .is_some_and(|ids| ids.iter().any(|known| known == id))
        {
            return Some(receipt);
        }
    }
}

#[tokio::test]
async fn a_clean_source_room_answers_a_checkpoint_request_after_a_reload() {
    let Some(env) = env() else { return };
    let gateway = gateway(&env).await;
    let server = start_with(&env, Some(&gateway.url)).await;
    let (user, file) = text_file(&env, &gateway, "hello").await;
    let room = format!("source:{file}:epoch:1");

    // An Edit open with no edit: the receipt names the base (checkpoint 0).
    let mut a = Client::open(server.port).await;
    assert_eq!(a.joined(&room, &token(&room, &user, "write")).await, 1);
    assert!(
        a.settle(|c| source_text(c) == "hello").await,
        "{}",
        source_text(&a)
    );
    let receipt = source_receipt(&mut a, "open").await.expect("a receipt");
    assert_eq!(receipt["checkpoint"], 0);

    // A saved edit, then the socket goes and the room unloads.
    let before = a.doc.transact().state_vector();
    {
        let text = a.doc.get_or_insert_text("source");
        let mut txn = a.doc.transact_mut();
        let end = text.len(&txn);
        text.insert(&mut txn, end, " world");
    }
    let update = a.doc.transact().encode_state_as_update_v1(&before);
    a.send(5, &sync(2, &update)).await;
    let saved = source_receipt(&mut a, "edit")
        .await
        .expect("the edit's receipt");
    assert_eq!(saved["checkpoint"], 1);
    // The save carried the file's list-card text.
    let preview: Option<serde_json::Value> = db(&env)
        .await
        .query_one("SELECT preview FROM files WHERE id=$1", &[&file])
        .await
        .expect("file")
        .get(0);
    assert_eq!(preview, Some(serde_json::json!({ "text": "hello world" })));
    drop(a);
    tokio::time::sleep(Duration::from_millis(1500)).await;

    // The reconnect finds nothing to store and still gets its receipt.
    let mut b = Client::open(server.port).await;
    assert_eq!(b.joined(&room, &token(&room, &user, "write")).await, 1);
    assert!(
        b.settle(|c| source_text(c) == "hello world").await,
        "{}",
        source_text(&b)
    );
    let receipt = source_receipt(&mut b, "reconnect")
        .await
        .expect("a receipt for a clean room");
    assert_eq!(receipt["checkpoint"], 1);
}

/// A flush that comes while a source store runs, nothing typed after it, is
/// answered when that store ends with the room clean, as a note room's is
/// (`an_office_agent_edit_held_while_a_room_opens_resets_no_room` met it:
/// its flush came as the debounced store ran). The file's store commits a
/// second late. Fails if the store answers only the requests it claimed,
/// so the second waits for a store that never comes.
#[tokio::test]
async fn a_flush_during_a_source_store_is_answered_when_it_ends_clean() {
    let Some(env) = env() else { return };
    let gateway = gateway(&env).await;
    let server = start_with(&env, Some(&gateway.url)).await;
    let (user, file) = text_file_named(&env, &gateway, "hello", "capy-it-slow-store").await;
    let room = format!("source:{file}:epoch:1");
    let mut a = Client::open(server.port).await;
    assert_eq!(a.joined(&room, &token(&room, &user, "write")).await, 1);
    assert!(
        a.settle(|c| source_text(c) == "hello").await,
        "{}",
        source_text(&a)
    );
    let before = a.doc.transact().state_vector();
    {
        let text = a.doc.get_or_insert_text("source");
        let mut txn = a.doc.transact_mut();
        let end = text.len(&txn);
        text.insert(&mut txn, end, " world");
    }
    let update = a.doc.transact().encode_state_as_update_v1(&before);
    a.send(5, &sync(2, &update)).await;
    // The first starts the store; the second comes while it runs.
    for id in ["first", "second"] {
        let request = serde_json::json!({ "flush": true, "id": id, "type": "checkpoint-request" });
        let mut payload = Vec::new();
        varbytes(&mut payload, request.to_string().as_bytes());
        a.send(9, &payload).await;
    }
    let mut answered = Vec::new();
    while answered.len() < 2 {
        let message = text_payload(&a.until(9).await.expect("a receipt for each flush"));
        let receipt: serde_json::Value = serde_json::from_str(&message).expect("json");
        if receipt["type"] == "checkpoint-persisted" {
            assert_eq!(receipt["checkpoint"], 1, "{receipt}");
            answered.extend(
                receipt["checkpointIds"]
                    .as_array()
                    .cloned()
                    .unwrap_or_default(),
            );
        }
    }
    assert_eq!(answered, ["first", "second"]);
}

/// Epo 2026-10-17: a source room load is refused only while loaded rooms'
/// files fill the disk store. The JOIN gets the refusal the editor retries
/// (it shows collaboration unavailable), the refusal is counted as such and
/// not as an authentication failure, and once the open room unloads its
/// idle files make way for the next load.
#[tokio::test]
async fn a_source_room_is_refused_while_loaded_rooms_fill_the_disk_store() {
    let Some(env) = env() else { return };
    let gateway = gateway(&env).await;
    let (first_text, second_text) = ("a".repeat(100), "b".repeat(100));
    // One room's base and seed fit; a second base does not.
    let held = first_text.len()
        + sources::text::text_seed(first_text.as_bytes())
            .unwrap()
            .len();
    let cap = (held + second_text.len() - 1).to_string();
    let server = start_configured(
        &env,
        Some(&gateway.url),
        &[("COLLABORATION_SOURCE_DISK_BYTES", cap.as_str())],
    )
    .await;
    let (first_user, first) = text_file(&env, &gateway, &first_text).await;
    let (second_user, second) = text_file(&env, &gateway, &second_text).await;
    let (first_room, second_room) = (
        format!("source:{first}:epoch:1"),
        format!("source:{second}:epoch:1"),
    );
    let mut a = Client::open(server.port).await;
    assert_eq!(
        a.joined(&first_room, &token(&first_room, &first_user, "write"))
            .await,
        1
    );
    assert!(a.settle(|c| source_text(c) == first_text).await);
    let metrics = metrics_text(server.port).await;
    assert!(
        metrics.contains(&format!(
            "capy_collaboration_source_disk_held_bytes {held}\n"
        )),
        "{metrics}"
    );
    let mut b = Client::open(server.port).await;
    let second_token = token(&second_room, &second_user, "write");
    b.join(&second_room, &second_token).await;
    let reason = text_payload(&b.until(2).await.expect("refused"));
    assert_eq!(reason, "permission-denied");
    // Counted as a disk refusal, never as an authentication failure.
    let metrics = metrics_text(server.port).await;
    assert!(
        metrics.contains("capy_collaboration_source_disk_refusals_total 1\n")
            && metrics.contains("capy_collaboration_authentication_failures_total 0\n"),
        "{metrics}"
    );
    // The first room unloads; its files are idle and go for the second.
    drop(a);
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    loop {
        tokio::time::sleep(Duration::from_millis(200)).await;
        b.inbox.clear();
        b.join(&second_room, &second_token).await;
        let answered = b
            .settle(|c| c.inbox.iter().any(|m| m.kind == 1 || m.kind == 2))
            .await;
        assert!(answered, "no answer to the join");
        if b.inbox.iter().any(|m| m.kind == 1) {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "the second room never loaded"
        );
    }
    let sv = b.doc.transact().state_vector().encode_v1();
    b.send(5, &sync(0, &sv)).await;
    assert!(b.settle(|c| source_text(c) == second_text).await);
}

/// Security regression (rust-core REVIEW1 N3): a writer that answered a
/// publication handoff ready is read-only until the handoff ends, and a
/// token refresh meanwhile does not give it write access back.
#[tokio::test]
async fn a_token_refresh_inside_a_handoff_keeps_the_writer_read_only() {
    let Some(env) = env() else { return };
    let gateway = gateway(&env).await;
    let server = start_with(&env, Some(&gateway.url)).await;
    let (user, file) = text_file(&env, &gateway, "hello").await;
    let room = format!("source:{file}:epoch:1");
    let mut a = Client::open(server.port).await;
    assert_eq!(a.joined(&room, &token(&room, &user, "write")).await, 1);
    assert!(a.settle(|c| source_text(c) == "hello").await);
    // A publication asks the room's writers to get ready.
    let redis = redis::Client::open(env.redis.as_str()).expect("redis");
    let mut connection = redis
        .get_multiplexed_async_connection()
        .await
        .expect("redis connection");
    let prepare = serde_json::json!({
        "type": "prepare", "id": "it-handoff", "room": room, "fileId": file,
        "epoch": 1, "checkpoint": 0, "writersOnly": true,
    });
    let _: i64 = redis::cmd("PUBLISH")
        .arg(sources::handoff::SOURCE_HANDOFF_CHANNEL)
        .arg(prepare.to_string())
        .query_async(&mut connection)
        .await
        .expect("publish");
    loop {
        let payload = a.until(9).await.expect("the handoff's prepare");
        if text_payload(&payload).contains("source-handoff-prepare") {
            break;
        }
    }
    let ready = serde_json::json!({
        "type": "source-handoff-ready", "id": "it-handoff", "epoch": 1, "checkpoint": 0, "clean": true,
    });
    let mut stateless = Vec::new();
    varbytes(&mut stateless, ready.to_string().as_bytes());
    a.send(9, &stateless).await;
    // A fresh write token arrives while the handoff waits.
    let mut refresh = Vec::new();
    varbytes(&mut refresh, token(&room, &user, "write").as_bytes());
    a.send(11, &refresh).await;
    let before = a.doc.transact().state_vector();
    {
        let text = a.doc.get_or_insert_text("source");
        let mut txn = a.doc.transact_mut();
        text.insert(&mut txn, 0, "late ");
    }
    let update = a.doc.transact().encode_state_as_update_v1(&before);
    a.send(5, &sync(2, &update)).await;
    let closed = a.until(4).await.expect("the write closes the channel");
    assert!(
        String::from_utf8_lossy(&closed).contains("read-only"),
        "{}",
        String::from_utf8_lossy(&closed)
    );
}

fn source_text(client: &Client) -> String {
    let root = client.doc.get_or_insert_text("source");
    let txn = client.doc.transact();
    root.get_string(&txn)
}

/// One message off the socket: (channel, kind, payload).
async fn next_message(
    ws: &mut WebSocketStream<MaybeTlsStream<TcpStream>>,
    pending: &mut std::collections::VecDeque<(u64, u8, Vec<u8>)>,
) -> Option<(u64, u8, Vec<u8>)> {
    loop {
        if let Some(message) = pending.pop_front() {
            return Some(message);
        }
        let Ws::Binary(bytes) = ws.next().await?.ok()? else {
            continue;
        };
        let mut at = 0;
        while at < bytes.len() {
            let channel = read_var(&bytes, &mut at);
            let kind = bytes[at];
            at += 1;
            let len = read_var(&bytes, &mut at) as usize;
            pending.push_back((channel, kind, bytes[at..at + len].to_vec()));
            at += len;
        }
    }
}

#[tokio::test]
async fn a_socket_keeps_serving_its_rooms_while_another_room_loads() {
    let Some(env) = env() else { return };
    let gateway = gateway(&env).await;
    let server = start_with(&env, Some(&gateway.url)).await;
    let (user, material) = note(&env, "shared").await;
    let (owner, file) = text_file(&env, &gateway, "slow").await;
    let note_room = format!("material:{material}:schema:1");
    let source_room = format!("source:{file}:epoch:1");

    // One socket joins the note on channel 1.
    let mut request = format!("ws://127.0.0.1:{}/", server.port)
        .into_client_request()
        .expect("request");
    request
        .headers_mut()
        .insert("origin", ORIGIN.parse().expect("origin"));
    let (mut ws, _) = tokio_tungstenite::connect_async(request)
        .await
        .expect("connect");
    let mut pending = std::collections::VecDeque::new();
    let join = |channel: u64, room: &str, token: &str| {
        frame(
            channel,
            0,
            &join_payload(room, token, Some(client_protocol())),
        )
    };
    // The note channel's session id, which its cursor goes under.
    let note_token = token(&note_room, &user, "write");
    let session = token_client_id(&note_token).expect("client id");
    ws.send(Ws::Binary(
        frame(
            1,
            0,
            &join_payload_as(&note_room, &note_token, Some(client_protocol()), session),
        )
        .into(),
    ))
    .await
    .expect("join");
    loop {
        let (channel, kind, _) = next_message(&mut ws, &mut pending).await.expect("joined");
        if (channel, kind) == (1, 1) {
            break;
        }
    }
    // A co-editor in the note.
    let mut b = Client::open(server.port).await;
    b.joined(&note_room, &token(&note_room, &user, "write"))
        .await;
    assert!(b.settle(|c| c.block_text() == "shared").await);
    // The same socket joins a source room whose load takes 3 s and, once
    // that load is under way, sends its cursor to the note.
    gateway
        .delay
        .store(3000, std::sync::atomic::Ordering::Relaxed);
    let downloads = || gateway.downloads.load(std::sync::atomic::Ordering::Relaxed);
    let before = downloads();
    ws.send(Ws::Binary(
        join(2, &source_room, &token(&source_room, &owner, "write")).into(),
    ))
    .await
    .expect("join");
    for _ in 0..500 {
        if downloads() > before {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert!(downloads() > before, "the slow load started");
    let mut cursor = Vec::new();
    var(&mut cursor, 1);
    var(&mut cursor, session);
    var(&mut cursor, 1);
    varbytes(&mut cursor, br#"{"s":"AA=="}"#);
    ws.send(Ws::Binary(frame(1, 7, &cursor).into()))
        .await
        .expect("awareness");
    // The co-editor sees the cursor while the slow room is still loading:
    // the socket read it without waiting on the load (REVIEW1 S4), so the
    // slow room's JOINED has not been sent yet.
    assert!(b.until(7).await.is_some(), "the cursor arrives");
    while let Ok(Some((channel, kind, _))) = tokio::time::timeout(
        Duration::from_millis(500),
        next_message(&mut ws, &mut pending),
    )
    .await
    {
        assert!(
            (channel, kind) != (2, 1),
            "the slow room joined before the socket read the cursor"
        );
    }
}

#[tokio::test]
async fn oversized_frames_before_a_join_are_refused() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    // Before any room joined, a socket sends only JOINs: a 20 KiB frame closes it.
    let mut idle = Client::open(server.port).await;
    idle.send(8, &vec![0; 20 * 1024]).await;
    let closed = tokio::time::timeout(Duration::from_secs(5), idle.ws.next())
        .await
        .expect("the server answers");
    assert!(
        matches!(closed, None | Some(Ok(Ws::Close(_))) | Some(Err(_))),
        "{closed:?}"
    );
}

#[tokio::test]
async fn a_note_edited_without_a_pause_still_projects_on_the_cadence() {
    let Some(env) = env() else { return };
    if env.api.is_none() {
        return;
    }
    // The idle projection never fires here (60 s); the cadence is 2 s.
    let server = start_configured(
        &env,
        env.api.as_deref(),
        &[("COLLABORATION_PROJECTION_CADENCE_MS", "2000")],
    )
    .await;
    let (user, material) = note(&env, "start").await;
    let room = format!("material:{material}:schema:1");
    let mut a = Client::open(server.port).await;
    a.joined(&room, &token(&room, &user, "write")).await;
    assert!(a.settle(|c| c.block_text() == "start").await);
    let client = db(&env).await;
    let projected = || async {
        let content: serde_json::Value = client
            .query_one("SELECT content FROM materials WHERE id=$1", &[&material])
            .await
            .expect("content")
            .get(0);
        content.to_string()
    };
    // Typing every 300 ms for up to 8 s, never pausing.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(8);
    let mut typed = 0;
    loop {
        a.type_text(&format!(" k{typed}")).await;
        typed += 1;
        tokio::time::sleep(Duration::from_millis(300)).await;
        if projected().await.contains(" k0") {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "no projection while edits continued: {}",
            projected().await
        );
    }
}

/// The editor's footer re-reads the note when the projection after a save
/// that changed its embeds lands, so a save's receipt must reach it before
/// the projection that covers it (as Node sent them).
#[tokio::test]
async fn a_save_receipt_reaches_the_editor_before_its_projection() {
    let Some(env) = env() else { return };
    if env.api.is_none() {
        return;
    }
    let server = start_configured(
        &env,
        env.api.as_deref(),
        &[("COLLABORATION_PROJECTION_IDLE_MS", "300")],
    )
    .await;
    let (user, material) = note(&env, "start").await;
    let room = format!("material:{material}:schema:1");
    let mut a = Client::open(server.port).await;
    a.joined(&room, &token(&room, &user, "write")).await;
    assert!(a.settle(|c| c.block_text() == "start").await);
    a.type_text(" saved").await;
    let request = serde_json::json!({ "id": "r1", "type": "checkpoint-request" }).to_string();
    let mut payload = Vec::new();
    varbytes(&mut payload, request.as_bytes());
    a.send(9, &payload).await;
    let (projection, before) = a.stateless("projection-updated").await;
    let receipt = before
        .iter()
        .find(|message| {
            message["type"] == "checkpoint-persisted"
                && message["checkpointIds"]
                    .as_array()
                    .is_some_and(|ids| ids.iter().any(|id| id == "r1"))
        })
        .unwrap_or_else(|| panic!("no receipt before {projection}: {before:?}"));
    let (saved, projected) = (
        receipt["yjsVersion"].as_i64(),
        projection["yjsVersion"].as_i64(),
    );
    assert!(
        saved
            .zip(projected)
            .is_some_and(|(saved, projected)| saved <= projected),
        "{receipt} {projection}"
    );
}

/// Q778 A (Epo 2026-11-18, after Sentry CAPY-BACKEND-1Y): a note edited and
/// moved to Trash before its room projected keeps a lagging projection. The
/// gateway refuses the room's own projections (on demand, at unload), which is
/// no failure: an info line, no projection error, no report, no unload
/// warning; the on-demand projection answers the explicit in-Trash refusal
/// (Q784 A). The 5 s catch-up leaves the note while it is in Trash and
/// projects it once restored. Fails if a refusal for a note in Trash is
/// recorded or reported, or if the catch-up tries the trashed note (a third
/// refusal).
#[tokio::test]
async fn the_projection_catch_up_leaves_a_note_in_trash_until_it_is_restored() {
    let Some(env) = env() else { return };
    if env.api.is_none() {
        return;
    }
    let (server, logs) = start_logged(&env).await;
    let (_, room, mut writer) = writer(&env, server.port, "base").await;
    let material = material_of(&room).to_owned();
    writer.type_text(" lagging").await;
    let stored = writer.stored_past(1).await;
    trash_keeping_rooms(&env, &material).await;
    let client = db(&env).await;
    let refused = ["projection refused", "in Trash", material.as_str()];
    let (status, body) = internal(
        server.port,
        &format!("/internal/materials/{material}/project"),
        &serde_json::json!({}),
    )
    .await;
    // The explicit in-Trash refusal (Q784 A).
    assert_eq!(status, 503, "{body}");
    assert_eq!(body["code"], "unavailable_target", "{body}");
    assert_eq!(body["message"], "the material is in Trash");
    assert!(
        logs.has(&refused).await,
        "the room's projection was refused"
    );
    drop(writer);
    wait_unloaded(server.port).await;
    for _ in 0..100 {
        if logs.count(&refused) == 2 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert_eq!(logs.count(&refused), 2, "the unload projection was refused");
    // Idle since before any other lagging row: the catch-up would take it
    // first at its next tick.
    client
        .execute(
            "UPDATE material_yjs_documents SET updated_at='2000-01-01' WHERE material_id=$1",
            &[&material],
        )
        .await
        .expect("idle");
    tokio::time::sleep(Duration::from_secs(7)).await;
    assert_eq!(
        logs.count(&refused),
        2,
        "the catch-up left the note in Trash"
    );
    let row = client
        .query_one(
            "SELECT projected_version, projection_error FROM material_yjs_documents WHERE material_id=$1",
            &[&material],
        )
        .await
        .expect("row");
    assert!(row.get::<_, i64>(0) < stored, "still lagging");
    assert_eq!(row.get::<_, Option<String>>(1), None, "no projection error");
    assert_eq!(logs.count(&["captured error", &material]), 0, "no report");
    assert_eq!(logs.count(&["unload projection failed", &material]), 0);
    client
        .execute(
            "UPDATE materials SET trashed_at=NULL, trash_episode_id=NULL, purge_after=NULL WHERE id=$1",
            &[&material],
        )
        .await
        .expect("restored");
    let projected = || async {
        client
            .query_one(
                "SELECT d.projected_version, m.content::text FROM material_yjs_documents d
                 JOIN materials m ON m.id=d.material_id WHERE d.material_id=$1",
                &[&material],
            )
            .await
            .expect("row")
    };
    for _ in 0..150 {
        if projected().await.get::<_, i64>(0) == stored {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    let row = projected().await;
    assert_eq!(row.get::<_, i64>(0), stored, "projected once restored");
    assert!(row.get::<_, String>(1).contains("base lagging"));
}

/// Q778 A: only a refusal for a material in Trash is quiet. A projection the
/// gateway refuses with 404 for a note not in Trash (the stand-in gateway has
/// no projection route) stays a failure: the on-demand projection answers 503
/// without the in-Trash refusal, the row records the error and it is
/// reported. Fails if any 404 is taken for the in-Trash refusal.
#[tokio::test]
async fn a_projection_404_for_a_note_not_in_trash_is_recorded_and_reported() {
    let Some(env) = env() else { return };
    let gateway = gateway(&env).await;
    let (server, logs) = start_logged_at(&env, Some(&gateway.url), &[]).await;
    let (_, room, mut writer) = writer(&env, server.port, "base").await;
    let material = material_of(&room).to_owned();
    writer.type_text(" lagging").await;
    writer.stored_past(1).await;
    let (status, body) = internal(
        server.port,
        &format!("/internal/materials/{material}/project"),
        &serde_json::json!({}),
    )
    .await;
    assert_eq!(status, 503, "{body}");
    assert_eq!(body.get("code"), None, "{body}");
    assert!(
        body["message"]
            .as_str()
            .is_some_and(|message| message.contains("(404)")),
        "{body}"
    );
    let error: Option<String> = db(&env)
        .await
        .query_one(
            "SELECT projection_error FROM material_yjs_documents WHERE material_id=$1",
            &[&material],
        )
        .await
        .expect("row")
        .get(0);
    assert!(
        error.is_some_and(|error| error.contains("(404)")),
        "the 404 is recorded"
    );
    assert!(
        logs.has(&["captured error", &material]).await,
        "the 404 is reported"
    );
    assert_eq!(logs.count(&["projection refused", &material]), 0);
}

/// Moves a material to Trash in a transaction that also takes back the
/// discard the trash queues, so a room loaded here stays to project, as when
/// a projection races the move.
async fn trash_keeping_rooms(env: &Env, material: &str) {
    let mut client = db(env).await;
    let tx = client.transaction().await.expect("transaction");
    tx.execute(
        "UPDATE materials SET trashed_at=now(), trash_episode_id='ep_'||id,
         purge_after=now() + interval '30 days' WHERE id=$1",
        &[&material],
    )
    .await
    .expect("trashed");
    tx.execute(
        "DELETE FROM collaboration_eviction_outbox WHERE payload->>'materialId'=$1",
        &[&material],
    )
    .await
    .expect("outbox");
    tx.commit().await.expect("commit");
}

/// Waits up to 3 s for a material's stored version to pass `before`, its
/// Yjs row perhaps not there yet (a server edit bootstraps it).
async fn committed_past(env: &Env, material: &str, before: i64) -> i64 {
    let client = db(env).await;
    for _ in 0..30 {
        let version = client
            .query_opt(
                "SELECT stored_version FROM material_yjs_documents WHERE material_id=$1",
                &[&material],
            )
            .await
            .expect("document")
            .map(|row| row.get::<_, i64>(0));
        if let Some(version) = version.filter(|version| *version > before) {
            return version;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    panic!("nothing stored past {before}");
}

/// Q778 A: a server edit's own projection refused because its note went to
/// Trash after the rows committed (in the 3 s `SERVICE_LATER` gap) is no
/// failure either: the agent edit answers its receipt with no warning, and
/// the replace-block command answers the explicit in-Trash refusal (503
/// `unavailable_target`, Q784 A) and reports nothing. Fails if the agent
/// edit logs its warning or the command reports the refusal or answers
/// another refusal.
#[tokio::test]
async fn a_server_edits_projection_refused_in_trash_is_not_reported() {
    let Some(env) = env() else { return };
    if env.api.is_none() {
        return;
    }
    let (server, logs) = start_logged(&env).await;
    let (owner, material) = note_with_second(&env, SERVICE_LATER).await;
    let room = format!("material:{material}:schema:1");
    let edit = note_edit(
        &owner,
        &material,
        &format!("op_{material}"),
        serde_json::json!([{ "type": "replace_text", "blockId": "b1", "expectedText": "base", "text": "BASE" }]),
    );
    let port = server.port;
    let edited =
        tokio::spawn(async move { internal(port, "/internal/documents/edit", &edit).await });
    let stored = committed_past(&env, &material, 1).await;
    trash_keeping_rooms(&env, &material).await;
    let (status, receipt) = edited.await.expect("edit");
    assert_eq!(status, 200, "{receipt}");
    let client = db(&env).await;
    client
        .execute(
            "UPDATE materials SET trashed_at=NULL, trash_episode_id=NULL, purge_after=NULL WHERE id=$1",
            &[&material],
        )
        .await
        .expect("restored");
    let replaced = replace_second(server.port, &owner, &material, &room);
    committed_past(&env, &material, stored).await;
    trash_keeping_rooms(&env, &material).await;
    let (status, answer) = replaced.await.expect("command");
    assert_eq!(status, 503, "{answer}");
    assert_eq!(answer["code"], "unavailable_target", "{answer}");
    assert_eq!(answer["message"], "the material is in Trash");
    let refused = ["projection refused", "in Trash", material.as_str()];
    for _ in 0..100 {
        if logs.count(&refused) == 2 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert_eq!(logs.count(&refused), 2, "both projections were refused");
    assert_eq!(
        logs.count(&["service edit projection failed", &material]),
        0
    );
    assert_eq!(logs.count(&["captured error", "in Trash"]), 0, "no report");
    let error: Option<String> = client
        .query_one(
            "SELECT projection_error FROM material_yjs_documents WHERE material_id=$1",
            &[&material],
        )
        .await
        .expect("row")
        .get(0);
    assert_eq!(error, None);
}

/// Security regressions: a token opens only the room it names; the server
/// asks for a fresh one before it expires and closes the channel at expiry
/// unless a valid one for the same room came back; the upgrade refuses an
/// origin outside the allowed list.
#[tokio::test]
async fn a_token_holds_only_its_room_until_it_expires_and_origins_are_checked() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, material) = note(&env, "mine").await;
    let (_, other) = note(&env, "theirs").await;
    let room = format!("material:{material}:schema:1");
    let other_room = format!("material:{other}:schema:1");
    let refresh = |token: &str| {
        let mut payload = Vec::new();
        varbytes(&mut payload, token.as_bytes());
        payload
    };
    // The user may edit this room, but the token names another one.
    let mut client = Client::open(server.port).await;
    client
        .join(&room, &token(&other_room, &user, "write"))
        .await;
    let reason = text_payload(&client.until(2).await.expect("refused"));
    assert_eq!(reason, "permission-denied");
    // Two seconds from expiry the server asks for a fresh token at once; a
    // refresh naming another room does not extend the channel.
    let mut client = Client::open(server.port).await;
    client
        .joined(&room, &token_for(&room, &user, "write", 2))
        .await;
    client.until(10).await.expect("a token request");
    client
        .send(11, &refresh(&token(&other_room, &user, "write")))
        .await;
    let closed = client.until(4).await.expect("closed at expiry");
    assert!(
        String::from_utf8_lossy(&closed).contains("token expired"),
        "{}",
        String::from_utf8_lossy(&closed)
    );
    // A fresh token for the room keeps the channel open past the expiry.
    let mut client = Client::open(server.port).await;
    client
        .joined(&room, &token_for(&room, &user, "write", 2))
        .await;
    client.until(10).await.expect("a token request");
    client
        .send(11, &refresh(&token(&room, &user, "write")))
        .await;
    assert!(
        client.until(4).await.is_none(),
        "closed after a valid refresh"
    );
    // An origin outside COLLABORATION_ALLOWED_ORIGINS gets no socket.
    let mut request = format!("ws://127.0.0.1:{}/", server.port)
        .into_client_request()
        .expect("request");
    request.headers_mut().insert(
        "origin",
        "https://elsewhere.example".parse().expect("origin"),
    );
    let refused = tokio_tungstenite::connect_async(request).await;
    assert!(
        matches!(&refused, Err(tokio_tungstenite::tungstenite::Error::Http(response)) if response.status() == 403),
        "{refused:?}"
    );
}

/// Security regression: every internal route answers 401 without the
/// service secret or with a wrong one, before reading its body.
#[tokio::test]
async fn internal_routes_refuse_a_missing_or_wrong_service_secret() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let routes = [
        "/internal/materials/m/project",
        "/internal/source-changes/resolve",
        "/internal/source-refresh/publish",
        "/internal/documents/inspect",
        "/internal/documents/edit",
        "/internal/documents/undo",
        "/internal/documents/create",
        "/internal/commands",
        "/internal/markdown/convert",
    ];
    let client = reqwest::Client::new();
    for route in routes {
        for secret in [
            None,
            Some("not-the-secret"),
            Some(&SECRET[..SECRET.len() - 1]),
        ] {
            let mut request = client
                .post(format!("http://127.0.0.1:{}{route}", server.port))
                .json(&serde_json::json!({}));
            if let Some(secret) = secret {
                request = request.header("x-collaboration-secret", secret);
            }
            let status = request.send().await.expect("internal request").status();
            assert_eq!(status.as_u16(), 401, "{route} with {secret:?}");
        }
    }
}

/// Security regression: the public host serves its counters only with the
/// service secret; the liveness probe answers without saying anything about
/// the server.
#[tokio::test]
async fn metrics_need_the_service_secret_and_livez_says_nothing() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let client = reqwest::Client::new();
    let url = |path: &str| format!("http://127.0.0.1:{}{path}", server.port);
    for secret in [None, Some("not-the-secret")] {
        let mut request = client.get(url("/metrics"));
        if let Some(secret) = secret {
            request = request.header("x-collaboration-secret", secret);
        }
        let status = request.send().await.expect("metrics request").status();
        assert_eq!(status.as_u16(), 401, "metrics with {secret:?}");
    }
    let metrics = client
        .get(url("/metrics"))
        .header("x-collaboration-secret", SECRET)
        .send()
        .await
        .expect("metrics request");
    assert_eq!(metrics.status().as_u16(), 200);
    assert!(
        metrics
            .text()
            .await
            .unwrap()
            .contains("capy_collaboration_connections")
    );
    let live = client
        .get(url("/livez"))
        .send()
        .await
        .expect("livez request");
    assert_eq!(live.status().as_u16(), 200);
    assert!(live.headers().get("x-capy-release").is_none());
    assert_eq!(live.text().await.unwrap(), "ok");
}

/// Security regression (REVIEW5 N1: an access check that panicked failed
/// every join and store of the owner's notes). An owner over the Free limit
/// that never had Pro is full, not frozen (Go gives it no quota state): a
/// viewer joins read-only. The frozen check was
/// NULL for it and the access check panicked, so the join (and every store
/// of its notes) failed.
#[tokio::test]
async fn a_never_pro_owner_over_the_free_limit_is_full_not_frozen() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, material) = note(&env, "over").await;
    let client = db(&env).await;
    client
        .execute("SELECT ensure_user_storage_row($1)", &[&user])
        .await
        .expect("storage row");
    client
        .execute(
            "UPDATE user_storage SET used_bytes=1000000000000 WHERE user_id=$1",
            &[&user],
        )
        .await
        .expect("fill");
    let room = format!("material:{material}:schema:1");
    let mut viewer = Client::open(server.port).await;
    assert_eq!(viewer.joined(&room, &token(&room, &user, "read")).await, 0);
    assert!(viewer.settle(|c| c.block_text() == "over").await);
}

/// Security regression (rust-core REVIEW1 S2): a room whose task panics
/// outside its own steps (here its first load) leaves no dead handle in the
/// registry, so the join's retry loads the room afresh and joins.
#[tokio::test]
async fn a_room_whose_load_panics_loads_afresh_on_the_next_join() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, material) = note_named(&env, "panics once", "capy-it-panic-load").await;
    let room = format!("material:{material}:schema:1");
    let mut client = Client::open(server.port).await;
    assert_eq!(client.joined(&room, &token(&room, &user, "write")).await, 1);
    assert!(client.settle(|c| c.block_text() == "panics once").await);
}

// ------------------------------------------------------------ pasted children

/// The Go API's children route behind a gate: the pass's call waits until
/// the test opens it, then goes to the real API, so a test sees the pasted
/// blocks while they are pending.
#[derive(Clone)]
struct HeldChildren {
    api: String,
    open: std::sync::Arc<tokio::sync::Semaphore>,
}

async fn held_children(
    axum::extract::State(held): axum::extract::State<HeldChildren>,
    axum::extract::Path(id): axum::extract::Path<String>,
    headers: axum::http::HeaderMap,
    body: axum::body::Bytes,
) -> axum::response::Response {
    use axum::response::IntoResponse;
    let _open = held.open.acquire().await.expect("gate");
    let mut request = reqwest::Client::new()
        .post(format!(
            "{}/internal/collaboration/materials/{id}/children",
            held.api
        ))
        .header("content-type", "application/json")
        .body(body.to_vec());
    if let Some(secret) = headers.get("x-collaboration-secret") {
        request = request.header("x-collaboration-secret", secret.as_bytes());
    }
    let response = request.send().await.expect("api");
    let status = axum::http::StatusCode::from_u16(response.status().as_u16()).expect("status");
    (status, response.bytes().await.expect("answer")).into_response()
}

/// Listens; returns the gate's URL and the semaphore that opens it.
async fn hold_children(api: &str) -> (String, std::sync::Arc<tokio::sync::Semaphore>) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("listen");
    let url = format!("http://{}", listener.local_addr().expect("address"));
    let open = std::sync::Arc::new(tokio::sync::Semaphore::new(0));
    let app = axum::Router::new()
        .route(
            "/internal/collaboration/materials/{id}/children",
            axum::routing::post(held_children),
        )
        .with_state(HeldChildren {
            api: api.to_owned(),
            open: open.clone(),
        });
    tokio::spawn(async move { axum::serve(listener, app).await.expect("serve") });
    (url, open)
}

/// A user's charged bytes: the folded total and the deltas not folded yet.
async fn charged(client: &tokio_postgres::Client, user: &str) -> i64 {
    client
        .query_one(
            "SELECT (COALESCE((SELECT used_bytes FROM user_storage WHERE user_id=$1), 0)
                + COALESCE((SELECT sum(delta_bytes) FROM user_storage_deltas WHERE user_id=$1), 0))::bigint",
            &[&user],
        )
        .await
        .expect("charged")
        .get(0)
}

/// A ready image asset of `material`, 100 bytes, completed two minutes ago.
async fn image_asset(client: &tokio_postgres::Client, user: &str, id: &str, material: &str) {
    client
        .execute(
            "INSERT INTO editor_assets (id, material_id, user_id, created_by, name, purpose, object_path, content_type, size_bytes, status, completed_at)
             VALUES ($1, $2, $3, $3, 'fig.png', 'image', $4, 'image/png', 100, 'ready', now() - interval '2 minutes')",
            &[&id, &material, &user, &format!("it/{id}.png")],
        )
        .await
        .expect("asset");
}

async fn asset_trashed(client: &tokio_postgres::Client, id: &str) -> bool {
    client
        .query_one(
            "SELECT trashed_at IS NOT NULL FROM editor_assets WHERE id=$1",
            &[&id],
        )
        .await
        .expect("asset")
        .get(0)
}

fn film_block(id: &str, file: &str) -> serde_json::Value {
    serde_json::json!({ "type": "film", "id": id, "fileId": file, "children": [{ "text": "" }] })
}

fn image_block(id: &str, asset: &str) -> serde_json::Value {
    serde_json::json!({ "type": "img", "id": id, "assetId": asset, "children": [{ "text": "" }] })
}

/// An agent edit may remove a block holding media (Epo 2026-10-21): the
/// image leaves the open note, the room's projection (asked for here; it
/// runs once the note idles) trashes its asset like a person's deletion
/// does (`pruneMaterialAssetsTx`, the asset completed over a minute ago),
/// and the edit's Undo, admitted by the room (Q402), brings the block back
/// with its asset out of the trash through its children pass: the editor
/// hears `children-ready` naming the asset (PENDING 2026-10-23). Fails if
/// the media refusal comes back or the Undo leaves the asset trashed.
#[tokio::test]
async fn an_image_the_agent_removes_is_trashed_and_its_undo_restores_it() {
    let Some(env) = env() else { return };
    if env.api.is_none() {
        return;
    }
    let server = start(&env).await;
    let (user, material) = note(&env, "intro").await;
    let client = db(&env).await;
    let asset = format!("asset_it_removed_{}", uuid_like());
    image_asset(&client, &user, &asset, &material).await;
    client
        .execute(
            "UPDATE materials SET content=$2 WHERE id=$1",
            &[
                &material,
                &serde_json::json!({ "schemaVersion": 1, "value": [
                    { "type": "p", "id": "b1", "children": [{ "text": "intro" }] },
                    image_block("img1", &asset),
                ] }),
            ],
        )
        .await
        .expect("content");
    let room = format!("material:{material}:schema:1");
    let mut person = Client::open(server.port).await;
    person.joined(&room, &token(&room, &user, "write")).await;
    assert!(person.settle(|c| c.block("img1").is_some()).await);
    assert!(!asset_trashed(&client, &asset).await);

    let operation = format!("e_{material}");
    let (status, receipt) = internal(
        server.port,
        "/internal/documents/edit",
        &serde_json::json!({
            "actorUserId": user,
            "commands": [{ "type": "remove_block", "blockId": "img1", "expectedText": "" }],
            "operation": { "id": operation, "requestHash": operation },
            "room": room,
            "target": { "id": material, "kind": "material" },
        }),
    )
    .await;
    assert_eq!(status, 200, "{receipt}");
    assert_eq!(
        receipt["effect"]["undo"]["status"], "available",
        "{receipt}"
    );
    assert!(person.settle(|c| c.block("img1").is_none()).await);
    let (status, body) = internal(
        server.port,
        &format!("/internal/materials/{material}/project"),
        &serde_json::json!({}),
    )
    .await;
    assert_eq!(status, 200, "{body}");
    let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
    while !asset_trashed(&client, &asset).await {
        assert!(tokio::time::Instant::now() < deadline, "the asset stayed");
        tokio::time::sleep(Duration::from_millis(200)).await;
    }

    let (status, answer) = internal(
        server.port,
        "/internal/documents/undo",
        &undo_step(&user, &format!("u_{material}"), &material, &receipt),
    )
    .await;
    assert_eq!(status, 200, "{answer}");
    assert!(
        person
            .settle(|c| c
                .block("img1")
                .is_some_and(|block| block["assetId"] == asset.as_str()))
            .await,
        "{:?}",
        person.block("img1")
    );
    let (ready, _) = person.stateless("children-ready").await;
    assert_eq!(ready["assetIds"], serde_json::json!([asset]), "{ready}");
    let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
    while asset_trashed(&client, &asset).await {
        assert!(
            tokio::time::Instant::now() < deadline,
            "the asset stayed trashed"
        );
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
}

/// Pasted children (Node `children.ts`, `server.ts` childrenPass): a block
/// pasted from another note names that note's image or flashcard set, and
/// both peers hold it so while the children pass asks the API; then the pass
/// repoints it to the note's own copy for both (a new asset row on the same
/// object and a new set under the note, charged to the note's payer). The
/// note's own trashed image (a cut whose save trashed it, then the paste or
/// an undo) keeps its id, comes out of the trash, and every editor hears
/// `children-ready` naming it. A pasted film the writer manages stays linked
/// (Epo 2026-12-24); one they only watch becomes a file of the note's place,
/// which every editor hears of (`filesAdded`), and one
/// that is gone is dropped, which only the writer hears (`children-left-out`).
/// Over the payer's quota the copy is refused: the block goes for both peers
/// and only the writer hears `children-refused`.
#[tokio::test]
async fn pasted_children_become_the_notes_own_for_both_peers() {
    let Some(env) = env() else { return };
    let Some(api) = env.api.clone() else { return };
    let (gate, open) = hold_children(&api).await;
    let server = start_with(&env, Some(&gate)).await;
    let (user, target) = note(&env, "target").await;
    let client = db(&env).await;
    let suffix = uuid_like();
    let source = format!("m_it_src_{suffix}");
    let content = serde_json::json!({
        "schemaVersion": 1,
        "value": [{ "type": "p", "id": "s1", "children": [{ "text": "source" }] }],
    });
    client
        .execute(
            "INSERT INTO materials (id, created_by, kind, title, content) VALUES ($1, $2, 'note', 'Source', $3)",
            &[&source, &user, &content],
        )
        .await
        .expect("source note");
    let set = format!("m_it_set_{suffix}");
    let cards = serde_json::json!({
        "schemaVersion": 1,
        "value": [{ "type": "flashcards", "id": "f1", "children": [{
            "type": "flashcard", "id": "c1", "children": [
                { "type": "flashcard_front", "children": [{ "text": "Front" }] },
                { "type": "flashcard_back", "children": [{ "text": "Back" }] },
            ],
        }] }],
    });
    client
        .execute(
            "INSERT INTO materials (id, created_by, kind, title, content, parent_material_id) VALUES ($1, $2, 'flashcards', 'Set', $3, $4)",
            &[&set, &user, &cards, &source],
        )
        .await
        .expect("source set");
    let foreign = format!("asset_it_foreign_{suffix}");
    let own = format!("asset_it_own_{suffix}");
    let over = format!("asset_it_over_{suffix}");
    image_asset(&client, &user, &foreign, &source).await;
    image_asset(&client, &user, &over, &source).await;
    image_asset(&client, &user, &own, &target).await;
    client
        .execute(
            "UPDATE editor_assets SET trashed_at=now() WHERE id=$1",
            &[&own],
        )
        .await
        .expect("trash own");
    let teacher = crate::user(&env).await;
    let workspace = format!("ws_it_{suffix}");
    client
        .execute(
            "INSERT INTO workspaces (id,user_id,name,privacy) VALUES ($1,$2,'IT','private')",
            &[&workspace, &teacher],
        )
        .await
        .expect("workspace");
    client
        .execute(
            "INSERT INTO workspace_members (workspace_id,user_id,role) VALUES ($1,$2,'viewer')",
            &[&workspace, &user],
        )
        .await
        .expect("membership");
    let film = format!("f_it_film_{suffix}");
    let managed = format!("f_it_managed_{suffix}");
    let gone = format!("f_it_gone_{suffix}");
    for (id, uploader) in [(&film, &teacher), (&managed, &user)] {
        client
            .execute(
                "INSERT INTO files (id,workspace_id,user_id,name,kind,size_bytes,status,blob_path) VALUES ($1,$2,$3,'wave.cmv','film',100,'ready','films/'||$1)",
                &[id, &workspace, uploader],
            )
            .await
            .expect("film");
    }
    let charged_before = charged(&client, &user).await;

    let room = format!("material:{target}:schema:1");
    let mut a = Client::open(server.port).await;
    let mut b = Client::open(server.port).await;
    a.joined(&room, &token(&room, &user, "write")).await;
    b.joined(&room, &token(&room, &user, "write")).await;
    assert!(a.settle(|c| c.block_text() == "target").await);
    assert!(b.settle(|c| c.block_text() == "target").await);
    a.insert_blocks(
        1,
        &[
            image_block("img-pasted", &foreign),
            serde_json::json!({
                "type": "material_ref", "id": "set-pasted", "materialId": set,
                "refKind": "flashcards", "children": [{ "text": "" }],
            }),
            film_block("film-pasted", &film),
            film_block("film-managed", &managed),
            film_block("film-gone", &gone),
            image_block("img-own", &own),
        ],
    )
    .await;

    // Pending: the other peer holds the blocks as pasted, naming the source.
    assert!(b.settle(|c| c.block("img-own").is_some()).await);
    assert_eq!(b.block("img-pasted").unwrap()["assetId"], foreign.as_str());
    assert_eq!(b.block("set-pasted").unwrap()["materialId"], set.as_str());

    open.add_permits(1);
    let moved = |c: &Client| {
        c.block("img-pasted")
            .is_some_and(|block| block["assetId"] != foreign.as_str())
            && c.block("set-pasted")
                .is_some_and(|block| block["materialId"] != set.as_str())
            && c.block("film-pasted")
                .is_some_and(|block| block["fileId"] != film.as_str())
            && c.block("film-gone").is_none()
    };
    assert!(a.settle(moved).await, "{:?}", a.block("img-pasted"));
    assert!(b.settle(moved).await, "{:?}", b.block("img-pasted"));
    let copy = b.block("img-pasted").unwrap()["assetId"]
        .as_str()
        .unwrap()
        .to_owned();
    let set_copy = b.block("set-pasted").unwrap()["materialId"]
        .as_str()
        .unwrap()
        .to_owned();
    assert_eq!(a.block("img-pasted").unwrap()["assetId"], copy.as_str());
    assert_eq!(b.block("img-own").unwrap()["assetId"], own.as_str());
    for peer in [&a, &b] {
        assert_eq!(
            peer.block("film-managed").unwrap()["fileId"],
            managed.as_str()
        );
    }
    let film_copy = b.block("film-pasted").unwrap()["fileId"]
        .as_str()
        .unwrap()
        .to_owned();
    assert_eq!(
        a.block("film-pasted").unwrap()["fileId"],
        film_copy.as_str()
    );
    let (left, _) = a.stateless("children-left-out").await;
    assert_eq!(left["droppedAssets"].as_array().map(Vec::len), Some(1));
    assert_eq!(left["droppedAssets"][0]["assetId"], gone.as_str(), "{left}");
    for (writer, peer) in [(true, &mut a), (false, &mut b)] {
        let (ready, before) = peer.stateless("children-ready").await;
        assert_eq!(ready["assetIds"], serde_json::json!([own]), "{ready}");
        assert_eq!(ready["filesAdded"], true, "{ready}");
        assert!(writer || before.iter().all(|m| m["type"] != "children-left-out"));
    }

    // The copies: the note's own rows, the image on the source's object.
    let row = client
        .query_one(
            "SELECT material_id, object_path, status, user_id FROM editor_assets WHERE id=$1",
            &[&copy],
        )
        .await
        .expect("asset copy");
    assert_eq!(row.get::<_, String>(0), target);
    assert_eq!(row.get::<_, String>(1), format!("it/{foreign}.png"));
    assert_eq!(row.get::<_, String>(2), "ready");
    assert_eq!(row.get::<_, String>(3), user);
    let row = client
        .query_one(
            "SELECT parent_material_id, kind, size_bytes FROM materials WHERE id=$1",
            &[&set_copy],
        )
        .await
        .expect("set copy");
    assert_eq!(row.get::<_, String>(0), target);
    assert_eq!(row.get::<_, String>(1), "flashcards");
    let set_bytes: i64 = row.get(2);
    let row = client
        .query_one(
            "SELECT workspace_id IS NULL, user_id, blob_path FROM files WHERE id=$1",
            &[&film_copy],
        )
        .await
        .expect("film copy");
    assert!(row.get::<_, bool>(0), "the note is in no workspace");
    assert_eq!(row.get::<_, String>(1), user);
    assert_eq!(row.get::<_, String>(2), format!("films/{film}"));
    let restored: bool = client
        .query_one(
            "SELECT trashed_at IS NULL FROM editor_assets WHERE id=$1",
            &[&own],
        )
        .await
        .expect("own")
        .get(0);
    assert!(restored, "the note's own image left the trash");
    assert_eq!(
        charged(&client, &user).await - charged_before,
        200 + set_bytes
    );

    // 50 bytes short of the payer's quota (under it, so the owner still
    // writes): the copy is refused and the block goes for both peers.
    let limit: i64 = client
        .query_one(
            "SELECT storage_limit_bytes FROM plan_limits WHERE plan_tier='free'",
            &[],
        )
        .await
        .expect("limit")
        .get(0);
    let fill = limit - 50 - charged(&client, &user).await;
    client
        .execute(
            "UPDATE user_storage SET used_bytes=used_bytes + $2 WHERE user_id=$1",
            &[&user, &fill],
        )
        .await
        .expect("fill");
    let held = open.clone().acquire_owned().await.expect("gate");
    a.insert_blocks(1, &[image_block("img-over", &over)]).await;
    assert!(b.settle(|c| c.block("img-over").is_some()).await);
    drop(held);
    a.stateless("children-refused").await;
    assert!(a.settle(|c| c.block("img-over").is_none()).await);
    assert!(b.settle(|c| c.block("img-over").is_none()).await);
    let (_, before) = b.stateless("children-ready").await;
    assert!(
        before
            .iter()
            .all(|message| message["type"] != "children-refused"),
        "{before:?}"
    );
}

/// Pasted children are adopted as the writer (REVIEW5 N3): a second editor
/// of a workspace note who cannot read the source note pastes its image, and
/// the pass drops the block (the owner could read the source; passing the
/// owner instead of the writer would copy it).
#[tokio::test]
async fn a_pasted_image_the_writer_cannot_read_is_dropped() {
    let Some(env) = env() else { return };
    let Some(api) = env.api.clone() else { return };
    let server = start_with(&env, Some(&api)).await;
    let client = db(&env).await;
    let suffix = uuid_like();
    let (owner, writer) = (
        format!("u_it_owner_{suffix}"),
        format!("u_it_writer_{suffix}"),
    );
    for user in [&owner, &writer] {
        client
            .execute("INSERT INTO users (id, name) VALUES ($1, 'IT')", &[user])
            .await
            .expect("user");
    }
    let workspace = format!("ws_it_{suffix}");
    client
        .execute(
            "INSERT INTO workspaces (id,user_id,name,privacy) VALUES ($1,$2,'IT','private')",
            &[&workspace, &owner],
        )
        .await
        .expect("workspace");
    client
        .execute(
            "INSERT INTO workspace_members (workspace_id,user_id,role) VALUES ($1,$2,'editor')",
            &[&workspace, &writer],
        )
        .await
        .expect("member");
    let content = serde_json::json!({
        "schemaVersion": 1,
        "value": [{ "type": "p", "id": "b1", "children": [{ "text": "target" }] }],
    });
    let (target, source) = (format!("m_it_t_{suffix}"), format!("m_it_s_{suffix}"));
    client
        .execute(
            "INSERT INTO materials (id, created_by, workspace_id, workspace_name, kind, title, content) VALUES ($1, $2, $3, 'IT', 'note', 'Target', $4)",
            &[&target, &owner, &workspace, &content],
        )
        .await
        .expect("target");
    client
        .execute(
            "INSERT INTO materials (id, created_by, kind, title, content) VALUES ($1, $2, 'note', 'Source', $3)",
            &[&source, &owner, &content],
        )
        .await
        .expect("source");
    let foreign = format!("asset_it_private_{suffix}");
    image_asset(&client, &owner, &foreign, &source).await;

    let room = format!("material:{target}:schema:1");
    let mut peer = Client::open(server.port).await;
    assert_eq!(peer.joined(&room, &token(&room, &writer, "write")).await, 1);
    assert!(peer.settle(|c| c.block_text() == "target").await);
    peer.insert_blocks(1, &[image_block("img-private", &foreign)])
        .await;
    assert!(peer.block("img-private").is_some());
    assert!(
        peer.settle(|c| c.block("img-private").is_none()).await,
        "{:?}",
        peer.block("img-private")
    );
    let copies: i64 = client
        .query_one(
            "SELECT count(*) FROM editor_assets WHERE material_id=$1",
            &[&target],
        )
        .await
        .expect("copies")
        .get(0);
    assert_eq!(copies, 0);
}

/// An awareness update: one client's entry.
fn awareness_update(client: u64, clock: u64, state: &str) -> Vec<u8> {
    let mut out = Vec::new();
    var(&mut out, 1);
    var(&mut out, client);
    var(&mut out, clock);
    varbytes(&mut out, state.as_bytes());
    out
}

/// A note presence state near the room's 4 KiB cap, which it keeps: 100
/// upload ids of 32 characters and three block runs of 64-character ids
/// (3,927 bytes).
fn full_presence() -> String {
    let uploads: Vec<String> = (0..100).map(|n| format!("{n:032}")).collect();
    let id = "i".repeat(64);
    let state = serde_json::json!({ "b": vec![[&id, &id]; 3], "uploads": uploads }).to_string();
    assert_eq!(state.len(), 3927);
    state
}

// ------------------------------------------------------------- live items

/// A flashcard set owned by `owner` (live-items), embedded in `parent` when
/// given; its cards are (id, front, back).
async fn flashcard_set(
    env: &Env,
    owner: &str,
    parent: Option<&str>,
    cards: &[(&str, &str, &str)],
) -> String {
    let client = db(env).await;
    let material = format!("dk_it_{}", uuid_like());
    let children: Vec<serde_json::Value> = cards
        .iter()
        .map(|(id, front, back)| {
            items::flashcards::card_node(&items::flashcards::Card {
                id: (*id).into(),
                order: String::new(),
                front: (*front).into(),
                back: (*back).into(),
                front_visual: None,
                back_visual: None,
            })
        })
        .collect();
    let content = serde_json::json!({
        "schemaVersion": 1,
        "value": [{ "type": "flashcards", "id": "flashcards", "children": children }],
    });
    client
        .execute(
            "INSERT INTO materials (id, created_by, kind, title, content, parent_material_id)
             VALUES ($1, $2, 'flashcards', 'IT set', $3, $4)",
            &[&material, &owner, &content, &parent],
        )
        .await
        .expect("flashcard set");
    material
}

/// A fresh signed-in user with no role anywhere.
async fn user(env: &Env) -> String {
    let user = format!("u_it_{}", uuid_like());
    db(env)
        .await
        .execute("INSERT INTO users (id, name) VALUES ($1, 'IT')", &[&user])
        .await
        .expect("user");
    user
}

/// The entries of an awareness update, as (client, state).
fn awareness_entries(payload: &[u8]) -> Vec<(u64, String)> {
    let mut at = 0;
    let count = read_var(payload, &mut at);
    (0..count)
        .map(|_| {
            let client = read_var(payload, &mut at);
            let _clock = read_var(payload, &mut at);
            let len = read_var(payload, &mut at) as usize;
            let state = String::from_utf8(payload[at..at + len].to_vec()).expect("utf8");
            at += len;
            (client, state)
        })
        .collect()
}

/// Readers receive the contributor markers, so the markers name no user
/// (Epo 2026-10-12: a link-share stranger learned editors' internal ids).
/// Neither a viewer joined while a writer types nor one joined after sees the
/// user id, or its base64 (the markers' old key), in anything the room sent.
#[tokio::test]
async fn a_read_channel_receives_no_user_id() {
    use base64::Engine;
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, material) = note(&env, "hello").await;
    let room = format!("material:{material}:schema:1");
    let mut viewer = Client::open(server.port).await;
    viewer.joined(&room, &token(&room, &user, "read")).await;
    let mut writer = Client::open(server.port).await;
    writer.joined(&room, &token(&room, &user, "write")).await;
    assert!(viewer.settle(|c| c.block_text() == "hello").await);
    assert!(writer.settle(|c| c.block_text() == "hello").await);
    writer.type_text(" world").await;
    assert!(viewer.settle(|c| c.block_text() == "hello world").await);
    let mut late = Client::open(server.port).await;
    late.joined(&room, &token(&room, &user, "read")).await;
    assert!(late.settle(|c| c.block_text() == "hello world").await);
    let encoded = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(&user);
    for (name, client) in [("viewer", &viewer), ("late viewer", &late)] {
        for needle in [user.as_str(), encoded.as_str()] {
            assert!(
                !client
                    .received
                    .windows(needle.len())
                    .any(|window| window == needle.as_bytes()),
                "{name} received {needle}"
            );
        }
    }
}

/// Security regression (REVIEW5 E2, R1, R1b; Epo 2026-10-28): a read-only
/// channel cannot show blocks as uploading to editors: `uploads` is not a
/// field its presence may hold, so a state naming it is dropped whole, even
/// under an escaped key (`upl\u006fads`, which a peer's JSON.parse reads as
/// `uploads`) or holding an unpaired surrogate escape, which serde_json
/// refuses and JSON.parse takes (R1b); its caret alone goes through, and a
/// writer's list does. Fails if a read-only channel's uploads reach a peer.
#[tokio::test]
async fn a_read_only_channel_names_no_uploads_in_presence() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, material) = note(&env, "presence").await;
    let room = format!("material:{material}:schema:1");
    let mut writer = Client::open(server.port).await;
    let mut reader = Client::open(server.port).await;
    let mut observer = Client::open(server.port).await;
    writer.joined(&room, &token(&room, &user, "write")).await;
    reader.joined(&room, &token(&room, &user, "read")).await;
    observer.joined(&room, &token(&room, &user, "write")).await;
    let (reader_id, writer_id) = (reader.id(), writer.id());
    let uploading = r#"{"s":"AA==","uploads":["block-a"]}"#;
    writer
        .send(7, &awareness_update(writer_id, 1, uploading))
        .await;
    assert_eq!(observer.states_of(writer_id, |_| true).await, [uploading]);
    // Each one checked on its own (a flush sends a client's latest state).
    let dropped = [
        uploading,
        r#"{"s":"AA==","upl\u006fads":["block-b"]}"#,
        r#"{"s":"AA==","uploads":["\ud800"]}"#,
    ];
    for (clock, state) in (1..).zip(dropped) {
        reader
            .send(7, &awareness_update(reader_id, clock, state))
            .await;
        let held = reader.awareness_states(1).await;
        assert!(
            held.iter().all(|(client, _)| *client != reader_id),
            "{state}: {held:?}"
        );
    }
    let caret = r#"{"s":"AQ=="}"#;
    reader.send(7, &awareness_update(reader_id, 4, caret)).await;
    assert_eq!(observer.states_of(reader_id, |_| true).await, [caret]);
}

/// Security regression (Epo 2026-10-28, todo-presence.md): a note room keeps
/// and relays an awareness state only when every field is one a note lists,
/// within its bounds, and the state is at most 4 KiB: a peer hears a caret as
/// its sender wrote it (bytes unchanged), never a colour or any other
/// unlisted field (which every co-editor's browser would draw), a 65-character
/// caret, a pointer past 1000, 17 block runs or a 4,097-byte state, and the
/// sender's channel stays joined. Fails if the room keeps or relays a state
/// outside the list or past the cap, or closes the channel for one.
#[tokio::test]
async fn a_note_relays_only_presence_within_its_fields() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (owner, editor, room) = shared_note(&env, "presence").await;
    let mut sender = Client::open(server.port).await;
    sender.joined(&room, &token(&room, &owner, "write")).await;
    let mut peer = Client::open(server.port).await;
    peer.joined(&room, &token(&room, &editor, "write")).await;
    let id = sender.id();
    // A space a browser never writes: the relay keeps the sender's bytes.
    let caret = r#"{"s":"AQKS9tMIAQA=", "f":"AQKS9tMIBwA="}"#;
    sender.send(7, &awareness_update(id, 1, caret)).await;
    assert_eq!(peer.states_of(id, |_| true).await, [caret]);
    // 4,096 and 4,097 bytes: the full state with an 8- or 9-character
    // pointer id.
    let near_cap = |pointer: usize| {
        let mut state: serde_json::Value = serde_json::from_str(&full_presence()).expect("json");
        state["s"] = "A".repeat(64).into();
        state["f"] = "B".repeat(64).into();
        state["p"] = serde_json::json!(["p".repeat(pointer), 1000, 1000]);
        state.to_string()
    };
    let (at_cap, past_cap) = (near_cap(8), near_cap(9));
    assert_eq!((at_cap.len(), past_cap.len()), (4096, 4097));
    let runs = |n: usize| serde_json::json!({ "s": "AA==", "b": vec![["a", "b"]; n] }).to_string();
    let dropped = [
        r#"{"s":"AA==","data":{"color":"url(https://example.com/x)"}}"#.to_owned(),
        format!(r#"{{"s":"{}"}}"#, "A".repeat(65)),
        r#"{"p":["block",1001,0]}"#.to_owned(),
        runs(17),
        past_cap,
    ];
    // Each one checked on its own (a flush sends a client's latest state):
    // the room still holds the caret, and answers the sender's query.
    for (clock, state) in (2..).zip(&dropped) {
        sender.send(7, &awareness_update(id, clock, state)).await;
        assert_eq!(
            sender.awareness_states(1).await,
            [(id, caret.to_owned())],
            "{state}"
        );
    }
    sender.send(7, &awareness_update(id, 7, &runs(16))).await;
    assert_eq!(sender.awareness_states(1).await, [(id, runs(16))]);
    sender.send(7, &awareness_update(id, 8, &at_cap)).await;
    peer.states_of(id, |state| state == at_cap).await;
}

/// Epo 2026-10-28: a source room relays an Office cursor in the shape Capy's
/// adapter writes (a DOCX story with base64 positions) and drops a number
/// array position or any field beside `cursor`.
#[tokio::test]
async fn a_source_room_relays_an_office_cursor() {
    let Some(env) = env() else { return };
    let gateway = gateway(&env).await;
    let server = start_with(&env, Some(&gateway.url)).await;
    let (user, file) = text_file(&env, &gateway, "base").await;
    let room = format!("source:{file}:epoch:1");
    let mut sender = Client::open(server.port).await;
    sender.joined(&room, &token(&room, &user, "write")).await;
    let mut peer = Client::open(server.port).await;
    peer.joined(&room, &token(&room, &user, "write")).await;
    let id = sender.id();
    let cursor = r#"{"cursor":{"story":"body","anchor":"AQI=","head":"AQI="}}"#;
    sender.send(7, &awareness_update(id, 1, cursor)).await;
    assert_eq!(peer.states_of(id, |_| true).await, [cursor]);
    let dropped = [
        r#"{"cursor":{"story":"body","anchor":[1,2],"head":[1,2]}}"#,
        r#"{"cursor":null,"user":{"name":"Mallory"}}"#,
    ];
    for (clock, state) in (2..).zip(dropped) {
        sender.send(7, &awareness_update(id, clock, state)).await;
        assert_eq!(
            sender.awareness_states(1).await,
            [(id, cursor.to_owned())],
            "{state}"
        );
    }
}

/// Epo 2026-10-28 (review T4): an items room keeps no presence. A quiz's
/// room, a Note-model room of kind `quiz`, drops the caret a note's room
/// keeps. Fails if the room kind check (`note.kind == "note"`) goes.
#[tokio::test]
async fn an_items_room_drops_the_caret_a_note_room_keeps() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let caret = r#"{"s":"AQKS9tMIAQA="}"#;
    let owner = user(&env).await;
    let quiz = quiz_named(&env, &owner, "presence-items").await;
    let room = format!("material:{quiz}:schema:1");
    let mut sender = Client::open(server.port).await;
    sender.joined(&room, &token(&room, &owner, "write")).await;
    let id = sender.id();
    sender.send(7, &awareness_update(id, 1, caret)).await;
    // The room holds no state, so its answer to a query is silence.
    sender.drain().await;
    sender.send_on(1, 8, &[]).await;
    assert!(!sender.hears(7, 1000).await, "an items room kept a caret");
    let (writer, _, note) = shared_note(&env, "presence").await;
    let mut sender = Client::open(server.port).await;
    sender.joined(&note, &token(&note, &writer, "write")).await;
    let id = sender.id();
    sender.send(7, &awareness_update(id, 1, caret)).await;
    assert_eq!(sender.awareness_states(1).await, [(id, caret.to_owned())]);
}

impl Client {
    /// The states the room sends for `client`, through the first `done`
    /// accepts.
    async fn states_of(&mut self, client: u64, done: impl Fn(&str) -> bool) -> Vec<String> {
        let mut seen = Vec::new();
        loop {
            let payload = self.until(7).await.expect("awareness");
            for (id, state) in awareness_entries(&payload) {
                if id == client {
                    let finished = done(&state);
                    seen.push(state);
                    if finished {
                        return seen;
                    }
                }
            }
        }
    }
}

impl Client {
    /// Reads the room's presence until it lists connections `check` accepts.
    async fn presence(
        &mut self,
        check: impl Fn(&[serde_json::Value]) -> bool,
    ) -> Vec<serde_json::Value> {
        loop {
            let (message, _) = self.stateless("room-presence").await;
            let connections = message["connections"]
                .as_array()
                .cloned()
                .unwrap_or_default();
            if check(&connections) {
                return connections;
            }
        }
    }
}

/// Security regression (Epo 2026-10-20): the room's presence lists the
/// people who can edit (an editor's reading tab too), each by its signed
/// token's name with the awareness client ids it holds, never by what its
/// awareness says, and never a viewer; a person is a number in the room,
/// never a user id; nothing about a device is listed; a member hears every
/// connection but its own (its user's other tabs included), and a viewer
/// hears none. Fails if viewers are listed, a viewer hears it, a member hears
/// its own connection, or an entry names a device.
#[tokio::test]
async fn the_rooms_presence_lists_editors_by_their_tokens_and_never_viewers() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (owner, editor, room) = shared_note(&env, "presence").await;
    let viewer = member(&env, &room, "viewer").await;
    let mut desk = Client::open(server.port).await;
    desk.joined(&room, &identity_token(&room, &owner, "write", "Olive"))
        .await;
    // Its label is its token's name (a note's awareness has no field for
    // one: a state naming itself is dropped).
    let desk_id = desk.id();
    desk.send(7, &awareness_update(desk_id, 1, "{\"s\":\"AA==\"}"))
        .await;
    let mut ed = Client::open(server.port).await;
    ed.joined(&room, &identity_token(&room, &editor, "write", "Eddie"))
        .await;
    let mut phone = Client::open(server.port).await;
    phone
        .joined(&room, &identity_token(&room, &owner, "write", "Olive"))
        .await;
    let mut reader = Client::open(server.port).await;
    reader
        .joined(&room, &identity_token(&room, &editor, "read", "Eddie"))
        .await;
    let mut watcher = Client::open(server.port).await;
    watcher
        .joined(&room, &identity_token(&room, &viewer, "read", "Vic"))
        .await;

    let seen = ed
        .presence(|connections| {
            connections.len() == 3 && connections.iter().any(|c| c["clients"][0] == desk_id)
        })
        .await;
    let desk_entry = seen
        .iter()
        .find(|c| c["clients"][0] == desk_id)
        .expect("the desk");
    assert_eq!(desk_entry["name"], "Olive");
    let names = |connections: &[serde_json::Value]| {
        let mut names: Vec<String> = connections
            .iter()
            .map(|c| c["name"].as_str().unwrap_or("").to_owned())
            .collect();
        names.sort_unstable();
        names
    };
    let persons = |connections: &[serde_json::Value], name: &str| {
        let mut persons: Vec<u64> = connections
            .iter()
            .filter(|c| c["name"] == name)
            .filter_map(|c| c["person"].as_u64())
            .collect();
        persons.dedup();
        persons
    };
    // The desk hears the editor, the editor's reading tab and its own user's
    // phone (one person per user), never itself.
    let at_desk = desk.presence(|connections| connections.len() == 3).await;
    assert_eq!(names(&at_desk), ["Eddie", "Eddie", "Olive"]);
    assert_eq!(persons(&at_desk, "Eddie").len(), 1);
    assert_eq!(
        persons(&at_desk, "Olive"),
        [desk_entry["person"].as_u64().unwrap()]
    );
    assert_ne!(persons(&at_desk, "Eddie"), persons(&at_desk, "Olive"));
    let at_reader = reader.presence(|connections| connections.len() == 3).await;
    assert_eq!(names(&at_reader), ["Eddie", "Olive", "Olive"]);
    for id in [&owner, &editor] {
        assert!(
            !String::from_utf8_lossy(&reader.received).contains(id.as_str()),
            "a reader learned a user id"
        );
    }
    assert!(!watcher.hears(255, 1500).await);
    assert!(
        watcher
            .inbox
            .iter()
            .all(|m| m.kind != 9 || !text_payload(&m.payload).contains("room-presence")),
        "a viewer heard the room's presence"
    );
    for connections in [&seen, &at_desk, &at_reader] {
        for connection in connections.iter() {
            assert_ne!(connection["name"], "Vic", "{connections:?}");
            let mut fields: Vec<&String> =
                connection.as_object().expect("an entry").keys().collect();
            fields.sort_unstable();
            assert_eq!(
                fields,
                ["avatar", "clients", "name", "person"],
                "{connection}"
            );
        }
    }
}

/// Drops the discard that filing `room`'s material queued, before the room
/// loads: the API's worker delivers it whenever it gets to it.
async fn drop_queued_evictions(env: &Env, room: &str) {
    db(env)
        .await
        .execute(
            "DELETE FROM collaboration_eviction_outbox WHERE payload->>'room' = $1",
            &[&room],
        )
        .await
        .expect("outbox");
}

/// A fresh user with `role` in the workspace of `room`'s material.
async fn member(env: &Env, room: &str, role: &str) -> String {
    let user = user(env).await;
    db(env)
        .await
        .execute(
            "INSERT INTO workspace_members (workspace_id,user_id,role)
             SELECT workspace_id, $2, $3 FROM materials WHERE id = $1",
            &[&material_of(room), &user, &role],
        )
        .await
        .expect("member");
    user
}

/// Security regression (header-presence review S2): the presence shrinks as
/// connections go: a channel that leaves, then a socket that closes, each
/// leave the next presence. Fails if a leave or a close sends none.
#[tokio::test]
async fn the_rooms_presence_drops_a_channel_that_leaves_and_a_socket_that_closes() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (owner, editor, room) = shared_note(&env, "presence").await;
    let third = member(&env, &room, "editor").await;
    let mut olive = Client::open(server.port).await;
    olive
        .joined(&room, &identity_token(&room, &owner, "write", "Olive"))
        .await;
    let mut bea = Client::open(server.port).await;
    bea.joined(&room, &identity_token(&room, &editor, "write", "Bea"))
        .await;
    let mut cal = Client::open(server.port).await;
    cal.joined(&room, &identity_token(&room, &third, "write", "Cal"))
        .await;
    olive.presence(|connections| connections.len() == 2).await;
    bea.send(3, &[]).await;
    let left = olive.presence(|connections| connections.len() == 1).await;
    assert_eq!(left[0]["name"], "Cal");
    cal.ws.close(None).await.ok();
    drop(cal);
    olive.presence(|connections| connections.is_empty()).await;
}

/// Security regression (header-presence review S2, Epo 2026-10-20): a source
/// (Office or text) room knows only a token's access, so its presence lists
/// write channels only; a read channel, which a viewer holds, is neither
/// listed nor hears it. Fails if a source room lists or tells its readers.
#[tokio::test]
async fn a_source_rooms_presence_lists_its_writers_and_never_a_reader() {
    let Some(env) = env() else { return };
    let gateway = gateway(&env).await;
    let server = start_with(&env, Some(&gateway.url)).await;
    let (owner, file) = text_file(&env, &gateway, "hello").await;
    let (second, viewer) = (user(&env).await, user(&env).await);
    let room = format!("source:{file}:epoch:1");
    let mut reader = Client::open(server.port).await;
    reader
        .joined(&room, &identity_token(&room, &viewer, "read", "Rae"))
        .await;
    let mut bea = Client::open(server.port).await;
    bea.joined(&room, &identity_token(&room, &second, "write", "Bea"))
        .await;
    let mut wes = Client::open(server.port).await;
    wes.joined(&room, &identity_token(&room, &owner, "write", "Wes"))
        .await;
    // Everyone joined before Wes: its first presence is the whole room.
    let (first, _) = wes.stateless("room-presence").await;
    let names: Vec<&serde_json::Value> = first["connections"]
        .as_array()
        .expect("connections")
        .iter()
        .map(|c| &c["name"])
        .collect();
    assert_eq!(names, ["Bea"], "{first}");
    assert!(!reader.hears(255, 1500).await);
    assert!(
        reader
            .inbox
            .iter()
            .all(|m| m.kind != 9 || !text_payload(&m.payload).contains("room-presence")),
        "a reader heard the room's presence"
    );
}

/// Security regression (header-presence review S2): an embed's channel
/// inside its note's is listed in the embed room's presence but hears none
/// (its page's header shows the note's). Fails if an embed channel hears it.
#[tokio::test]
async fn an_embed_channel_is_listed_but_hears_no_presence() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, room, mut note) = writer(&env, server.port, "a note").await;
    let note_id = material_of(&room).to_owned();
    let [set] = embedded_sets(&env, &user, &note_id, 1)
        .await
        .try_into()
        .expect("one set");
    let (kind, _) = note
        .join_embed(2, &set, &embed_token(&set, &user, &note_id))
        .await;
    assert_eq!(kind, 1);
    let mut page = Client::open(server.port).await;
    page.joined(&set, &identity_token(&set, &user, "write", "Pat"))
        .await;
    page.presence(|connections| connections.len() == 1).await;
    let deadline = tokio::time::Instant::now() + Duration::from_millis(1500);
    while tokio::time::Instant::now() < deadline {
        let Ok(Some(Ok(Ws::Binary(bytes)))) =
            tokio::time::timeout_at(deadline, note.ws.next()).await
        else {
            break;
        };
        let mut at = 0;
        while at < bytes.len() {
            let channel = read_var(&bytes, &mut at);
            let kind = bytes[at];
            at += 1;
            let len = read_var(&bytes, &mut at) as usize;
            let payload = &bytes[at..at + len];
            at += len;
            assert!(
                !(channel == 2 && kind == 9 && text_payload(payload).contains("room-presence")),
                "an embed channel heard its room's presence"
            );
        }
    }
}

/// Security regression (header-presence review S1, Q213): an awareness
/// client id its user released is never another user's, so another user's
/// cursor is never drawn under the departed user's verified name. Another
/// editor claims a departed editor's id again and again from the moment it
/// leaves; the observer never hears the claim. Fails if a released id is
/// free to another user.
#[tokio::test]
async fn a_released_client_id_is_never_drawn_under_its_users_name() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (owner, editor, room) = shared_note(&env, "presence").await;
    let other = member(&env, &room, "editor").await;
    let mut observer = Client::open(server.port).await;
    observer
        .joined(&room, &identity_token(&room, &owner, "write", "Olive"))
        .await;
    let mut taker = Client::open(server.port).await;
    taker
        .joined(&room, &identity_token(&room, &other, "write", "Mal"))
        .await;
    let mut leaver = Client::open(server.port).await;
    leaver
        .joined(&room, &identity_token(&room, &editor, "write", "Eddie"))
        .await;
    let released = leaver.id();
    leaver
        .send(7, &awareness_update(released, 1, "{\"s\":\"eddie\"}"))
        .await;
    observer
        .presence(|connections| {
            connections
                .iter()
                .any(|c| c["clients"][0] == released && c["name"] == "Eddie")
        })
        .await;
    leaver.ws.close(None).await.ok();
    drop(leaver);
    let claims = async {
        for clock in 10..50 {
            taker
                .send(7, &awareness_update(released, clock, "{\"s\":\"mal\"}"))
                .await;
            tokio::time::sleep(Duration::from_millis(40)).await;
        }
    };
    let watch = async {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
        let mut claimed = false;
        while let Ok(Some(Ok(message))) =
            tokio::time::timeout_at(deadline, observer.ws.next()).await
        {
            let Ws::Binary(bytes) = message else { continue };
            let mut at = 0;
            while at < bytes.len() {
                let _channel = read_var(&bytes, &mut at);
                let kind = bytes[at];
                at += 1;
                let len = read_var(&bytes, &mut at) as usize;
                let payload = &bytes[at..at + len];
                at += len;
                claimed |= kind == 7
                    && awareness_entries(payload)
                        .iter()
                        .any(|(client, state)| *client == released && state.contains("mal"));
            }
        }
        claimed
    };
    let (_, claimed) = tokio::join!(claims, watch);
    assert!(!claimed, "another user took a released client id");
}

impl Client {
    fn cards(&self) -> Vec<(String, String)> {
        items::flashcards::cards(&self.doc.transact())
            .into_iter()
            .map(|card| (card.id, card.front))
            .collect()
    }

    /// Runs `edit` on the client's document and sends what it wrote.
    async fn write(&mut self, edit: impl FnOnce(&Doc)) {
        let before = self.doc.transact().state_vector();
        edit(&self.doc);
        let update = self.doc.transact().encode_state_as_update_v1(&before);
        self.send(5, &sync(2, &update)).await;
    }

    /// Whether a message of `kind` arrives within `ms` (syncs apply).
    async fn hears(&mut self, kind: u8, ms: u64) -> bool {
        let deadline = tokio::time::Instant::now() + Duration::from_millis(ms);
        loop {
            if self.inbox.iter().any(|m| m.kind == kind) {
                return true;
            }
            let Ok(Some(Ok(Ws::Binary(bytes)))) =
                tokio::time::timeout_at(deadline, self.ws.next()).await
            else {
                return false;
            };
            let mut at = 0;
            while at < bytes.len() {
                let _channel = read_var(&bytes, &mut at);
                let message_kind = bytes[at];
                at += 1;
                let len = read_var(&bytes, &mut at) as usize;
                let payload = bytes[at..at + len].to_vec();
                at += len;
                if message_kind == 5 {
                    self.on_sync(&payload).await;
                } else {
                    self.inbox.push(Msg {
                        kind: message_kind,
                        payload,
                    });
                }
            }
        }
    }
}

fn card_face(doc: &Doc, id: &str, face: &str) -> Option<yrs::TextRef> {
    use yrs::Map;
    let root = doc.get_or_insert_map(items::flashcards::ROOT);
    let txn = doc.transact();
    match root.get(&txn, id)? {
        yrs::Out::YMap(card) => match card.get(&txn, face)? {
            yrs::Out::YText(text) => Some(text),
            _ => None,
        },
        _ => None,
    }
}

fn add_card(doc: &Doc, id: &str, order: &str, front: &str) {
    use yrs::{Map, MapPrelim, TextPrelim};
    let root = doc.get_or_insert_map(items::flashcards::ROOT);
    let mut txn = doc.transact_mut();
    root.insert(
        &mut txn,
        id,
        MapPrelim::from([
            ("order", yrs::In::from(order)),
            ("front", yrs::In::from(TextPrelim::new(front))),
            ("back", yrs::In::from(TextPrelim::new(""))),
        ]),
    );
}

/// replace_card fills the side it leaves out from the live set (Epo
/// 2026-10-21): a person types in a card's back after the agent inspected
/// the card, the agent replaces its front, and the back keeps the typing; a
/// back it expects as inspected is stale and refuses with the card's sides
/// as they read now. Fails if a left-out side is written from the stored
/// set, which reverted the typing.
#[tokio::test]
async fn replace_card_keeps_the_typing_since_the_agents_inspection() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let owner = user(&env).await;
    let set = flashcard_set(&env, &owner, None, &[("c1", "Cell", "unit of life")]).await;
    let room = format!("material:{set}:schema:1");
    let mut person = Client::open(server.port).await;
    assert_eq!(
        person.joined(&room, &token(&room, &owner, "write")).await,
        1
    );
    assert!(person.settle(|c| c.cards().len() == 1).await);
    let inspect = serde_json::json!({
        "actorUserId": owner, "room": room, "target": { "id": set, "kind": "material" },
    });
    let (status, view) = internal(server.port, "/internal/documents/inspect", &inspect).await;
    assert_eq!(status, 200, "{view}");
    let card = notes::edit::card_text("Cell", "unit of life");
    assert_eq!(
        view["blocks"][0]["children"][0]["text"],
        card.as_str(),
        "{view}"
    );

    person
        .write(|doc| {
            let back = card_face(doc, "c1", "back").expect("back");
            yrs::Text::insert(&back, &mut doc.transact_mut(), 12, ", smallest");
        })
        .await;
    assert!(person.until(6).await.is_some(), "the person's ack");
    let edit = |id: &str, command: serde_json::Value| {
        serde_json::json!({
            "actorUserId": owner,
            "commands": [command],
            "operation": { "id": id, "requestHash": id },
            "room": room,
            "target": { "id": set, "kind": "material" },
        })
    };
    let (status, receipt) = internal(
        server.port,
        "/internal/documents/edit",
        &edit(
            &format!("e1_{set}"),
            serde_json::json!({ "type": "replace_card", "cardId": "c1", "front": "Cell (biology)", "expectedFront": "Cell" }),
        ),
    )
    .await;
    assert_eq!(status, 200, "{receipt}");
    let sides = |c: &Client| {
        let doc = &c.doc;
        let read = |face: &str| {
            card_face(doc, "c1", face)
                .map(|text| text.get_string(&doc.transact()))
                .unwrap_or_default()
        };
        (read("front"), read("back"))
    };
    let now = (
        "Cell (biology)".to_owned(),
        "unit of life, smallest".to_owned(),
    );
    assert!(
        person.settle(|c| sides(c) == now).await,
        "{:?}",
        sides(&person)
    );

    let (status, refusal) = internal(
        server.port,
        "/internal/documents/edit",
        &edit(
            &format!("e2_{set}"),
            serde_json::json!({ "type": "replace_card", "cardId": "c1", "back": "the smallest unit", "expectedBack": "unit of life" }),
        ),
    )
    .await;
    assert_eq!(
        (status, refusal["code"].as_str()),
        (409, Some("stale_target")),
        "{refusal}"
    );
    assert_eq!(
        refusal["details"],
        serde_json::json!({ "block": {
            "id": "c1",
            "text": notes::edit::card_text("Cell (biology)", "unit of life, smallest"),
            "type": "flashcard",
        } }),
        "{refusal}"
    );
}

#[tokio::test]
async fn two_writers_converge_in_a_flashcard_set_and_it_stores() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let owner = user(&env).await;
    let set = flashcard_set(&env, &owner, None, &[("c1", "Cell", "unit of life")]).await;
    let room = format!("material:{set}:schema:1");
    let mut a = Client::open(server.port).await;
    let mut b = Client::open(server.port).await;
    assert_eq!(a.joined(&room, &token(&room, &owner, "write")).await, 1);
    assert_eq!(b.joined(&room, &token(&room, &owner, "write")).await, 1);
    let seeded = vec![("c1".to_owned(), "Cell".to_owned())];
    assert!(a.settle(|c| c.cards() == seeded).await, "{:?}", a.cards());
    assert!(b.settle(|c| c.cards() == seeded).await, "{:?}", b.cards());

    a.write(|doc| {
        let face = card_face(doc, "c1", "front").expect("front");
        yrs::Text::insert(&face, &mut doc.transact_mut(), 4, " wall");
    })
    .await;
    b.write(|doc| add_card(doc, "c2", "a1", "Nucleus")).await;
    assert!(a.until(6).await.is_some(), "the first writer's ack");
    assert!(b.until(6).await.is_some(), "the second writer's ack");
    let both = vec![
        ("c1".to_owned(), "Cell wall".to_owned()),
        ("c2".to_owned(), "Nucleus".to_owned()),
    ];
    assert!(a.settle(|c| c.cards() == both).await, "{:?}", a.cards());
    assert!(b.settle(|c| c.cards() == both).await, "{:?}", b.cards());
    tokio::time::sleep(Duration::from_millis(1500)).await;
    let rows: i64 = db(&env)
        .await
        .query_one(
            "SELECT count(*) FROM material_yjs_updates WHERE material_id=$1",
            &[&set],
        )
        .await
        .expect("rows")
        .get(0);
    assert!(rows >= 1);
    // The room unloads after its last channel and folds the set's log (the
    // fold checks the set's roots, not a note's).
    drop((a, b));
    tokio::time::sleep(Duration::from_millis(3000)).await;
    let log_rows: i32 = db(&env)
        .await
        .query_one(
            "SELECT log_rows FROM material_yjs_documents WHERE material_id=$1",
            &[&set],
        )
        .await
        .expect("row")
        .get(0);
    assert_eq!(log_rows, 0);
}

/// A writer's update outside a set's shape is refused on entry (Epo
/// 2026-10-18): the writer hears `document-rejected` and its channel
/// closes, the other writer receives nothing of it, the room keeps its state
/// and lineage, and the writer's editor
/// remounts on a fresh document on the same socket, whose edit goes in.
#[tokio::test]
async fn a_flashcard_set_refuses_another_shape_and_keeps_the_writer() {
    use yrs::{Map, Text};
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let owner = user(&env).await;
    let set = flashcard_set(&env, &owner, None, &[("c1", "Cell", "")]).await;
    let room = format!("material:{set}:schema:1");
    let write = token(&room, &owner, "write");
    let mut a = Client::open(server.port).await;
    let mut b = Client::open(server.port).await;
    a.joined(&room, &write).await;
    b.joined(&room, &write).await;
    assert!(a.settle(|c| c.cards().len() == 1).await);
    assert!(b.settle(|c| c.cards().len() == 1).await);
    // A note's content root in a set.
    a.write(|doc| {
        let content = doc.get_or_insert_text("content");
        content.insert(&mut doc.transact_mut(), 0, "note text");
    })
    .await;
    let (rejected, _) = a.stateless("document-rejected").await;
    assert_eq!(rejected["code"], "invalid_document");
    assert!(
        a.until(4).await.is_some(),
        "the refused channel did not close"
    );
    // The other writer receives nothing of it and keeps its channel.
    assert!(!b.hears(4, 300).await, "the other writer's channel closed");
    assert!(
        b.text().is_empty(),
        "the other writer received the refused update"
    );
    // A key no card has.
    b.write(|doc| {
        let root = doc.get_or_insert_map(items::flashcards::ROOT);
        let mut txn = doc.transact_mut();
        if let Some(yrs::Out::YMap(card)) = root.get(&txn, "c1") {
            card.insert(&mut txn, "answer", "leaked");
        }
    })
    .await;
    let (rejected, _) = b.stateless("document-rejected").await;
    assert_eq!(rejected["code"], "invalid_document");
    assert!(
        b.until(4).await.is_some(),
        "the refused channel did not close"
    );
    // Both remount; B's edit on its fresh document reaches A's.
    a.remount(&room, &write).await;
    b.remount(&room, &write).await;
    assert!(a.settle(|c| c.cards().len() == 1).await);
    assert!(b.settle(|c| c.cards().len() == 1).await);
    b.write(|doc| {
        if let Some(front) = card_face(doc, "c1", "front") {
            front.insert(&mut doc.transact_mut(), 4, "s");
        }
    })
    .await;
    assert!(
        a.settle(|c| c.cards() == [("c1".to_owned(), "Cells".to_owned())])
            .await
    );
    assert_eq!(room_schema(&env, &set).await, 1);
}

/// Security regression (live-items, Epo 2026-10-10): a signed-in viewer of
/// a note reads its embedded set on a read channel and nothing more: no
/// write token, no writes, no set of a note it cannot see, and no presence
/// (it neither hears editors' awareness nor reaches them with its own).
#[tokio::test]
async fn a_viewer_reads_a_notes_set_without_writes_or_presence() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (owner, note) = note(&env, "shared").await;
    db(&env)
        .await
        .execute("UPDATE materials SET privacy='link' WHERE id=$1", &[&note])
        .await
        .expect("link share");
    let set = flashcard_set(&env, &owner, Some(&note), &[("c1", "Cell", "")]).await;
    let viewer = user(&env).await;
    redeem(&env, &note, &viewer).await;
    let set_room = format!("material:{set}:schema:1");

    let mut refused = Client::open(server.port).await;
    refused
        .join(&set_room, &token(&set_room, &viewer, "write"))
        .await;
    let reason = text_payload(&refused.until(2).await.expect("refused"));
    assert_eq!(reason, "collaboration-read-only");

    let mut reader = Client::open(server.port).await;
    assert_eq!(
        reader
            .joined(&set_room, &token(&set_room, &viewer, "read"))
            .await,
        0
    );
    assert!(reader.settle(|c| c.cards().len() == 1).await);
    reader
        .write(|doc| add_card(doc, "c9", "a5", "forged"))
        .await;
    let closed = String::from_utf8_lossy(&reader.until(4).await.expect("closed")).into_owned();
    assert!(closed.contains("read-only"), "{closed}");

    // A private note's set stays out of reach.
    let (other_owner, private_note) = note_named(&env, "private", "m_it_private").await;
    let private_set =
        flashcard_set(&env, &other_owner, Some(&private_note), &[("c1", "x", "")]).await;
    let private_room = format!("material:{private_set}:schema:1");
    let mut stranger = Client::open(server.port).await;
    stranger
        .join(&private_room, &token(&private_room, &viewer, "read"))
        .await;
    let reason = text_payload(&stranger.until(2).await.expect("refused"));
    assert_eq!(reason, "collaboration-forbidden");

    // Presence: the owner's cursor never reaches the viewer, nor the viewer's
    // the owner.
    let note_room = format!("material:{note}:schema:1");
    let mut editor = Client::open(server.port).await;
    editor
        .joined(&note_room, &token(&note_room, &owner, "write"))
        .await;
    let editor_id = editor.id();
    editor
        .send(7, &awareness_update(editor_id, 1, r#"{"s":"owner"}"#))
        .await;
    let mut watcher = Client::open(server.port).await;
    assert_eq!(
        watcher
            .joined(&note_room, &token(&note_room, &viewer, "read"))
            .await,
        0
    );
    assert!(watcher.settle(|c| c.block_text() == "shared").await);
    editor
        .send(7, &awareness_update(editor_id, 2, r#"{"s":"owner2"}"#))
        .await;
    let watcher_id = watcher.id();
    watcher
        .send(7, &awareness_update(watcher_id, 1, r#"{"s":"viewer"}"#))
        .await;
    watcher.send(8, &[]).await;
    assert!(!watcher.hears(7, 1500).await, "a viewer heard awareness");
    assert!(!editor.hears(7, 500).await, "an editor heard a viewer");
}

/// A quiz owned by `owner` (live-items) with an mcq and an ordering
/// question; `privacy` link lets any signed-in user read it.
async fn quiz_material(env: &Env, owner: &str, privacy: &str) -> String {
    quiz_material_as(env, owner, privacy, format!("qz_it_{}", uuid_like())).await
}

/// [quiz_material] under the id `material`.
async fn quiz_material_as(env: &Env, owner: &str, privacy: &str, material: String) -> String {
    let question = |id: &str, answer: serde_json::Value| {
        serde_json::json!({
            "type": "quiz_question",
            "id": id,
            "children": [{ "text": "" }],
            "question": {
                "id": id, "layout": "paper", "labels": "letters", "stem": [],
                "parts": [{
                    "id": format!("{id}-p"),
                    "blocks": [{ "type": "text", "text": "Put these in sequence." }],
                    "answer": answer, "marks": 1, "solution": [],
                }],
            },
        })
    };
    let content = serde_json::json!({
        "schemaVersion": 1,
        "value": [{ "type": "quiz", "id": "quiz", "children": [
            question("q1", serde_json::json!({ "type": "mcq", "options": ["Nucleus", "Ribosome"], "correct": [0] })),
            question("q2", serde_json::json!({ "type": "ordering", "items": ["one", "two"] })),
        ] }],
    });
    db(env)
        .await
        .execute(
            "INSERT INTO materials (id, created_by, kind, title, content, privacy)
             VALUES ($1, $2, 'quiz', 'IT quiz', $3, $4)",
            &[&material, &owner, &content, &privacy],
        )
        .await
        .expect("quiz");
    material
}

fn map_at(doc: &Doc, path: &[&str]) -> Option<yrs::MapRef> {
    use yrs::Map;
    let (root, rest) = path.split_first()?;
    let txn = doc.transact();
    let mut map = txn.get_map(*root)?;
    for key in rest {
        map = match map.get(&txn, key)? {
            yrs::Out::YMap(next) => next,
            _ => return None,
        };
    }
    Some(map)
}

/// Decision 5 for quizzes (review M1): a stored quiz whose stem holds a block
/// kind its rooms do not admit loads both rooms read-only, the keys room
/// too though its own document holds no such block, so no save rebuilds the
/// quiz without it. Fails if either room takes a writer.
#[tokio::test]
async fn a_quiz_holding_a_block_this_version_cannot_read_loads_both_rooms_read_only() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let owner = user(&env).await;
    let quiz = quiz_material(&env, &owner, "private").await;
    db(&env)
        .await
        .execute(
            "UPDATE materials SET content = jsonb_set(content,
               '{value,0,children,0,question,stem}', '[{\"type\":\"timeline\",\"events\":[]}]')
             WHERE id = $1",
            &[&quiz],
        )
        .await
        .expect("content");
    for room in [
        format!("keys:{quiz}:schema:1"),
        format!("material:{quiz}:schema:1"),
    ] {
        let mut writer = Client::open(server.port).await;
        assert_eq!(
            writer.joined(&room, &token(&room, &owner, "write")).await,
            0,
            "{room}"
        );
        let (notice, _) = writer.stateless("room-read-only").await;
        assert_eq!(notice["code"], "unsupported_block", "{room}: {notice}");
    }
}

#[tokio::test]
async fn two_editors_converge_across_a_quizs_content_and_keys() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let owner = user(&env).await;
    let quiz = quiz_material(&env, &owner, "private").await;
    let content_room = format!("material:{quiz}:schema:1");
    let keys_room = format!("keys:{quiz}:schema:1");
    let mut a = Client::open(server.port).await;
    let mut keys = Client::open(server.port).await;
    assert_eq!(
        a.joined(&content_room, &token(&content_room, &owner, "write"))
            .await,
        1
    );
    assert_eq!(
        keys.joined(&keys_room, &token(&keys_room, &owner, "write"))
            .await,
        1
    );
    assert!(
        a.settle(|c| map_at(
            &c.doc,
            &["questions", "q1", "parts", "q1-p", "answer", "options"]
        )
        .is_some())
            .await
    );
    assert!(
        keys.settle(|c| map_at(&c.doc, &["keys", "q1-p"]).is_some())
            .await
    );
    // A types into the first option; the keys editor makes the second correct.
    a.write(|doc| {
        use yrs::Map;
        let option = map_at(
            doc,
            &[
                "questions",
                "q1",
                "parts",
                "q1-p",
                "answer",
                "options",
                "o0",
            ],
        )
        .expect("option");
        let Some(yrs::Out::YText(text)) = option.get(&doc.transact(), "text") else {
            panic!("text")
        };
        text.insert(&mut doc.transact_mut(), 7, " envelope");
    })
    .await;
    keys.write(|doc| {
        use yrs::Map;
        let ticks = map_at(doc, &["keys", "q1-p", "correct"]).expect("ticks");
        let mut txn = doc.transact_mut();
        ticks.remove(&mut txn, "o0");
        ticks.insert(&mut txn, "o1", true);
    })
    .await;
    assert!(a.until(6).await.is_some(), "content ack");
    assert!(keys.until(6).await.is_some(), "keys ack");
    // Both documents store against the one material version, and the on-demand
    // projection holds both edits.
    let (status, body) = internal(
        server.port,
        &format!("/internal/materials/{quiz}/project"),
        &serde_json::json!({}),
    )
    .await;
    assert_eq!(status, 200, "{body}");
    let stored: serde_json::Value = db(&env)
        .await
        .query_one("SELECT content FROM materials WHERE id=$1", &[&quiz])
        .await
        .expect("content")
        .get(0);
    let q1 = &stored["value"][0]["children"][0]["question"]["parts"][0]["answer"];
    assert_eq!(q1["options"][0], "Nucleus envelope", "{stored}");
    assert_eq!(q1["correct"], serde_json::json!([1]), "{stored}");
    let key_rows: i64 = db(&env)
        .await
        .query_one(
            "SELECT count(*) FROM material_yjs_key_updates WHERE material_id=$1",
            &[&quiz],
        )
        .await
        .expect("rows")
        .get(0);
    assert!(key_rows >= 1);
}

/// Stored update rows of a material's document (`material_yjs_updates`, or
/// a quiz's `material_yjs_key_updates`).
async fn update_rows(env: &Env, table: &str, material: &str) -> i64 {
    db(env)
        .await
        .query_one(
            &format!("SELECT count(*) FROM {table} WHERE material_id=$1"),
            &[&material],
        )
        .await
        .expect("rows")
        .get(0)
}

/// A quiz's stored keys document as it stands, its base and its log: a
/// store changes it whether or not an unload folded the row since.
async fn stored_keys(env: &Env, quiz: &str) -> String {
    db(env)
        .await
        .query_one(
            "SELECT md5(k.state) || ':' || (SELECT count(*) FROM material_yjs_key_updates u
               WHERE u.material_id=k.material_id)
             FROM material_yjs_keys k WHERE k.material_id=$1",
            &[&quiz],
        )
        .await
        .expect("keys")
        .get(0)
}

/// Whether a quiz's stored keys document, its base and its log read in one
/// statement (an unload's fold between two reads would hide the row), holds
/// the key of `part`.
async fn stored_keys_hold(env: &Env, quiz: &str, part: &str) -> bool {
    let Some(row) = db(env)
        .await
        .query_opt(
            "SELECT k.state, ARRAY(SELECT u.update FROM material_yjs_key_updates u
               WHERE u.material_id=k.material_id ORDER BY u.seq)
             FROM material_yjs_keys k WHERE k.material_id=$1",
            &[&quiz],
        )
        .await
        .expect("keys")
    else {
        return false;
    };
    let state: Vec<u8> = row.get(0);
    let rows: Vec<Vec<u8>> = row.get(1);
    let doc = Doc::with_options(ydoc::doc_options(0));
    {
        let mut txn = doc.transact_mut();
        txn.apply_update(Update::decode_v1(&state).expect("base decodes"))
            .expect("base applies");
        for update in rows {
            txn.apply_update(Update::decode_v1(&update).expect("row decodes"))
                .expect("row applies");
        }
    }
    map_at(&doc, &["keys", part]).is_some()
}

/// Waits until a material document has more than `rows` stored update rows,
/// at most 10 s: a loaded room stores an agent edit after admitting it.
async fn rows_past(env: &Env, table: &str, material: &str, rows: i64) -> bool {
    for _ in 0..100 {
        if update_rows(env, table, material).await > rows {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    false
}

/// An agent edit that only removes (a deletion moves no state vector) is
/// committed and fanned into the live room like any other: a quiz's
/// `remove_child` stores both its documents and the open editor loses the
/// question; the stored quiz projects without it.
#[tokio::test]
async fn a_removal_only_agent_edit_of_a_quiz_is_stored_and_reaches_the_room() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let owner = user(&env).await;
    let quiz = quiz_material(&env, &owner, "private").await;
    let room = format!("material:{quiz}:schema:1");
    let mut client = Client::open(server.port).await;
    client.joined(&room, &token(&room, &owner, "write")).await;
    assert!(
        client
            .settle(|c| map_at(&c.doc, &["questions", "q2"]).is_some())
            .await
    );
    let content_rows = update_rows(&env, "material_yjs_updates", &quiz).await;
    let keys = stored_keys(&env, &quiz).await;
    let edit = serde_json::json!({
        "actorUserId": owner,
        "commands": [{ "type": "remove_child", "parentType": "quiz", "nodeId": "q2" }],
        "operation": { "id": format!("op_{quiz}"), "requestHash": "h1", "toolVersion": 1 },
        "room": room,
        "target": { "id": quiz, "kind": "material" },
    });
    let (status, receipt) = internal(server.port, "/internal/documents/edit", &edit).await;
    assert_eq!(status, 200, "{receipt}");
    // Both rooms admit it (the keys room loads for it) and store it (Q403);
    // the keys room, with no one in it, may fold its row as it unloads.
    assert!(rows_past(&env, "material_yjs_updates", &quiz, content_rows).await);
    let mut stored = keys.clone();
    for _ in 0..100 {
        stored = stored_keys(&env, &quiz).await;
        if stored != keys {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert_ne!(stored, keys, "the keys were not stored");
    assert!(
        client
            .settle(|c| map_at(&c.doc, &["questions", "q2"]).is_none())
            .await,
        "the room kept q2"
    );
    let (status, body) = internal(
        server.port,
        &format!("/internal/materials/{quiz}/project"),
        &serde_json::json!({}),
    )
    .await;
    assert_eq!(status, 200, "{body}");
    let stored: serde_json::Value = db(&env)
        .await
        .query_one("SELECT content FROM materials WHERE id=$1", &[&quiz])
        .await
        .expect("content")
        .get(0);
    let ids: Vec<&str> = stored["value"][0]["children"]
        .as_array()
        .expect("questions")
        .iter()
        .filter_map(|question| question["id"].as_str())
        .collect();
    assert_eq!(ids, ["q1"], "{stored}");
}

/// A set's removal-only change is stored and reaches the open editor, by an
/// agent edit (`remove_child`) and by the content save API (a replace-block
/// holding fewer cards).
#[tokio::test]
async fn a_removal_only_change_of_a_flashcard_set_is_stored_and_reaches_the_room() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let owner = user(&env).await;
    let set = flashcard_set(
        &env,
        &owner,
        None,
        &[
            ("c1", "Cell", ""),
            ("c2", "Nucleus", ""),
            ("c3", "Ribosome", ""),
        ],
    )
    .await;
    let room = format!("material:{set}:schema:1");
    let mut client = Client::open(server.port).await;
    client.joined(&room, &token(&room, &owner, "write")).await;
    assert!(client.settle(|c| c.cards().len() == 3).await);
    let rows = update_rows(&env, "material_yjs_updates", &set).await;
    let edit = serde_json::json!({
        "actorUserId": owner,
        "commands": [{ "type": "remove_child", "parentType": "flashcards", "nodeId": "c3" }],
        "operation": { "id": format!("op_{set}"), "requestHash": "h1", "toolVersion": 1 },
        "room": room,
        "target": { "id": set, "kind": "material" },
    });
    let (status, receipt) = internal(server.port, "/internal/documents/edit", &edit).await;
    assert_eq!(status, 200, "{receipt}");
    // The room's store writes it (Q402).
    assert!(rows_past(&env, "material_yjs_updates", &set, rows).await);
    let two = vec![
        ("c1".to_owned(), "Cell".to_owned()),
        ("c2".to_owned(), "Nucleus".to_owned()),
    ];
    assert!(
        client.settle(|c| c.cards() == two).await,
        "{:?}",
        client.cards()
    );

    // replace-block answers once the projection landed, so it needs the API.
    if env.api.is_none() {
        return;
    }
    let card = |id: &str, front: &str| {
        items::flashcards::card_node(&items::flashcards::Card {
            id: id.into(),
            order: String::new(),
            front: front.into(),
            back: String::new(),
            front_visual: None,
            back_visual: None,
        })
    };
    let rows = update_rows(&env, "material_yjs_updates", &set).await;
    let command = serde_json::json!({
        "actorUserId": owner,
        "expectedBlock": {},
        "materialId": set,
        "replacementBlock": { "type": "flashcards", "id": "flashcards", "children": [card("c1", "Cell")] },
        "room": room,
        "type": "replace-block",
    });
    let (status, answer) = internal(server.port, "/internal/commands", &command).await;
    assert_eq!(status, 200, "{answer}");
    assert!(update_rows(&env, "material_yjs_updates", &set).await > rows);
    let one = vec![("c1".to_owned(), "Cell".to_owned())];
    assert!(
        client.settle(|c| c.cards() == one).await,
        "{:?}",
        client.cards()
    );
}

/// The `quiz-items` messages a channel heard so far (taken from its inbox),
/// as JSON, in order.
fn quiz_items(client: &mut Client) -> Vec<serde_json::Value> {
    let mut out = Vec::new();
    client.inbox.retain(|message| {
        if message.kind != 9 {
            return true;
        }
        let text = text_payload(&message.payload);
        match serde_json::from_str::<serde_json::Value>(&text) {
            Ok(value) if value["type"] == "quiz-items" => {
                out.push(value);
                false
            }
            _ => true,
        }
    });
    out
}

/// A part's list after `messages` (a full one replaces, a partial one
/// changes the parts it names).
fn list_after(messages: &[serde_json::Value], part: &str) -> Option<Vec<String>> {
    let mut list: Option<Vec<String>> = None;
    for message in messages {
        if message["full"] == true {
            list = None;
        }
        match message["parts"].get(part) {
            Some(serde_json::Value::Null) => list = None,
            Some(value) => {
                list = Some(serde_json::from_value(value["items"].clone()).expect("items"));
            }
            None => {}
        }
    }
    list
}

/// Reads until the channel's lists for `part` hold `want` items.
async fn hear_list(
    client: &mut Client,
    heard: &mut Vec<serde_json::Value>,
    part: &str,
    want: usize,
) -> Vec<String> {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        heard.extend(quiz_items(client));
        if let Some(list) = list_after(heard, part)
            && list.len() == want
        {
            return list;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "no list of {want} for {part}: {heard:?}"
        );
        client.hears(9, 200).await;
    }
}

/// Security regression (live-items D1, D3 as revised by Epo 2026-10-10):
/// answer keys and typing order never reach a reader. A viewer is refused the
/// keys room with any token. Ordering items reach readers only as plain lists
/// the content room pushes, outside Yjs: while an editor types eight items
/// one by one in answer order, each list a reader hears is a fresh shuffle
/// of the items so far, never the last list with the new item appended; a
/// reader who joins afterwards hears one list, not in typing order; and no
/// reader's Yjs state holds an item or a key field. Fails if the copy goes
/// back into the content document, or the lists follow the keys' order.
#[tokio::test]
async fn neither_keys_nor_typing_order_reach_a_reader() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let owner = user(&env).await;
    let viewer = user(&env).await;
    let quiz = quiz_material(&env, &owner, "link").await;
    redeem(&env, &quiz, &viewer).await;
    let content_room = format!("material:{quiz}:schema:1");
    let keys_room = format!("keys:{quiz}:schema:1");
    for access in ["read", "write"] {
        let mut refused = Client::open(server.port).await;
        refused
            .join(&keys_room, &token(&keys_room, &viewer, access))
            .await;
        let reason = text_payload(&refused.until(2).await.expect("refused"));
        assert_eq!(reason, "collaboration-read-only", "{access}");
    }
    // An editor's read token for the keys room is refused too.
    let mut narrowed = Client::open(server.port).await;
    narrowed
        .join(&keys_room, &token(&keys_room, &owner, "read"))
        .await;
    assert_eq!(
        text_payload(&narrowed.until(2).await.expect("refused")),
        "collaboration-read-only"
    );

    // A reader joining before any editor hears the stored items' list.
    let mut reader = Client::open(server.port).await;
    assert_eq!(
        reader
            .joined(&content_room, &token(&content_room, &viewer, "read"))
            .await,
        0
    );
    let mut heard = Vec::new();
    let first = hear_list(&mut reader, &mut heard, "q2-p", 2).await;
    let mut sorted = first.clone();
    sorted.sort();
    assert_eq!(sorted, ["one", "two"]);

    let mut keys = Client::open(server.port).await;
    keys.joined(&keys_room, &token(&keys_room, &owner, "write"))
        .await;
    assert!(
        keys.settle(|c| map_at(&c.doc, &["keys", "q2-p", "items"]).is_some())
            .await
    );
    // The editor clears the items, then types eight in answer order.
    keys.write(|doc| {
        use yrs::Map;
        let items = map_at(doc, &["keys", "q2-p", "items"]).expect("items");
        let held: Vec<String> = items.keys(&doc.transact()).map(str::to_owned).collect();
        for id in held {
            items.remove(&mut doc.transact_mut(), &id);
        }
    })
    .await;
    assert!(keys.until(6).await.is_some(), "keys ack");
    let typed: Vec<String> = (1..=8).map(|n| format!("step {n}")).collect();
    let mut order: Option<String> = None;
    let mut lists: Vec<Vec<String>> = Vec::new();
    for (n, text) in typed.iter().enumerate() {
        let next = items::order::after(order.as_deref());
        let next_key = next.clone();
        let text = text.clone();
        keys.write(move |doc| {
            use yrs::{Map, MapPrelim, TextPrelim};
            let items = map_at(doc, &["keys", "q2-p", "items"]).expect("items");
            let entry = items.insert(
                &mut doc.transact_mut(),
                format!("t{n}"),
                MapPrelim::default(),
            );
            entry.insert(&mut doc.transact_mut(), "order", next_key.as_str());
            entry.insert(
                &mut doc.transact_mut(),
                "text",
                TextPrelim::new(text.as_str()),
            );
        })
        .await;
        order = Some(next);
        assert!(keys.until(6).await.is_some(), "keys ack {n}");
        lists.push(hear_list(&mut reader, &mut heard, "q2-p", n + 1).await);
    }
    for (n, list) in lists.iter().enumerate() {
        let mut sorted = list.clone();
        sorted.sort();
        let mut want = typed[..=n].to_vec();
        want.sort();
        assert_eq!(sorted, want, "list {n} holds the items so far once");
    }
    let appended = lists
        .windows(2)
        .filter(|pair| pair[1][..pair[0].len()] == pair[0][..])
        .count();
    assert!(appended < 6, "the lists grew by appending: {lists:?}");
    assert_ne!(
        lists.last().expect("lists"),
        &typed,
        "the list follows the typing order"
    );

    // A reader arriving afterwards hears one list, not in typing order.
    let mut late = Client::open(server.port).await;
    late.joined(&content_room, &token(&content_room, &viewer, "read"))
        .await;
    let mut late_heard = Vec::new();
    let late_list = hear_list(&mut late, &mut late_heard, "q2-p", 8).await;
    assert_eq!(late_heard.len(), 1, "a late reader hears one full list");
    assert_ne!(late_list, typed, "the late list follows the typing order");

    // Nothing of the keys document is in any reader's Yjs state.
    for client in [&reader, &late] {
        let state = client
            .doc
            .transact()
            .encode_state_as_update_v1(&StateVector::default());
        let held = String::from_utf8_lossy(&state);
        for secret in typed.iter().map(String::as_str).chain([
            "correct",
            "accepted",
            "markscheme",
            "solution",
            "pairs",
            "slot",
            "items",
            "keys",
            "copy",
        ]) {
            assert!(!held.contains(secret), "a reader holds {secret}");
        }
    }
}

/// Security regression (live-items D1, REVIEW1 S5): a keys room refuses a
/// read token at a refresh too, so a demoted editor's channel closes at its
/// write token's expiry instead of reading on (fails if the refresh check
/// goes: the read token re-arms the channel).
#[tokio::test]
async fn a_keys_room_refuses_a_read_token_at_refresh() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let owner = user(&env).await;
    let quiz = quiz_material(&env, &owner, "private").await;
    let keys_room = format!("keys:{quiz}:schema:1");
    let mut keys = Client::open(server.port).await;
    assert_eq!(
        keys.joined(&keys_room, &token_for(&keys_room, &owner, "write", 3))
            .await,
        1
    );
    // The short token asks for a refresh at once; a read token answers.
    assert!(keys.until(10).await.is_some(), "a token request");
    let mut refresh = Vec::new();
    varbytes(&mut refresh, token(&keys_room, &owner, "read").as_bytes());
    keys.send(11, &refresh).await;
    let closed = keys.until(4).await.expect("the channel closes at expiry");
    assert!(
        String::from_utf8_lossy(&closed).contains("expired"),
        "{}",
        String::from_utf8_lossy(&closed)
    );
}

// ------------------------------------------------------------ live Mermaid

/// A standalone diagram (one `mermaid` block) owned by a fresh user; returns
/// (user, material).
async fn diagram(env: &Env, source: &str) -> (String, String) {
    let owner = user(env).await;
    let material = diagram_of(env, &owner, source).await;
    (owner, material)
}

/// A standalone diagram owned by `owner`; returns the material.
async fn diagram_of(env: &Env, owner: &str, source: &str) -> String {
    let material = format!("dg_it_{}", uuid_like());
    let content = serde_json::json!({
        "schemaVersion": 1,
        "value": [{
            "children": [{ "children": [{ "text": "" }], "type": "mermaid_caption" }],
            "id": "d1",
            "source": source,
            "type": "mermaid",
        }],
    });
    db(env)
        .await
        .execute(
            "INSERT INTO materials (id, created_by, kind, title, content) VALUES ($1, $2, 'diagram', 'IT diagram', $3)",
            &[&material, &owner, &content],
        )
        .await
        .expect("diagram");
    material
}

/// The source text of the client's Mermaid block (shape A).
fn mermaid_source(doc: &Doc) -> Option<yrs::TextRef> {
    use yrs::Xml;
    let root = doc.get_or_insert_text("content");
    let txn = doc.transact();
    root.diff(&txn, yrs::types::text::YChange::identity)
        .into_iter()
        .find_map(|chunk| match chunk.insert {
            yrs::Out::YXmlText(block) => match block.get_attribute(&txn, "source") {
                Some(yrs::Out::YText(text)) => Some(text),
                _ => None,
            },
            _ => None,
        })
}

impl Client {
    fn source(&self) -> String {
        mermaid_source(&self.doc)
            .map(|text| text.get_string(&self.doc.transact()))
            .unwrap_or_default()
    }

    /// What typing `text` at `index` of the source sends, made now against
    /// the client's document but not sent yet.
    fn type_source(&mut self, index: u32, text: &str) -> Vec<u8> {
        let before = self.doc.transact().state_vector();
        let source = mermaid_source(&self.doc).expect("a source text");
        source.insert(&mut self.doc.transact_mut(), index, text);
        self.doc.transact().encode_state_as_update_v1(&before)
    }
}

/// Two writers typing into one Mermaid source at once both keep their
/// characters (shape A merges per character). An agent changes the diagram
/// through replace_block (Epo 2026-10-21, set_mermaid gone): both writers
/// get the new block, whose source they type into again, and the edit's
/// Undo puts the typed source back.
#[tokio::test]
async fn two_writers_type_in_one_mermaid_source_and_an_agent_replaces_it() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (owner, material) = diagram(&env, "graph TD\n  A --> B").await;
    let room = format!("material:{material}:schema:1");
    let mut a = Client::open(server.port).await;
    let mut b = Client::open(server.port).await;
    assert_eq!(a.joined(&room, &token(&room, &owner, "write")).await, 1);
    assert_eq!(b.joined(&room, &token(&room, &owner, "write")).await, 1);
    assert!(a.settle(|c| c.source() == "graph TD\n  A --> B").await);
    assert!(b.settle(|c| c.source() == "graph TD\n  A --> B").await);

    // Both type before hearing the other.
    let from_a = a.type_source(18, " --> C");
    let from_b = b.type_source(0, "%% b\n");
    a.send(5, &sync(2, &from_a)).await;
    b.send(5, &sync(2, &from_b)).await;
    let merged = "%% b\ngraph TD\n  A --> B --> C";
    assert!(a.settle(|c| c.source() == merged).await, "{}", a.source());
    assert!(b.settle(|c| c.source() == merged).await, "{}", b.source());

    // The agent's ```mermaid fence, converted, replaces the block whole,
    // expecting the source both typed (Epo 2026-10-22).
    let rewritten = "flowchart LR\n  A --> B --> C";
    let operation = format!("op_{material}");
    let edit = serde_json::json!({
        "actorUserId": owner,
        "commands": [{
            "type": "replace_block",
            "blockId": "d1",
            "expectedText": merged,
            "blocks": [{
                "children": [{ "children": [{ "text": "" }], "type": "mermaid_caption" }],
                "id": "d2",
                "source": rewritten,
                "type": "mermaid",
            }],
        }],
        "operation": { "id": operation, "requestHash": "h1", "toolVersion": 1 },
        "room": room,
        "target": { "id": material, "kind": "material" },
    });
    let (status, receipt) = internal(server.port, "/internal/documents/edit", &edit).await;
    assert_eq!(status, 200, "{receipt}");
    assert!(
        a.settle(|c| c.source() == rewritten).await,
        "{}",
        a.source()
    );
    assert!(
        b.settle(|c| c.source() == rewritten).await,
        "{}",
        b.source()
    );
    let typed = a.type_source(rewritten.len() as u32, " --> D");
    a.send(5, &sync(2, &typed)).await;
    let both = "flowchart LR\n  A --> B --> C --> D";
    assert!(b.settle(|c| c.source() == both).await, "{}", b.source());

    let (status, answer) = internal(
        server.port,
        "/internal/documents/undo",
        &undo_step(&owner, &format!("u_{material}"), &material, &receipt),
    )
    .await;
    assert_eq!(status, 200, "{answer}");
    assert!(a.settle(|c| c.source() == merged).await, "{}", a.source());
    assert!(b.settle(|c| c.source() == merged).await, "{}", b.source());
}

// ---------------------------------------------------------- live note View

/// Security regression (live note View, Epo 2026-10-10): a signed-in viewer
/// watches a note live on a read channel. An editor's typing reaches it, its
/// write token is refused, and a write on its read channel closes the
/// channel and reaches neither the editor nor the stored rows. Fails with the
/// read-only check of `room.rs` removed.
#[tokio::test]
async fn a_viewer_watches_a_note_live_and_its_writes_never_land() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (owner, note) = note(&env, "watched").await;
    db(&env)
        .await
        .execute("UPDATE materials SET privacy='link' WHERE id=$1", &[&note])
        .await
        .expect("link share");
    let viewer = user(&env).await;
    redeem(&env, &note, &viewer).await;
    let room = format!("material:{note}:schema:1");

    let mut refused = Client::open(server.port).await;
    refused.join(&room, &token(&room, &viewer, "write")).await;
    let reason = text_payload(&refused.until(2).await.expect("refused"));
    assert_eq!(reason, "collaboration-read-only");

    let mut editor = Client::open(server.port).await;
    assert_eq!(
        editor.joined(&room, &token(&room, &owner, "write")).await,
        1
    );
    let mut watcher = Client::open(server.port).await;
    assert_eq!(
        watcher.joined(&room, &token(&room, &viewer, "read")).await,
        0
    );
    assert!(editor.settle(|c| c.block_text() == "watched").await);
    assert!(watcher.settle(|c| c.block_text() == "watched").await);
    editor.type_text(" live").await;
    assert!(
        watcher.settle(|c| c.block_text() == "watched live").await,
        "{}",
        watcher.block_text()
    );

    watcher.type_text(" forged").await;
    let closed = String::from_utf8_lossy(&watcher.until(4).await.expect("closed")).into_owned();
    assert!(closed.contains("read-only"), "{closed}");
    editor.type_text("!").await;
    assert!(
        editor.settle(|c| c.block_text() == "watched live!").await,
        "{}",
        editor.block_text()
    );
    // The editor's receipt answers once the store committed: no stored row
    // holds the viewer's write.
    let request = serde_json::json!({ "id": "r1", "type": "checkpoint-request" }).to_string();
    let mut payload = Vec::new();
    varbytes(&mut payload, request.as_bytes());
    editor.send(9, &payload).await;
    loop {
        let message = text_payload(&editor.until(9).await.expect("stateless"));
        if message.contains("checkpoint-persisted") {
            break;
        }
    }
    let client = db(&env).await;
    let mut stored = Vec::new();
    for sql in [
        "SELECT state AS bytes FROM material_yjs_documents WHERE material_id=$1",
        "SELECT update AS bytes FROM material_yjs_updates WHERE material_id=$1",
    ] {
        for row in client.query(sql, &[&note]).await.expect("rows") {
            stored.extend(row.get::<_, Vec<u8>>("bytes"));
        }
    }
    let stored = String::from_utf8_lossy(&stored);
    assert!(
        stored.contains(" live"),
        "the store holds the editor's typing"
    );
    assert!(
        !stored.contains("forged"),
        "the store holds the viewer's write"
    );
    assert!(!editor.block_text().contains("forged"));
}

// ------------------------------------------------------------- draft sends

/// POSTs a browser's stored drafts to `/drafts`, as the sweep in
/// `src/lib/editDrafts.ts` does: (status, JSON answer).
async fn send_drafts(
    port: u16,
    room: &str,
    token: Option<&str>,
    origin: Option<&str>,
    body: Vec<u8>,
) -> (u16, serde_json::Value) {
    send_drafts_over(port, room, token, origin, &[], body).await
}

/// `send_drafts` with more headers (a source's base, stored tokens, the
/// drafts' version: 1 unless given, none when given empty).
async fn send_drafts_over(
    port: u16,
    room: &str,
    token: Option<&str>,
    origin: Option<&str>,
    headers: &[(&str, &str)],
    body: Vec<u8>,
) -> (u16, serde_json::Value) {
    let mut request = reqwest::Client::new()
        .post(format!("http://127.0.0.1:{port}/drafts"))
        .header("content-type", "application/octet-stream")
        .header("x-capy-room", room)
        .header("x-capy-protocol", client_protocol().to_string())
        .body(body);
    if let Some(token) = token {
        request = request.bearer_auth(token);
    }
    if let Some(origin) = origin {
        request = request.header("origin", origin);
    }
    if !headers.iter().any(|(name, _)| *name == "x-capy-version") {
        request = request.header("x-capy-version", "1");
    }
    for (name, value) in headers.iter().filter(|(_, value)| !value.is_empty()) {
        request = request.header(*name, *value);
    }
    let response = request.send().await.expect("draft send");
    let status = response.status().as_u16();
    (
        status,
        response.json().await.unwrap_or(serde_json::Value::Null),
    )
}

/// What a closed tab's drafts hold: the document as `from` holds it, with
/// `edit` made after it by the same session (under its client id, which the
/// room recorded when it joined, Q213), merged into one update (the state row
/// and the updates after it).
fn drafted(from: &Doc, edit: impl FnOnce(&Doc)) -> Vec<u8> {
    let doc = Doc::with_options(ydoc::doc_options(from.client_id().get()));
    let state = from
        .transact()
        .encode_state_as_update_v1(&StateVector::default());
    doc.transact_mut()
        .apply_update(Update::decode_v1(&state).expect("state"))
        .expect("apply");
    edit(&doc);
    doc.transact()
        .encode_state_as_update_v1(&StateVector::default())
}

/// Appends `text` to a note's first block.
fn typed_into_note(text: &str) -> impl FnOnce(&Doc) + '_ {
    move |doc| {
        let root = doc.get_or_insert_text("content");
        let mut txn = doc.transact_mut();
        let block = root
            .diff(&txn, yrs::types::text::YChange::identity)
            .into_iter()
            .find_map(|chunk| match chunk.insert {
                yrs::Out::YXmlText(block) => Some(block),
                _ => None,
            })
            .expect("a block");
        let len = block.len(&txn);
        block.insert(&mut txn, len, text);
    }
}

/// A synced reader of `room`, whose document drafts are made from.
async fn synced(port: u16, room: &str, user: &str, text: &str) -> Client {
    let mut client = Client::open(port).await;
    client.joined(room, &token(room, user, "write")).await;
    assert!(
        client.settle(|c| c.block_text() == text).await,
        "{}",
        client.block_text()
    );
    client
}

/// The server's counters, read with the service secret `/metrics` requires.
async fn metrics_text(port: u16) -> String {
    reqwest::Client::new()
        .get(format!("http://127.0.0.1:{port}/metrics"))
        .header("x-collaboration-secret", SECRET)
        .send()
        .await
        .expect("metrics")
        .text()
        .await
        .expect("metrics text")
}

async fn active_rooms(port: u16) -> u64 {
    metrics_text(port)
        .await
        .lines()
        .find_map(|line| line.strip_prefix("capy_collaboration_active_rooms "))
        .and_then(|value| value.parse().ok())
        .expect("active rooms")
}

/// Trims asked for since the server started (`/metrics`).
async fn trim_requests(port: u16) -> u64 {
    metrics_text(port)
        .await
        .lines()
        .find_map(|line| line.strip_prefix("capy_collaboration_trim_requests_total "))
        .and_then(|value| value.parse().ok())
        .expect("trim requests")
}

/// A room's load asks for a trim once the room is loaded, so what the load
/// decoded and built and then dropped goes back (todo-collab-memory.md: a
/// loaded set or quiz held 2.5 times its document untrimmed). Fails if a
/// load leaves its freed memory to the next unload's trim.
#[tokio::test]
async fn a_room_load_asks_for_a_trim() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, material) = note(&env, "base").await;
    let room = format!("material:{material}:schema:1");
    let before = trim_requests(server.port).await;
    let _reader = synced(server.port, &room, &user, "base").await;
    assert!(trim_requests(server.port).await > before);
}

/// todo-collab-memory.md step 2: a no-room agent edit asks for a trim once
/// its document is built and dropped. Fails if the edit's freed memory is
/// left resident.
#[tokio::test]
async fn a_no_room_edit_asks_for_a_trim() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, material) = note(&env, "base").await;
    let before = trim_requests(server.port).await;
    let edit = note_edit(
        &user,
        &material,
        &format!("op_{material}"),
        serde_json::json!([{ "type": "replace_text", "blockId": "b1", "expectedText": "base", "text": "based" }]),
    );
    let (status, receipt) = internal(server.port, "/internal/documents/edit", &edit).await;
    assert_eq!(status, 200, "{receipt}");
    assert!(trim_requests(server.port).await > before);
}

/// The line of `/metrics` named `name` (with its labels), as a number.
async fn metric(port: u16, name: &str) -> u64 {
    metrics_text(port)
        .await
        .lines()
        .find_map(|line| line.strip_prefix(name)?.strip_prefix(' ')?.parse().ok())
        .unwrap_or_else(|| panic!("{name} in /metrics"))
}

/// todo-collab-memory.md admission (rules 1-4, decision 6 A): with used at
/// the share less the reserve, a JOIN that would load a room is refused
/// `collaboration-busy` while another client still joins a room already
/// loaded; a draft send that would load one answers 409 `busy` and a no-room
/// agent edit (it builds the stored document, review N4) 503
/// `collaboration_busy`; a question board's picture is admitted into the
/// reserve and refused past the share, as a markdown conversion's child
/// (charged at its cap), an agent's read and a replace-block command are
/// (short-lived builds, Epo 2026-12-11); once used falls,
/// the next load is admitted. Each refusal is counted by its path. Used is
/// the debug builds' `COLLABORATION_IT_MEMORY_USED_FILE`; a reading stands
/// 100 ms. (A fold asks no admission at all.) Fails if a full share loads a
/// room or refuses a loaded room's join, or a refusal answers otherwise.
#[tokio::test]
async fn a_full_memory_share_refuses_loads_but_not_loaded_rooms() {
    let Some(env) = env() else { return };
    let used = std::path::Path::new(env!("CARGO_TARGET_TMPDIR"))
        .join(format!("memory-used-{}", uuid_like()));
    let set_used = |mib: u64| std::fs::write(&used, (mib << 20).to_string()).expect("used");
    set_used(0);
    let server = start_configured(
        &env,
        env.api.as_deref(),
        &[
            ("COLLABORATION_MEMORY_SHARE_BYTES", "1073741824"),
            ("COLLABORATION_MEMORY_RESERVE_BYTES", "268435456"),
            (
                "COLLABORATION_IT_MEMORY_USED_FILE",
                used.to_str().expect("path"),
            ),
        ],
    )
    .await;
    let (user, loaded) = note(&env, "base").await;
    let loaded_room = format!("material:{loaded}:schema:1");
    let first = synced(server.port, &loaded_room, &user, "base").await;

    // 1 GiB less 256 MiB: no load fits beside 768 MiB used.
    set_used(768);
    tokio::time::sleep(Duration::from_millis(150)).await;
    let other = note_for(&env, &user, "other").await;
    let other_room = format!("material:{other}:schema:1");
    let mut refused = Client::open(server.port).await;
    refused
        .join(&other_room, &token(&other_room, &user, "write"))
        .await;
    let reason = text_payload(&refused.until(2).await.expect("refused"));
    assert_eq!(reason, "collaboration-busy");
    let second = synced(server.port, &loaded_room, &user, "base").await;
    let (status, answer) = send_drafts(
        server.port,
        &other_room,
        Some(&token(&other_room, &user, "write")),
        Some(ORIGIN),
        // Refused at its room's load, before its update is read.
        drafted(&first.doc, typed_into_note(" x")),
    )
    .await;
    assert_eq!(
        (status, answer["class"].as_str()),
        (409, Some("busy")),
        "{answer}"
    );
    let edit = note_edit(
        &user,
        &other,
        &format!("op_{other}"),
        serde_json::json!([{ "type": "replace_text", "blockId": "b1", "expectedText": "other", "text": "others" }]),
    );
    let (status, answer) = internal(server.port, "/internal/documents/edit", &edit).await;
    assert_eq!(
        (status, answer["code"].as_str()),
        (503, Some("collaboration_busy")),
        "{answer}"
    );
    assert_eq!(receipts_now(&env, &format!("op_{other}")).await, 0);

    // A picture's child, charged its 100 MiB cap, fits the reserve beside
    // 700 MiB used; past the share it is refused.
    set_used(700);
    tokio::time::sleep(Duration::from_millis(150)).await;
    let draw = serde_json::json!({ "picture": true });
    let (status, answer) = internal(server.port, "/internal/boards/question", &draw).await;
    assert_eq!(status, 200, "{answer}");
    set_used(1000);
    tokio::time::sleep(Duration::from_millis(150)).await;
    let (status, answer) = internal(server.port, "/internal/boards/question", &draw).await;
    assert_eq!(
        (status, answer["code"].as_str()),
        (503, Some("collaboration_busy")),
        "{answer}"
    );
    // The launch's markdown cap, 256 MiB, does not fit beside 1000 MiB.
    let markdown = serde_json::json!({ "markdown": ["# a"] });
    let (status, answer) = internal(server.port, "/internal/markdown/convert", &markdown).await;
    assert_eq!(
        (status, answer["code"].as_str()),
        (503, Some("collaboration_busy")),
        "{answer}"
    );
    // A small note's read or replace-block (0.5 MiB and a little) fits
    // beside 1000 MiB; with the whole share used, it does not.
    set_used(1024);
    tokio::time::sleep(Duration::from_millis(150)).await;
    let inspect = serde_json::json!({
        "actorUserId": user,
        "room": other_room,
        "target": { "id": other, "kind": "material" },
    });
    let (status, answer) = internal(server.port, "/internal/documents/inspect", &inspect).await;
    assert_eq!(
        (status, answer["code"].as_str()),
        (503, Some("collaboration_busy")),
        "{answer}"
    );
    let command = serde_json::json!({
        "actorUserId": user,
        "expectedBlock": { "type": "p", "id": "b1", "children": [{ "text": "other" }] },
        "materialId": other,
        "replacementBlock": { "type": "p", "id": "b1", "children": [{ "text": "replaced" }] },
        "room": other_room,
        "type": "replace-block",
    });
    let (status, answer) = internal(server.port, "/internal/commands", &command).await;
    assert_eq!(
        (status, answer["code"].as_str()),
        (503, Some("collaboration_busy")),
        "{answer}"
    );

    for (path, count) in [
        ("join", 1),
        ("drafts", 1),
        ("edit", 3),
        ("picture", 1),
        ("markdown", 1),
    ] {
        let name = format!("capy_collaboration_memory_refusals_total{{path=\"{path}\"}}");
        assert_eq!(metric(server.port, &name).await, count, "{path}");
    }
    assert_eq!(
        metric(server.port, "capy_collaboration_memory_used_bytes").await,
        1024 << 20
    );

    // Used falls: the next load is admitted.
    set_used(0);
    tokio::time::sleep(Duration::from_millis(150)).await;
    let _other = synced(server.port, &other_room, &user, "other").await;
    drop((first, second));
    let _ = std::fs::remove_file(&used);
}

/// A server whose memory share is 1 GiB with a 256 MiB reserve, its used
/// read from the returned file (bytes; the debug builds'
/// `COLLABORATION_IT_MEMORY_USED_FILE`), 0 to start.
async fn memory_server(env: &Env) -> (Server, std::path::PathBuf) {
    memory_server_at(env, env.api.as_deref()).await
}

/// [memory_server] asking the API at `api`.
async fn memory_server_at(env: &Env, api: Option<&str>) -> (Server, std::path::PathBuf) {
    let used = std::path::Path::new(env!("CARGO_TARGET_TMPDIR"))
        .join(format!("memory-used-{}", uuid_like()));
    std::fs::write(&used, "0").expect("used");
    let server = start_configured(
        env,
        api,
        &[
            ("COLLABORATION_MEMORY_SHARE_BYTES", "1073741824"),
            ("COLLABORATION_MEMORY_RESERVE_BYTES", "268435456"),
            (
                "COLLABORATION_IT_MEMORY_USED_FILE",
                used.to_str().expect("path"),
            ),
        ],
    )
    .await;
    (server, used)
}

/// A stand-in for the API's children route: it records each call's body and
/// answers every asset as the note's own (out of the trash), no sets.
async fn recording_children() -> (
    String,
    std::sync::Arc<std::sync::Mutex<Vec<serde_json::Value>>>,
) {
    let calls = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
    let recorded = calls.clone();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("listen");
    let url = format!("http://{}", listener.local_addr().expect("address"));
    let app = axum::Router::new().route(
        "/internal/collaboration/materials/{id}/children",
        axum::routing::post(move |axum::Json(body): axum::Json<serde_json::Value>| {
            let recorded = recorded.clone();
            async move {
                let assets: Vec<serde_json::Value> = body["assetIds"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .map(|id| serde_json::json!({ "id": id, "sourceId": id }))
                    .collect();
                recorded.lock().expect("calls").push(body);
                axum::Json(serde_json::json!({
                    "assets": assets,
                    "materials": [],
                    "storageRefused": false,
                }))
            }
        }),
    );
    tokio::spawn(async move { axum::serve(listener, app).await.expect("serve") });
    (url, calls)
}

/// Whether the children route was asked about `asset` within `within`.
async fn asked_about(
    calls: &std::sync::Mutex<Vec<serde_json::Value>>,
    asset: &str,
    within: Duration,
) -> bool {
    let deadline = tokio::time::Instant::now() + within;
    loop {
        let asked = calls.lock().expect("calls").iter().any(|body| {
            body["assetIds"]
                .as_array()
                .is_some_and(|ids| ids.iter().any(|id| id == asset))
        });
        if asked || tokio::time::Instant::now() >= deadline {
            return asked;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

/// A note holding an image of its own whose block a no-room agent edit
/// removed: (user, material, asset, the edit's receipt), no room loaded.
async fn removed_image(env: &Env, server: &Server) -> (String, String, String, serde_json::Value) {
    let (user, material) = note(env, "intro").await;
    let client = db(env).await;
    let asset = format!("asset_it_pass_{}", uuid_like());
    image_asset(&client, &user, &asset, &material).await;
    client
        .execute(
            "UPDATE materials SET content=$2 WHERE id=$1",
            &[
                &material,
                &serde_json::json!({ "schemaVersion": 1, "value": [
                    { "type": "p", "id": "b1", "children": [{ "text": "intro" }] },
                    image_block("img1", &asset),
                ] }),
            ],
        )
        .await
        .expect("content");
    let edit = note_edit(
        &user,
        &material,
        &format!("e_{material}"),
        serde_json::json!([{ "type": "remove_block", "blockId": "img1", "expectedText": "" }]),
    );
    let (status, receipt) = internal(server.port, "/internal/documents/edit", &edit).await;
    assert_eq!(status, 200, "{receipt}");
    assert_eq!(
        receipt["effect"]["undo"]["status"], "available",
        "{receipt}"
    );
    (user, material, asset, receipt)
}

/// Final review I1: a no-room Undo that brings an image back queues a
/// children pass, whose room load is short-lived work as the Undo's replay
/// is: with room loads full (used at the share less the reserve) the pass
/// still loads its room and asks the API about the image. Fails if the
/// pass's load is a room load (refused there and the pass dropped).
#[tokio::test]
async fn a_restore_pass_runs_while_room_loads_are_full() {
    let Some(env) = env() else { return };
    let (api, calls) = recording_children().await;
    let (server, used) = memory_server_at(&env, Some(&api)).await;
    let (user, material, asset, receipt) = removed_image(&env, &server).await;
    std::fs::write(&used, (768u64 << 20).to_string()).expect("used");
    tokio::time::sleep(Duration::from_millis(150)).await;
    let undo = undo_step(&user, &format!("u_{material}"), &material, &receipt);
    let (status, answer) = internal(server.port, "/internal/documents/undo", &undo).await;
    assert_eq!(status, 200, "{answer}");
    assert!(
        asked_about(&calls, &asset, Duration::from_secs(10)).await,
        "the pass never ran"
    );
    let _ = std::fs::remove_file(&used);
}

/// Final review I1: a children pass whose room load memory refuses even at
/// the whole share is kept and runs once memory frees. The Undo's replay
/// fits the share; the pass's load, its estimate grown by the Undo's row,
/// does not, and is counted; once used falls the pass loads its room and
/// asks the API about the image. Fails if a refused pass is dropped.
#[tokio::test]
async fn a_restore_pass_refused_at_the_full_share_runs_once_memory_frees() {
    let Some(env) = env() else { return };
    let (api, calls) = recording_children().await;
    let (server, used) = memory_server_at(&env, Some(&api)).await;
    let (user, material, asset, receipt) = removed_image(&env, &server).await;
    let stored: i64 = db(&env)
        .await
        .query_one(
            "SELECT octet_length(state)::bigint + log_bytes FROM material_yjs_documents WHERE material_id=$1",
            &[&material],
        )
        .await
        .expect("stored")
        .get(0);
    // The share less the Undo's estimate (0.5 MiB plus 26 times the stored
    // bytes), with 8 stored bytes to spare: the Undo's row is far larger.
    let undo_estimate = (1u64 << 20) / 2 + 26 * (stored as u64 + 8);
    std::fs::write(&used, ((1u64 << 30) - undo_estimate).to_string()).expect("used");
    tokio::time::sleep(Duration::from_millis(150)).await;
    let undo = undo_step(&user, &format!("u_{material}"), &material, &receipt);
    let (status, answer) = internal(server.port, "/internal/documents/undo", &undo).await;
    assert_eq!(status, 200, "{answer}");
    let refusals = "capy_collaboration_memory_refusals_total{path=\"edit\"}";
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    while metric(server.port, refusals).await != 1 {
        assert!(
            tokio::time::Instant::now() < deadline,
            "the pass's load was not refused"
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert!(!asked_about(&calls, &asset, Duration::ZERO).await);
    std::fs::write(&used, "0").expect("used");
    assert!(
        asked_about(&calls, &asset, Duration::from_secs(15)).await,
        "the refused pass never ran"
    );
    let _ = std::fs::remove_file(&used);
}

/// Epo 2026-12-11 (N9): the document an agent's read builds is short-lived
/// work, so with room loads full (used at the share less the reserve) an
/// agent still reads a note someone has open; past the whole share it is
/// refused 503 `collaboration_busy`. Fails if the read is admitted as a room
/// load (refused at the share less the reserve) or past the share.
#[tokio::test]
async fn an_agent_reads_an_open_note_while_room_loads_are_full() {
    let Some(env) = env() else { return };
    let (server, used) = memory_server(&env).await;
    let (user, material) = note(&env, "base").await;
    let room = format!("material:{material}:schema:1");
    let _editor = synced(server.port, &room, &user, "base").await;
    let inspect = serde_json::json!({
        "actorUserId": user,
        "room": room,
        "target": { "id": material, "kind": "material" },
    });
    std::fs::write(&used, (768u64 << 20).to_string()).expect("used");
    tokio::time::sleep(Duration::from_millis(150)).await;
    let (status, view) = internal(server.port, "/internal/documents/inspect", &inspect).await;
    assert_eq!(status, 200, "{view}");
    assert_eq!(view["blocks"][0]["text"], "base", "{view}");
    std::fs::write(&used, (1024u64 << 20).to_string()).expect("used");
    tokio::time::sleep(Duration::from_millis(150)).await;
    let (status, answer) = internal(server.port, "/internal/documents/inspect", &inspect).await;
    assert_eq!(
        (status, answer["code"].as_str()),
        (503, Some("collaboration_busy")),
        "{answer}"
    );
    let _ = std::fs::remove_file(&used);
}

/// Review N5: a room's load is admitted on its stored size before any row
/// is read, so a refused one takes no material lock and reads no rows:
/// with the stored note's row locked elsewhere, its JOIN is refused busy at
/// once. Fails if a refused load waits on the lock (it read its rows
/// before it asked).
#[tokio::test]
async fn a_refused_load_reads_no_rows_first() {
    let Some(env) = env() else { return };
    let (server, used) = memory_server(&env).await;
    let (user, material) = note(&env, "base").await;
    // Stored with no room loaded: a no-room agent edit writes it.
    let edit = note_edit(
        &user,
        &material,
        &format!("op_{material}"),
        serde_json::json!([{ "type": "replace_text", "blockId": "b1", "expectedText": "base", "text": "based" }]),
    );
    let (status, receipt) = internal(server.port, "/internal/documents/edit", &edit).await;
    assert_eq!(status, 200, "{receipt}");
    let mut holder = db(&env).await;
    let lock = holder.transaction().await.expect("transaction");
    lock.execute(
        "SELECT 1 FROM material_yjs_documents WHERE material_id=$1 FOR UPDATE",
        &[&material],
    )
    .await
    .expect("lock");
    std::fs::write(&used, (768u64 << 20).to_string()).expect("used");
    tokio::time::sleep(Duration::from_millis(150)).await;
    let room = format!("material:{material}:schema:1");
    let mut refused = Client::open(server.port).await;
    refused.join(&room, &token(&room, &user, "write")).await;
    let reason = text_payload(&refused.until(2).await.expect("refused at once"));
    assert_eq!(reason, "collaboration-busy");
    lock.rollback().await.expect("unlock");
    std::fs::write(&used, "0").expect("used");
    tokio::time::sleep(Duration::from_millis(150)).await;
    let _editor = synced(server.port, &room, &user, "based").await;
    let _ = std::fs::remove_file(&used);
}

/// Review N4: a quiz room's load replays its other document too, so its
/// estimate holds both documents' stored bytes. With room beside used for
/// the keys document's estimate alone, the keys room's load is refused
/// busy. Fails if the content document is left out of the estimate.
#[tokio::test]
async fn a_quiz_rooms_load_counts_both_its_documents() {
    let Some(env) = env() else { return };
    let (server, used) = memory_server(&env).await;
    let owner = user(&env).await;
    let quiz = quiz_material(&env, &owner, "private").await;
    let room = format!("material:{quiz}:schema:1");
    // Its first load stores both documents; the open room keeps them as
    // they are.
    let mut content = Client::open(server.port).await;
    content.joined(&room, &token(&room, &owner, "write")).await;
    assert!(
        content
            .settle(|c| map_at(&c.doc, &["questions", "q2"]).is_some())
            .await
    );
    let keys_bytes: i64 = db(&env)
        .await
        .query_one(
            "SELECT octet_length(state)::bigint + log_bytes FROM material_yjs_keys WHERE material_id=$1",
            &[&quiz],
        )
        .await
        .expect("keys")
        .get(0);
    // 1 GiB less the 256 MiB reserve, less the keys document's estimate
    // (0.5 MiB plus 26 times its bytes).
    let keys_estimate = (1u64 << 20) / 2 + 26 * keys_bytes as u64;
    std::fs::write(&used, ((768u64 << 20) - keys_estimate).to_string()).expect("used");
    tokio::time::sleep(Duration::from_millis(150)).await;
    let keys_room = format!("keys:{quiz}:schema:1");
    let mut keys = Client::open(server.port).await;
    keys.join(&keys_room, &token(&keys_room, &owner, "write"))
        .await;
    let reason = text_payload(&keys.until(2).await.expect("refused"));
    assert_eq!(reason, "collaboration-busy");
    drop(content);
    let _ = std::fs::remove_file(&used);
}

/// Security regression (Q236, r2 N3): a draft send writes under an id bound
/// to a live channel of its user (the tab, still joined, never wrote), and
/// its write records the id. Fails if such a send is refused or records
/// nothing.
#[tokio::test]
async fn a_draft_send_reaches_the_open_editor_and_answers_once_stored() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, material) = note(&env, "base").await;
    let room = format!("material:{material}:schema:1");
    let mut editor = synced(server.port, &room, &user, "base").await;
    let drafts = drafted(&editor.doc, typed_into_note(" offline"));
    let (status, receipt) = send_drafts(
        server.port,
        &room,
        Some(&token(&room, &user, "write")),
        Some(ORIGIN),
        drafts,
    )
    .await;
    assert_eq!(status, 200, "{receipt}");
    assert_eq!(receipt["type"], "checkpoint-persisted");
    assert_eq!(receipt["room"], room.as_str());
    // The answer came after the store: the row is there at once.
    let rows: i64 = db(&env)
        .await
        .query_one(
            "SELECT count(*) FROM material_yjs_updates WHERE material_id=$1",
            &[&material],
        )
        .await
        .expect("rows")
        .get(0);
    assert!(rows >= 1);
    // The open editor receives it live.
    assert!(
        editor.settle(|c| c.block_text() == "base offline").await,
        "{}",
        editor.block_text()
    );
    assert!(
        id_rows_reach(&env, &room, editor.id(), 1).await,
        "the draft's write records the tab's id"
    );
}

#[tokio::test]
async fn a_draft_send_loads_an_unloaded_room_which_unloads_after_its_store() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, material) = note(&env, "base").await;
    let room = format!("material:{material}:schema:1");
    let (drafts, id) = {
        let reader = synced(server.port, &room, &user, "base").await;
        (drafted(&reader.doc, typed_into_note(" sent")), reader.id())
    };
    // The tab's room unloads (nothing to store); the send loads it again.
    for _ in 0..50 {
        if active_rooms(server.port).await == 0 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert_eq!(active_rooms(server.port).await, 0);
    // The tab's id is its user's, as a first accepted write would have
    // recorded it (Q236).
    db(&env)
        .await
        .execute(
            "INSERT INTO material_yjs_client_ids (material_id, document, client_id, user_id)
             VALUES ($1, 'content', $2, $3)",
            &[&material, &(id as i64), &user],
        )
        .await
        .expect("record the id");
    let (status, receipt) = send_drafts(
        server.port,
        &room,
        Some(&token(&room, &user, "write")),
        Some(ORIGIN),
        drafts,
    )
    .await;
    assert_eq!(status, 200, "{receipt}");
    for _ in 0..50 {
        if active_rooms(server.port).await == 0 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert_eq!(active_rooms(server.port).await, 0, "the room unloads");
    // Reopened from storage.
    synced(server.port, &room, &user, "base sent").await;
}

/// Refusals a draft send answers with their class; the browser keeps the
/// rows, refused ones marked for the next open.
/// Security regression (Q213): stored drafts under a client id nobody was
/// assigned (a tab from before the binding, or a forged one) are refused as
/// `unassigned` (409, Epo 2026-10-24), which the page does not send again,
/// and the room keeps nothing of them.
/// Fails if a draft send may write under any client id.
#[tokio::test]
async fn a_draft_under_a_client_id_nobody_was_assigned_is_refused() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, material) = note(&env, "base").await;
    let room = format!("material:{material}:schema:1");
    let reader = synced(server.port, &room, &user, "base").await;
    let stray = Doc::with_options(ydoc::doc_options(fresh_client_id()));
    let state = reader
        .doc
        .transact()
        .encode_state_as_update_v1(&StateVector::default());
    stray
        .transact_mut()
        .apply_update(Update::decode_v1(&state).expect("state"))
        .expect("apply");
    let (status, answer) = send_drafts(
        server.port,
        &room,
        Some(&token(&room, &user, "write")),
        Some(ORIGIN),
        drafted(&stray, typed_into_note(" stray")),
    )
    .await;
    assert_eq!(
        (status, answer["class"].as_str()),
        (409, Some("unassigned")),
        "{answer}"
    );
    synced(server.port, &room, &user, "base").await;
}

/// Security regression (Epo 2026-10-24, Q288): a closed tab whose edits
/// never reached the room (its id recorded for no one) has its drafts
/// accepted from another page under its old id when the send presents the
/// tab's stored token, and the write records the id. A token issued more
/// than 7 days ago, another user's token offering the id, and the user's own
/// token offering an id recorded to another user grant nothing: the drafts
/// are refused as `unassigned`. Fails if stored tokens are ignored, or if
/// any of those re-grants an id.
#[tokio::test]
async fn drafts_of_a_closed_tab_go_in_under_its_id_with_its_stored_token() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (owner, editor, room) = shared_note(&env, "base").await;
    // The other user's session wrote: its id is recorded to them.
    let mut theirs = synced(server.port, &room, &editor, "base").await;
    theirs.type_text("-e").await;
    theirs.until(6).await.expect("ack");
    let their_id = theirs.id();
    assert!(id_rows_reach(&env, &room, their_id, 1).await);
    let stolen = drafted(&theirs.doc, typed_into_note(" stolen"));
    drop(theirs);
    let id = fresh_client_id();
    let stored = token_offering(&room, &owner, "write", id);
    let mut tab = Client::open(server.port).await;
    assert_eq!(tab.joined(&room, &stored).await, 1);
    assert_eq!(tab.id(), id);
    assert!(tab.settle(|c| c.block_text() == "base-e").await);
    // Typed offline, then closed with its edits unsent.
    let drafts = drafted(&tab.doc, typed_into_note(" offline"));
    tab.leave(true).await;
    drop(tab);
    wait_unloaded(server.port).await;
    let fresh = token(&room, &owner, "write");
    let send = |grant: String, body: Vec<u8>| {
        let (room, fresh) = (room.clone(), fresh.clone());
        async move {
            send_drafts_over(
                server.port,
                &room,
                Some(&fresh),
                Some(ORIGIN),
                &[("x-capy-grants", &grant)],
                body,
            )
            .await
        }
    };
    let week = 7 * 24 * 60 * 60;
    for (grant, body, case) in [
        (
            token_issued(&room, &owner, id, week + 60),
            drafts.clone(),
            "over 7 days old",
        ),
        (
            token_offering(&room, &editor, "write", id),
            drafts.clone(),
            "another user's token",
        ),
        (
            token_offering(&room, &owner, "write", their_id),
            stolen,
            "an id recorded to another user",
        ),
    ] {
        let (status, answer) = send(grant, body).await;
        assert_eq!(
            (status, answer["class"].as_str()),
            (409, Some("unassigned")),
            "{case}: {answer}"
        );
    }
    assert_eq!(id_rows(&env, &room, id).await, 0);
    let (status, answer) = send(stored, drafts).await;
    assert_eq!(status, 200, "{answer}");
    assert!(
        id_rows_reach(&env, &room, id, 1).await,
        "the id is recorded"
    );
    synced(server.port, &room, &owner, "base-e offline").await;
}

#[tokio::test]
async fn draft_sends_are_refused_with_their_class() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, material) = note(&env, "base").await;
    let room = format!("material:{material}:schema:1");
    let reader = synced(server.port, &room, &user, "base").await;
    let write = token(&room, &user, "write");
    let send = |body: Vec<u8>| send_drafts(server.port, &room, Some(&write), Some(ORIGIN), body);

    // Over the content limit: refused at admission, as a socket writer's.
    let (status, answer) = send(drafted(
        &reader.doc,
        typed_into_note(&"x".repeat(2_200_000)),
    ))
    .await;
    assert_eq!(
        (status, answer["class"].as_str()),
        (422, Some("limit")),
        "{answer}"
    );

    // Needs content the room does not hold (a channel would resync).
    let (status, answer) = send(unplaceable(reader.id())).await;
    assert_eq!(
        (status, answer["class"].as_str()),
        (409, Some("unheld")),
        "{answer}"
    );

    // Another lineage: a token for the next schema, and a schema the note
    // moved past.
    let next = format!("material:{material}:schema:2");
    let (status, answer) = send_drafts(
        server.port,
        &room,
        Some(&token(&next, &user, "write")),
        Some(ORIGIN),
        drafted(&reader.doc, typed_into_note("!")),
    )
    .await;
    assert_eq!(
        (status, answer["class"].as_str()),
        (409, Some("lineage")),
        "{answer}"
    );
    drop(reader);
    db(&env)
        .await
        .execute(
            "UPDATE material_yjs_documents SET room_schema=2 WHERE material_id=$1",
            &[&material],
        )
        .await
        .expect("move the lineage");
    let (status, answer) = send(vec![0, 0]).await;
    assert_eq!(
        (status, answer["class"].as_str()),
        (409, Some("lineage")),
        "{answer}"
    );
    // The browser hears the class alone (REVIEW1 S5); the server counts each.
    assert_eq!(answer, serde_json::json!({ "class": "lineage" }));
    let metrics = metrics_text(server.port).await;
    for (class, count) in [
        ("limit", 1),
        ("unheld", 1),
        ("lineage", 2),
        ("permission", 0),
    ] {
        let line = format!("capy_collaboration_draft_refusals_total{{class=\"{class}\"}} {count}");
        assert!(
            metrics.lines().any(|known| known == line),
            "{line} in {metrics}"
        );
    }
}

/// Typing into a block someone deleted since (Q237, Q443, Q444, Q446): yrs
/// drops a deleted block's contents, so a closed tab's drafts typing after
/// its letters name collected history and are answered late (409 `late`,
/// counted), and the tab's late merge (the late-merge crate, as the browser
/// runs it) reports the block as hidden, which the editor keeps as
/// hidden-typing pieces; drafts that name only the deleted block itself
/// (typing into an empty block) are refused `hidden` (409, counted). The
/// same typing over a connected tab's socket is admitted as plain Yjs admits
/// it and goes with the block: no `collaboration-late`, nothing of it in the
/// room's text, and the tab converges with a fresh one. Fails if drafts into
/// a deleted block are admitted or answered hidden, the hidden class goes, or
/// a connected tab's typing there is answered late.
#[tokio::test]
async fn typing_into_a_deleted_block_is_late_as_drafts_and_plain_yjs_live() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, material) = note(&env, "base").await;
    let room = format!("material:{material}:schema:1");
    let mut peer = synced(server.port, &room, &user, "base").await;
    peer.insert_blocks(
        1,
        &[
            serde_json::json!({ "type": "p", "id": "empty", "children": [{ "text": "" }] }),
            serde_json::json!({ "type": "p", "id": "second", "children": [{ "text": "second" }] }),
        ],
    )
    .await;
    assert!(peer.until(6).await.is_some(), "the peer's ack");
    let mut writer = synced(server.port, &room, &user, "base").await;
    assert!(writer.settle(|c| c.block("second").is_some()).await);
    let mut other = synced(server.port, &room, &user, "base").await;
    assert!(other.settle(|c| c.block("second").is_some()).await);
    let deleted = {
        let root = writer.doc.get_or_insert_text("content");
        let txn = writer.doc.transact();
        root.diff(&txn, yrs::types::text::YChange::identity)
            .into_iter()
            .find_map(|chunk| match chunk.insert {
                yrs::Out::YXmlText(block) => {
                    let branch =
                        yrs::branch::BranchPtr::from(block.as_ref() as &yrs::branch::Branch);
                    branch.item().map(|item| *item.id())
                }
                _ => None,
            })
            .expect("the first block")
    };
    // Typed while offline: after "base", and into the empty block (naming
    // only that block); the peer then deletes both blocks.
    let named = drafted(&writer.doc, typed_into_note(" hidden"));
    let block_only = drafted(&other.doc, typed_into_block_start(1, "x"));
    peer.write(|doc| {
        let root = doc.get_or_insert_text("content");
        root.remove_range(&mut doc.transact_mut(), 0, 2);
    })
    .await;
    assert!(peer.until(6).await.is_some(), "the peer's ack");

    let write = token(&room, &user, "write");
    let (status, answer) = send_drafts(
        server.port,
        &room,
        Some(&write),
        Some(ORIGIN),
        named.clone(),
    )
    .await;
    assert_eq!(
        (status, answer["class"].as_str()),
        (409, Some("late")),
        "{answer}"
    );
    let (status, answer) =
        send_drafts(server.port, &room, Some(&write), Some(ORIGIN), block_only).await;
    assert_eq!(
        (status, answer["class"].as_str()),
        (409, Some("hidden")),
        "{answer}"
    );
    let metrics = metrics_text(server.port).await;
    for class in ["late", "hidden"] {
        let line = format!("capy_collaboration_draft_refusals_total{{class=\"{class}\"}} 1");
        assert!(
            metrics.lines().any(|known| known == line),
            "{line} in {metrics}"
        );
    }
    let fresh = synced(server.port, &room, &user, "second").await;
    for id in [writer.id(), other.id()] {
        assert_eq!(
            fresh
                .doc
                .transact()
                .state_vector()
                .get(&yrs::block::ClientID::new(id)),
            0,
            "nothing of the drafts is stored"
        );
    }
    // Live (Q446): the same typing over the writer's socket is admitted and
    // goes with the block.
    writer.send(5, &sync(2, &named)).await;
    assert!(writer.until(6).await.is_some(), "the typing's ack");
    assert!(
        writer.settle(|c| c.block_text() == "second").await,
        "{}",
        writer.block_text()
    );
    persisted(&mut writer, "live").await;
    let later = synced(server.port, &room, &user, "second").await;
    let value = |c: &Client| notes::plate::value(&c.doc.transact()).expect("the value");
    assert_eq!(value(&later), value(&writer));
    let text = serde_json::to_string(&value(&later)).expect("json");
    assert!(!text.contains("hidden"), "{text}");
    // The late merge keeps the typing in the deleted block's tombstone and
    // reports that block hidden: the editor's hidden-typing pieces.
    let current = fresh
        .doc
        .transact()
        .encode_state_as_update_v1(&StateVector::default());
    let merged = late_merge::merge(&named, &current).expect("the late merge");
    assert_eq!(merged.hidden, vec![deleted]);
}

/// Inserts `text` at the start of the note's top-level block `index`.
fn typed_at_start(doc: &Doc, index: usize, text: &str) {
    let root = doc.get_or_insert_text("content");
    let mut txn = doc.transact_mut();
    let block = root
        .diff(&txn, yrs::types::text::YChange::identity)
        .into_iter()
        .filter_map(|chunk| match chunk.insert {
            yrs::Out::YXmlText(block) => Some(block),
            _ => None,
        })
        .nth(index)
        .expect("the block");
    block.insert(&mut txn, 0, text);
}

/// [typed_at_start] as a [drafted] edit.
fn typed_into_block_start(index: usize, text: &str) -> impl FnOnce(&Doc) + '_ {
    move |doc| typed_at_start(doc, index, text)
}

/// Security regression (drafts-send S1): a draft send writes only with the
/// editor's write token for a note its user may edit, from an allowed origin.
#[tokio::test]
async fn a_draft_send_needs_write_access_to_the_document() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, material) = note(&env, "base").await;
    let (stranger, _) = note(&env, "other").await;
    let room = format!("material:{material}:schema:1");
    let reader = synced(server.port, &room, &user, "base").await;
    let drafts = drafted(&reader.doc, typed_into_note(" forged"));
    let port = server.port;
    let refused = |token: Option<String>, origin: Option<&'static str>| {
        let (drafts, room) = (drafts.clone(), room.clone());
        async move { send_drafts(port, &room, token.as_deref(), origin, drafts).await }
    };
    // A read-only token, another user's, none, and a bad signature.
    for token in [
        Some(token(&room, &user, "read")),
        Some(token(&room, &stranger, "write")),
        None,
        Some(format!("{}x", token(&room, &user, "write"))),
    ] {
        let (status, answer) = refused(token, Some(ORIGIN)).await;
        assert_eq!(
            (status, answer["class"].as_str()),
            (403, Some("permission")),
            "{answer}"
        );
    }
    // A page of another origin, or none.
    for origin in [Some("http://elsewhere.test"), None] {
        let (status, _) = refused(Some(token(&room, &user, "write")), origin).await;
        assert_eq!(status, 403);
    }
    // Nothing reached the note.
    tokio::time::sleep(Duration::from_millis(300)).await;
    let rows: i64 = db(&env)
        .await
        .query_one(
            "SELECT count(*) FROM material_yjs_updates WHERE material_id=$1",
            &[&material],
        )
        .await
        .expect("rows")
        .get(0);
    assert_eq!(rows, 0);
}

/// Security regression (drafts-send S2): crafted draft bodies are refused
/// before anything reaches the room's document: not an update, past a
/// writer's 4 MiB sync cap, writing the server's contributor markers, or
/// panicking the decoder, which costs neither the process nor the room.
#[tokio::test]
async fn crafted_draft_bodies_are_refused_and_the_room_survives() {
    use yrs::Map;
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, material) = note(&env, "base").await;
    let room = format!("material:{material}:schema:1");
    let reader = synced(server.port, &room, &user, "base").await;
    let write = token(&room, &user, "write");
    let send = |body: Vec<u8>| send_drafts(server.port, &room, Some(&write), Some(ORIGIN), body);
    for (body, status, class) in [
        (b"not an update".to_vec(), 400, "malformed"),
        // The debug build's stand-in for an update that panics yrs.
        (b"capy-it-panic".to_vec(), 400, "malformed"),
        (vec![0u8; 4 * 1024 * 1024 + 1], 413, "too_large"),
        (
            drafted(&reader.doc, |doc| {
                doc.get_or_insert_map(ydoc::CONTRIBUTORS_ROOT).insert(
                    &mut doc.transact_mut(),
                    "forged",
                    "someone else",
                );
            }),
            400,
            "malformed",
        ),
    ] {
        let (got, answer) = send(body).await;
        assert_eq!(
            (got, answer["class"].as_str()),
            (status, Some(class)),
            "{answer}"
        );
    }
    // Review r2 N2: an unreadable version is refused, not taken as none;
    // audit N1: so are a missing one and 0 (a new tab's, never late), which
    // no browser sends (a group's rows are made at version 1 or later).
    // "" leaves the header out (`send_drafts_over` sends none for it).
    for version in ["seven", "", "0"] {
        let (got, answer) = send_drafts_over(
            server.port,
            &room,
            Some(&write),
            Some(ORIGIN),
            &[("x-capy-version", version)],
            drafted(&reader.doc, typed_into_note(" late")),
        )
        .await;
        assert_eq!(
            (got, answer["class"].as_str()),
            (400, Some("malformed")),
            "{version:?}: {answer}"
        );
    }
    // The room still takes a writer's drafts.
    let (status, answer) = send(drafted(&reader.doc, typed_into_note(" kept"))).await;
    assert_eq!(status, 200, "{answer}");
}

#[tokio::test]
async fn a_text_source_draft_send_applies_and_answers_once_checkpointed() {
    let Some(env) = env() else { return };
    let gateway = gateway(&env).await;
    let server = start_with(&env, Some(&gateway.url)).await;
    let (user, file) = text_file(&env, &gateway, "hello").await;
    let room = format!("source:{file}:epoch:1");
    let mut editor = Client::open(server.port).await;
    assert_eq!(editor.joined(&room, &token(&room, &user, "write")).await, 1);
    assert!(
        editor.settle(|c| source_text(c) == "hello").await,
        "{}",
        source_text(&editor)
    );
    let drafts = drafted(&editor.doc, |doc| {
        let text = doc.get_or_insert_text("source");
        let mut txn = doc.transact_mut();
        let end = text.len(&txn);
        text.insert(&mut txn, end, " world");
    });
    let (status, receipt) = send_drafts(
        server.port,
        &room,
        Some(&token(&room, &user, "write")),
        Some(ORIGIN),
        drafts,
    )
    .await;
    assert_eq!(status, 200, "{receipt}");
    let rows: i64 = db(&env)
        .await
        .query_one(
            "SELECT count(*) FROM source_document_updates WHERE file_id=$1",
            &[&file],
        )
        .await
        .expect("rows")
        .get(0);
    assert_eq!(rows, 1);
    assert!(
        editor.settle(|c| source_text(c) == "hello world").await,
        "{}",
        source_text(&editor)
    );
}

/// Rows recording `id` for the document of `room` (a material's content or
/// a source file's).
async fn id_rows(env: &Env, room: &str, id: u64) -> i64 {
    let (query, document) = match room.split(':').next() {
        Some("source") => (
            "SELECT count(*) FROM source_document_client_ids WHERE file_id=$1 AND client_id=$2",
            room.split(':').nth(1).expect("a file"),
        ),
        _ => (
            "SELECT count(*) FROM material_yjs_client_ids WHERE material_id=$1 AND client_id=$2",
            material_of(room),
        ),
    };
    db(env)
        .await
        .query_one(query, &[&document, &(id as i64)])
        .await
        .expect("count")
        .get(0)
}

/// Waits for `id`'s rows to reach `want` (rows are written off the room's
/// task).
async fn id_rows_reach(env: &Env, room: &str, id: u64, want: i64) -> bool {
    for _ in 0..50 {
        if id_rows(env, room, id).await == want {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    false
}

async fn wait_unloaded(port: u16) {
    for _ in 0..50 {
        if active_rooms(port).await == 0 {
            return;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    panic!("the room did not unload");
}

/// The browser's preflight before a send: only an allowed origin hears the
/// headers a send uses, for long enough that one preflight covers a sweep
/// (the room travels in a header, so the URL is the same for every document).
#[tokio::test]
async fn a_draft_preflight_answers_an_allowed_origin_alone() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let preflight = |origin: &'static str| {
        reqwest::Client::new()
            .request(
                reqwest::Method::OPTIONS,
                format!("http://127.0.0.1:{}/drafts", server.port),
            )
            .header("origin", origin)
            .header("access-control-request-method", "POST")
            .header(
                "access-control-request-headers",
                "authorization,content-type,x-capy-room,x-capy-base,x-capy-protocol",
            )
            .send()
    };
    let allowed = preflight(ORIGIN).await.expect("preflight");
    assert_eq!(allowed.status().as_u16(), 204);
    let header = |name: &str| {
        allowed
            .headers()
            .get(name)
            .and_then(|value| value.to_str().ok())
            .unwrap_or_default()
            .to_owned()
    };
    assert_eq!(header("access-control-allow-origin"), ORIGIN);
    assert_eq!(header("access-control-allow-methods"), "POST");
    for name in [
        "authorization",
        "content-type",
        "x-capy-room",
        "x-capy-base",
        "x-capy-protocol",
        "x-capy-grants",
        "x-capy-version",
    ] {
        assert!(
            header("access-control-allow-headers").contains(name),
            "{name}"
        );
    }
    assert!(
        header("access-control-max-age")
            .parse::<u64>()
            .is_ok_and(|age| age > 0)
    );
    let other = preflight("http://elsewhere.test").await.expect("preflight");
    assert_eq!(other.status().as_u16(), 403);
    assert!(other.headers().get("access-control-allow-origin").is_none());
}

/// Security regression (drafts-send REVIEW1 S2): a send is refused while a
/// publication holds a source room's eviction lease, also when its body
/// arrives only after the lease was taken (the JOIN checks ran before).
#[tokio::test]
async fn a_draft_send_is_refused_while_an_eviction_lease_is_held() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let Some(env) = env() else { return };
    let gateway = gateway(&env).await;
    let server = start_with(&env, Some(&gateway.url)).await;
    let (user, file) = text_file(&env, &gateway, "hello").await;
    let room = format!("source:{file}:epoch:1");
    let drafts = {
        let mut writer = Client::open(server.port).await;
        assert_eq!(writer.joined(&room, &token(&room, &user, "write")).await, 1);
        assert!(writer.settle(|c| source_text(c) == "hello").await);
        drafted(&writer.doc, |doc| {
            let text = doc.get_or_insert_text("source");
            let mut txn = doc.transact_mut();
            text.insert(&mut txn, 5, " late");
        })
    };
    wait_unloaded(server.port).await;
    let write = token(&room, &user, "write");
    let redis = redis::Client::open(env.redis.as_str()).expect("redis");
    let mut connection = redis
        .get_multiplexed_async_connection()
        .await
        .expect("redis connection");
    let lease = format!("capy:collaboration:evicting:{room}");
    let take = || {
        redis::cmd("SET")
            .arg(&lease)
            .arg("it")
            .arg("PX")
            .arg(60_000)
            .clone()
    };
    let _: () = take().query_async(&mut connection).await.expect("lease");
    let (status, answer) = send_drafts(
        server.port,
        &room,
        Some(&write),
        Some(ORIGIN),
        drafts.clone(),
    )
    .await;
    assert_eq!(
        (status, answer["class"].as_str()),
        (503, Some("unavailable")),
        "{answer}"
    );
    let _: i64 = redis::cmd("DEL")
        .arg(&lease)
        .query_async(&mut connection)
        .await
        .expect("release");
    // A slow body: the checks pass, then the lease is taken before it ends.
    let mut stream = TcpStream::connect(("127.0.0.1", server.port))
        .await
        .expect("connect");
    let head = format!(
        "POST /drafts HTTP/1.1\r\nHost: 127.0.0.1\r\nOrigin: {ORIGIN}\r\nAuthorization: Bearer {write}\r\nX-Capy-Room: {room}\r\nX-Capy-Protocol: {}\r\nContent-Type: application/octet-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        client_protocol(),
        drafts.len()
    );
    stream.write_all(head.as_bytes()).await.expect("head");
    stream.write_all(&drafts[..1]).await.expect("first byte");
    tokio::time::sleep(Duration::from_millis(1500)).await;
    let _: () = take().query_async(&mut connection).await.expect("lease");
    stream.write_all(&drafts[1..]).await.expect("rest");
    let mut response = String::new();
    stream
        .read_to_string(&mut response)
        .await
        .expect("response");
    let _: i64 = redis::cmd("DEL")
        .arg(&lease)
        .query_async(&mut connection)
        .await
        .expect("release");
    assert!(response.starts_with("HTTP/1.1 503"), "{response}");
    assert!(
        response.contains(r#"{"class":"unavailable"}"#),
        "{response}"
    );
    let rows: i64 = db(&env)
        .await
        .query_one(
            "SELECT count(*) FROM source_document_updates WHERE file_id=$1",
            &[&file],
        )
        .await
        .expect("rows")
        .get(0);
    assert_eq!(rows, 0, "nothing was stored");
}

/// An Office file over the engine tests' `lesson.<format>` fixture (docx or
/// pptx), owned by a fresh user; returns (user, file, the base's SHA-256).
async fn office_file(env: &Env, gateway: &Gateway, format: &str) -> (String, String, String) {
    office_file_named(env, gateway, format, "f_it").await
}

/// [office_file] with an id starting with `prefix` (a debug hook).
async fn office_file_named(
    env: &Env,
    gateway: &Gateway,
    format: &str,
    prefix: &str,
) -> (String, String, String) {
    office_file_of(env, gateway, format, prefix, lesson(format)).await
}

/// The engine tests' `lesson.<format>` fixture.
fn lesson(format: &str) -> Vec<u8> {
    std::fs::read(format!(
        "{}/../../../e2e/fixtures/files/basic/lesson.{format}",
        env!("CARGO_MANIFEST_DIR")
    ))
    .expect("the Office fixture")
}

/// [office_file_named] over `bytes`.
async fn office_file_of(
    env: &Env,
    gateway: &Gateway,
    format: &str,
    prefix: &str,
    bytes: Vec<u8>,
) -> (String, String, String) {
    let client = db(env).await;
    let suffix = uuid_like();
    let (user, workspace, file) = (
        format!("u_it_{suffix}"),
        format!("ws_it_{suffix}"),
        format!("{prefix}_{suffix}"),
    );
    client
        .execute("INSERT INTO users (id, name) VALUES ($1, 'IT')", &[&user])
        .await
        .expect("user");
    client
        .execute(
            "INSERT INTO workspaces (id,user_id,name,privacy) VALUES ($1,$2,'IT','private')",
            &[&workspace, &user],
        )
        .await
        .expect("workspace");
    let sha: String = {
        use sha2::Digest;
        sha2::Sha256::digest(&bytes)
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect()
    };
    client
        .execute(
            "INSERT INTO files (id,workspace_id,user_id,name,kind,size_bytes,status,blob_path) VALUES ($1,$2,$3,'it.'||$5,$5,$4,'ready','p/'||$1)",
            &[&file, &workspace, &user, &(bytes.len() as i64), &format],
        )
        .await
        .expect("file");
    client
        .execute(
            "INSERT INTO source_documents (file_id,user_id,format,base_revision,base_blob_path,base_source_sha256) VALUES ($1,$2,$4,1,'p/'||$1,$3)",
            &[&file, &user, &sha, &format],
        )
        .await
        .expect("source document");
    gateway
        .blobs
        .lock()
        .expect("blobs")
        .insert(file.clone(), bytes);
    (user, file, sha)
}

/// `zip` with one more entry, stored, of zeros, so the file is `total` bytes:
/// a base that leaves its room little growth, the export cap less the base
/// (Epo 2026-10-17).
fn padded_zip(zip: &[u8], total: usize) -> Vec<u8> {
    const NAME: &[u8] = b"customXml/pad.dat";
    let u16_at = |at: usize| u16::from_le_bytes([zip[at], zip[at + 1]]);
    let u32_at = |at: usize| u32::from_le_bytes([zip[at], zip[at + 1], zip[at + 2], zip[at + 3]]);
    let end = zip
        .windows(4)
        .rposition(|window| window == [0x50, 0x4b, 0x05, 0x06])
        .expect("the end of the central directory");
    let entries = u16_at(end + 10) + 1;
    let (listed, listing) = (u32_at(end + 12) as usize, u32_at(end + 16) as usize);
    let pad = vec![0u8; total - zip.len() - (30 + 46 + 2 * NAME.len())];
    let mut crc = flate2::Crc::new();
    crc.update(&pad);
    let size = (pad.len() as u32).to_le_bytes();
    // Version 2.0, no flags, stored, 1980-01-01, the CRC and both sizes.
    let header: Vec<u8> = [
        &20u16.to_le_bytes()[..],
        &[0, 0, 0, 0, 0, 0, 0x21, 0],
        &crc.sum().to_le_bytes(),
        &size,
        &size,
        &(NAME.len() as u16).to_le_bytes(),
        &[0, 0],
    ]
    .concat();
    let mut out = zip[..listing].to_vec();
    let local = out.len() as u32;
    out.extend_from_slice(&[0x50, 0x4b, 0x03, 0x04]);
    out.extend_from_slice(&header);
    out.extend_from_slice(NAME);
    out.extend_from_slice(&pad);
    let directory = out.len() as u32;
    out.extend_from_slice(&zip[listing..listing + listed]);
    out.extend_from_slice(&[0x50, 0x4b, 0x01, 0x02, 20, 0]);
    out.extend_from_slice(&header);
    // No comment, disk 0, no attributes, then the entry's offset.
    out.extend_from_slice(&[0; 10]);
    out.extend_from_slice(&local.to_le_bytes());
    out.extend_from_slice(NAME);
    out.extend_from_slice(&[0x50, 0x4b, 0x05, 0x06, 0, 0, 0, 0]);
    out.extend_from_slice(&entries.to_le_bytes());
    out.extend_from_slice(&entries.to_le_bytes());
    out.extend_from_slice(&((listed + 46 + NAME.len()) as u32).to_le_bytes());
    out.extend_from_slice(&directory.to_le_bytes());
    out.extend_from_slice(&[0, 0]);
    assert_eq!(out.len(), total);
    out
}

/// Q826 A for an Office file, whose save checks its whole state: a DOCX with
/// 512 KiB of growth left (its base padded to the export cap less the margin
/// and that), an agent edit held after its snapshot of no room (a debug
/// hook) until a writer's typing is in, about 300 KB each, each fitting
/// alone. The room's admission refuses the edit (413) and nothing resets:
/// the writer's typing saves and the writer hears no
/// `source-checkpoint-failed` and no `authorization-revoked`. Fails if the
/// edit commits past the room, whose next save is then over its cap, so it
/// resets and loses the typing.
#[tokio::test]
async fn an_office_agent_edit_held_while_a_room_opens_resets_no_room() {
    use docx_edit::{EditCtx, EngineSession, FormatPolicy, Position};
    let Some(env) = env() else { return };
    let gateway = gateway(&env).await;
    let server = start_with(&env, Some(&gateway.url)).await;
    let export: i64 = db(&env)
        .await
        .query_one("SELECT max(source_file_max_bytes) FROM plan_limits", &[])
        .await
        .expect("the plans' file cap")
        .get(0);
    let total = export as u64 - sources::STATE_GROWTH_MARGIN_BYTES - 512 * 1024;
    let base = padded_zip(&lesson("docx"), total as usize);
    let (user, file, _) =
        office_file_of(&env, &gateway, "docx", "capy-it-hold-no-room", base).await;
    let inspect = serde_json::json!({
        "actorUserId": user,
        "office": { "start": 0, "count": 200 },
        "target": { "id": file, "kind": "source_file" },
    });
    let (_, paragraphs) = office_entries(server.port, &inspect).await;
    let anchor = paragraphs.first().expect("a paragraph").0.clone();
    // 20 paragraphs of 5,000 three-byte characters, the most one call adds.
    let paragraph = "\u{3042}".repeat(5_000);
    let commands: Vec<serde_json::Value> = (0..20)
        .map(|_| serde_json::json!({ "type": "insert_paragraph", "afterId": anchor, "text": paragraph }))
        .collect();
    let edit = source_edit(
        &user,
        &file,
        &format!("op_{file}"),
        serde_json::json!(commands),
    );
    let port = server.port;
    let edited =
        tokio::spawn(async move { internal(port, "/internal/documents/edit", &edit).await });
    let room = format!("source:{file}:epoch:1");
    held(&env, &room).await;
    let mut writer = office_writer(server.port, &room, &user).await;
    let engine = EngineSession::new(writer.id());
    let state = writer
        .doc
        .transact()
        .encode_state_as_update_v1(&StateVector::default());
    engine.doc().apply_update_v1(&state).expect("the seed");
    let before = engine.doc().encode_state_vector_v1();
    engine
        .doc()
        .insert_text(
            &EditCtx::local("Ada", "2026-11-23T00:00:00Z"),
            Position::new("body", 0),
            &"\u{3042}".repeat(100_000),
            FormatPolicy::Plain,
        )
        .expect("the typing");
    let typing = engine
        .doc()
        .encode_diff_v1(&before)
        .expect("the typing's update");
    writer.send(5, &sync(2, &typing)).await;
    writer
        .until(6)
        .await
        .expect("the writer's typing is admitted");
    release(&env, &room).await;
    let (status, refusal) = edited.await.expect("the edit");
    assert_eq!(status, 413, "{refusal}");
    let request = serde_json::json!({ "flush": true, "id": "typed", "type": "checkpoint-request" });
    let mut payload = Vec::new();
    varbytes(&mut payload, request.to_string().as_bytes());
    writer.send(9, &payload).await;
    loop {
        let (saved, before) = writer.stateless("checkpoint-persisted").await;
        for heard in &before {
            assert!(
                !matches!(
                    heard["type"].as_str(),
                    Some("source-checkpoint-failed" | "authorization-revoked")
                ),
                "the room reset: {heard}"
            );
        }
        if saved["checkpointIds"]
            .as_array()
            .is_some_and(|ids| ids.iter().any(|id| id == "typed"))
        {
            break;
        }
    }
}

/// The agent's paragraph commands land on a live Office room (Epo
/// 2026-10-21): a joined writer receives the inserted paragraph, its
/// Undo takes it out again, and the agent's next read, the room merged in,
/// shows a second insert after its anchor and the deleted paragraph gone. A
/// DOCX read lists the file's paragraph styles.
#[tokio::test]
async fn agent_paragraph_commands_apply_on_a_live_office_room() {
    let Some(env) = env() else { return };
    let gateway = gateway(&env).await;
    let server = start_with(&env, Some(&gateway.url)).await;
    const INSERTED: &str = "Inserted by the agent";
    for format in ["docx", "pptx"] {
        let (user, file, _) = office_file(&env, &gateway, format).await;
        let room = format!("source:{file}:epoch:1");
        let mut client = Client::open(server.port).await;
        assert_eq!(client.joined(&room, &token(&room, &user, "write")).await, 1);
        let mut inspect = serde_json::json!({
            "actorUserId": user,
            "target": { "id": file, "kind": "source_file" },
        });
        if format == "docx" {
            inspect["office"] = serde_json::json!({ "start": 0, "count": 200 });
        }
        let (view, before) = office_entries(server.port, &inspect).await;
        if format == "docx" {
            assert!(
                view["scoped"]["styles"]
                    .as_array()
                    .is_some_and(|styles| !styles.is_empty()),
                "{view}"
            );
        }
        let (anchor, owner) = before
            .iter()
            .find(|(_, text)| text.starts_with("Owner sentence"))
            .cloned()
            .expect("the owner sentence");
        let edit = |operation: &str, command: serde_json::Value| {
            serde_json::json!({
                "actorUserId": user,
                "commands": [command],
                "operation": { "id": format!("op_{operation}_{file}"), "requestHash": operation },
                "target": { "id": file, "kind": "source_file" },
            })
        };
        let insert = |operation: &str| {
            edit(
                operation,
                serde_json::json!({ "type": "insert_paragraph", "afterId": anchor, "text": INSERTED }),
            )
        };
        let (status, receipt) =
            internal(server.port, "/internal/documents/edit", &insert("insert")).await;
        assert_eq!(status, 200, "{format}: {receipt}");
        let operation = format!("op_insert_{file}");
        assert_eq!(
            receipt["effect"]["undo"]["operationId"],
            operation.as_str(),
            "{format}: {receipt}"
        );
        assert!(
            client
                .settle(|c| String::from_utf8_lossy(&c.received).contains(INSERTED))
                .await,
            "{format}: the writer receives the inserted paragraph"
        );
        let undo = source_undo(&user, &format!("op_undo_{file}"), &file, &receipt);
        let (status, answer) = internal(server.port, "/internal/documents/undo", &undo).await;
        assert_eq!(status, 200, "{format}: {answer}");
        let (_, undone) = office_entries(server.port, &inspect).await;
        assert_eq!(undone, before, "{format}: the Undo takes the paragraph out");
        let (status, receipt) =
            internal(server.port, "/internal/documents/edit", &insert("insert2")).await;
        assert_eq!(status, 200, "{format}: {receipt}");
        // The owner sentence is not its story's last any more.
        let delete = edit(
            "delete",
            serde_json::json!({ "type": "delete_paragraph", "targetId": anchor, "expectedText": owner }),
        );
        let (status, receipt) = internal(server.port, "/internal/documents/edit", &delete).await;
        assert_eq!(status, 200, "{format}: {receipt}");
        let (_, after) = office_entries(server.port, &inspect).await;
        let texts: Vec<&str> = after.iter().map(|(_, text)| text.as_str()).collect();
        assert!(
            texts.contains(&INSERTED) && !texts.contains(&owner.as_str()),
            "{format}: {texts:?}"
        );
        assert!(after.iter().all(|(id, _)| *id != anchor), "{format}");
    }
}

/// An agent's read of an Office file: the answer and its paragraphs as
/// (id, text), a DOCX's from its scoped page.
async fn office_entries(
    port: u16,
    inspect: &serde_json::Value,
) -> (serde_json::Value, Vec<(String, String)>) {
    let (status, view) = internal(port, "/internal/documents/inspect", inspect).await;
    assert_eq!(status, 200, "{view}");
    let (entries, value) = match &view["scoped"] {
        scoped if scoped.is_object() => (&scoped["paragraphs"], "text"),
        _ => (&view["entries"], "value"),
    };
    let entries = entries
        .as_array()
        .expect("entries")
        .iter()
        .map(|entry| {
            let text = |key: &str| entry[key].as_str().unwrap_or_default().to_owned();
            (text("id"), text(value))
        })
        .collect();
    (view, entries)
}

/// Review r1 H1 (Q435): the store's clear of the contributor markers is no
/// edit, so an Office room is saved once its writer's typing stores: the
/// next `/internal/source-changes` read writes the cache, and the read after
/// it answers from that cache (a planted label), with no engine call.
#[tokio::test]
async fn an_office_room_reads_its_cache_once_a_writers_edit_stores() {
    use yrs::{Map, Out};
    let Some(env) = env() else { return };
    let gateway = gateway(&env).await;
    let server = start_configured(
        &env,
        Some(&gateway.url),
        &[
            ("COLLABORATION_SOURCE_DEBOUNCE_MS", "200"),
            ("COLLABORATION_SOURCE_MAX_DEBOUNCE_MS", "1000"),
        ],
    )
    .await;
    let (user, file, _) = office_file(&env, &gateway, "docx").await;
    let room = format!("source:{file}:epoch:1");
    let mut client = Client::open(server.port).await;
    client.joined(&room, &token(&room, &user, "write")).await;
    let body = |c: &Client| {
        let txn = c.doc.transact();
        match txn.get_map("stories")?.get(&txn, "body") {
            Some(Out::YText(text)) => Some(text),
            _ => None,
        }
    };
    assert!(client.settle(|c| body(c).is_some()).await, "the body story");
    let before = client.doc.transact().state_vector();
    let story = body(&client).expect("the body story");
    story.insert(&mut client.doc.transact_mut(), 0, "Typed ");
    let update = client.doc.transact().encode_state_as_update_v1(&before);
    client.send(5, &sync(2, &update)).await;
    let mut stored = false;
    for _ in 0..100 {
        if stored_checkpoint(&env, &file).await > 0 {
            stored = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert!(stored, "the writer's edit never stored");
    // The store's marker clear follows it: the writer's marker is gone.
    let cleared = |c: &Client| {
        let txn = c.doc.transact();
        txn.get_map(ydoc::CONTRIBUTORS_ROOT)
            .is_some_and(|markers| markers.len(&txn) == 0)
    };
    assert!(client.settle(cleared).await, "the markers were not cleared");

    let changes = serde_json::json!({
        "workspaceId": file.replacen("f_it_", "ws_it_", 1),
        "fileIds": [file],
    });
    let (status, read) = internal(server.port, "/internal/source-changes", &changes).await;
    assert_eq!(status, 200, "{read}");
    assert_eq!(read["failed"], serde_json::json!([]), "{read}");
    assert!(
        read["files"][0]["changes"].to_string().contains("Typed"),
        "{read}"
    );
    let client_db = db(&env).await;
    let at: Option<serde_json::Value> = client_db
        .query_one(
            "SELECT effects_cache->'at' FROM source_documents WHERE file_id=$1",
            &[&file],
        )
        .await
        .expect("source row")
        .get(0);
    assert_eq!(
        at.map(|at| at["checkpoint"].clone()),
        Some(serde_json::json!(stored_checkpoint(&env, &file).await)),
        "the saved room's read writes the cache"
    );
    client_db
        .execute(
            "UPDATE source_documents SET effects_cache=jsonb_set(effects_cache,'{effects,0,label}','\"planted\"') WHERE file_id=$1",
            &[&file],
        )
        .await
        .expect("plant");
    let (status, read) = internal(server.port, "/internal/source-changes", &changes).await;
    assert_eq!(status, 200, "{read}");
    assert_eq!(
        read["files"][0]["changes"][0]["label"], "planted",
        "the next read answers from the cache: {read}"
    );
}

/// Security regression (drafts-send REVIEW1 S6): an Office file's drafts go
/// in only over the room's base (the editor's lineage rule), and none while
/// the Office maintenance pause holds. The pause row pauses every Office
/// file, so both run in one test.
#[tokio::test]
async fn an_office_draft_goes_in_over_the_rooms_base_alone_and_never_while_paused() {
    let Some(env) = env() else { return };
    let gateway = gateway(&env).await;
    let server = start_with(&env, Some(&gateway.url)).await;
    let (user, file, sha) = office_file(&env, &gateway, "docx").await;
    let room = format!("source:{file}:epoch:1");
    let write = token(&room, &user, "write");
    let send = |base: Option<String>| {
        let (room, write) = (room.clone(), write.clone());
        async move {
            send_drafts_over(
                server.port,
                &room,
                Some(&write),
                Some(ORIGIN),
                base.as_deref().map(|base| ("x-capy-base", base)).as_slice(),
                vec![0, 0],
            )
            .await
        }
    };
    for base in [None, Some("0".repeat(64))] {
        let (status, answer) = send(base).await;
        assert_eq!(
            (status, answer["class"].as_str()),
            (409, Some("lineage")),
            "{answer}"
        );
    }
    let (status, answer) = send(Some(sha.clone())).await;
    assert_eq!(status, 200, "{answer}");
    let pause = db(&env).await;
    pause
        .execute(
            "INSERT INTO office_editing_pause DEFAULT VALUES ON CONFLICT DO NOTHING",
            &[],
        )
        .await
        .expect("pause");
    let (status, answer) = send(Some(sha)).await;
    pause
        .execute("DELETE FROM office_editing_pause", &[])
        .await
        .expect("resume");
    assert_eq!(
        (status, answer["class"].as_str()),
        (503, Some("unavailable")),
        "{answer}"
    );
}

/// Security regression (drafts-send REVIEW1 S6): a source room takes no draft
/// while a publication handoff holds its writers read-only.
#[tokio::test]
async fn a_source_room_takes_no_draft_during_a_publication_handoff() {
    let Some(env) = env() else { return };
    let gateway = gateway(&env).await;
    let server = start_with(&env, Some(&gateway.url)).await;
    let (user, file) = text_file(&env, &gateway, "hello").await;
    let room = format!("source:{file}:epoch:1");
    let mut a = Client::open(server.port).await;
    assert_eq!(a.joined(&room, &token(&room, &user, "write")).await, 1);
    assert!(a.settle(|c| source_text(c) == "hello").await);
    let redis = redis::Client::open(env.redis.as_str()).expect("redis");
    let mut connection = redis
        .get_multiplexed_async_connection()
        .await
        .expect("redis connection");
    let prepare = serde_json::json!({
        "type": "prepare", "id": "it-draft-handoff", "room": room, "fileId": file,
        "epoch": 1, "checkpoint": 0, "writersOnly": true,
    });
    let _: i64 = redis::cmd("PUBLISH")
        .arg(sources::handoff::SOURCE_HANDOFF_CHANNEL)
        .arg(prepare.to_string())
        .query_async(&mut connection)
        .await
        .expect("publish");
    loop {
        let payload = a.until(9).await.expect("the handoff's prepare");
        if text_payload(&payload).contains("source-handoff-prepare") {
            break;
        }
    }
    let drafts = drafted(&a.doc, |doc| {
        let text = doc.get_or_insert_text("source");
        let mut txn = doc.transact_mut();
        text.insert(&mut txn, 0, "late ");
    });
    let (status, answer) = send_drafts(
        server.port,
        &room,
        Some(&token(&room, &user, "write")),
        Some(ORIGIN),
        drafts,
    )
    .await;
    assert_eq!(
        (status, answer["class"].as_str()),
        (503, Some("unavailable")),
        "{answer}"
    );
    assert_eq!(source_text(&a), "hello");
}

/// Live items take drafts as notes do: a flashcard set's, and a quiz's keys
/// document's with a write token alone (a read token is refused before the
/// room), each reaching the open editor.
#[tokio::test]
async fn live_item_drafts_reach_their_rooms() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let owner = user(&env).await;
    let set = flashcard_set(&env, &owner, None, &[("c1", "Cell", "unit of life")]).await;
    let set_room = format!("material:{set}:schema:1");
    let mut cards = Client::open(server.port).await;
    cards
        .joined(&set_room, &token(&set_room, &owner, "write"))
        .await;
    let seeded = vec![("c1".to_owned(), "Cell".to_owned())];
    assert!(
        cards.settle(|c| c.cards() == seeded).await,
        "{:?}",
        cards.cards()
    );
    let drafts = drafted(&cards.doc, |doc| add_card(doc, "c2", "a1", "Nucleus"));
    let (status, answer) = send_drafts(
        server.port,
        &set_room,
        Some(&token(&set_room, &owner, "write")),
        Some(ORIGIN),
        drafts,
    )
    .await;
    assert_eq!(status, 200, "{answer}");
    let both = vec![
        ("c1".to_owned(), "Cell".to_owned()),
        ("c2".to_owned(), "Nucleus".to_owned()),
    ];
    assert!(
        cards.settle(|c| c.cards() == both).await,
        "{:?}",
        cards.cards()
    );

    let quiz = quiz_material(&env, &owner, "private").await;
    let keys_room = format!("keys:{quiz}:schema:1");
    let mut keys = Client::open(server.port).await;
    keys.joined(&keys_room, &token(&keys_room, &owner, "write"))
        .await;
    assert!(
        keys.settle(|c| map_at(&c.doc, &["keys", "q1-p"]).is_some())
            .await
    );
    let drafts = drafted(&keys.doc, |doc| {
        use yrs::Map;
        let ticks = map_at(doc, &["keys", "q1-p", "correct"]).expect("ticks");
        ticks.insert(&mut doc.transact_mut(), "o1", true);
    });
    let (status, answer) = send_drafts(
        server.port,
        &keys_room,
        Some(&token(&keys_room, &owner, "read")),
        Some(ORIGIN),
        drafts.clone(),
    )
    .await;
    assert_eq!(
        (status, answer["class"].as_str()),
        (403, Some("permission")),
        "{answer}"
    );
    let (status, answer) = send_drafts(
        server.port,
        &keys_room,
        Some(&token(&keys_room, &owner, "write")),
        Some(ORIGIN),
        drafts,
    )
    .await;
    assert_eq!(status, 200, "{answer}");
    assert!(
        keys.settle(|c| {
            use yrs::Map;
            map_at(&c.doc, &["keys", "q1-p", "correct"]).is_some_and(|ticks| {
                ticks
                    .get(&c.doc.transact(), "o1")
                    .is_some_and(|value| value.to_string(&c.doc.transact()) == "true")
            })
        })
        .await
    );
}

/// Q445 (Epo 2026-10-27): Q443's collected-history check runs in a note's
/// content room only. In a flashcard set, typing into a card a co-editor
/// just deleted (yrs collects its faces) is admitted and dropped as Yjs
/// drops it, as a draft (200) and over a live socket (acknowledged), as
/// before the release: item rooms have no late path. Fails if an item room
/// answers it late (409 `late`, `collaboration-late`).
#[tokio::test]
async fn typing_into_a_deleted_card_is_admitted_as_before() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let owner = user(&env).await;
    let set = flashcard_set(
        &env,
        &owner,
        None,
        &[
            ("c1", "Cell", "unit of life"),
            ("c2", "Nucleus", "holds DNA"),
        ],
    )
    .await;
    let room = format!("material:{set}:schema:1");
    let write = token(&room, &owner, "write");
    let port = server.port;
    let mut peer = set_writer(port, &room, &write, 2).await;
    let writer = set_writer(port, &room, &write, 2).await;
    let mut other = set_writer(port, &room, &write, 2).await;
    let typed = |text: &'static str| {
        move |doc: &Doc| {
            let front = card_face(doc, "c1", "front").expect("the front");
            let len = yrs::Text::len(&front, &doc.transact());
            yrs::Text::insert(&front, &mut doc.transact_mut(), len, text);
        }
    };
    let drafts = drafted(&writer.doc, typed(" membrane"));
    let live = drafted(&other.doc, typed(" wall"));
    peer.write(|doc| {
        use yrs::Map;
        let root = doc.get_or_insert_map(items::flashcards::ROOT);
        root.remove(&mut doc.transact_mut(), "c1");
    })
    .await;
    assert!(peer.until(6).await.is_some(), "the peer's ack");

    let (status, answer) = send_drafts(port, &room, Some(&write), Some(ORIGIN), drafts).await;
    assert_eq!(status, 200, "{answer}");
    other.send(5, &sync(2, &live)).await;
    assert!(other.until(6).await.is_some(), "the live typing's ack");
    let fresh = set_writer(port, &room, &write, 1).await;
    assert_eq!(fresh.cards(), [("c2".to_owned(), "Nucleus".to_owned())]);
}

/// Q445 for a diagram room: its model is a note's but its kind is not, and
/// like the item rooms it has no late path. Drafts typing into a Mermaid
/// source an agent's replace_block took out since (yrs collects the old
/// block's source) are never answered late (the drafts' own check answers
/// them hidden), and the room keeps the new block. Fails if the
/// collected-history check runs beyond a note's content room.
#[tokio::test]
async fn typing_into_a_replaced_mermaid_source_is_never_late() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (owner, material) = diagram(&env, "graph TD\n  A --> B").await;
    let room = format!("material:{material}:schema:1");
    let write = token(&room, &owner, "write");
    let mut writer = Client::open(server.port).await;
    assert_eq!(writer.joined(&room, &write).await, 1);
    assert!(writer.settle(|c| c.source() == "graph TD\n  A --> B").await);
    let drafts = drafted(&writer.doc, |doc: &Doc| {
        let source = mermaid_source(doc).expect("a source text");
        let len = yrs::Text::len(&source, &doc.transact());
        yrs::Text::insert(&source, &mut doc.transact_mut(), len, " --> C");
    });
    let replaced = "flowchart LR\n  X --> Y";
    let edit = serde_json::json!({
        "actorUserId": owner,
        "commands": [{
            "type": "replace_block",
            "blockId": "d1",
            "expectedText": "graph TD\n  A --> B",
            "blocks": [{
                "children": [{ "children": [{ "text": "" }], "type": "mermaid_caption" }],
                "id": "d2",
                "source": replaced,
                "type": "mermaid",
            }],
        }],
        "operation": { "id": format!("op_{material}"), "requestHash": "h1", "toolVersion": 1 },
        "room": room,
        "target": { "id": material, "kind": "material" },
    });
    let (status, receipt) = internal(server.port, "/internal/documents/edit", &edit).await;
    assert_eq!(status, 200, "{receipt}");
    assert!(writer.settle(|c| c.source() == replaced).await);
    // Never late; the drafts' own check may still answer them hidden.
    let (status, answer) =
        send_drafts(server.port, &room, Some(&write), Some(ORIGIN), drafts).await;
    assert_ne!(answer["class"].as_str(), Some("late"), "{status} {answer}");
    let mut fresh = Client::open(server.port).await;
    assert_eq!(fresh.joined(&room, &write).await, 1);
    assert!(
        fresh.settle(|c| c.source() == replaced).await,
        "{}",
        fresh.source()
    );
}

/// A writer joined to a flashcard set's room, synced to its `cards` cards.
async fn set_writer(port: u16, room: &str, write: &str, cards: usize) -> Client {
    let mut client = Client::open(port).await;
    client.joined(room, write).await;
    assert!(
        client.settle(|c| c.cards().len() == cards).await,
        "{:?}",
        client.cards()
    );
    client
}

// ------------------------------------------------- room reset as last resort

/// The note room's lineage (`room_schema`): 1 until a reset moves it.
async fn room_schema(env: &Env, material: &str) -> i32 {
    db(env)
        .await
        .query_one(
            "SELECT room_schema FROM material_yjs_documents WHERE material_id = $1",
            &[&material],
        )
        .await
        .expect("schema")
        .get(0)
}

/// Asks for a receipt and waits for it (a store ran); returns it and the
/// stateless messages read before it.
async fn stored(client: &mut Client, id: &str) -> (serde_json::Value, Vec<serde_json::Value>) {
    let request = serde_json::json!({ "id": id, "type": "checkpoint-request" }).to_string();
    let mut payload = Vec::new();
    varbytes(&mut payload, request.as_bytes());
    client.send(9, &payload).await;
    client.stateless("checkpoint-persisted").await
}

/// Security regression (Epo 2026-10-18): an update room admission refuses
/// (here a mark no leaf carries) is answered with `document-rejected` to its
/// writer alone, and only that channel closes; the other writer hears
/// nothing, the room keeps its state and lineage, and the writer's editor
/// remounts on a fresh document on the same socket, whose edit reaches the
/// other writer. Fails if a refusal reaches the room or resets it.
#[tokio::test]
async fn a_refused_edit_keeps_its_writer_and_the_room() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, material) = note(&env, "hello").await;
    let room = format!("material:{material}:schema:1");
    let write = token(&room, &user, "write");
    let mut a = Client::open(server.port).await;
    let mut b = Client::open(server.port).await;
    a.joined(&room, &write).await;
    b.joined(&room, &write).await;
    assert!(a.settle(|c| c.block_text() == "hello").await);
    assert!(b.settle(|c| c.block_text() == "hello").await);
    a.write(|doc| {
        let root = doc.get_or_insert_text("content");
        let mut txn = doc.transact_mut();
        let diff = root.diff(&txn, yrs::types::text::YChange::identity);
        let Some(yrs::Out::YXmlText(block)) = diff.into_iter().map(|chunk| chunk.insert).next()
        else {
            panic!("no block");
        };
        let mut attrs = yrs::types::Attrs::new();
        attrs.insert("type".into(), yrs::Any::from("timeline"));
        block.format(&mut txn, 0, 2, attrs);
    })
    .await;
    let (rejected, _) = a.stateless("document-rejected").await;
    assert_eq!(rejected["code"], "invalid_document");
    assert!(rejected.get("evictionId").is_none(), "{rejected}");
    assert!(
        a.until(4).await.is_some(),
        "the refused channel did not close"
    );
    a.remount(&room, &write).await;
    assert!(a.settle(|c| c.block_text() == "hello").await);
    a.type_text(" world").await;
    assert!(b.settle(|c| c.block_text() == "hello world").await);
    let (_, before) = stored(&mut b, "r1").await;
    assert!(
        !before.iter().any(|m| m["type"] == "document-rejected"),
        "{before:?}"
    );
    assert!(!b.hears(4, 300).await, "the other writer's channel closed");
    assert_eq!(room_schema(&env, &material).await, 1);
}

/// An agent edit that removes a note's last block leaves one empty paragraph,
/// made in the edit's own transaction, and the edit's Undo takes that
/// paragraph out with the edit, bringing the removed block back alone (Epo
/// 2026-10-21, review r1 L2). Fails if the repair moves outside the edit's
/// captured items (the Undo would leave the paragraph beside the block) or
/// the removal is refused again.
#[tokio::test]
async fn an_agent_edit_emptying_a_note_leaves_a_paragraph_its_undo_takes_out() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, material) = note(&env, "the only block").await;
    let room = format!("material:{material}:schema:1");
    let mut person = Client::open(server.port).await;
    person.joined(&room, &token(&room, &user, "write")).await;
    assert!(person.settle(|c| c.block_text() == "the only block").await);
    let blocks = |c: &Client| notes::plate::value(&c.doc.transact()).expect("projection");
    let operation = format!("e_{material}");
    let (status, receipt) = internal(
        server.port,
        "/internal/documents/edit",
        &serde_json::json!({
            "actorUserId": user,
            "commands": [{ "type": "remove_block", "blockId": "b1", "expectedText": "the only block" }],
            "operation": { "id": operation, "requestHash": operation },
            "room": room,
            "target": { "id": material, "kind": "material" },
        }),
    )
    .await;
    assert_eq!(status, 200, "{receipt}");
    assert_eq!(
        receipt["effect"]["undo"]["status"], "available",
        "{receipt}"
    );
    let repaired = |c: &Client| {
        let value = blocks(c);
        value.len() == 1
            && value[0]["type"] == "p"
            && value[0]["id"] != "b1"
            && value[0]["children"] == serde_json::json!([{ "text": "" }])
    };
    assert!(person.settle(repaired).await, "{:?}", blocks(&person));

    let (status, answer) = internal(
        server.port,
        "/internal/documents/undo",
        &undo_step(&user, &format!("u_{material}"), &material, &receipt),
    )
    .await;
    assert_eq!(status, 200, "{answer}");
    let restored = serde_json::json!([{ "type": "p", "id": "b1", "children": [{ "text": "the only block" }] }]);
    assert!(
        person
            .settle(|c| serde_json::Value::Array(blocks(c)) == restored)
            .await,
        "{:?}",
        blocks(&person)
    );
}

/// An agent Undo that would leave a note with no block gets one empty
/// paragraph instead of a refusal, the repair every writer gets (Epo
/// 2026-10-22): the agent adds a block, a person deletes the rest, and the
/// chat Undo succeeds with the note holding one empty paragraph. The
/// paragraph is outside the Undo's reverse, so the Redo puts the agent's
/// block back beside it. Fails if the Undo is refused again (the store's
/// "non-empty array") or the Redo fails.
#[tokio::test]
async fn an_agent_undo_emptying_a_note_leaves_a_paragraph_and_its_redo_restores_the_block() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, material) = note(&env, "the person's block").await;
    let room = format!("material:{material}:schema:1");
    let mut person = Client::open(server.port).await;
    person.joined(&room, &token(&room, &user, "write")).await;
    assert!(
        person
            .settle(|c| c.block_text() == "the person's block")
            .await
    );
    let blocks = |c: &Client| notes::plate::value(&c.doc.transact()).expect("projection");
    let added = serde_json::json!({ "type": "p", "id": "n1", "children": [{ "text": "the agent's block" }] });
    let (edit, undo, redo) = (
        format!("e_{material}"),
        format!("u_{material}"),
        format!("r_{material}"),
    );
    let (status, receipt) = internal(
        server.port,
        "/internal/documents/edit",
        &serde_json::json!({
            "actorUserId": user,
            "commands": [{ "type": "insert_block", "afterBlockId": "b1", "blocks": [added.clone()] }],
            "operation": { "id": edit, "requestHash": edit },
            "room": room,
            "target": { "id": material, "kind": "material" },
        }),
    )
    .await;
    assert_eq!(status, 200, "{receipt}");
    assert!(person.settle(|c| c.block("n1").is_some()).await);
    person
        .write(|doc| {
            let root = doc.get_or_insert_text("content");
            root.remove_range(&mut doc.transact_mut(), 0, 1);
        })
        .await;
    assert!(person.until(6).await.is_some(), "the person's ack");
    assert_eq!(blocks(&person), std::slice::from_ref(&added));

    let (status, answer) = internal(
        server.port,
        "/internal/documents/undo",
        &undo_step(&user, &undo, &material, &receipt),
    )
    .await;
    assert_eq!(status, 200, "{answer}");
    let repaired = |c: &Client| {
        let value = blocks(c);
        value.len() == 1
            && value[0]["type"] == "p"
            && value[0]["children"] == serde_json::json!([{ "text": "" }])
    };
    assert!(person.settle(repaired).await, "{:?}", blocks(&person));

    let (status, answer) = internal(
        server.port,
        "/internal/documents/undo",
        &undo_step(&user, &redo, &material, &answer),
    )
    .await;
    assert_eq!(status, 200, "{answer}");
    let redone = |c: &Client| {
        let value = blocks(c);
        value.len() == 2
            && c.block("n1") == Some(added.clone())
            && value
                .iter()
                .any(|block| block["children"] == serde_json::json!([{ "text": "" }]))
    };
    assert!(person.settle(redone).await, "{:?}", blocks(&person));
}

/// Security regression (Epo 2026-10-19): two writers each delete one of a
/// note's last two blocks at once, as people editing together do. Both
/// deletes go in, the emptied note gets an empty paragraph on entry, it
/// stores, and the room keeps its lineage, where the store used to refuse
/// the empty note and reset the room for both. Fails if the repair goes.
#[tokio::test]
async fn two_writers_emptying_a_note_get_a_paragraph_and_no_reset() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, material) = note(&env, "one").await;
    let room = format!("material:{material}:schema:1");
    let mut a = Client::open(server.port).await;
    let mut b = Client::open(server.port).await;
    a.joined(&room, &token(&room, &user, "write")).await;
    b.joined(&room, &token(&room, &user, "write")).await;
    assert!(a.settle(|c| c.block_text() == "one").await);
    let second = serde_json::json!({ "type": "p", "id": "b2", "children": [{ "text": "two" }] });
    a.insert_blocks(1, &[second]).await;
    assert!(b.settle(|c| c.block("b2").is_some()).await);
    assert!(a.settle(|c| c.block("b2").is_some()).await);
    let delete = |index: u32| {
        move |doc: &Doc| {
            let root = doc.get_or_insert_text("content");
            root.remove_range(&mut doc.transact_mut(), index, 1);
        }
    };
    a.write(delete(0)).await;
    b.write(delete(1)).await;
    let repaired = |c: &Client| {
        notes::plate::value(&c.doc.transact()).is_ok_and(|value| {
            value.len() == 1 && value[0]["type"] == "p" && value[0]["children"][0]["text"] == ""
        })
    };
    assert!(a.settle(repaired).await);
    assert!(b.settle(repaired).await);
    let (_, before) = stored(&mut a, "r1").await;
    assert!(
        !before.iter().any(|m| m["type"] == "document-rejected"),
        "{before:?}"
    );
    assert_eq!(room_schema(&env, &material).await, 1);
}

/// Security regression (Epo 2026-10-19): a set whose two writers each delete
/// one of its last two cards gets a blank card on entry and stores, with no
/// reset. Fails if the repair goes.
#[tokio::test]
async fn two_writers_emptying_a_set_get_a_blank_card_and_no_reset() {
    use yrs::Map;
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let owner = user(&env).await;
    let set = flashcard_set(
        &env,
        &owner,
        None,
        &[("c1", "One", "1"), ("c2", "Two", "2")],
    )
    .await;
    let room = format!("material:{set}:schema:1");
    let mut a = Client::open(server.port).await;
    let mut b = Client::open(server.port).await;
    a.joined(&room, &token(&room, &owner, "write")).await;
    b.joined(&room, &token(&room, &owner, "write")).await;
    assert!(a.settle(|c| c.cards().len() == 2).await);
    assert!(b.settle(|c| c.cards().len() == 2).await);
    let remove = |id: String| {
        move |doc: &Doc| {
            let root = doc.get_or_insert_map(items::flashcards::ROOT);
            root.remove(&mut doc.transact_mut(), &id);
        }
    };
    a.write(remove("c1".into())).await;
    b.write(remove("c2".into())).await;
    let blank = |c: &Client| c.cards().len() == 1 && c.cards()[0].1.is_empty();
    assert!(a.settle(blank).await);
    assert!(b.settle(blank).await);
    let (_, before) = stored(&mut a, "r1").await;
    assert!(
        !before.iter().any(|m| m["type"] == "document-rejected"),
        "{before:?}"
    );
    assert_eq!(room_schema(&env, &set).await, 1);
}

/// Security regression (Epo 2026-10-19): a block given an id another
/// top-level block holds (what two writers moving one block at once make)
/// is admitted; the store's check refuses it, the save gives the later one a
/// fresh id that both writers receive, and the note stores with no reset.
/// Fails if the save repair goes.
#[tokio::test]
async fn a_repeated_block_id_is_repaired_at_save_with_no_reset() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, material) = note(&env, "one").await;
    let room = format!("material:{material}:schema:1");
    let mut a = Client::open(server.port).await;
    let mut b = Client::open(server.port).await;
    a.joined(&room, &token(&room, &user, "write")).await;
    b.joined(&room, &token(&room, &user, "write")).await;
    assert!(a.settle(|c| c.block("b1").is_some()).await);
    let copy = serde_json::json!({ "type": "p", "id": "b1", "children": [{ "text": "copy" }] });
    a.insert_blocks(1, &[copy]).await;
    let (_, before) = stored(&mut a, "r1").await;
    assert!(
        !before.iter().any(|m| m["type"] == "document-rejected"),
        "{before:?}"
    );
    let distinct = |c: &Client| {
        notes::plate::value(&c.doc.transact()).is_ok_and(|value| {
            value.len() == 2 && value[0]["id"] == "b1" && value[1]["id"] == "b1-2"
        })
    };
    assert!(a.settle(distinct).await);
    assert!(b.settle(distinct).await);
    assert_eq!(room_schema(&env, &material).await, 1);
}

// ------------------------------------------------- note sessions (in-place collection)

/// A note session's row (`sessions.rs`): its acknowledged version, whether
/// it is a live session (seen), and the deletions it holds.
async fn session_row(env: &Env, material: &str, client: u64) -> (i64, bool, yrs::IdSet) {
    let row = db(env)
        .await
        .query_one(
            "SELECT acked_version, seen_at IS NOT NULL, held FROM material_yjs_client_ids
             WHERE material_id=$1 AND document='content' AND client_id=$2",
            &[&material, &(client as i64)],
        )
        .await
        .expect("the session's row");
    let held: Option<Vec<u8>> = row.get(2);
    (
        row.get(0),
        row.get(1),
        held.map_or_else(yrs::IdSet::new, |bytes| held_ids(&bytes)),
    )
}

/// The deletions a stored `held` column holds: batches of an arrival time
/// and a Yjs delete set.
fn held_ids(bytes: &[u8]) -> yrs::IdSet {
    let mut at = 0;
    let mut ids = yrs::IdSet::new();
    for _ in 0..read_var(bytes, &mut at) {
        let _arrived = read_var(bytes, &mut at);
        let len = read_var(bytes, &mut at) as usize;
        ids.merge_with(yrs::IdSet::decode_v1(&bytes[at..at + len]).expect("ids"));
        at += len;
    }
    ids
}

impl Client {
    /// The next `stored` notice past `version`: the version it names.
    async fn stored_past(&mut self, version: i64) -> i64 {
        loop {
            let (notice, _) = self.stateless("stored").await;
            let stored = notice["version"].as_i64().expect("a version");
            if stored > version {
                return stored;
            }
        }
    }

    /// Acknowledges a stored version, as a tab does on each `stored`.
    async fn ack_version(&mut self, version: i64) {
        let ack = serde_json::json!({ "type": "ack", "version": version }).to_string();
        let mut payload = Vec::new();
        varbytes(&mut payload, ack.as_bytes());
        self.send(9, &payload).await;
    }

    /// Deletes `len` units at `index` of the first block, sent at once when
    /// `send`: the deletions it made.
    async fn delete_in_block(&mut self, index: u32, len: u32, send: bool) -> yrs::IdSet {
        let before = self.doc.transact().state_vector();
        let deleted = {
            let root = self.doc.get_or_insert_text("content");
            let mut txn = self.doc.transact_mut();
            let block = root
                .diff(&txn, yrs::types::text::YChange::identity)
                .into_iter()
                .find_map(|chunk| match chunk.insert {
                    yrs::Out::YXmlText(block) => Some(block),
                    _ => None,
                })
                .expect("a block");
            block.remove_range(&mut txn, index, len);
            txn.commit();
            txn.delete_set().clone()
        };
        if send {
            let update = self.doc.transact().encode_state_as_update_v1(&before);
            self.send(5, &sync(2, &update)).await;
        }
        deleted
    }

    /// Joins again as the same session (its own id, offered by `token`)
    /// naming `version`, and syncs: its step 2 carries all it holds.
    async fn rejoin_at(&mut self, room: &str, token: &str, version: u64) {
        let payload = join_payload_at(room, token, Some(client_protocol()), self.id(), version);
        self.send(0, &payload).await;
        self.until(1).await.expect("joined");
        let sv = self.doc.transact().state_vector().encode_v1();
        self.send(5, &sync(0, &sv)).await;
    }
}

/// In-place collection, step 1 (Epo 2026-10-23): a note room tells a synced
/// editor the stored version it holds once it answered its step 1 and after
/// each store; the session counts at the version its JOIN named, then at
/// each `ack` (never above the room's version), and its row keeps that with
/// the next store.
#[tokio::test]
async fn a_note_session_counts_at_its_join_and_acknowledged_versions() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, material) = note(&env, "base").await;
    let room = format!("material:{material}:schema:1");
    let mut a = Client::open(server.port).await;
    let offered = fresh_client_id();
    a.doc = Doc::with_options(ydoc::doc_options(offered));
    a.rejoin_at(&room, &token_offering(&room, &user, "write", offered), 1)
        .await;
    assert!(a.settle(|c| c.block_text() == "base").await);
    assert_eq!(a.stored_past(0).await, 1, "the answer's stored version");
    a.type_text("-a").await;
    let second = a.stored_past(1).await;
    assert_eq!(session_row(&env, &material, a.id()).await.0, 1);
    // An acknowledgement above the room counts as the room's version.
    a.ack_version(second + 50).await;
    a.type_text("-b").await;
    a.stored_past(second).await;
    let (version, seen, held) = session_row(&env, &material, a.id()).await;
    assert_eq!((version, seen, held.is_empty()), (second, true, true));
}

/// In-place collection, step 1: a session holds the deletions its own
/// updates made. A reconnect's step 2 resends the whole delete set and adds
/// only what the room held undeleted: the session's offline deletions,
/// never another writer's that it heard. Fails if a held set takes the
/// resent deletions too, or the live ones go unheld.
#[tokio::test]
async fn a_step_2_holds_only_the_sessions_own_deletions() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (owner, editor, room) = shared_note(&env, "abcdef").await;
    let material = material_of(&room).to_owned();
    let mut a = Client::open(server.port).await;
    let offered = fresh_client_id();
    a.doc = Doc::with_options(ydoc::doc_options(offered));
    let a_token = token_offering(&room, &owner, "write", offered);
    a.rejoin_at(&room, &a_token, 0).await;
    let mut b = Client::open(server.port).await;
    b.joined(&room, &token(&room, &editor, "write")).await;
    assert!(a.settle(|c| c.block_text() == "abcdef").await);
    assert!(b.settle(|c| c.block_text() == "abcdef").await);
    // B deletes "ab" live; A hears it.
    let bs = b.delete_in_block(0, 2, true).await;
    let stored = b.stored_past(1).await;
    assert!(a.settle(|c| c.block_text() == "cdef").await);
    // A leaves with unsent edits, deletes "ef" offline and comes back.
    a.leave(true).await;
    let a_deleted = a.delete_in_block(2, 2, false).await;
    a.rejoin_at(&room, &a_token, stored as u64).await;
    // Reading up to a sync message answers the room's step 1 (its step 2);
    // syncs never wait in the inbox, unlike the old channel's notices.
    a.until(5).await.expect("a sync");
    assert!(b.settle(|c| c.block_text() == "cd").await);
    b.stored_past(stored).await;
    assert_eq!(session_row(&env, &material, a.id()).await.2, a_deleted);
    assert_eq!(session_row(&env, &material, b.id()).await.2, bs);
}

/// Security regression (in-place collection, plan section 8): a clean Leave
/// ends only the session bound to the leaving channel. One naming another
/// user's session ends nothing, so that session stays counted and keeps the
/// deletions its Undo restores. Fails if a Leave ends whichever session it
/// names.
#[tokio::test]
async fn a_leave_ends_only_the_leaving_channels_own_session() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (owner, editor, room) = shared_note(&env, "abcdef").await;
    let material = material_of(&room).to_owned();
    let mut victim = Client::open(server.port).await;
    victim.joined(&room, &token(&room, &owner, "write")).await;
    assert!(victim.settle(|c| c.block_text() == "abcdef").await);
    let held = victim.delete_in_block(0, 2, true).await;
    let stored = victim.stored_past(1).await;
    assert_eq!(session_row(&env, &material, victim.id()).await.2, held);
    let mut other = Client::open(server.port).await;
    other.joined(&room, &token(&room, &editor, "write")).await;
    assert!(other.settle(|c| c.block_text() == "cdef").await);
    other.leave_naming(false, victim.id()).await;
    // The victim's next store writes its session as it stands.
    victim.type_text("-x").await;
    victim.stored_past(stored).await;
    let (_, seen, kept) = session_row(&env, &material, victim.id()).await;
    assert!(seen, "the victim's session ended");
    assert_eq!(kept, held);
}

/// Editor 2026-10-26 (in-place collection, step 1): the version a room sends
/// after answering a step 1 is the latest one already committed. A session
/// joining while a store is pending hears the committed version, holding
/// more, and the pending one only once it commits. Fails if the notice names
/// a store that has not committed.
#[tokio::test]
async fn a_session_joining_while_a_store_is_pending_hears_the_committed_version() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, room, mut writer) = writer(&env, server.port, "base").await;
    let committed = writer.stored_past(0).await;
    let mut lock = db(&env).await;
    let held = lock.transaction().await.expect("transaction");
    held.batch_execute("LOCK TABLE material_yjs_updates IN EXCLUSIVE MODE")
        .await
        .expect("lock");
    writer.type_text("-a").await;
    let deadline = std::time::Instant::now() + Duration::from_secs(30);
    loop {
        let waiting = db(&env)
            .await
            .query_one(
                "SELECT count(*) FROM pg_stat_activity WHERE wait_event_type = 'Lock' \
                 AND query ILIKE '%material_yjs_updates%'",
                &[],
            )
            .await
            .expect("activity")
            .get::<_, i64>(0);
        if waiting > 0 {
            break;
        }
        assert!(
            std::time::Instant::now() < deadline,
            "the store never reached the lock"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let mut joining = Client::open(server.port).await;
    joining.joined(&room, &token(&room, &user, "write")).await;
    assert!(joining.settle(|c| c.block_text() == "base-a").await);
    let (notice, _) = joining.stateless("stored").await;
    assert_eq!(notice["version"], committed, "the pending store's version");
    held.rollback().await.expect("release");
    assert_eq!(joining.stored_past(committed).await, committed + 1);
}

/// Editor 2026-10-26 (in-place collection, step 1): a session that never
/// wrote is counted in its room's memory only and gets no row, so the next
/// room life does not count it; it holds no deletions and no unsent edits,
/// so a collection passing it costs it only a remount (the late path), and
/// it comes back with its document whole. Fails if such a session gets a
/// row.
#[tokio::test]
async fn a_session_that_never_wrote_is_counted_only_while_its_room_lives() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, room, mut writer) = writer(&env, server.port, "base").await;
    let material = material_of(&room).to_owned();
    writer.type_text("-w").await;
    let stored = writer.stored_past(1).await;
    let offered = fresh_client_id();
    let mut reader = Client::open(server.port).await;
    reader.doc = Doc::with_options(ydoc::doc_options(offered));
    reader
        .rejoin_at(&room, &token_offering(&room, &user, "write", offered), 0)
        .await;
    assert!(reader.settle(|c| c.block_text() == "base-w").await);
    assert_eq!(reader.stored_past(0).await, stored);
    let kept = reader
        .doc
        .transact()
        .encode_state_as_update_v1(&StateVector::default());
    drop(reader);
    drop(writer);
    wait_unloaded(server.port).await;
    let rows: i64 = db(&env)
        .await
        .query_one(
            "SELECT count(*) FROM material_yjs_client_ids WHERE material_id=$1 AND client_id=$2",
            &[&material, &(offered as i64)],
        )
        .await
        .expect("count")
        .get(0);
    assert_eq!(rows, 0, "a session that never wrote has no row");
    let mut back = Client::open(server.port).await;
    back.doc = Doc::with_options(ydoc::doc_options(offered));
    back.doc
        .transact_mut()
        .apply_update(Update::decode_v1(&kept).expect("state"))
        .expect("apply");
    back.rejoin_at(
        &room,
        &token_offering(&room, &user, "write", offered),
        stored as u64,
    )
    .await;
    assert!(back.settle(|c| c.block_text() == "base-w").await);
}

/// Review r1 H1 (Editor 2026-10-26, plan change): a tab keeps an edit
/// unsent until the second store's `stored` after the edit's ACK, which
/// holds only if nothing but a store announces. A server edit (the
/// replace-block command, whose row may fold the note) announces nothing;
/// the next store's notice names a version past it. Fails if a service edit
/// announces its version.
#[tokio::test]
async fn a_service_edit_announces_no_stored_version() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, room, mut writer) = writer(&env, server.port, "hello world").await;
    let material = material_of(&room).to_owned();
    let committed = writer.stored_past(0).await;
    // Its answer waits on the projection (the API); the room's part comes
    // first either way.
    let _ = internal(
        server.port,
        "/internal/commands",
        &replace_paragraph(&user, &material, "hello world", "hi world"),
    )
    .await;
    assert!(writer.settle(|c| c.block_text() == "hi world").await);
    while let Ok(Some(event)) =
        tokio::time::timeout(Duration::from_millis(500), writer.until(9)).await
    {
        let event = text_payload(&event);
        assert!(!event.contains("\"stored\""), "{event}");
    }
    writer.type_text("-x").await;
    assert!(writer.stored_past(committed).await > committed + 1);
}

/// Q382 (Epo 2026-10-26): a session row whose held deletions cannot be read
/// is dropped alone, as if that session had ended: the note loads, that
/// row's session columns are cleared, and another session's row stays.
/// Fails if one damaged row keeps the note from loading. Its tab returns
/// late (Q385): the JOIN is refused before it makes a session, so the next
/// store keeps the record lost (P1 review r3 N9). Its drafts are late too,
/// so the room tries them clean (Q436): naming nothing collected (nothing
/// is, here), they are admitted as ordinary drafts.
#[tokio::test]
async fn a_damaged_session_row_drops_only_that_session() {
    let Some(env) = env() else { return };
    let (server, logs) = start_logged(&env).await;
    let (user, room, mut writer) = writer(&env, server.port, "base").await;
    let material = material_of(&room).to_owned();
    let committed = writer.stored_past(0).await;
    let held = writer.delete_in_block(0, 1, true).await;
    let last = writer.stored_past(committed).await;
    let good = writer.id();
    let damaged = fresh_client_id();
    db(&env)
        .await
        .execute(
            "INSERT INTO material_yjs_client_ids
               (material_id, document, client_id, user_id, acked_version, seen_at, held)
             VALUES ($1, 'content', $2, $3, 1, now(), '\\x09'::bytea)",
            &[&material, &(damaged as i64), &user],
        )
        .await
        .expect("a damaged row");
    // Dropped, not left: the session stays counted across the unload.
    drop(writer);
    wait_unloaded(server.port).await;
    let mut reader = Client::open(server.port).await;
    reader.joined(&room, &token(&room, &user, "write")).await;
    assert!(reader.settle(|c| c.block_text() == "ase").await);
    let (version, seen, kept) = session_row(&env, &material, damaged).await;
    assert_eq!((version, seen, kept.is_empty()), (-1, false, true));
    let (_, seen, kept) = session_row(&env, &material, good).await;
    assert_eq!((seen, kept), (true, held));
    let message = format!("session {damaged}: unreadable held deletions");
    assert!(logs.has(&["captured error", &message]).await, "reported");
    // Review r2 M1: its tab returns as late, whatever version it names (its
    // record, and so its held deletions, were lost).
    let mut back = Client::open(server.port).await;
    let join = token(&room, &user, "write");
    let payload = join_payload_at(&room, &join, Some(client_protocol()), damaged, 99);
    back.send(0, &payload).await;
    let reason = text_payload(&back.until(2).await.expect("refused"));
    assert_eq!(reason, "collaboration-late");
    reader.type_text("!").await;
    reader.stored_past(last).await;
    assert_eq!(
        session_row(&env, &material, damaged).await.0,
        -1,
        "still lost"
    );
    // Review r3 L4: so is a draft group written under the lost id, which
    // the room admits through its record without any grant; it names
    // nothing collected, so it is admitted (Q436).
    let lost = Doc::with_options(ydoc::doc_options(damaged));
    let state = reader
        .doc
        .transact()
        .encode_state_as_update_v1(&StateVector::default());
    lost.transact_mut()
        .apply_update(Update::decode_v1(&state).expect("state"))
        .expect("apply");
    typed_into_note(" offline")(&lost);
    let body = lost
        .transact()
        .encode_state_as_update_v1(&StateVector::default());
    let (status, _) = send_drafts(server.port, &room, Some(&join), Some(ORIGIN), body).await;
    assert_eq!(status, 200);
    assert!(
        reader
            .settle(|c| c.block_text().ends_with(" offline"))
            .await
    );
}

/// Q386 (Epo 2026-10-26): an agent holds record that cannot be read is
/// dropped and reported where it is read (here an agent edit's write), the
/// edit lands with its own holds written in its place, and the note keeps
/// loading. Fails if the edit fails, nothing is reported or the damaged
/// record stays.
#[tokio::test]
async fn unreadable_agent_holds_are_dropped_and_reported() {
    let Some(env) = env() else { return };
    let (server, logs) = start_logged(&env).await;
    let (user, material) = note(&env, "hello world").await;
    let edit = |id: &str, expected: &str, text: &str| {
        note_edit(
            &user,
            &material,
            id,
            serde_json::json!([{ "type": "replace_text", "blockId": "b1", "expectedText": expected, "text": text }]),
        )
    };
    let (status, receipt) = internal(
        server.port,
        "/internal/documents/edit",
        &edit(&format!("e1_{material}"), "world", "there"),
    )
    .await;
    assert_eq!(status, 200, "{receipt}");
    db(&env)
        .await
        .execute(
            "UPDATE material_yjs_documents SET agent_held='\\x09'::bytea WHERE material_id=$1",
            &[&material],
        )
        .await
        .expect("damaged agent holds");
    let (status, receipt) = internal(
        server.port,
        "/internal/documents/edit",
        &edit(&format!("e2_{material}"), "there", "folks"),
    )
    .await;
    assert_eq!(status, 200, "{receipt}");
    assert!(
        logs.has(&["captured error", "unreadable agent holds"])
            .await
    );
    let batches = agent_held(&env, &material).await;
    assert!(
        batches.len() == 1 && !batches[0].1.is_empty(),
        "{batches:?}"
    );
    let room = format!("material:{material}:schema:1");
    let mut reader = Client::open(server.port).await;
    reader.joined(&room, &token(&room, &user, "write")).await;
    assert!(reader.settle(|c| c.block_text() == "hello folks").await);
}

/// Review r3 L1: a store never locks a deleting account among its session
/// users, so the purge holding that account's row (PurgeUser updates the
/// account's materials, then its row) never waits on a store that waits on
/// the material. Fails if the store share-locks the deleting account.
#[tokio::test]
async fn a_store_never_locks_a_deleting_session_user() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (owner, editor, room) = shared_note(&env, "abcdef").await;
    let mut a = Client::open(server.port).await;
    a.joined(&room, &token(&room, &owner, "write")).await;
    let mut b = Client::open(server.port).await;
    b.joined(&room, &token(&room, &editor, "write")).await;
    assert!(b.settle(|c| c.block_text() == "abcdef").await);
    let answered = b.stored_past(0).await;
    b.delete_in_block(0, 1, true).await;
    let stored = b.stored_past(answered).await;
    db(&env)
        .await
        .execute(
            "UPDATE users SET deletion_requested_at=now(), purge_after=now() WHERE id=$1",
            &[&editor],
        )
        .await
        .expect("deletion");
    // The purge's lock on the account's row, held while A's store runs.
    let purge = db(&env).await;
    purge.execute("BEGIN", &[]).await.expect("begin");
    purge
        .execute("SELECT 1 FROM users WHERE id=$1 FOR UPDATE", &[&editor])
        .await
        .expect("account row");
    // B's session changes, so A's next store carries it.
    b.ack_version(stored).await;
    assert!(a.settle(|c| c.block_text() == "bcdef").await);
    a.type_text("-a").await;
    let next = tokio::time::timeout(Duration::from_secs(8), a.stored_past(stored)).await;
    purge.execute("ROLLBACK", &[]).await.expect("rollback");
    assert!(next.is_ok(), "the store waited on the deleting account");
}

/// Q389 (Epo 2026-10-26): a server edit whose committed row the open room
/// cannot apply (a debug-only failure for a note whose id holds the hook)
/// reloads the room from the stored document: its channels close as the
/// room is reset, and the next room holds the edit. Since Q402 an agent
/// edit of an open note is the room's own admission, so the server edit
/// here is the replace-block command. Fails if the room carries on without
/// it.
#[tokio::test]
async fn a_server_edit_the_room_cannot_apply_reloads_the_room() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, material) = note_named(&env, "hello world", "capy-it-fail-service-edit").await;
    let room = format!("material:{material}:schema:1");
    let mut person = Client::open(server.port).await;
    person.joined(&room, &token(&room, &user, "write")).await;
    assert!(person.settle(|c| c.block_text() == "hello world").await);
    // Its answer waits on the projection (the API); the room's part comes
    // first either way.
    let _ = internal(
        server.port,
        "/internal/commands",
        &replace_paragraph(&user, &material, "hello world", "hello there"),
    )
    .await;
    let closed = person.until(4).await.expect("the channel closes");
    let closed = String::from_utf8_lossy(&closed);
    assert!(closed.contains("being reset"), "{closed}");
    assert_eq!(person.block_text(), "hello world");
    wait_unloaded(server.port).await;
    let mut next = Client::open(server.port).await;
    next.joined(&room, &token(&room, &user, "write")).await;
    assert!(
        next.settle(|c| c.block_text() == "hello there").await,
        "{}",
        next.block_text()
    );
}

/// Q389 (Epo 2026-10-26): a quiz edit's step spans its content and keys
/// documents, and its one payload carries one edit time, so it ends as a
/// whole: past its 24 h (its time moved back here, the gateway's signature
/// bypassed) the Undo is refused and neither document changes. Fails if a
/// document's part can still be reverted alone.
#[tokio::test]
async fn a_quiz_step_ends_as_a_whole() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let owner = user(&env).await;
    let quiz = quiz_material(&env, &owner, "private").await;
    let content_room = format!("material:{quiz}:schema:1");
    let keys_room = format!("keys:{quiz}:schema:1");
    let mut content = Client::open(server.port).await;
    let mut keys = Client::open(server.port).await;
    content
        .joined(&content_room, &token(&content_room, &owner, "write"))
        .await;
    keys.joined(&keys_room, &token(&keys_room, &owner, "write"))
        .await;
    let has_q3 = |c: &Client| map_at(&c.doc, &["questions", "q3"]).is_some();
    let has_keys = |c: &Client| map_at(&c.doc, &["keys", "q3-p"]).is_some();
    let question = serde_json::json!({
        "type": "quiz_question", "id": "q3", "children": [{ "text": "" }],
        "question": {
            "id": "q3", "layout": "paper", "labels": "letters", "stem": [],
            "parts": [{
                "id": "q3-p", "blocks": [{ "type": "text", "text": "Order these." }],
                "answer": { "type": "ordering", "items": ["a", "b"] }, "marks": 1, "solution": [],
            }],
        },
    });
    let edit = format!("e_{quiz}");
    let (status, receipt) = internal(
        server.port,
        "/internal/documents/edit",
        &note_edit(
            &owner,
            &quiz,
            &edit,
            serde_json::json!([{ "type": "insert_child", "parentType": "quiz", "afterNodeId": "q2", "node": question }]),
        ),
    )
    .await;
    assert_eq!(status, 200, "{receipt}");
    assert!(content.settle(has_q3).await);
    assert!(keys.settle(has_keys).await);
    let mut payload = receipt["undoPayload"].clone();
    assert!(
        payload["updates"]["content"].is_string() && payload["updates"]["keys"].is_string(),
        "{receipt}"
    );
    payload["issuedAt"] = serde_json::json!(unix_now() - 24 * 60 * 60);
    let (status, refusal) = internal(
        server.port,
        "/internal/documents/undo",
        &sent_back(
            &owner,
            &format!("u_{quiz}"),
            &edit,
            "material",
            &quiz,
            &payload,
        ),
    )
    .await;
    assert_eq!(
        (status, refusal["code"].as_str()),
        (409, Some("undo_unavailable")),
        "{refusal}"
    );
    let _ = keys.hears(200, 1000).await;
    assert!(has_q3(&content) && has_keys(&keys), "a document reverted");
}

/// Review r1 L5: a room never writes back the session row of an account
/// whose deletion began: the purge deletes the account's client-id rows, and
/// the room still holding its session writes none again. Fails if the next
/// store re-inserts it.
#[tokio::test]
async fn a_deleted_accounts_session_row_is_never_written_back() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (owner, editor, room) = shared_note(&env, "abcdef").await;
    let material = material_of(&room).to_owned();
    let mut a = Client::open(server.port).await;
    a.joined(&room, &token(&room, &owner, "write")).await;
    let mut b = Client::open(server.port).await;
    b.joined(&room, &token(&room, &editor, "write")).await;
    assert!(b.settle(|c| c.block_text() == "abcdef").await);
    let answered = b.stored_past(0).await;
    b.delete_in_block(0, 1, true).await;
    let stored = b.stored_past(answered).await;
    assert!(session_row(&env, &material, b.id()).await.1);
    let client = db(&env).await;
    client
        .execute(
            "UPDATE users SET deletion_requested_at=now(), purge_after=now() WHERE id=$1",
            &[&editor],
        )
        .await
        .expect("deletion");
    client
        .execute(
            "DELETE FROM material_yjs_client_ids WHERE user_id=$1",
            &[&editor],
        )
        .await
        .expect("purge");
    // B's session changes after the purge; A's next store writes changes.
    b.ack_version(stored).await;
    assert!(a.settle(|c| c.block_text() == "bcdef").await);
    a.type_text("-a").await;
    a.stored_past(stored).await;
    let rows: i64 = client
        .query_one(
            "SELECT count(*) FROM material_yjs_client_ids WHERE material_id=$1 AND client_id=$2",
            &[&material, &(b.id() as i64)],
        )
        .await
        .expect("rows")
        .get(0);
    assert_eq!(rows, 0);
}

/// Review r1 L6: what a session did after its room's last store (an
/// acknowledgement, a departure) reaches its row when the room unloads.
/// Fails if the unload writes nothing.
#[tokio::test]
async fn an_unloading_room_writes_its_sessions_last_state() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (_, room, mut writer) = writer(&env, server.port, "base").await;
    let material = material_of(&room).to_owned();
    let committed = writer.stored_past(0).await;
    writer.delete_in_block(0, 1, true).await;
    let stored = writer.stored_past(committed).await;
    let id = writer.id();
    assert_ne!(session_row(&env, &material, id).await.0, stored);
    writer.ack_version(stored).await;
    // The acknowledgement lands before the socket goes.
    tokio::time::sleep(Duration::from_millis(300)).await;
    drop(writer);
    wait_unloaded(server.port).await;
    let (version, seen, _) = session_row(&env, &material, id).await;
    assert_eq!((version, seen), (stored, true));
}

/// Review r1 M3, Q390: what an agent edit deleted is held beside the note,
/// written in the edit's own transaction with no room loaded, and with the
/// receipt by the store of the room that admitted it (Q402), so no fold
/// collects what its Undo payload may restore. Fails if the edit's
/// deletions are not held with its write.
#[tokio::test]
async fn an_agent_edits_deletions_are_held_with_its_commit() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, material) = note(&env, "hello world").await;
    let edit = |id: &str, expected: &str, text: &str| {
        note_edit(
            &user,
            &material,
            id,
            serde_json::json!([{ "type": "replace_text", "blockId": "b1", "expectedText": expected, "text": text }]),
        )
    };
    // No room loaded.
    let (status, receipt) = internal(
        server.port,
        "/internal/documents/edit",
        &edit(&format!("e1_{material}"), "world", "there"),
    )
    .await;
    assert_eq!(status, 200, "{receipt}");
    let alone = all_ids(&agent_held(&env, &material).await);
    assert!(!alone.is_empty());
    // A room loaded.
    let room = format!("material:{material}:schema:1");
    let mut person = Client::open(server.port).await;
    person.joined(&room, &token(&room, &user, "write")).await;
    assert!(person.settle(|c| c.block_text() == "hello there").await);
    let (status, receipt) = internal(
        server.port,
        "/internal/documents/edit",
        &edit(&format!("e2_{material}"), "there", "folks"),
    )
    .await;
    assert_eq!(status, 200, "{receipt}");
    // The room's store writes them with the receipt (Q402).
    assert!(receipt_stored(&env, &format!("e2_{material}")).await);
    assert!(grew(&alone, &all_ids(&agent_held(&env, &material).await)));
}

/// The replace-block command of a note's only paragraph `b1`, a service
/// edit (Q402 leaves agent edits of an open note to the room's admission).
fn replace_paragraph(user: &str, material: &str, from: &str, to: &str) -> serde_json::Value {
    serde_json::json!({
        "actorUserId": user,
        "expectedBlock": { "type": "p", "id": "b1", "children": [{ "text": from }] },
        "materialId": material,
        "replacementBlock": { "type": "p", "id": "b1", "children": [{ "text": to }] },
        "room": format!("material:{material}:schema:1"),
        "type": "replace-block",
    })
}

/// The agent holds as stored: each batch's arrival (Unix seconds) and ids.
async fn agent_held(env: &Env, material: &str) -> Vec<(u64, yrs::IdSet)> {
    let bytes: Option<Vec<u8>> = db(env)
        .await
        .query_one(
            "SELECT agent_held FROM material_yjs_documents WHERE material_id=$1",
            &[&material],
        )
        .await
        .expect("document")
        .get(0);
    let bytes = bytes.expect("agent holds");
    let mut at = 0;
    let mut batches = Vec::new();
    for _ in 0..read_var(&bytes, &mut at) {
        let arrived = read_var(&bytes, &mut at);
        let len = read_var(&bytes, &mut at) as usize;
        let ids = yrs::IdSet::decode_v1(&bytes[at..at + len]).expect("ids");
        at += len;
        batches.push((arrived, ids));
    }
    batches
}

/// All the ids of stored agent holds.
fn all_ids(batches: &[(u64, yrs::IdSet)]) -> yrs::IdSet {
    let mut ids = yrs::IdSet::new();
    for (_, batch) in batches {
        ids.merge_with(batch.clone());
    }
    ids
}

/// Whether `inner` is inside `outer` and smaller.
fn grew(inner: &yrs::IdSet, outer: &yrs::IdSet) -> bool {
    let mut both = outer.clone();
    both.merge_with(inner.clone());
    &both == outer && inner != outer
}

/// Q385, Q390: the agent holds cover what an agent edit, its Undo and then
/// its Redo deleted, each held from the agent edit's time (an Undo or Redo
/// keeps its payload's time, so it does not restart the 24 h), with no room
/// loaded. Fails if a step's deletions are not held, or are held from their
/// own time.
#[tokio::test]
async fn an_agent_edits_undo_and_redo_are_held_from_the_edit() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, material) = note(&env, "hello world").await;
    let (edit, undo, redo) = (
        format!("e_{material}"),
        format!("u_{material}"),
        format!("r_{material}"),
    );
    let (status, receipt) = internal(
        server.port,
        "/internal/documents/edit",
        &note_edit(
            &user,
            &material,
            &edit,
            serde_json::json!([{ "type": "replace_text", "blockId": "b1", "expectedText": "world", "text": "there" }]),
        ),
    )
    .await;
    assert_eq!(status, 200, "{receipt}");
    let edited = unix_now() as u64 + 1;
    let after_edit = all_ids(&agent_held(&env, &material).await);
    tokio::time::sleep(Duration::from_millis(1200)).await;
    let (status, answer) = internal(
        server.port,
        "/internal/documents/undo",
        &undo_step(&user, &undo, &material, &receipt),
    )
    .await;
    assert_eq!(status, 200, "{answer}");
    assert_eq!(
        answer["undoPayload"]["issuedAt"], receipt["undoPayload"]["issuedAt"],
        "{answer}"
    );
    let after_undo = all_ids(&agent_held(&env, &material).await);
    tokio::time::sleep(Duration::from_millis(1200)).await;
    let (status, answer) = internal(
        server.port,
        "/internal/documents/undo",
        &undo_step(&user, &redo, &material, &answer),
    )
    .await;
    assert_eq!(status, 200, "{answer}");
    let batches = agent_held(&env, &material).await;
    assert!(grew(&after_edit, &after_undo), "the Undo's deletions");
    assert!(
        grew(&after_undo, &all_ids(&batches)),
        "the Redo's deletions"
    );
    assert!(
        batches.iter().all(|(arrived, _)| *arrived <= edited),
        "held from the edit ({edited}): {:?}",
        batches
            .iter()
            .map(|(arrived, _)| arrived)
            .collect::<Vec<_>>()
    );
}

/// Q385, r1 L4: an agent edit's receipt says until when its Undo is offered
/// (24 h from the edit, the time its payload carries), and the server
/// refuses a payload past that (its time moved back here, the gateway's
/// signature bypassed): `undo_unavailable`, and the note keeps the edit.
/// Fails if the server takes a payload past its 24 h.
#[tokio::test]
async fn an_agent_edits_undo_is_refused_24_hours_after_the_edit() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, material) = note(&env, "hello world").await;
    let edit = format!("e_{material}");
    let (status, receipt) = internal(
        server.port,
        "/internal/documents/edit",
        &note_edit(
            &user,
            &material,
            &edit,
            serde_json::json!([{ "type": "replace_text", "blockId": "b1", "expectedText": "world", "text": "there" }]),
        ),
    )
    .await;
    assert_eq!(status, 200, "{receipt}");
    let issued = receipt["undoPayload"]["issuedAt"]
        .as_i64()
        .expect("the edit's time");
    let until = receipt["effect"]["undo"]["expiresAt"]
        .as_str()
        .expect("expiresAt");
    let day = std::time::UNIX_EPOCH + Duration::from_secs(issued as u64 + 24 * 60 * 60);
    assert_eq!(until, observe_iso(day), "{receipt}");
    let mut payload = receipt["undoPayload"].clone();
    payload["issuedAt"] = serde_json::json!(unix_now() - 24 * 60 * 60);
    let (status, refusal) = internal(
        server.port,
        "/internal/documents/undo",
        &sent_back(
            &user,
            &format!("u_{material}"),
            &edit,
            "material",
            &material,
            &payload,
        ),
    )
    .await;
    assert_eq!(
        (status, refusal["code"].as_str()),
        (409, Some("undo_unavailable")),
        "{refusal}"
    );
    assert_eq!(
        note_blocks(server.port, &user, &material).await,
        [("b1".to_owned(), "hello there".to_owned())]
    );
}

/// `time` as the server writes it (`Date.toISOString()`), whole seconds.
fn observe_iso(time: std::time::SystemTime) -> String {
    let secs = time
        .duration_since(std::time::UNIX_EPOCH)
        .expect("time")
        .as_secs() as i64;
    let (days, rem) = (secs.div_euclid(86_400), secs.rem_euclid(86_400));
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.000Z",
        rem / 3600,
        rem % 3600 / 60,
        rem % 60
    )
}

/// Each log keeps exactly the last delta, including its byte charge.
async fn one_delta(env: &Env, material: &str, keys: bool) -> i64 {
    let (state, log) = if keys {
        ("material_yjs_keys", "material_yjs_key_updates")
    } else {
        ("material_yjs_documents", "material_yjs_updates")
    };
    let row = db(env)
        .await
        .query_one(
            &format!(
                "SELECT u.seq, d.log_rows=1 AND d.log_bytes=octet_length(u.update)
                  FROM {state} d JOIN {log} u USING (material_id) WHERE material_id=$1"
            ),
            &[&material],
        )
        .await
        .expect("one durable delta");
    assert!(row.get::<_, bool>(1));
    row.get(0)
}

#[tokio::test]
async fn roomless_folds_keep_undo_receipts_and_older_offline_edits() {
    let Some(env) = env() else { return };
    let server = start_configured(
        &env,
        env.api.as_deref(),
        &[("COLLABORATION_FOLD_MIN_BYTES", "1")],
    )
    .await;
    let (user, material) = note(&env, "old").await;
    let room = format!("material:{material}:schema:1");
    let mut editor = synced(server.port, &room, &user, "old").await;
    // The server records the draft writer's client ID on the first save.
    editor.type_text(" note.").await;
    editor.until(6).await.expect("ack");
    persisted(&mut editor, "online").await;
    let draft = drafted(&editor.doc, typed_into_note(" offline"));
    drop(editor);
    unloaded(server.port).await;
    assert!(log_folded(&env, &material).await);
    let edit = |id: &str, before: &str, after: &str| {
        note_edit(
            &user,
            &material,
            &format!("{id}_{material}"),
            serde_json::json!([{ "type":"replace_text", "blockId":"b1", "expectedText":before, "text":after }]),
        )
    };
    let send = |body| async move {
        let (status, receipt) = internal(server.port, "/internal/documents/edit", &body).await;
        assert_eq!(status, 200, "{receipt}");
        receipt
    };
    let first = edit("first", "old", &"a".repeat(400));
    let receipt = send(first.clone()).await;
    let seq = one_delta(&env, &material, false).await;
    send(edit("second", "note", "page")).await;
    assert_eq!(one_delta(&env, &material, false).await, seq + 1);
    assert_eq!(send(first).await["operationId"], receipt["operationId"]);
    let (status, undo) = internal(
        server.port,
        "/internal/documents/undo",
        &undo_step(&user, &format!("u_{material}"), &material, &receipt),
    )
    .await;
    assert_eq!(status, 200, "{undo}");
    // The small second edit stayed below the new base's byte threshold.
    // Retrying the first operation wrote nothing, then Undo appended once.
    assert_eq!(log_rows(&env, &material).await, 2);
    let (status, result) = send_drafts(
        server.port,
        &room,
        Some(&token(&room, &user, "write")),
        Some(ORIGIN),
        draft,
    )
    .await;
    assert_eq!(status, 200, "{result}");
    drop(synced(server.port, &room, &user, "old page. offline").await);
}

#[tokio::test]
async fn roomless_quiz_folds_keep_both_logs_at_their_own_sequences() {
    let Some(env) = env() else { return };
    let server = start_configured(
        &env,
        env.api.as_deref(),
        &[("COLLABORATION_FOLD_MAX_ROWS", "1")],
    )
    .await;
    let owner = user(&env).await;
    let quiz = quiz_material(&env, &owner, "private").await;
    let edit = note_edit(
        &owner,
        &quiz,
        &format!("e_{quiz}"),
        serde_json::json!([{ "type": "remove_child", "parentType": "quiz", "nodeId": "q2" }]),
    );
    let (status, receipt) = internal(server.port, "/internal/documents/edit", &edit).await;
    assert_eq!(status, 200, "{receipt}");
    let seq = one_delta(&env, &quiz, false).await;
    assert_eq!(one_delta(&env, &quiz, true).await, seq + 1);
    let (status, undo) = internal(
        server.port,
        "/internal/documents/undo",
        &undo_step(&owner, &format!("u_{quiz}"), &quiz, &receipt),
    )
    .await;
    assert_eq!(status, 200, "{undo}");
    assert_eq!(one_delta(&env, &quiz, false).await, seq + 2);
    assert_eq!(one_delta(&env, &quiz, true).await, seq + 3);
    for (kind, root, id) in [("material", "questions", "q2"), ("keys", "keys", "q2-p")] {
        let room = format!("{kind}:{quiz}:schema:1");
        let mut reader = Client::open(server.port).await;
        reader.joined(&room, &token(&room, &owner, "write")).await;
        assert!(
            reader
                .settle(|c| map_at(&c.doc, &[root, id]).is_some())
                .await
        );
    }
}

/// The no-room line (Epo 2026-10-22, Q165): an agent edit of plain text in
/// a note nobody has open, and its Undo, write the stored note and load no
/// room (a children pass, which loads it, runs only for a write naming
/// assets or embedded materials). Fails if either loads the note's room.
#[tokio::test]
async fn an_agent_edit_and_its_undo_load_no_room() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, material) = note(&env, "hello world").await;
    let no_room = || async {
        for _ in 0..15 {
            assert_eq!(active_rooms(server.port).await, 0, "a room loaded");
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    };
    let (status, receipt) = internal(
        server.port,
        "/internal/documents/edit",
        &note_edit(
            &user,
            &material,
            &format!("e_{material}"),
            serde_json::json!([{ "type": "replace_text", "blockId": "b1", "expectedText": "world", "text": "there" }]),
        ),
    )
    .await;
    assert_eq!(status, 200, "{receipt}");
    no_room().await;
    let (status, answer) = internal(
        server.port,
        "/internal/documents/undo",
        &undo_step(&user, &format!("u_{material}"), &material, &receipt),
    )
    .await;
    assert_eq!(status, 200, "{answer}");
    no_room().await;
    assert_eq!(
        note_blocks(server.port, &user, &material).await,
        [("b1".to_owned(), "hello world".to_owned())]
    );
}

/// Review r1 L2: a note Undo whose result passes the note's size limits (a
/// removal undone after a later edit filled the note to its block cap) is
/// refused as an Undo too large, as a source's is, not as a quota refusal,
/// and writes nothing. Fails if it answers `quota_rejected`.
#[tokio::test]
async fn a_note_undo_past_its_limits_is_refused_as_too_large() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let p = |id: String, text: &str| serde_json::json!({ "type": "p", "id": id, "children": [{ "text": text }] });
    // 4,990 paragraphs: 9,980 of the 10,000 nodes a note may hold.
    let value: Vec<_> = (0..4990).map(|i| p(format!("b{i}"), "line")).collect();
    let (user, material) = note_with(&env, serde_json::Value::Array(value)).await;
    let removes: Vec<_> = (0..10)
        .map(|i| serde_json::json!({ "type": "remove_block", "blockId": format!("b{i}"), "expectedText": "line" }))
        .collect();
    let edit = format!("e1_{material}");
    let (status, removal) = internal(
        server.port,
        "/internal/documents/edit",
        &note_edit(&user, &material, &edit, serde_json::Value::Array(removes)),
    )
    .await;
    assert_eq!(status, 200, "{removal}");
    let added: Vec<_> = (0..15).map(|i| p(format!("n{i}"), "more")).collect();
    let (status, insert) = internal(
        server.port,
        "/internal/documents/edit",
        &note_edit(
            &user,
            &material,
            &format!("e2_{material}"),
            serde_json::json!([{ "type": "insert_block", "afterBlockId": "b4989", "blocks": added }]),
        ),
    )
    .await;
    assert_eq!(status, 200, "{insert}");
    let (status, refusal) = internal(
        server.port,
        "/internal/documents/undo",
        &undo_step(&user, &format!("u_{material}"), &material, &removal),
    )
    .await;
    assert_eq!(
        (
            status,
            refusal["code"].as_str(),
            refusal["message"].as_str()
        ),
        (
            409,
            Some("undo_unavailable"),
            Some("this edit is too large to undo")
        ),
        "{refusal}"
    );
    let count: i64 = db(&env)
        .await
        .query_one(
            "SELECT count(*) FROM agent_operations WHERE undo_of=$1",
            &[&edit],
        )
        .await
        .expect("receipts")
        .get(0);
    assert_eq!(count, 0, "a refused Undo wrote its receipt");
}

/// Review r1 L3 (defence in depth behind the gateway's signature, which this
/// internal route comes after): an edit that only removed has a payload of
/// copies alone, anchored on ids a note seeded alike holds too. Sent to that
/// other note of the same user's (so the step's actor check passes, Q432) it
/// is refused, and the other note stays as it was. End to end
/// only: with the anchor check reverted another check still refuses it here,
/// so `ydoc::undo`'s `a_deletion_only_payload_of_a_note_seeded_alike_is_unheld`
/// is the check's revert test.
#[tokio::test]
async fn a_removal_payload_of_a_note_seeded_alike_is_refused() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let p = |id: &str, text: &str| serde_json::json!({ "type": "p", "id": id, "children": [{ "text": text }] });
    let value = serde_json::json!([p("b1", "first"), p("b2", "second")]);
    let (user, material) = note_with(&env, value.clone()).await;
    let other = note_for(&env, &user, "").await;
    db(&env)
        .await
        .execute(
            "UPDATE materials SET content=$2 WHERE id=$1",
            &[
                &other,
                &serde_json::json!({ "schemaVersion": 1, "value": value }),
            ],
        )
        .await
        .expect("content");
    let edit = format!("e_{other}");
    let (status, receipt) = internal(
        server.port,
        "/internal/documents/edit",
        &note_edit(
            &user,
            &other,
            &edit,
            serde_json::json!([{ "type": "remove_block", "blockId": "b2", "expectedText": "second" }]),
        ),
    )
    .await;
    assert_eq!(status, 200, "{receipt}");
    let (status, refusal) = internal(
        server.port,
        "/internal/documents/undo",
        &sent_back(
            &user,
            &format!("u_{material}"),
            &edit,
            "material",
            &material,
            &receipt["undoPayload"],
        ),
    )
    .await;
    assert_eq!(
        (status, refusal["code"].as_str()),
        (409, Some("undo_unavailable")),
        "{refusal}"
    );
    assert_eq!(
        note_blocks(server.port, &user, &material).await,
        [
            ("b1".to_owned(), "first".to_owned()),
            ("b2".to_owned(), "second".to_owned())
        ]
    );
}

/// Review r1 L1: a viewer whose token turns writable (a role upgrade, then a
/// refresh) gets a session at its first write like any session: its
/// deletions are held and its id recorded. Fails if a channel that joined as
/// a viewer holds nothing.
#[tokio::test]
async fn a_viewer_whose_token_turns_writable_gets_a_session_at_its_first_write() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (_, _, room) = shared_note(&env, "abcdef").await;
    let material = material_of(&room).to_owned();
    let viewer = user(&env).await;
    let client = db(&env).await;
    client
        .execute(
            "INSERT INTO workspace_members (workspace_id, user_id, role)
             SELECT workspace_id, $2, 'viewer' FROM materials WHERE id=$1",
            &[&material, &viewer],
        )
        .await
        .expect("viewer");
    let mut v = Client::open(server.port).await;
    assert_eq!(v.joined(&room, &token(&room, &viewer, "read")).await, 0);
    assert!(v.settle(|c| c.block_text() == "abcdef").await);
    // A raised role closes nothing, so the channel's token turns writable.
    client
        .execute(
            "UPDATE workspace_members SET role='editor' WHERE user_id=$1",
            &[&viewer],
        )
        .await
        .expect("upgrade");
    let mut refresh = Vec::new();
    varbytes(&mut refresh, token(&room, &viewer, "write").as_bytes());
    v.send(11, &refresh).await;
    // The refresh lands before the edit.
    tokio::time::sleep(Duration::from_millis(500)).await;
    let held = v.delete_in_block(0, 2, true).await;
    v.until(6).await.expect("the deletion is acknowledged");
    let answered = v.stored_past(0).await;
    v.stored_past(answered).await;
    assert_eq!(session_row(&env, &material, v.id()).await.2, held);
}

/// How many receipts of `operation` are stored now.
async fn receipts_now(env: &Env, operation: &str) -> i64 {
    db(env)
        .await
        .query_one(
            "SELECT count(*) FROM agent_operations WHERE id=$1",
            &[&operation],
        )
        .await
        .expect("receipts")
        .get(0)
}

/// Waits until `operation`'s receipt is stored, at most 10 s: a loaded room
/// writes it with the store it starts at admission (Q402, Q403).
async fn receipt_stored(env: &Env, operation: &str) -> bool {
    for _ in 0..100 {
        let stored: i64 = db(env)
            .await
            .query_one(
                "SELECT count(*) FROM agent_operations WHERE id=$1",
                &[&operation],
            )
            .await
            .expect("receipts")
            .get(0);
        if stored > 0 {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    false
}

/// Q826 A for a note: an agent edit computed with no room open, held after
/// its snapshot (a debug hook) while a person opens the note, goes through
/// that room's admission like a person's edit: its receipt is the room's (no
/// projection pending) and the person sees the edit. Fails if the edit
/// writes its rows past the room that opened.
#[tokio::test]
async fn a_note_agent_edit_held_while_a_room_opens_is_admitted_by_it() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, material) = note_named(&env, "hello world", "capy-it-hold-no-room").await;
    let request = note_edit(
        &user,
        &material,
        &format!("e_{material}"),
        serde_json::json!([{ "type": "replace_text", "blockId": "b1", "expectedText": "world", "text": "there" }]),
    );
    let port = server.port;
    let edited =
        tokio::spawn(async move { internal(port, "/internal/documents/edit", &request).await });
    let room = format!("material:{material}:schema:1");
    held(&env, &room).await;
    let mut person = Client::open(server.port).await;
    person.joined(&room, &token(&room, &user, "write")).await;
    assert!(person.settle(|c| c.block_text() == "hello world").await);
    release(&env, &room).await;
    let (status, receipt) = edited.await.expect("the edit");
    assert_eq!(status, 200, "{receipt}");
    assert!(
        receipt["effect"].get("projectionPending").is_none(),
        "{receipt}"
    );
    assert!(person.settle(|c| c.block_text() == "hello there").await);
}

/// Q402, Q403 (Epo 2026-10-26): an open note's room admits an agent edit
/// like a person's edit and the tool hears done at admission, before the
/// store (each store of this note commits a second late, a debug hook): the
/// receipt is not stored yet, the editor already has the edit, the agent's
/// read and the note's live content show it. A retry gets the room's
/// receipt and changes nothing; an Undo clicked before the store works on
/// its payload. The receipts and the held deletions are then written by the
/// room's stores, and a retry after them still changes nothing. Fails if
/// the edit is written before its answer, a retry applies twice, the Undo
/// needs a stored step, or a store leaves the receipts or holds out.
#[tokio::test]
async fn an_open_room_admits_an_agent_edit_and_its_store_writes_the_receipt() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, material) = note_named(&env, "hello world", "capy-it-slow-store").await;
    let room = format!("material:{material}:schema:1");
    let mut person = Client::open(server.port).await;
    person.joined(&room, &token(&room, &user, "write")).await;
    assert!(person.settle(|c| c.block_text() == "hello world").await);
    let (edit, undo) = (format!("e_{material}"), format!("u_{material}"));
    let request = note_edit(
        &user,
        &material,
        &edit,
        serde_json::json!([{ "type": "replace_text", "blockId": "b1", "expectedText": "world", "text": "there" }]),
    );
    let (status, receipt) = internal(server.port, "/internal/documents/edit", &request).await;
    assert_eq!(status, 200, "{receipt}");
    // The room projects it like a person's edit (Q432 L3).
    assert!(
        receipt["effect"].get("projectionPending").is_none(),
        "{receipt}"
    );
    let stored: i64 = db(&env)
        .await
        .query_one(
            "SELECT count(*) FROM agent_operations WHERE id=$1",
            &[&edit],
        )
        .await
        .expect("receipts")
        .get(0);
    assert_eq!(stored, 0, "the receipt was written before the answer");
    assert!(person.settle(|c| c.block_text() == "hello there").await);
    assert_eq!(
        note_blocks(server.port, &user, &material).await,
        [("b1".to_owned(), "hello there".to_owned())]
    );
    let (status, live) = internal(
        server.port,
        "/internal/materials/live",
        &serde_json::json!({ "room": room }),
    )
    .await;
    assert_eq!(status, 200, "{live}");
    assert_eq!(
        live["content"]["value"][0]["children"][0]["text"], "hello there",
        "{live}"
    );
    // A retry while unsaved: the room's receipt, no second change.
    let (status, again) = internal(server.port, "/internal/documents/edit", &request).await;
    assert_eq!(
        (status, again["operationId"].as_str()),
        (200, Some(edit.as_str())),
        "{again}"
    );
    assert!(again.get("undoPayload").is_none(), "{again}");
    // The Undo before the store: its step is the room's.
    let (status, answer) = internal(
        server.port,
        "/internal/documents/undo",
        &undo_step(&user, &undo, &material, &receipt),
    )
    .await;
    assert_eq!(status, 200, "{answer}");
    assert_eq!(answer["effect"]["operation"], "edit_undone", "{answer}");
    assert!(person.settle(|c| c.block_text() == "hello world").await);
    assert!(receipt_stored(&env, &edit).await, "the edit's receipt");
    assert!(receipt_stored(&env, &undo).await, "the Undo's receipt");
    let undone_of: Option<String> = db(&env)
        .await
        .query_one("SELECT undo_of FROM agent_operations WHERE id=$1", &[&undo])
        .await
        .expect("the Undo's receipt")
        .get(0);
    assert_eq!(undone_of.as_deref(), Some(edit.as_str()));
    assert!(!all_ids(&agent_held(&env, &material).await).is_empty());
    let (status, again) = internal(server.port, "/internal/documents/edit", &request).await;
    assert_eq!(
        (status, again["operationId"].as_str()),
        (200, Some(edit.as_str())),
        "{again}"
    );
    let _ = person.hears(200, 300).await;
    assert_eq!(person.block_text(), "hello world");
}

/// A quiz owned by `owner` whose id starts with `prefix`.
async fn quiz_named(env: &Env, owner: &str, prefix: &str) -> String {
    quiz_material_as(env, owner, "private", format!("{prefix}_{}", uuid_like())).await
}

/// Q403 (Epo 2026-10-26): a quiz edit whose content room is open (a reader
/// has the quiz) loads its keys room, and both rooms admit it together:
/// the reader's room gets the question, the keys room its key, and both
/// documents are stored at once (the store debounce is a minute here). When
/// the keys room refuses its part (a debug hook for a quiz whose id holds
/// it), neither room takes any of it. Fails if a half-loaded quiz is
/// written past its open room, either room waits for its debounce, or one
/// room keeps its part of a refused edit.
#[tokio::test]
async fn a_quiz_edit_is_admitted_by_both_its_rooms_or_neither() {
    let Some(env) = env() else { return };
    let server = start_configured(
        &env,
        env.api.as_deref(),
        &[
            ("COLLABORATION_DEBOUNCE_MS", "60000"),
            ("COLLABORATION_MAX_DEBOUNCE_MS", "60000"),
        ],
    )
    .await;
    let owner = user(&env).await;
    let question = serde_json::json!({
        "type": "quiz_question", "id": "q3", "children": [{ "text": "" }],
        "question": {
            "id": "q3", "layout": "paper", "labels": "letters", "stem": [],
            "parts": [{
                "id": "q3-p", "blocks": [{ "type": "text", "text": "Order these." }],
                "answer": { "type": "ordering", "items": ["a", "b"] }, "marks": 1, "solution": [],
            }],
        },
    });
    let insert = serde_json::json!([{ "type": "insert_child", "parentType": "quiz", "afterNodeId": "q2", "node": question }]);
    let has_q3 = |c: &Client| map_at(&c.doc, &["questions", "q3"]).is_some();

    let quiz = quiz_material(&env, &owner, "private").await;
    let room = format!("material:{quiz}:schema:1");
    let mut content = Client::open(server.port).await;
    content.joined(&room, &token(&room, &owner, "write")).await;
    assert!(
        content
            .settle(|c| map_at(&c.doc, &["questions", "q2"]).is_some())
            .await
    );
    assert_eq!(active_rooms(server.port).await, 1);
    let (status, receipt) = internal(
        server.port,
        "/internal/documents/edit",
        &note_edit(&owner, &quiz, &format!("e_{quiz}"), insert.clone()),
    )
    .await;
    assert_eq!(status, 200, "{receipt}");
    assert!(content.settle(has_q3).await);
    // The keys room loaded for the edit has no member, so it may store and
    // unload before a room count is read: its part shows in its stored rows
    // and in its document once joined.
    let keys_room = format!("keys:{quiz}:schema:1");
    let mut keys = Client::open(server.port).await;
    keys.joined(&keys_room, &token(&keys_room, &owner, "write"))
        .await;
    assert!(
        keys.settle(|c| map_at(&c.doc, &["keys", "q3-p"]).is_some())
            .await
    );
    assert!(receipt_stored(&env, &format!("e_{quiz}")).await);
    // Stored well before the minute's debounce: the stored keys document
    // holds the key, whether the memberless room's unload folded its row into
    // the base or not (a row count can drop at that fold).
    let mut held = false;
    for _ in 0..50 {
        held = stored_keys_hold(&env, &quiz, "q3-p").await;
        if held {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert!(held, "the keys room did not store its part");

    let refused = quiz_named(&env, &owner, "capy-it-refuse-agent-keys").await;
    let room = format!("material:{refused}:schema:1");
    let mut content = Client::open(server.port).await;
    content.joined(&room, &token(&room, &owner, "write")).await;
    assert!(
        content
            .settle(|c| map_at(&c.doc, &["questions", "q2"]).is_some())
            .await
    );
    let (status, refusal) = internal(
        server.port,
        "/internal/documents/edit",
        &note_edit(&owner, &refused, &format!("e_{refused}"), insert),
    )
    .await;
    assert_ne!(status, 200, "{refusal}");
    let _ = content.hears(200, 500).await;
    assert!(!has_q3(&content), "the content room kept its part");
    let keys_room = format!("keys:{refused}:schema:1");
    let mut keys = Client::open(server.port).await;
    keys.joined(&keys_room, &token(&keys_room, &owner, "write"))
        .await;
    assert!(
        keys.settle(|c| map_at(&c.doc, &["keys", "q2-p"]).is_some())
            .await
    );
    assert!(map_at(&keys.doc, &["keys", "q3-p"]).is_none());
}

/// Q402: a text source's room refuses an agent edit it would refuse from a
/// person, as it does: an append past the room's state cap is refused
/// (`413`), nothing of it lands, and the same append typed by the person
/// closes their channel for size. Fails if the room takes an agent edit
/// past the checks a person's update gets.
#[tokio::test]
async fn an_open_room_refuses_an_agent_edit_as_it_refuses_a_persons() {
    let Some(env) = env() else { return };
    let gateway = gateway(&env).await;
    let server = start_with(&env, Some(&gateway.url)).await;
    let growth = sources::STATE_WRITE_RESERVE_BYTES as usize + 100 * 1024;
    let (mut client, user, file, base) = capped_text_source(&env, &gateway, &server, growth).await;
    let appended = "b".repeat(150 * 1024);
    let edit = serde_json::json!({
        "actorUserId": user,
        "commands": [{
            "type": "replace_text",
            "expectedText": "END",
            "offset": base.len() - 3,
            "text": format!("END{appended}"),
        }],
        "operation": { "id": format!("op_{file}"), "requestHash": "h1" },
        "target": { "id": file, "kind": "source_file" },
    });
    let (status, refusal) = internal(server.port, "/internal/documents/edit", &edit).await;
    assert_eq!(status, 413, "{refusal}");
    let _ = client.hears(200, 500).await;
    assert_eq!(source_text(&client).len(), base.len());
    // An agent's refusal loses no one's work: no edit incident (Q432 L4);
    // the person's below records one.
    assert_eq!(file_incidents(&env, &file).await, 0);
    type_at_start(&mut client, &appended).await;
    closed_for_size(client.until(4).await);
    let mut recorded = 0;
    for _ in 0..50 {
        recorded = file_incidents(&env, &file).await;
        if recorded > 0 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert!(recorded > 0, "the person's refusal recorded no incident");
}

/// The edit incidents recorded for a file or material.
async fn file_incidents(env: &Env, file: &str) -> i64 {
    db(env)
        .await
        .query_one(
            "SELECT count(*) FROM edit_incidents WHERE file_id=$1",
            &[&file],
        )
        .await
        .expect("incidents")
        .get(0)
}

/// Q402, Q399 M1: the same agent edit of an open text source sent twice at
/// once (a pipeline retry while the first is still on its way) lands once:
/// the room admits the first and answers the second with its receipt, which
/// the room's checkpoint stores with its Undo ref. Fails if the second
/// applies again.
#[tokio::test]
async fn a_source_edit_retried_at_its_open_room_lands_once() {
    let Some(env) = env() else { return };
    let gateway = gateway(&env).await;
    let server = start_with(&env, Some(&gateway.url)).await;
    let (user, file) = text_file(&env, &gateway, "hello world").await;
    let room = format!("source:{file}:epoch:1");
    let mut client = Client::open(server.port).await;
    client.joined(&room, &token(&room, &user, "write")).await;
    assert!(client.settle(|c| source_text(c) == "hello world").await);
    let edit = format!("e_{file}");
    let body = source_edit(
        &user,
        &file,
        &edit,
        serde_json::json!([{ "type": "replace_text", "expectedText": "world", "text": "there" }]),
    );
    let ((first, a), (second, b)) = tokio::join!(
        internal(server.port, "/internal/documents/edit", &body),
        internal(server.port, "/internal/documents/edit", &body),
    );
    assert_eq!((first, second), (200, 200), "{a} {b}");
    assert_eq!(a["operationId"], b["operationId"]);
    assert!(client.settle(|c| source_text(c) == "hello there").await);
    let _ = client.hears(200, 500).await;
    assert_eq!(source_text(&client), "hello there");
    assert!(receipt_stored(&env, &edit).await);
    assert_eq!(
        stored_undo(&env, &edit).await.as_deref(),
        Some(edit.as_str())
    );
}

/// Review r2 M1: with no room loaded, a source edit retried after its
/// checkpoint committed is answered with its stored receipt, no Undo payload
/// of its own and nothing computed or written again (the edit would still
/// apply to the text it left); two requests of one operation racing its
/// checkpoint land once, the second answered by Go's replay without a
/// payload. Fails if a retry recomputes the edit and reaches a checkpoint,
/// or a replayed retry offers its own change as the step's Undo.
#[tokio::test]
async fn a_source_edit_retried_after_its_checkpoint_is_replayed() {
    use std::sync::atomic::Ordering::Relaxed;
    let Some(env) = env() else { return };
    let gateway = gateway(&env).await;
    let server = start_with(&env, Some(&gateway.url)).await;
    let (user, file) = text_file(&env, &gateway, "hello world").await;
    let edit = format!("e_{file}");
    let body = source_edit(
        &user,
        &file,
        &edit,
        serde_json::json!([{ "type": "replace_text", "expectedText": "world", "text": "world!" }]),
    );
    let (status, receipt) = internal(server.port, "/internal/documents/edit", &body).await;
    assert_eq!(status, 200, "{receipt}");
    assert!(receipt["undoPayload"].is_object(), "{receipt}");
    let checkpoints = gateway.checkpoints.load(Relaxed);
    let (status, again) = internal(server.port, "/internal/documents/edit", &body).await;
    assert_eq!(status, 200, "{again}");
    assert_eq!(again["operationId"], receipt["operationId"]);
    assert!(again.get("undoPayload").is_none(), "{again}");
    assert_eq!(
        gateway.checkpoints.load(Relaxed),
        checkpoints,
        "answered as stored"
    );
    // Both requests pass the stored receipt check before the slow
    // checkpoint commits; the edit still applies to the committed text.
    gateway.checkpoint_delay.store(500, Relaxed);
    let body = source_edit(
        &user,
        &file,
        &format!("e2_{file}"),
        serde_json::json!([{ "type": "replace_text", "expectedText": "hello", "text": "hello!" }]),
    );
    let ((first, a), (second, b)) = tokio::join!(
        internal(server.port, "/internal/documents/edit", &body),
        internal(server.port, "/internal/documents/edit", &body),
    );
    gateway.checkpoint_delay.store(0, Relaxed);
    assert_eq!((first, second), (200, 200), "{a} {b}");
    assert_eq!(a["operationId"], b["operationId"]);
    let offered = [&a, &b]
        .iter()
        .filter(|answer| answer["undoPayload"].is_object())
        .count();
    assert_eq!(offered, 1, "{a} {b}");
}

/// Q417 (Epo 2026-10-27): a detailed read's live note content comes only
/// from a room holding edits its projected content lacks. An open note no
/// one edited answers none (no snapshot: the stored content stands); typing
/// answers the room's content with it. Fails if a clean room answers its
/// state or a typed one none.
#[tokio::test]
async fn a_live_note_read_answers_only_a_room_with_unprojected_edits() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (_, room, mut writer) = writer(&env, server.port, "hello").await;
    let body = serde_json::json!({ "room": room });
    let (status, clean) = internal(server.port, "/internal/materials/live", &body).await;
    assert_eq!(status, 200, "{clean}");
    assert!(clean["content"].is_null(), "{clean}");
    writer.type_text("!").await;
    writer.until(6).await.expect("ack");
    let (status, typed) = internal(server.port, "/internal/materials/live", &body).await;
    assert_eq!(status, 200, "{typed}");
    let text = typed["content"]["value"][0]["children"][0]["text"].as_str();
    assert!(text.is_some_and(|text| text.contains('!')), "{typed}");
}

/// Q432 (Epo 2026-10-27, review r1 M1): a room-path agent edit holds a
/// pooled connection only for its receipt checks and its admission, never
/// through its compute. Twelve agent edits computing slowly on an open note
/// (a debug hook, three seconds each), more than the pool's ten
/// connections, leave the room's store free: a person's typing meanwhile is
/// stored within two seconds, and every edit lands after. Fails if the
/// compute holds its connection.
#[tokio::test]
async fn a_slow_agent_compute_holds_no_pool_connection() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, material) = note_named(&env, "hello", "capy-it-slow-compute").await;
    let room = format!("material:{material}:schema:1");
    let mut person = Client::open(server.port).await;
    person.joined(&room, &token(&room, &user, "write")).await;
    assert!(person.settle(|c| c.block_text() == "hello").await);
    let rows = update_rows(&env, "material_yjs_updates", &material).await;
    let edits: Vec<_> = (0..12)
        .map(|i| {
            let body = note_edit(
                &user,
                &material,
                &format!("e{i}_{material}"),
                serde_json::json!([{
                    "type": "insert_block",
                    "afterBlockId": "b1",
                    "blocks": [{ "type": "p", "id": format!("n{i}"), "children": [{ "text": format!("agent {i}") }] }],
                }]),
            );
            let port = server.port;
            tokio::spawn(async move { internal(port, "/internal/documents/edit", &body).await })
        })
        .collect();
    tokio::time::sleep(Duration::from_millis(500)).await;
    person.type_text("!").await;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
    while update_rows(&env, "material_yjs_updates", &material).await <= rows {
        assert!(
            tokio::time::Instant::now() < deadline,
            "the store waited for a connection"
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    for edit in edits {
        let (status, body) = edit.await.expect("edit");
        assert_eq!(status, 200, "{body}");
    }
}

/// Q451 (Q478): a room-path agent Undo of a note reads the stored note under
/// its first transaction and replays it once that transaction committed, so
/// the replay (a debug hook makes it three seconds slow) holds neither the
/// pooled connection nor the operation's lock: another transaction takes
/// that lock at once meanwhile, and the Undo then lands. Fails if the replay
/// runs inside the transaction.
#[tokio::test]
async fn a_note_undos_stored_replay_runs_after_its_transaction() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, material) = note_named(&env, "hello world", "capy-it-slow-replay").await;
    let room = format!("material:{material}:schema:1");
    let mut person = Client::open(server.port).await;
    person.joined(&room, &token(&room, &user, "write")).await;
    assert!(person.settle(|c| c.block_text() == "hello world").await);
    let (status, receipt) = internal(
        server.port,
        "/internal/documents/edit",
        &note_edit(
            &user,
            &material,
            &format!("e_{material}"),
            serde_json::json!([{ "type": "replace_text", "blockId": "b1", "expectedText": "world", "text": "there" }]),
        ),
    )
    .await;
    assert_eq!(status, 200, "{receipt}");
    assert!(person.settle(|c| c.block_text() == "hello there").await);
    let undo = format!("u_{material}");
    let request = undo_step(&user, &undo, &material, &receipt);
    let port = server.port;
    let sent =
        tokio::spawn(async move { internal(port, "/internal/documents/undo", &request).await });
    tokio::time::sleep(Duration::from_millis(1000)).await;
    let mut probe = db(&env).await;
    for _ in 0..5 {
        let tx = probe.transaction().await.expect("probe");
        let free: bool = tx
            .query_one(
                "SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0))",
                &[&format!("agent-operation:{undo}")],
            )
            .await
            .expect("lock")
            .get(0);
        tx.rollback().await.expect("rollback");
        assert!(
            free,
            "the Undo holds its operation's lock through the replay"
        );
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
    assert!(!sent.is_finished(), "the probe came after the replay");
    let (status, answer) = sent.await.expect("undo");
    assert_eq!(status, 200, "{answer}");
    assert!(person.settle(|c| c.block_text() == "hello world").await);
}

/// Q446 (Epo 2026-10-27, REVIEW-final-rust L1): an agent edit computed on a
/// snapshot whose block a person deletes before its admission (a slow
/// compute, a debug hook) types among letters yrs dropped with the block
/// (`named_collected`'s `Since`): it is refused `stale_target`, so the agent
/// re-reads, never answered late or as an unknown outcome (503, reported),
/// and nothing of it lands. Fails if the room admits it or answers it
/// otherwise.
#[tokio::test]
async fn an_agent_edit_into_a_block_deleted_meanwhile_is_stale() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, material) = note_named(&env, "hello world", "capy-it-slow-compute").await;
    let room = format!("material:{material}:schema:1");
    let mut person = Client::open(server.port).await;
    person.joined(&room, &token(&room, &user, "write")).await;
    assert!(person.settle(|c| c.block_text() == "hello world").await);
    person
        .insert_blocks(
            1,
            &[serde_json::json!({ "type": "p", "id": "kept", "children": [{ "text": "kept" }] })],
        )
        .await;
    assert!(person.until(6).await.is_some(), "the block's ack");
    let operation = format!("e_{material}");
    let body = note_edit(
        &user,
        &material,
        &operation,
        serde_json::json!([{ "type": "replace_text", "blockId": "b1", "expectedText": "world", "text": "there" }]),
    );
    let port = server.port;
    let edit = tokio::spawn(async move { internal(port, "/internal/documents/edit", &body).await });
    tokio::time::sleep(Duration::from_millis(500)).await;
    person
        .write(|doc| {
            let root = doc.get_or_insert_text("content");
            root.remove_range(&mut doc.transact_mut(), 0, 1);
        })
        .await;
    assert!(person.until(6).await.is_some(), "the deletion's ack");
    let (status, refusal) = edit.await.expect("edit");
    assert_eq!(
        (status, refusal["code"].as_str()),
        (409, Some("stale_target")),
        "{refusal}"
    );
    let _ = person.hears(5, 300).await;
    assert_eq!(person.block_text(), "kept");
    assert!(!receipt_stored_now(&env, &operation).await);
}

/// Q456 (Epo 2026-10-27): while a room's saves fail (a trigger refuses the
/// note's update rows: its store retries after the failure), it refuses an
/// agent edit `saves_failing` (409, which the agent's tool tells the model
/// not to retry this turn) and an agent Undo `unavailable_target` (its
/// button stays), applying neither, while the person keeps typing. Once a
/// store succeeds, the same edit is admitted. Fails if the room admits agent
/// edits while its saves fail, or still refuses them after.
#[tokio::test]
async fn a_room_whose_saves_fail_refuses_agent_edits() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, material) = note(&env, "hello world").await;
    let room = format!("material:{material}:schema:1");
    let port = server.port;
    let mut person = Client::open(port).await;
    person.joined(&room, &token(&room, &user, "write")).await;
    assert!(person.settle(|c| c.block_text() == "hello world").await);
    let edit = format!("e_{material}");
    let (status, receipt) = internal(
        port,
        "/internal/documents/edit",
        &note_edit(
            &user,
            &material,
            &edit,
            serde_json::json!([{ "type": "replace_text", "blockId": "b1", "expectedText": "hello", "text": "hi" }]),
        ),
    )
    .await;
    assert_eq!(status, 200, "{receipt}");
    assert!(receipt_stored(&env, &edit).await);
    assert!(person.settle(|c| c.block_text() == "hi world").await);
    let trigger = fail_update_rows(&env, "material_yjs_updates", &material).await;
    person.type_text("!").await;
    person.stateless("checkpoint-failed").await;
    let later = format!("l_{material}");
    let body = note_edit(
        &user,
        &material,
        &later,
        serde_json::json!([{ "type": "replace_text", "blockId": "b1", "expectedText": "world", "text": "there" }]),
    );
    let (status, refusal) = internal(port, "/internal/documents/edit", &body).await;
    assert_eq!(
        (status, refusal["code"].as_str()),
        (409, Some("saves_failing")),
        "{refusal}"
    );
    let undo = undo_step(&user, &format!("u_{material}"), &material, &receipt);
    let (status, refusal) = internal(port, "/internal/documents/undo", &undo).await;
    assert_eq!(
        (status, refusal["code"].as_str()),
        (409, Some("unavailable_target")),
        "{refusal}"
    );
    let _ = person.hears(5, 300).await;
    assert_eq!(person.block_text(), "hi world!");
    let rows = update_rows(&env, "material_yjs_updates", &material).await;
    db(&env)
        .await
        .batch_execute(&format!("DROP TRIGGER {trigger} ON material_yjs_updates"))
        .await
        .expect("drop the trigger");
    // The retry (5 s after the failure) stores the person's typing.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
    while update_rows(&env, "material_yjs_updates", &material).await <= rows {
        assert!(
            tokio::time::Instant::now() < deadline,
            "the retry never stored"
        );
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
    let (status, answer) = internal(port, "/internal/documents/edit", &body).await;
    assert_eq!(status, 200, "{answer}");
    assert!(person.settle(|c| c.block_text() == "hi there!").await);
}

/// Q456 for an Office room (a text room takes the same source branch):
/// while its saves fail (Go answers 503 and the store retries) it refuses an
/// agent edit `saves_failing` (409), applying nothing, while the person's
/// typing stays in the room; once a store succeeds, the same edit is
/// admitted. Source rooms debounce on their own clock
/// (`COLLABORATION_SOURCE_DEBOUNCE_MS`, 5 s by default). Fails if a source
/// room admits agent edits while its saves fail.
#[tokio::test]
async fn a_source_room_whose_saves_fail_refuses_agent_edits() {
    use std::sync::atomic::Ordering::Relaxed;
    use yrs::{Map, Out};
    let Some(env) = env() else { return };
    let gateway = gateway(&env).await;
    let server = start_configured(
        &env,
        Some(&gateway.url),
        &[
            ("COLLABORATION_SOURCE_DEBOUNCE_MS", "200"),
            ("COLLABORATION_SOURCE_MAX_DEBOUNCE_MS", "400"),
        ],
    )
    .await;
    let (user, file, _) = office_file(&env, &gateway, "docx").await;
    let room = format!("source:{file}:epoch:1");
    let mut person = Client::open(server.port).await;
    assert_eq!(person.joined(&room, &token(&room, &user, "write")).await, 1);
    let body = |c: &Client| {
        let txn = c.doc.transact();
        match txn.get_map("stories")?.get(&txn, "body") {
            Some(Out::YText(text)) => Some(text),
            _ => None,
        }
    };
    assert!(person.settle(|c| body(c).is_some()).await, "the body story");
    let inspect = serde_json::json!({
        "actorUserId": user,
        "office": { "start": 0, "count": 200 },
        "target": { "id": file, "kind": "source_file" },
    });
    let (_, entries) = office_entries(server.port, &inspect).await;
    let (anchor, _) = entries
        .iter()
        .find(|(_, text)| text.starts_with("Owner sentence"))
        .cloned()
        .expect("the owner sentence");
    let before = stored_checkpoint(&env, &file).await;
    gateway.fail_checkpoints.store(true, Relaxed);
    let seen = person.doc.transact().state_vector();
    let story = body(&person).expect("the body story");
    story.insert(&mut person.doc.transact_mut(), 0, "Typed ");
    let typing = person.doc.transact().encode_state_as_update_v1(&seen);
    person.send(5, &sync(2, &typing)).await;
    let (failed, _) = person.stateless("source-checkpoint-failed").await;
    assert_eq!(failed["recoverable"], true, "{failed}");
    let edit = source_edit(
        &user,
        &file,
        &format!("e_{file}"),
        serde_json::json!([{ "type": "insert_paragraph", "afterId": anchor, "text": "Inserted" }]),
    );
    let (status, refusal) = internal(server.port, "/internal/documents/edit", &edit).await;
    assert_eq!(
        (status, refusal["code"].as_str()),
        (409, Some("saves_failing")),
        "{refusal}"
    );
    let _ = person.hears(5, 300).await;
    assert!(!String::from_utf8_lossy(&person.received).contains("Inserted"));
    gateway.fail_checkpoints.store(false, Relaxed);
    // The retry (5 s after the failure) stores the typing.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
    while stored_checkpoint(&env, &file).await <= before {
        assert!(
            tokio::time::Instant::now() < deadline,
            "the retry never stored"
        );
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
    let (status, answer) = internal(server.port, "/internal/documents/edit", &edit).await;
    assert_eq!(status, 200, "{answer}");
    assert!(
        person
            .settle(|c| String::from_utf8_lossy(&c.received).contains("Inserted"))
            .await
    );
}

/// Q456 for a quiz's keys room (`RoomCmd::AgentKeys`): while the keys
/// room's saves fail (a trigger refuses its update rows under a person's
/// keys edit) it refuses an agent quiz edit that adds an answer key
/// `saves_failing` (409), the content room's saves working, and the content
/// room keeps none of it; once the keys room stores again, the same edit is
/// admitted. Fails if the keys room admits an agent's keys while its saves
/// fail.
#[tokio::test]
async fn a_quiz_whose_keys_room_saves_fail_refuses_agent_edits() {
    let Some(env) = env() else { return };
    let server = start_configured(
        &env,
        env.api.as_deref(),
        &[
            ("COLLABORATION_DEBOUNCE_MS", "200"),
            ("COLLABORATION_MAX_DEBOUNCE_MS", "400"),
        ],
    )
    .await;
    let port = server.port;
    let owner = user(&env).await;
    let question = |id: &str| {
        serde_json::json!({
            "type": "quiz_question", "id": id, "children": [{ "text": "" }],
            "question": {
                "id": id, "layout": "paper", "labels": "letters", "stem": [],
                "parts": [{
                    "id": format!("{id}-p"), "blocks": [{ "type": "text", "text": "Order these." }],
                    "answer": { "type": "ordering", "items": ["a", "b"] }, "marks": 1, "solution": [],
                }],
            },
        })
    };
    let insert = |id: &str, after: &str| serde_json::json!([{ "type": "insert_child", "parentType": "quiz", "afterNodeId": after, "node": question(id) }]);
    let quiz = quiz_material(&env, &owner, "private").await;
    // A person's keys edit, whose store fails: the keys room retries.
    let keys_room = format!("keys:{quiz}:schema:1");
    let mut keys = Client::open(port).await;
    keys.joined(&keys_room, &token(&keys_room, &owner, "write"))
        .await;
    assert!(
        keys.settle(|c| map_at(&c.doc, &["keys", "q2-p", "items"]).is_some())
            .await
    );
    let trigger = fail_update_rows(&env, "material_yjs_key_updates", &quiz).await;
    keys.write(|doc| {
        use yrs::Map;
        let items = map_at(doc, &["keys", "q2-p", "items"]).expect("items");
        let first = items
            .keys(&doc.transact())
            .next()
            .map(str::to_owned)
            .expect("an item");
        items.remove(&mut doc.transact_mut(), &first);
    })
    .await;
    assert!(keys.until(6).await.is_some(), "keys ack");
    let failing = "capy_collaboration_failed_store_queue 1";
    let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
    while !metrics_text(port).await.lines().any(|line| line == failing) {
        assert!(
            tokio::time::Instant::now() < deadline,
            "the keys store never failed"
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    let later = note_edit(&owner, &quiz, &format!("l_{quiz}"), insert("q3", "q2"));
    let (status, refusal) = internal(port, "/internal/documents/edit", &later).await;
    assert_eq!(
        (status, refusal["code"].as_str()),
        (409, Some("saves_failing")),
        "{refusal}"
    );
    let room = format!("material:{quiz}:schema:1");
    let mut content = Client::open(port).await;
    content.joined(&room, &token(&room, &owner, "write")).await;
    assert!(
        content
            .settle(|c| map_at(&c.doc, &["questions", "q2"]).is_some())
            .await
    );
    assert!(map_at(&content.doc, &["questions", "q3"]).is_none());
    db(&env)
        .await
        .batch_execute(&format!(
            "DROP TRIGGER {trigger} ON material_yjs_key_updates"
        ))
        .await
        .expect("drop the trigger");
    // The retry (5 s after the failure) stores the keys room's part.
    let stored = "capy_collaboration_failed_store_queue 0";
    let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
    while !metrics_text(port).await.lines().any(|line| line == stored) {
        assert!(
            tokio::time::Instant::now() < deadline,
            "the retry never stored"
        );
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
    let (status, answer) = internal(port, "/internal/documents/edit", &later).await;
    assert_eq!(status, 200, "{answer}");
    assert!(
        content
            .settle(|c| map_at(&c.doc, &["questions", "q3"]).is_some())
            .await
    );
}

/// Makes every row `material`'s stores insert into `table` fail (a trigger,
/// named in the answer, dropped by the caller).
async fn fail_update_rows(env: &Env, table: &str, material: &str) -> String {
    let client = db(env).await;
    client
        .batch_execute(
            "CREATE OR REPLACE FUNCTION capy_it_fail_update_row() RETURNS trigger
             LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'integration test store failure'; END $$",
        )
        .await
        .expect("the trigger function");
    let name = format!("capy_it_fail_{material}");
    client
        .batch_execute(&format!(
            "CREATE TRIGGER {name} BEFORE INSERT ON {table} FOR EACH ROW
             WHEN (NEW.material_id = '{material}') EXECUTE FUNCTION capy_it_fail_update_row()"
        ))
        .await
        .expect("the trigger");
    name
}

/// Whether an agent operation's receipt is stored, without waiting.
async fn receipt_stored_now(env: &Env, operation: &str) -> bool {
    db(env)
        .await
        .query_one(
            "SELECT count(*) FROM agent_operations WHERE id=$1",
            &[&operation],
        )
        .await
        .expect("receipts")
        .get::<_, i64>(0)
        > 0
}

/// Q432 (review r1 M2): a receipt the room's store cannot write is passed
/// over under a savepoint and reported, and the store saves everyone's
/// edits. The agent's chat is deleted between the edit's admission and its
/// store (a second late, a debug hook): the store lands without the
/// receipt, and the person's typing after it is stored too. Fails if the
/// receipt fails the store.
#[tokio::test]
async fn a_store_passes_over_a_receipt_whose_chat_was_deleted() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (owner, _, room) = shared_note_named(&env, "hello world", "capy-it-slow-store").await;
    let material = material_of(&room).to_owned();
    let client = db(&env).await;
    let conversation = format!("conv_it_{}", uuid_like());
    client
        .execute(
            "INSERT INTO conversations (id, user_id, workspace_id)
             SELECT $1, $2, workspace_id FROM materials WHERE id=$3",
            &[&conversation, &owner, &material],
        )
        .await
        .expect("conversation");
    let mut person = Client::open(server.port).await;
    person.joined(&room, &token(&room, &owner, "write")).await;
    assert!(person.settle(|c| c.block_text() == "hello world").await);
    let rows = update_rows(&env, "material_yjs_updates", &material).await;
    let edit = format!("e_{material}");
    let mut request = note_edit(
        &owner,
        &material,
        &edit,
        serde_json::json!([{ "type": "replace_text", "blockId": "b1", "expectedText": "world", "text": "there" }]),
    );
    request["operation"]["conversationId"] = serde_json::json!(conversation);
    let (status, receipt) = internal(server.port, "/internal/documents/edit", &request).await;
    assert_eq!(status, 200, "{receipt}");
    client
        .execute("DELETE FROM conversations WHERE id=$1", &[&conversation])
        .await
        .expect("chat deleted");
    assert!(person.settle(|c| c.block_text() == "hello there").await);
    person.type_text("!").await;
    assert!(
        rows_past(&env, "material_yjs_updates", &material, rows + 1).await,
        "the stores did not land"
    );
    let receipts: i64 = client
        .query_one(
            "SELECT count(*) FROM agent_operations WHERE id=$1",
            &[&edit],
        )
        .await
        .expect("receipts")
        .get(0);
    assert_eq!(receipts, 0, "the receipt of a deleted chat was written");
}

/// Q432 (review r1 M2): a room refuses a new agent edit with
/// `unavailable_target` once 256 of its agent steps wait unstored. The
/// test holds the note's lock so the room's store cannot commit: the first
/// edit's store waits on it, 255 more edits are admitted, the next is
/// refused; once the lock goes, the store writes all 256 receipts. Fails if
/// the room keeps admitting.
#[tokio::test]
async fn a_room_refuses_agent_edits_past_256_unstored() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, room, _person) = writer(&env, server.port, "hello").await;
    let material = material_of(&room).to_owned();
    let mut holder = db(&env).await;
    let lock = holder.transaction().await.expect("transaction");
    lock.execute(
        "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
        &[&material],
    )
    .await
    .expect("the note's lock");
    let insert = |i: usize| {
        note_edit(
            &user,
            &material,
            &format!("e{i}_{material}"),
            serde_json::json!([{
                "type": "insert_block",
                "afterBlockId": "b1",
                "blocks": [{ "type": "p", "id": format!("n{i}"), "children": [{ "text": "a" }] }],
            }]),
        )
    };
    // Each answers at once: an edit waiting on the held lock is a failure.
    let send = |i: usize| {
        let body = insert(i);
        let port = server.port;
        async move {
            tokio::time::timeout(
                Duration::from_secs(10),
                internal(port, "/internal/documents/edit", &body),
            )
            .await
            .unwrap_or_else(|_| panic!("edit {i} waited on the note's lock"))
        }
    };
    for i in 0..256 {
        let (status, body) = send(i).await;
        assert_eq!(status, 200, "edit {i}: {body}");
    }
    let (status, refusal) = send(256).await;
    assert_eq!(
        (status, refusal["code"].as_str()),
        (503, Some("unavailable_target")),
        "{refusal}"
    );
    lock.rollback().await.expect("lock let go");
    let mut stored = 0;
    for _ in 0..100 {
        stored = db(&env)
            .await
            .query_one(
                "SELECT count(*) FROM agent_operations WHERE actor_user_id=$1",
                &[&user],
            )
            .await
            .expect("receipts")
            .get::<_, i64>(0);
        if stored == 256 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert_eq!(stored, 256);
}

/// Security regression (Q432, review r1 M3): an agent Undo or Redo is
/// refused unless its actor made the step. A's agent edit of a shared note
/// through its open room, its store a second late (a debug hook); B, an
/// editor of the note holding A's payload, sends the Undo before the store:
/// refused 403 by the room, the text unchanged. Once the room unloaded (the
/// step stored), B's Undo through the direct write is refused the same way,
/// and an Undo naming a step never stored is refused `undo_unavailable`;
/// A's own Undo then lands. Fails if the room's or the direct path's actor
/// check is removed, or the direct path takes an Undo of a missing step.
#[tokio::test]
async fn an_undo_of_another_users_agent_step_is_refused() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (owner, editor, room) = shared_note_named(&env, "hello world", "capy-it-slow-store").await;
    let material = material_of(&room).to_owned();
    let mut person = Client::open(server.port).await;
    person.joined(&room, &token(&room, &owner, "write")).await;
    assert!(person.settle(|c| c.block_text() == "hello world").await);
    let edit = format!("e_{material}");
    let request = note_edit(
        &owner,
        &material,
        &edit,
        serde_json::json!([{ "type": "replace_text", "blockId": "b1", "expectedText": "world", "text": "there" }]),
    );
    let (status, receipt) = internal(server.port, "/internal/documents/edit", &request).await;
    assert_eq!(status, 200, "{receipt}");
    let (status, refusal) = internal(
        server.port,
        "/internal/documents/undo",
        &undo_step(&editor, &format!("u1_{material}"), &material, &receipt),
    )
    .await;
    assert_eq!(
        (status, refusal["code"].as_str()),
        (403, Some("lifecycle_rejected")),
        "{refusal}"
    );
    let _ = person.hears(200, 500).await;
    assert_eq!(person.block_text(), "hello there");
    assert!(receipt_stored(&env, &edit).await);
    drop(person);
    wait_unloaded(server.port).await;
    let (status, refusal) = internal(
        server.port,
        "/internal/documents/undo",
        &undo_step(&editor, &format!("u2_{material}"), &material, &receipt),
    )
    .await;
    assert_eq!(
        (status, refusal["code"].as_str()),
        (403, Some("lifecycle_rejected")),
        "{refusal}"
    );
    let (status, gone) = internal(
        server.port,
        "/internal/documents/undo",
        &sent_back(
            &owner,
            &format!("u3_{material}"),
            &format!("never_{material}"),
            "material",
            &material,
            &receipt["undoPayload"],
        ),
    )
    .await;
    assert_eq!(gone["code"], "undo_unavailable", "{status} {gone}");
    assert_eq!(
        note_blocks(server.port, &owner, &material).await,
        [("b1".to_owned(), "hello there".to_owned())]
    );
    let (status, answer) = internal(
        server.port,
        "/internal/documents/undo",
        &undo_step(&owner, &format!("u4_{material}"), &material, &receipt),
    )
    .await;
    assert_eq!(status, 200, "{answer}");
}

/// Security regression (Q432, review r1 M3): with no room loaded, a source
/// Undo of another user's step is refused before anything is computed or
/// written. Fails if the no-room source path skips the actor check.
#[tokio::test]
async fn a_source_undo_of_another_users_step_is_refused() {
    let Some(env) = env() else { return };
    let gateway = gateway(&env).await;
    let server = start_with(&env, Some(&gateway.url)).await;
    let (owner, file) = text_file(&env, &gateway, "hello world").await;
    let other = user(&env).await;
    let edit = format!("e_{file}");
    let body = source_edit(
        &owner,
        &file,
        &edit,
        serde_json::json!([{ "type": "replace_text", "expectedText": "world", "text": "there" }]),
    );
    let (status, receipt) = internal(server.port, "/internal/documents/edit", &body).await;
    assert_eq!(status, 200, "{receipt}");
    let checkpoints = gateway
        .checkpoints
        .load(std::sync::atomic::Ordering::Relaxed);
    let (status, refusal) = internal(
        server.port,
        "/internal/documents/undo",
        &source_undo(&other, &format!("u_{file}"), &file, &receipt),
    )
    .await;
    assert_eq!(
        (status, refusal["code"].as_str()),
        (403, Some("lifecycle_rejected")),
        "{refusal}"
    );
    assert_eq!(
        gateway
            .checkpoints
            .load(std::sync::atomic::Ordering::Relaxed),
        checkpoints,
        "the refused Undo reached a checkpoint"
    );
}

/// Security regression (Q451, REVIEW-final-rust L4): A's Undo of A's agent
/// step is admitted by the open room and waits for its store (a debug hook
/// delays every store a second); B, an editor holding A's payload, sends an
/// Undo of the same step meanwhile and is refused 403, never answered with
/// A's Undo receipt, and nothing of B's request is stored; so is B's Undo
/// with no room loaded, the reversal stored. Fails if the room's receipt
/// probe, or the no-room path's, answers another user's reversal.
#[tokio::test]
async fn an_undo_of_another_users_step_gets_no_receipt_of_its_reversal() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (owner, editor, room) = shared_note_named(&env, "hello world", "capy-it-slow-store").await;
    let material = material_of(&room).to_owned();
    let mut person = Client::open(server.port).await;
    person.joined(&room, &token(&room, &owner, "write")).await;
    assert!(person.settle(|c| c.block_text() == "hello world").await);
    let edit = format!("e_{material}");
    let request = note_edit(
        &owner,
        &material,
        &edit,
        serde_json::json!([{ "type": "replace_text", "blockId": "b1", "expectedText": "world", "text": "there" }]),
    );
    let (status, receipt) = internal(server.port, "/internal/documents/edit", &request).await;
    assert_eq!(status, 200, "{receipt}");
    assert!(receipt_stored(&env, &edit).await);
    let ours = format!("u_a_{material}");
    let (status, undone) = internal(
        server.port,
        "/internal/documents/undo",
        &undo_step(&owner, &ours, &material, &receipt),
    )
    .await;
    assert_eq!(status, 200, "{undone}");
    let theirs = format!("u_b_{material}");
    let (status, refusal) = internal(
        server.port,
        "/internal/documents/undo",
        &undo_step(&editor, &theirs, &material, &receipt),
    )
    .await;
    assert_eq!(
        (status, refusal["code"].as_str()),
        (403, Some("lifecycle_rejected")),
        "{refusal}"
    );
    assert!(receipt_stored(&env, &ours).await);
    assert!(!receipt_stored_now(&env, &theirs).await);
    drop(person);
    wait_unloaded(server.port).await;
    let (status, refusal) = internal(
        server.port,
        "/internal/documents/undo",
        &undo_step(&editor, &format!("u_b2_{material}"), &material, &receipt),
    )
    .await;
    assert_eq!(
        (status, refusal["code"].as_str()),
        (403, Some("lifecycle_rejected")),
        "{refusal}"
    );
}

/// Security regression (Q451, REVIEW-final-rust L4): B's Undo of A's agent
/// step on an open Office room is refused 403 before anything computes: the
/// compute of a file whose id holds the debug hook waits three seconds, and
/// the refusal comes well within them. Fails if the actor check waits for
/// the room's admission, after the engine ran.
#[tokio::test]
async fn an_office_undo_of_another_users_step_is_refused_before_it_computes() {
    let Some(env) = env() else { return };
    let gateway = gateway(&env).await;
    let server = start_with(&env, Some(&gateway.url)).await;
    let (owner, file, _) = office_file_named(&env, &gateway, "docx", "capy-it-slow-compute").await;
    let other = user(&env).await;
    let room = format!("source:{file}:epoch:1");
    let mut client = Client::open(server.port).await;
    assert_eq!(
        client.joined(&room, &token(&room, &owner, "write")).await,
        1
    );
    let inspect = serde_json::json!({
        "actorUserId": owner,
        "office": { "start": 0, "count": 200 },
        "target": { "id": file, "kind": "source_file" },
    });
    let (_, entries) = office_entries(server.port, &inspect).await;
    let (anchor, _) = entries
        .iter()
        .find(|(_, text)| text.starts_with("Owner sentence"))
        .cloned()
        .expect("the owner sentence");
    let body = source_edit(
        &owner,
        &file,
        &format!("e_{file}"),
        serde_json::json!([{ "type": "insert_paragraph", "afterId": anchor, "text": "Inserted" }]),
    );
    let (status, receipt) = internal(server.port, "/internal/documents/edit", &body).await;
    assert_eq!(status, 200, "{receipt}");
    let started = std::time::Instant::now();
    let (status, refusal) = internal(
        server.port,
        "/internal/documents/undo",
        &source_undo(&other, &format!("u_{file}"), &file, &receipt),
    )
    .await;
    assert_eq!(
        (status, refusal["code"].as_str()),
        (403, Some("lifecycle_rejected")),
        "{refusal}"
    );
    assert!(
        started.elapsed() < Duration::from_secs(2),
        "refused after {:?}: the compute ran first",
        started.elapsed()
    );
}

/// Q432 (review r1 L1): with no room loaded, a retry that passed the stored
/// receipt check while its first request was still on the way, then
/// computed on the text that request left, is refused stale and answers
/// with the first request's receipt instead. A debug hook holds both half a
/// second after that check; the retry is sent a quarter second later. Fails
/// if the refusal stands.
#[tokio::test]
async fn a_no_room_source_retry_refused_stale_answers_the_stored_receipt() {
    let Some(env) = env() else { return };
    let gateway = gateway(&env).await;
    let server = start_with(&env, Some(&gateway.url)).await;
    let (user, file) = text_file(&env, &gateway, "hello world").await;
    let edit = format!("capy-it-slow-recheck_{file}");
    let body = source_edit(
        &user,
        &file,
        &edit,
        serde_json::json!([{ "type": "replace_text", "expectedText": "world", "text": "there" }]),
    );
    let port = server.port;
    let first = {
        let body = body.clone();
        tokio::spawn(async move { internal(port, "/internal/documents/edit", &body).await })
    };
    tokio::time::sleep(Duration::from_millis(250)).await;
    let (status, again) = internal(port, "/internal/documents/edit", &body).await;
    let (first_status, receipt) = first.await.expect("first");
    assert_eq!((first_status, status), (200, 200), "{receipt} {again}");
    assert_eq!(again["operationId"], receipt["operationId"]);
    assert!(again.get("undoPayload").is_none(), "{again}");
}

/// Review r2 L1 (Q386): a fold drops an agent holds record it cannot read
/// once it reported it, so later folds read none. Fails if the record stays.
#[tokio::test]
async fn a_fold_drops_an_unreadable_agent_holds_record() {
    check_unreadable_holds(true).await;
}

#[tokio::test]
async fn a_clean_close_drops_unreadable_holds_without_a_log() {
    check_unreadable_holds(false).await;
}

async fn check_unreadable_holds(edit: bool) {
    let Some(env) = env() else { return };
    let (server, logs) = start_logged(&env).await;
    let (_, room, mut writer) = writer(&env, server.port, "hello").await;
    let material = material_of(&room).to_owned();
    db(&env)
        .await
        .execute(
            "UPDATE material_yjs_documents SET agent_held='\\x09'::bytea WHERE material_id=$1",
            &[&material],
        )
        .await
        .expect("damaged agent holds");
    if edit {
        writer.type_text("!").await;
        writer.until(6).await.expect("ack");
    } else {
        assert_eq!(log_rows(&env, &material).await, 0);
    }
    drop(writer);
    wait_unloaded(server.port).await;
    assert!(
        logs.has(&["captured error", "unreadable agent holds"])
            .await
    );
    let mut held: Option<Vec<u8>> = Some(Vec::new());
    for _ in 0..50 {
        held = db(&env)
            .await
            .query_one(
                "SELECT agent_held FROM material_yjs_documents WHERE material_id=$1",
                &[&material],
            )
            .await
            .expect("document")
            .get(0);
        if held.is_none() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert_eq!(held, None);
}

/// A writer of `room` that holds its seed.
async fn office_writer(port: u16, room: &str, user: &str) -> Client {
    let mut client = Client::open(port).await;
    client.joined(room, &token(room, user, "write")).await;
    let seeded = |c: &Client| c.doc.transact().state_vector() != StateVector::default();
    assert!(client.settle(seeded).await, "the room's seed");
    client
}

/// The room's next update to `client`, as it arrived.
async fn next_update(client: &mut Client) -> Vec<u8> {
    loop {
        let payload = client.until(5).await.expect("an update from the room");
        let mut at = 0;
        let kind = read_var(&payload, &mut at);
        let len = read_var(&payload, &mut at) as usize;
        if kind == 2 {
            return payload[at..at + len].to_vec();
        }
    }
}

fn holds(bytes: &[u8], text: &str) -> bool {
    bytes.windows(text.len()).any(|at| at == text.as_bytes())
}

/// Q549: one writer deletes a table, the other's typing made before it heard reaches the room
/// after the delete. The room's commit collects the typing and keeps nothing of it, yet relays
/// it as the writer sent it, so the first writer's Undo brings the table back with the typing,
/// for both writers and for whoever joins next.
#[tokio::test]
async fn a_docx_undo_gets_the_peers_typing_back_through_the_relay() {
    use docx_edit::{EditCtx, EngineSession, FormatPolicy, Position, TableLocator, UndoSession};
    const TYPED: &str = "QPEERTEXT";
    const CELL: &str = "body:t0:r0c0";
    let Some(env) = env() else { return };
    let gateway = gateway(&env).await;
    let server = start_with(&env, Some(&gateway.url)).await;
    let (user, file, _) = office_file(&env, &gateway, "docx").await;
    let room = format!("source:{file}:epoch:1");
    let mut undoer = office_writer(server.port, &room, &user).await;
    let mut peer = office_writer(server.port, &room, &user).await;
    let engine_of = |client: &Client| {
        let state = client
            .doc
            .transact()
            .encode_state_as_update_v1(&StateVector::default());
        let engine = EngineSession::new(client.id());
        engine.doc().apply_update_v1(&state).expect("the seed");
        engine
    };
    let (left, right) = (engine_of(&undoer), engine_of(&peer));
    let undo = UndoSession::new();
    undo.track(left.doc());
    let ctx = EditCtx::local("Ada", "2026-11-05T00:00:00Z");
    let text = |engine: &EngineSession| {
        engine
            .doc()
            .paragraphs(CELL)
            .expect("the cell")
            .remove(0)
            .text
    };
    let before = text(&right);

    let base = left.doc().encode_state_vector_v1();
    left.doc()
        .delete_table(&ctx, &TableLocator::new("body", 0))
        .expect("the delete");
    undo.add_undo_barrier();
    let delete = left
        .doc()
        .encode_diff_v1(&base)
        .expect("the delete's update");
    undoer.send(5, &sync(2, &delete)).await;
    undoer.until(6).await.expect("the delete's ack");

    let base = right.doc().encode_state_vector_v1();
    right
        .doc()
        .insert_text(&ctx, Position::new(CELL, 0), TYPED, FormatPolicy::Plain)
        .expect("the typing");
    let typing = right
        .doc()
        .encode_diff_v1(&base)
        .expect("the typing's update");
    peer.send(5, &sync(2, &typing)).await;

    // The undoer hears what the room's own commit lost.
    loop {
        let frame = next_update(&mut undoer).await;
        left.doc()
            .applying_peer_update(|| left.doc().apply_update_v1(&frame).expect("the frame"));
        if holds(&frame, TYPED) {
            break;
        }
    }
    let joiner = office_writer(server.port, &room, &user).await;
    assert!(
        !holds(&joiner.received, TYPED),
        "kept out of the room's state"
    );

    let base = left.doc().encode_state_vector_v1();
    assert!(undo.undo());
    let restore = left.doc().encode_diff_v1(&base).expect("the Undo's update");
    undoer.send(5, &sync(2, &restore)).await;
    undoer.until(6).await.expect("the Undo's ack");
    assert_eq!(text(&left), format!("{TYPED}{before}"));

    // The peer hears the delete and the Undo.
    let cell_back = |engine: &EngineSession| engine.doc().paragraphs(CELL).is_ok();
    let mut heard_delete = false;
    while !heard_delete || !cell_back(&right) {
        let frame = next_update(&mut peer).await;
        right
            .doc()
            .applying_peer_update(|| right.doc().apply_update_v1(&frame).expect("the frame"));
        heard_delete |= !cell_back(&right);
    }
    assert_eq!(text(&right), format!("{TYPED}{before}"));

    let joiner = office_writer(server.port, &room, &user).await;
    assert_eq!(text(&engine_of(&joiner)), format!("{TYPED}{before}"));
}

/// [a_docx_undo_gets_the_peers_typing_back_through_the_relay] for a deleted slide: the peer's
/// text and its move of a shape.
#[tokio::test]
async fn a_pptx_undo_gets_the_peers_edits_back_through_the_relay() {
    use pptx_edit::{DeckSession, EditCtx, TextStyle};
    const TYPED: &str = "QPEERTEXT";
    let Some(env) = env() else { return };
    let gateway = gateway(&env).await;
    let server = start_with(&env, Some(&gateway.url)).await;
    let (user, file, _) = office_file(&env, &gateway, "pptx").await;
    let base_file = gateway
        .blobs
        .lock()
        .expect("blobs")
        .get(&file)
        .cloned()
        .expect("the file");
    let room = format!("source:{file}:epoch:1");
    let mut undoer = office_writer(server.port, &room, &user).await;
    let mut peer = office_writer(server.port, &room, &user).await;
    let open = |client: &Client| {
        let state = client
            .doc
            .transact()
            .encode_state_as_update_v1(&StateVector::default());
        DeckSession::open_from_update_with_source(&state, &base_file, client.id())
            .expect("the deck")
    };
    let (left, right) = (open(&undoer), open(&peer));
    let snapshot = left.snapshot().expect("the deck's snapshot");
    let (slide, shape, story) = snapshot
        .slides
        .iter()
        .find_map(|slide| {
            slide
                .shapes
                .iter()
                .find(|shape| !shape.text_stories.is_empty())
                .map(|shape| (&slide.id, &shape.id, &shape.text_stories[0].id))
        })
        .expect("a shape with text");
    let context = EditCtx::local("user");

    let base = left.encode_state_vector_v1();
    left.delete_slide(&context, slide).expect("the delete");
    left.add_undo_barrier();
    let delete = left.encode_diff_v1(&base).expect("the delete's update");
    undoer.send(5, &sync(2, &delete)).await;
    undoer.until(6).await.expect("the delete's ack");

    let end = right.story(story).expect("the story").length - 1;
    let base = right.encode_state_vector_v1();
    right
        .insert_text(&context, story, end, TYPED, &TextStyle::default())
        .expect("the typing");
    right
        .move_shape(&context, slide, shape, 1_234_567, 2_345_678)
        .expect("the move");
    let edits = right.encode_diff_v1(&base).expect("the edits' update");
    peer.send(5, &sync(2, &edits)).await;

    loop {
        let frame = next_update(&mut undoer).await;
        left.apply_update_v1(&frame).expect("the frame");
        if holds(&frame, TYPED) {
            break;
        }
    }
    let joiner = office_writer(server.port, &room, &user).await;
    assert!(
        !holds(&joiner.received, TYPED),
        "kept out of the room's state"
    );

    let base = left.encode_state_vector_v1();
    assert!(left.undo());
    let restore = left.encode_diff_v1(&base).expect("the Undo's update");
    undoer.send(5, &sync(2, &restore)).await;
    undoer.until(6).await.expect("the Undo's ack");
    let shows = |deck: &DeckSession| {
        deck.story(story)
            .is_ok_and(|story| story.plain_text().contains(TYPED))
    };
    assert!(shows(&left));

    let mut heard_delete = false;
    while !heard_delete || !shows(&right) {
        let frame = next_update(&mut peer).await;
        right.apply_update_v1(&frame).expect("the frame");
        heard_delete |= !shows(&right);
    }
    assert_eq!(
        left.snapshot().expect("left"),
        right.snapshot().expect("right")
    );
    let joiner = office_writer(server.port, &room, &user).await;
    assert!(shows(&open(&joiner)), "the room's state holds the text");
}

// ------------------------------------------------------------ canvas rooms

/// A board's first state, as the editor's own code made it
/// (`boardFirstState.test.ts` pins the same file).
const BOARD_FIRST_STATE: &[u8] = include_bytes!("../fixtures/board-first-state.bin");

/// A canvas as Go's `CreateCanvas` makes one, with no Yjs row: `user`'s,
/// drawn in `workspace` (none: on the account's Canvas page), its material
/// id starting with `prefix`. Returns its material and room.
async fn canvas_of(
    env: &Env,
    user: &str,
    workspace: Option<&str>,
    prefix: &str,
) -> (String, String) {
    let material = format!("{prefix}_{}", uuid_like());
    let content = serde_json::json!({
        "schemaVersion": 1,
        "value": [{
            "type": "canvas_board", "id": "board", "children": [{ "text": "" }],
            "version": 0, "images": [], "films": [],
        }],
    });
    db(env)
        .await
        .execute(
            "INSERT INTO materials (id, created_by, kind, title, content, canvas_workspace_id)
             VALUES ($1, $2, 'canvas', 'IT', $3, $4)",
            &[&material, &user, &content, &workspace],
        )
        .await
        .expect("canvas");
    let room = format!("material:{material}:schema:1");
    (material, room)
}

/// A fresh user's own canvas; returns (user, material, room).
async fn canvas(env: &Env) -> (String, String, String) {
    canvas_named(env, "m_it").await
}

/// A fresh user's own canvas whose material id starts with `prefix`.
async fn canvas_named(env: &Env, prefix: &str) -> (String, String, String) {
    let user = user(env).await;
    let (material, room) = canvas_of(env, &user, None, prefix).await;
    (user, material, room)
}

/// A workspace and a canvas one of its editors drew there, not shared.
struct WorkspaceCanvas {
    owner: String,
    creator: String,
    editor: String,
    viewer: String,
    material: String,
    room: String,
}

async fn workspace_canvas(env: &Env) -> WorkspaceCanvas {
    let client = db(env).await;
    let (owner, creator, editor, viewer) = (
        user(env).await,
        user(env).await,
        user(env).await,
        user(env).await,
    );
    let workspace = format!("ws_it_{}", uuid_like());
    client
        .execute(
            "INSERT INTO workspaces (id,user_id,name,privacy) VALUES ($1,$2,'IT','private')",
            &[&workspace, &owner],
        )
        .await
        .expect("workspace");
    client
        .execute(
            "INSERT INTO workspace_members (workspace_id,user_id,role)
             VALUES ($1,$2,'editor'), ($1,$3,'editor'), ($1,$4,'viewer')",
            &[&workspace, &creator, &editor, &viewer],
        )
        .await
        .expect("members");
    let (material, room) = canvas_of(env, &creator, Some(&workspace), "m_it").await;
    WorkspaceCanvas {
        owner,
        creator,
        editor,
        viewer,
        material,
        room,
    }
}

/// Shares a canvas with its workspace, or takes it back.
async fn share_canvas(env: &Env, material: &str, shared: bool) {
    db(env)
        .await
        .execute(
            "UPDATE materials SET canvas_shared=$2 WHERE id=$1",
            &[&material, &shared],
        )
        .await
        .expect("shared");
}

/// Adds a block to a board as BlockSuite does: a map under its id in the
/// `blocks` root, its flavour and properties plain values.
fn draw_block(doc: &Doc, id: &str, flavour: &str, props: &[(&str, &str)]) {
    use yrs::Map as _;
    let blocks = doc.get_or_insert_map("blocks");
    let mut txn = doc.transact_mut();
    let block = blocks.insert(&mut txn, id, yrs::MapPrelim::default());
    block.insert(&mut txn, "sys:flavour", flavour);
    for (key, value) in props {
        block.insert(&mut txn, *key, *value);
    }
}

/// An update over `from`'s state adding block `id` under `client`.
fn forged_block(from: &Doc, client: u64, id: &str) -> Vec<u8> {
    let doc = Doc::with_options(ydoc::doc_options(client));
    let state = from
        .transact()
        .encode_state_as_update_v1(&StateVector::default());
    doc.transact_mut()
        .apply_update(Update::decode_v1(&state).expect("state"))
        .expect("apply");
    draw_block(&doc, id, "affine:note", &[]);
    doc.transact()
        .encode_state_as_update_v1(&from.transact().state_vector())
}

/// A board's blocks as JSON, by id.
fn board_json(doc: &Doc) -> yrs::Any {
    use yrs::types::ToJson;
    let blocks = doc.get_or_insert_map("blocks");
    blocks.to_json(&doc.transact())
}

impl Client {
    /// The ids of the board's blocks, sorted.
    fn board_blocks(&self) -> Vec<String> {
        use yrs::Map as _;
        let blocks = self.doc.get_or_insert_map("blocks");
        let txn = self.doc.transact();
        let mut ids: Vec<String> = blocks.keys(&txn).map(str::to_owned).collect();
        ids.sort();
        ids
    }

    /// The update of `edit` on this tab's document, not sent.
    fn edited(&mut self, edit: impl FnOnce(&Doc)) -> Vec<u8> {
        let before = self.doc.transact().state_vector();
        edit(&self.doc);
        self.doc.transact().encode_state_as_update_v1(&before)
    }

    /// Draws a block ([draw_block]) and sends it.
    async fn draw(&mut self, id: &str, flavour: &str, props: &[(&str, &str)]) {
        let update = self.edited(|doc| draw_block(doc, id, flavour, props));
        self.send(5, &sync(2, &update)).await;
    }

    /// Joins a board room to write and waits for its first state.
    async fn at_board(port: u16, room: &str, user: &str) -> Client {
        let mut client = Client::open(port).await;
        assert_eq!(client.joined(room, &token(room, user, "write")).await, 1);
        assert!(
            client.settle(|c| c.board_blocks().len() >= 2).await,
            "{:?}",
            client.board_blocks()
        );
        client
    }

    /// The `document-rejected` notice and the close a refused writer hears:
    /// the notice, and the close's reason.
    async fn rejected(&mut self) -> (serde_json::Value, String) {
        let closed = self.until(4).await.expect("the channel closes");
        let (notice, _) = self.stateless("document-rejected").await;
        (notice, String::from_utf8_lossy(&closed).into_owned())
    }
}

/// A canvas's first open seeds its board from the fixture the editor's own
/// code made (contract section 4): the stored state is those bytes at
/// version 1, projected, and a tab syncs to exactly them, all under client
/// id 1 in the `blocks` root alone. Fails if the server builds a first state
/// of its own, or two openers could hold different ones.
#[tokio::test]
async fn a_fresh_canvas_loads_to_the_first_state() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, material, room) = canvas(&env).await;
    let tab = Client::at_board(server.port, &room, &user).await;
    assert_eq!(tab.board_blocks(), ["page", "surface"]);
    let txn = tab.doc.transact();
    assert_eq!(
        txn.encode_state_as_update_v1(&StateVector::default()),
        BOARD_FIRST_STATE
    );
    let held = txn.state_vector();
    assert_eq!(held.len(), 1);
    assert!(held.get(&yrs::block::ClientID::new(1)) > 0);
    let roots: Vec<String> = txn.root_refs().map(|(name, _)| name.to_string()).collect();
    assert_eq!(roots, ["blocks"]);
    let row = db(&env)
        .await
        .query_one(
            "SELECT state, stored_version, projected_version FROM material_yjs_documents
             WHERE material_id=$1",
            &[&material],
        )
        .await
        .expect("the board's row");
    assert_eq!(row.get::<_, Vec<u8>>(0), BOARD_FIRST_STATE);
    assert_eq!((row.get::<_, i64>(1), row.get::<_, i64>(2)), (1, 1));
}

// ------------------------------------------------- canvas boards for agents

/// Whether a board's canvas holds element `id` (`prop:elements`' boxed map).
fn board_element(doc: &Doc, id: &str) -> bool {
    use yrs::Map as _;
    let txn = doc.transact();
    let Some(blocks) = txn.get_map("blocks") else {
        return false;
    };
    blocks.iter(&txn).any(|(_, block)| {
        let yrs::Out::YMap(block) = block else {
            return false;
        };
        let Some(yrs::Out::YMap(boxed)) = block.get(&txn, "prop:elements") else {
            return false;
        };
        matches!(boxed.get(&txn, "value"), Some(yrs::Out::YMap(elements)) if elements.contains_key(&txn, id))
    })
}

/// An agent's board request (`/internal/boards/{read,edit}`).
fn board_read(user: &str, material: &str) -> serde_json::Value {
    serde_json::json!({ "actor_user_id": user, "material_id": material })
}

fn board_edit(
    user: &str,
    material: &str,
    id: &str,
    hash: &str,
    ops: serde_json::Value,
) -> serde_json::Value {
    serde_json::json!({
        "actor_user_id": user,
        "material_id": material,
        "operation": { "id": id, "request_hash": hash },
        "ops": ops,
    })
}

/// A receipt's effect once a store wrote it (the room stores it at once).
async fn stored_effect(env: &Env, operation: &str) -> serde_json::Value {
    for _ in 0..100 {
        let row = db(env)
            .await
            .query_opt(
                "SELECT effect FROM agent_operations WHERE id=$1",
                &[&operation],
            )
            .await
            .expect("receipt");
        if let Some(row) = row {
            return row.get(0);
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    panic!("no receipt for {operation}");
}

/// A canvas never opened reads as its first state, nothing written; an
/// agent's edit loads its room (from the first state, stored at version 1),
/// is admitted and stored with its receipt, and once the room is gone the
/// stored board reads what the edit answered. A retry of the operation
/// answers the first answer; the id with other ops is refused. Fails if a
/// read seeds a row, an edit of a never-opened canvas does not land, or a
/// retry writes twice.
#[tokio::test]
async fn an_agent_reads_and_edits_a_canvas_never_opened() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, material, _room) = canvas(&env).await;
    let (status, board) = internal(
        server.port,
        "/internal/boards/read",
        &board_read(&user, &material),
    )
    .await;
    assert_eq!(status, 200, "{board}");
    assert_eq!(
        (board["count"].clone(), board["records"].clone()),
        (serde_json::json!(0), serde_json::json!([]))
    );
    let seeded = db(&env)
        .await
        .query_opt(
            "SELECT 1 FROM material_yjs_documents WHERE material_id=$1",
            &[&material],
        )
        .await
        .expect("row");
    assert!(seeded.is_none(), "a read writes nothing");

    let operation = format!("op_{material}");
    let ops = serde_json::json!([
        { "op": "add", "record": { "type": "shape", "id": "base", "x": 0, "y": 0, "w": 120, "h": 60, "text": "Base" } },
        { "op": "add", "record": { "type": "note", "id": "given", "x": 0, "y": 100, "w": 240, "h": 120,
            "blocks": [{ "type": "h3", "text": "Given" }, { "type": "bulleted", "text": "AB = 5 cm" }] } },
    ]);
    let edit = board_edit(&user, &material, &operation, "h1", ops.clone());
    let (status, answer) = internal(server.port, "/internal/boards/edit", &edit).await;
    assert_eq!(status, 200, "{answer}");
    let ids: Vec<&str> = answer["records"]
        .as_array()
        .expect("records")
        .iter()
        .map(|r| r["id"].as_str().expect("id"))
        .collect();
    assert_eq!(ids, ["base", "given"]);
    assert_eq!(answer["removed"], serde_json::json!([]));
    let effect = stored_effect(&env, &operation).await;
    assert_eq!(effect["board"], answer, "the receipt carries the answer");
    assert_eq!(effect["resource"]["materialKind"], "canvas");
    assert!(stored_version(&env, &material).await >= 2);

    // A retry answers the first answer; the id with other ops is refused.
    let (status, again) = internal(server.port, "/internal/boards/edit", &edit).await;
    assert_eq!((status, again.clone()), (200, answer.clone()));
    let other = board_edit(&user, &material, &operation, "h2", ops);
    let (status, refusal) = internal(server.port, "/internal/boards/edit", &other).await;
    assert_eq!(
        (status, refusal["code"].clone()),
        (409, serde_json::json!("invalid_input")),
        "{refusal}"
    );

    wait_unloaded(server.port).await;
    let (status, board) = internal(
        server.port,
        "/internal/boards/read",
        &board_read(&user, &material),
    )
    .await;
    assert_eq!(status, 200, "{board}");
    assert_eq!(board["count"], 2);
    assert_eq!(board["records"][0]["seen"], answer["records"][0]["seen"]);
    assert_eq!(
        board["records"][1]["blocks"][1],
        serde_json::json!({ "type": "bulleted", "text": "AB = 5 cm" })
    );
    // Pages: one record each at a 1-byte budget, cut; one whole by its id.
    let mut paged = board_read(&user, &material);
    paged["budget"] = serde_json::json!(1);
    let (status, first) = internal(server.port, "/internal/boards/read", &paged).await;
    assert_eq!(status, 200, "{first}");
    assert_eq!(
        (
            first["records"][0]["cut"].clone(),
            first["next"].clone(),
            first["count"].clone()
        ),
        (
            serde_json::json!(true),
            serde_json::json!(1),
            serde_json::json!(2)
        )
    );
    paged["from"] = serde_json::json!(1);
    let (_, second) = internal(server.port, "/internal/boards/read", &paged).await;
    assert_eq!(
        (second["records"][0]["id"].clone(), second["next"].clone()),
        (serde_json::json!("given"), serde_json::Value::Null)
    );
    let mut one = board_read(&user, &material);
    one["id"] = serde_json::json!("given");
    let (_, whole) = internal(server.port, "/internal/boards/read", &one).await;
    assert_eq!(whole["records"], serde_json::json!([board["records"][1]]));
    // A retry after the room is gone answers from the stored receipt.
    let (status, again) = internal(server.port, "/internal/boards/edit", &edit).await;
    assert_eq!((status, again), (200, answer));
    // The whole state, for the viewer.
    let mut whole = board_read(&user, &material);
    whole["state"] = serde_json::json!(true);
    let (status, state) = internal(server.port, "/internal/boards/read", &whole).await;
    assert_eq!(status, 200);
    assert_eq!(state["version"], board["version"]);
    assert!(
        state["state"]
            .as_str()
            .is_some_and(|state| !state.is_empty())
    );
}

/// An agent's edit of a board a person has open is admitted by the room as
/// the person's updates are, and the person's tab receives it; a read takes
/// the live room's state, the person's unsaved move included; a `seen` the
/// board moved past refuses the call with the record as it is now. Fails if
/// an agent's edit misses an open tab, or a read or edit works from a stored
/// state behind the room.
#[tokio::test]
async fn an_agent_edit_reaches_a_loaded_board_room() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, material, room) = canvas(&env).await;
    let mut tab = Client::at_board(server.port, &room, &user).await;
    let ops = serde_json::json!([
        { "op": "add", "record": { "type": "formula", "id": "area", "x": 10, "y": 10, "w": 160, "h": 40, "latex": "\\frac{1}{2}bh" } },
    ]);
    let edit = board_edit(&user, &material, &format!("op_{material}"), "h1", ops);
    let (status, answer) = internal(server.port, "/internal/boards/edit", &edit).await;
    assert_eq!(status, 200, "{answer}");
    assert!(
        tab.settle(|c| board_element(&c.doc, "area")).await,
        "the tab holds the agent's formula"
    );

    // The person moves the formula; the read sees it before any store.
    let moved = tab.edited(|doc| {
        use yrs::Map as _;
        let element = {
            let txn = doc.transact();
            let blocks = txn.get_map("blocks").expect("blocks");
            blocks.iter(&txn).find_map(|(_, block)| {
                let yrs::Out::YMap(block) = block else {
                    return None;
                };
                let Some(yrs::Out::YMap(boxed)) = block.get(&txn, "prop:elements") else {
                    return None;
                };
                let Some(yrs::Out::YMap(elements)) = boxed.get(&txn, "value") else {
                    return None;
                };
                match elements.get(&txn, "area") {
                    Some(yrs::Out::YMap(element)) => Some(element),
                    _ => None,
                }
            })
        };
        let element = element.expect("the formula");
        element.insert(&mut doc.transact_mut(), "xywh", "[20,20,160,40]");
    });
    tab.send(5, &sync(2, &moved)).await;
    tab.until(6).await.expect("ack");
    let (status, board) = internal(
        server.port,
        "/internal/boards/read",
        &board_read(&user, &material),
    )
    .await;
    assert_eq!(status, 200, "{board}");
    assert_eq!(board["records"][0]["x"], 20, "{board}");

    // The agent's seen is from before the move.
    let seen = answer["records"][0]["seen"].clone();
    let stale =
        serde_json::json!([{ "op": "edit", "id": "area", "seen": seen, "set": { "latex": "bh" } }]);
    let edit = board_edit(&user, &material, &format!("op2_{material}"), "h2", stale);
    let (status, refusal) = internal(server.port, "/internal/boards/edit", &edit).await;
    assert_eq!(
        (status, refusal["code"].clone()),
        (409, serde_json::json!("stale")),
        "{refusal}"
    );
    assert_eq!(refusal["details"]["records"][0]["x"], 20, "{refusal}");

    // The live room's version is its stored copy's once it closes: the
    // room's contributor markers are no content.
    drop(tab);
    wait_unloaded(server.port).await;
    let (status, stored) = internal(
        server.port,
        "/internal/boards/read",
        &board_read(&user, &material),
    )
    .await;
    assert_eq!(status, 200, "{stored}");
    assert_eq!(stored["version"], board["version"]);
    assert_eq!(stored["records"], board["records"]);
}

/// An agent's edit of a closed canvas with stored rows is computed on its
/// stored board and loads the room once, to admit it; a seen read from the
/// store holds. Fails if an edit loads the room to compute and again to
/// admit.
#[tokio::test]
async fn an_edit_of_a_closed_canvas_loads_its_room_once() {
    let Some(env) = env() else { return };
    let (server, logs) = start_logged(&env).await;
    let (user, material, room) = canvas(&env).await;
    let ops = serde_json::json!([
        { "op": "add", "record": { "type": "shape", "id": "base", "x": 0, "y": 0, "w": 120, "h": 60 } },
    ]);
    let edit = board_edit(&user, &material, &format!("op_{material}"), "h1", ops);
    let (status, answer) = internal(server.port, "/internal/boards/edit", &edit).await;
    assert_eq!(status, 200, "{answer}");
    wait_unloaded(server.port).await;
    assert!(
        stored_version(&env, &material).await >= 2,
        "the edit is stored"
    );
    assert_eq!(logs.count(&["room_load", &room]), 1);

    let seen = answer["records"][0]["seen"].clone();
    let ops = serde_json::json!([{ "op": "edit", "id": "base", "seen": seen, "set": { "x": 40 } }]);
    let edit = board_edit(&user, &material, &format!("op2_{material}"), "h2", ops);
    let (status, answer) = internal(server.port, "/internal/boards/edit", &edit).await;
    assert_eq!(status, 200, "{answer}");
    wait_unloaded(server.port).await;
    assert_eq!(
        logs.count(&["room_load", &room]),
        2,
        "one load for the second edit"
    );
    let (_, board) = internal(
        server.port,
        "/internal/boards/read",
        &board_read(&user, &material),
    )
    .await;
    assert_eq!(board["records"][0]["x"], 40, "{board}");
    assert_eq!(board["version"], answer["version"]);
}

/// Two agent edits of one canvas at once, each adding a record under the
/// same id, take turns (`App::board_edits`): one lands, the other is
/// computed on the board the first left and refused as taking a taken id,
/// and the board holds one record. Fails if both answer the id (Yjs keeps
/// one of the two maps, and the losing call reports a record it lost).
#[tokio::test]
async fn concurrent_agent_edits_of_one_canvas_take_turns() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, material, _room) = canvas(&env).await;
    let edit = |n: u32| {
        let ops = serde_json::json!([
            { "op": "add", "record": { "type": "shape", "id": "a", "x": n * 100, "y": 0, "w": 50, "h": 50 } },
        ]);
        board_edit(&user, &material, &format!("op{n}_{material}"), "h", ops)
    };
    let (first, second) = (edit(1), edit(2));
    let (first, second) = tokio::join!(
        internal(server.port, "/internal/boards/edit", &first),
        internal(server.port, "/internal/boards/edit", &second),
    );
    let (landed, refused) = if first.0 == 200 {
        (first, second)
    } else {
        (second, first)
    };
    assert_eq!(landed.0, 200, "{}", landed.1);
    assert_eq!(
        (refused.0, refused.1["code"].clone()),
        (409, serde_json::json!("invalid_input")),
        "{}",
        refused.1
    );
    assert!(
        refused.1["message"]
            .as_str()
            .is_some_and(|message| message.contains("the id a is taken")),
        "{}",
        refused.1
    );
    let (_, board) = internal(
        server.port,
        "/internal/boards/read",
        &board_read(&user, &material),
    )
    .await;
    assert_eq!(board["count"], 1, "{board}");
    assert_eq!(board["records"][0]["seen"], landed.1["records"][0]["seen"]);
}

/// The receipt's workspace (`agent_operations.workspace_id`, the effect's
/// `resource.workspaceId`), once the room stored it.
async fn receipt_workspace(env: &Env, operation: &str) -> (Option<String>, serde_json::Value) {
    let effect = stored_effect(env, operation).await;
    let row = db(env)
        .await
        .query_one(
            "SELECT workspace_id FROM agent_operations WHERE id=$1",
            &[&operation],
        )
        .await
        .expect("receipt");
    (row.get(0), effect["resource"]["workspaceId"].clone())
}

/// The board routes follow the canvas's access: its creator edits it while
/// it is private, a workspace viewer reads it once shared and an edit of
/// theirs is refused; a material that is no canvas is refused as
/// unsupported. An edit names the canvas's workspace only once the canvas
/// is shared with it (Go's `place`).
#[tokio::test]
async fn board_routes_follow_the_canvas_access() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let canvas = workspace_canvas(&env).await;
    let workspace: String = db(&env)
        .await
        .query_one(
            "SELECT canvas_workspace_id FROM materials WHERE id=$1",
            &[&canvas.material],
        )
        .await
        .expect("canvas")
        .get(0);
    let private = format!("op0_{}", canvas.material);
    let ops = serde_json::json!([{ "op": "add", "record": { "type": "shape", "x": 0, "y": 0, "w": 1, "h": 1 } }]);
    let edit = board_edit(&canvas.creator, &canvas.material, &private, "h", ops);
    let (status, answer) = internal(server.port, "/internal/boards/edit", &edit).await;
    assert_eq!(status, 200, "{answer}");
    assert_eq!(
        receipt_workspace(&env, &private).await,
        (None, serde_json::json!(""))
    );
    share_canvas(&env, &canvas.material, true).await;
    let (status, board) = internal(
        server.port,
        "/internal/boards/read",
        &board_read(&canvas.viewer, &canvas.material),
    )
    .await;
    assert_eq!(status, 200, "{board}");
    let ops = serde_json::json!([{ "op": "add", "record": { "type": "shape", "x": 0, "y": 0, "w": 1, "h": 1 } }]);
    let edit = board_edit(
        &canvas.viewer,
        &canvas.material,
        &format!("op_{}", canvas.material),
        "h",
        ops.clone(),
    );
    let (status, refusal) = internal(server.port, "/internal/boards/edit", &edit).await;
    assert_eq!(
        (status, refusal["code"].clone()),
        (403, serde_json::json!("lifecycle_rejected")),
        "{refusal}"
    );
    let shared = format!("op2_{}", canvas.material);
    let edit = board_edit(&canvas.editor, &canvas.material, &shared, "h", ops);
    let (status, answer) = internal(server.port, "/internal/boards/edit", &edit).await;
    assert_eq!(status, 200, "{answer}");
    assert_eq!(
        receipt_workspace(&env, &shared).await,
        (Some(workspace.clone()), serde_json::json!(workspace))
    );
    let (user, note) = note(&env, "text").await;
    let (status, refusal) = internal(
        server.port,
        "/internal/boards/read",
        &board_read(&user, &note),
    )
    .await;
    assert_eq!(
        (status, refusal["code"].clone()),
        (409, serde_json::json!("unsupported_operation")),
        "{refusal}"
    );
}

/// The board work limit's gauges on `/metrics`, (held, queue), once
/// `check` holds for them or 2 s passed.
async fn board_work(port: u16, check: impl Fn((u64, u64)) -> bool) -> (u64, u64) {
    let mut gauges = (u64::MAX, u64::MAX);
    for _ in 0..40 {
        let metrics = metrics_text(port).await;
        let gauge = |name: &str| {
            metrics
                .lines()
                .find_map(|line| line.strip_prefix(name)?.strip_prefix(' ')?.parse().ok())
                .expect("board work gauge")
        };
        gauges = (
            gauge("capy_collaboration_board_work_held"),
            gauge("capy_collaboration_board_work_queue"),
        );
        if check(gauges) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    gauges
}

/// A board joined whose load takes the whole board work pool and keeps it 3 s
/// (the debug hook `capy-it-hold-work`), once the server logged its
/// `count`-th hold.
async fn hold_board_work(env: &Env, port: u16, logs: &Logs, count: usize) -> Client {
    let (holder, _, room) = canvas_named(env, "capy-it-hold-work").await;
    let mut held = Client::open(port).await;
    held.join(&room, &token(&room, &holder, "write")).await;
    for _ in 0..100 {
        if logs.count(&["it holds board work"]) >= count {
            return held;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    panic!("no board held the work permit");
}

/// A board a join sent with [Client::join] went to, synced.
async fn board_synced(board: &mut Client) {
    assert_eq!(board.until(1).await.expect("joined")[0], 1);
    let sv = board.doc.transact().state_vector().encode_v1();
    board.send(5, &sync(0, &sv)).await;
    assert!(board.settle(|c| c.board_blocks().len() >= 2).await);
}

/// `count` properties for a block, which make its update past a small edit
/// (`ydoc::SMALL_EDIT` structs) when over 14: its admission is tried on a
/// replica under the board work permit (`board::Check::Flagged`).
fn many_props(count: usize) -> Vec<(String, String)> {
    (0..count)
        .map(|at| (format!("prop:p{at}"), "v".to_owned()))
        .collect()
}

impl Client {
    /// Draws a block whose update is flagged ([many_props]) and sends it.
    async fn draw_flagged(&mut self, id: &str) {
        let props = many_props(20);
        let props: Vec<(&str, &str)> = props
            .iter()
            .map(|(k, v)| (k.as_str(), v.as_str()))
            .collect();
        self.draw(id, "affine:note", &props).await;
    }
}

/// Two board loads fill both material slots while one waits for the board
/// pool. A warm note stays editable. A cold note can leave the queue and
/// rejoin, and only that last attempt should load it.
#[tokio::test]
async fn a_boards_load_waits_for_another_boards_while_a_note_answers() {
    async fn queue(port: u16, waiting: u64, abandoned: u64) {
        for _ in 0..40 {
            let metrics = metrics_text(port).await;
            if metrics.contains(&format!("capy_collaboration_load_waiting {waiting}\n"))
                && metrics.contains(&format!(
                    "capy_collaboration_load_abandoned_total {abandoned}\n"
                ))
            {
                return;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        panic!("expected {waiting} waiting and {abandoned} abandoned");
    }
    let Some(env) = env() else { return };
    let (server, logs) = start_logged(&env).await;
    let (waiter, _, waiting_room) = canvas(&env).await;
    let (writer, warm) = note(&env, "still answered").await;
    let note_room = format!("material:{warm}:schema:1");
    let mut tab = Client::open(server.port).await;
    assert_eq!(
        tab.joined(&note_room, &token(&note_room, &writer, "write"))
            .await,
        1
    );
    assert!(tab.settle(|c| c.block_text() == "still answered").await);
    let (other, cold) = note(&env, "cold").await;
    let cold_room = format!("material:{cold}:schema:1");
    let mut leaving = Client::open(server.port).await;
    let mut retry = Client::open(server.port).await;
    let mut held = hold_board_work(&env, server.port, &logs, 1).await;
    let mut waiting = Client::open(server.port).await;
    let asked = std::time::Instant::now();
    waiting
        .join(&waiting_room, &token(&waiting_room, &waiter, "write"))
        .await;
    let waits = |(held, waiting): (u64, u64)| held == 1 && waiting >= 1;
    let gauges = board_work(server.port, waits).await;
    assert!(waits(gauges), "the second board waits: {gauges:?}");

    leaving
        .join(&cold_room, &token(&cold_room, &other, "write"))
        .await;
    queue(server.port, 1, 0).await;
    leaving.leave(true).await;
    queue(server.port, 0, 1).await;
    leaving
        .join(&cold_room, &token(&cold_room, &other, "write"))
        .await;
    queue(server.port, 1, 1).await;
    drop(leaving);
    queue(server.port, 0, 2).await;
    retry
        .join(&cold_room, &token(&cold_room, &other, "write"))
        .await;
    queue(server.port, 1, 2).await;
    tab.type_text("!").await;
    assert!(
        tab.until(6).await.is_some(),
        "the note's edit is acknowledged"
    );
    let gauges = board_work(server.port, waits).await;
    assert!(waits(gauges), "the second board still waits: {gauges:?}");

    // The second board's state comes once the 3 s hold is over, well past
    // a load of its own.
    board_synced(&mut waiting).await;
    assert!(
        asked.elapsed() >= Duration::from_secs(2),
        "{:?}",
        asked.elapsed()
    );
    assert_eq!(retry.until(1).await.expect("joined")[0], 1);
    assert_eq!(logs.count(&["room_load", &cold_room]), 1);
    queue(server.port, 0, 2).await;
    board_synced(&mut held).await;
    let gauges = board_work(server.port, |gauges| gauges == (0, 0)).await;
    assert_eq!(gauges, (0, 0), "every permit given back");
}

/// Bytes-room step 2, the trial: a board update past a small edit (22 new
/// structs) waits for the board work permit while another board's load
/// holds it, and a note still loads and acknowledges an edit meanwhile; the
/// flagged update is acknowledged once the permit is back. Fails if a
/// board's trial runs beside other whole-board work, or a note waits behind
/// it.
#[tokio::test]
async fn a_flagged_board_update_waits_for_the_board_work_while_a_note_answers() {
    let Some(env) = env() else { return };
    let (server, logs) = start_logged(&env).await;
    let (user, _, room) = canvas(&env).await;
    let mut board = Client::at_board(server.port, &room, &user).await;
    board.until(6).await.expect("its step 2's ack");
    let (writer, note) = note(&env, "still answered").await;
    let mut held = hold_board_work(&env, server.port, &logs, 1).await;
    let sent = std::time::Instant::now();
    board.draw_flagged("big").await;
    let waits = |(held, waiting): (u64, u64)| held == 1 && waiting >= 1;
    let gauges = board_work(server.port, waits).await;
    assert!(waits(gauges), "the flagged update waits: {gauges:?}");

    let note_room = format!("material:{note}:schema:1");
    let mut tab = Client::open(server.port).await;
    assert_eq!(
        tab.joined(&note_room, &token(&note_room, &writer, "write"))
            .await,
        1
    );
    assert!(tab.settle(|c| c.block_text() == "still answered").await);
    tab.type_text("!").await;
    assert!(
        tab.until(6).await.is_some(),
        "the note's edit is acknowledged"
    );
    let gauges = board_work(server.port, waits).await;
    assert!(waits(gauges), "the flagged update still waits: {gauges:?}");

    assert_eq!(board.acked_count().await, 1);
    assert!(
        sent.elapsed() >= Duration::from_secs(2),
        "{:?}",
        sent.elapsed()
    );
    board_synced(&mut held).await;
    let gauges = board_work(server.port, |gauges| gauges == (0, 0)).await;
    assert_eq!(gauges, (0, 0), "every permit given back");
}

impl Client {
    /// For each of the board blocks `ids`, the message (counted from here,
    /// each applied as it comes) that first holds it; 5 s at most.
    async fn first_seen(&mut self, ids: &[&str]) -> Vec<usize> {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        let mut seen: Vec<Option<usize>> = vec![None; ids.len()];
        let mut index = 0;
        while seen.iter().any(Option::is_none) {
            let Ok(Some(Ok(Ws::Binary(bytes)))) =
                tokio::time::timeout_at(deadline, self.ws.next()).await
            else {
                panic!("{ids:?} not all seen: {seen:?}");
            };
            let mut at = 0;
            while at < bytes.len() {
                let _channel = read_var(&bytes, &mut at);
                let kind = bytes[at];
                at += 1;
                let len = read_var(&bytes, &mut at) as usize;
                let payload = bytes[at..at + len].to_vec();
                at += len;
                index += 1;
                if kind == 5 {
                    self.on_sync(&payload).await;
                } else {
                    self.inbox.push(Msg { kind, payload });
                }
                let blocks = self.board_blocks();
                for (id, seen) in ids.iter().zip(&mut seen) {
                    if seen.is_none() && blocks.iter().any(|block| block == id) {
                        *seen = Some(index);
                    }
                }
            }
        }
        seen.into_iter().flatten().collect()
    }
}

/// Bytes-room step 2, the trial: a flagged board update waiting for the
/// board work permit holds back what its channel sends after it. A flagged
/// update and then a small one on the same channel, each sent while another
/// board's load holds the permit, are acknowledged only once the flagged one
/// is admitted, and a peer hears the flagged one no later than the small
/// one; the same for a group of pieces flagged only as a whole (its first
/// piece is acknowledged once held, as for any group) and a small update
/// after it. Fails if a small update overtakes the flagged one before it on
/// its channel.
#[tokio::test]
async fn a_flagged_board_update_and_a_later_small_one_are_answered_in_order() {
    let Some(env) = env() else { return };
    let (server, logs) = start_logged(&env).await;
    let (user, _, room) = canvas(&env).await;
    let mut writer = Client::at_board(server.port, &room, &user).await;
    writer.until(6).await.expect("its step 2's ack");
    let mut peer = Client::at_board(server.port, &room, &user).await;

    let _held = hold_board_work(&env, server.port, &logs, 1).await;
    let sent = std::time::Instant::now();
    writer.draw_flagged("big").await;
    writer.draw("small", "affine:note", &[]).await;
    let first = writer.acked_count().await;
    assert!(
        sent.elapsed() >= Duration::from_secs(2),
        "the small update was acknowledged first: {:?}",
        sent.elapsed()
    );
    assert_eq!(first + writer.acked_total(2 - first).await, 2);
    let [big, small] = peer.first_seen(&["big", "small"]).await[..] else {
        unreachable!()
    };
    assert!(big <= small, "the peer heard the small update first");

    // 12 structs in each piece: the group's whole is past a small edit.
    let props = many_props(10);
    let half: Vec<(&str, &str)> = props
        .iter()
        .map(|(k, v)| (k.as_str(), v.as_str()))
        .collect();
    let one = writer.edited(|doc| draw_block(doc, "big1", "affine:note", &half));
    let two = writer.edited(|doc| draw_block(doc, "big2", "affine:note", &half));
    let _held = hold_board_work(&env, server.port, &logs, 2).await;
    let sent = std::time::Instant::now();
    writer.send_pieces(2, &[&one, &two]).await;
    writer.draw("small2", "affine:note", &[]).await;
    // The group's first piece is acknowledged once held, on its own, or with
    // the rest when the room took the second piece first.
    let mut acked = writer.acked_count().await;
    if acked == 1 {
        acked += writer.acked_count().await;
    }
    assert!(
        sent.elapsed() >= Duration::from_secs(2),
        "the small update was acknowledged first: {:?}",
        sent.elapsed()
    );
    assert_eq!(acked + writer.acked_total(3 - acked).await, 3);
    let [group, small] = peer.first_seen(&["big2", "small2"]).await[..] else {
        unreachable!()
    };
    assert!(group <= small, "the peer heard the small update first");
}

/// Bytes-room step 2, the trial's recheck: a flagged board update whose token
/// expires while it waits for the board work permit (another board's load
/// holds it 3 s; the token is issued for 3, which in whole seconds lasts 2 to
/// 3 and so ends inside the hold) is refused once the permit is free, and the
/// board never holds it. Fails if the admission after the wait trusts the
/// checks made before it.
#[tokio::test]
async fn a_flagged_board_update_whose_token_expires_while_it_waits_is_refused() {
    let Some(env) = env() else { return };
    let (server, logs) = start_logged(&env).await;
    let (user, _, room) = canvas(&env).await;
    let mut board = Client::open(server.port).await;
    board
        .joined(&room, &token_for(&room, &user, "write", 3))
        .await;
    assert!(board.settle(|c| c.board_blocks().len() >= 2).await);
    board.until(6).await.expect("its step 2's ack");
    let mut held = hold_board_work(&env, server.port, &logs, 1).await;
    board.draw_flagged("big").await;
    let waits = |(held, waiting): (u64, u64)| held == 1 && waiting >= 1;
    let gauges = board_work(server.port, waits).await;
    assert!(waits(gauges), "the flagged update waits: {gauges:?}");
    let closed = board.until(4).await.expect("closed at expiry");
    assert!(String::from_utf8_lossy(&closed).contains("token expired"));

    board_synced(&mut held).await;
    let gauges = board_work(server.port, |gauges| gauges == (0, 0)).await;
    assert_eq!(gauges, (0, 0), "every permit given back");
    let fresh = Client::at_board(server.port, &room, &user).await;
    assert_eq!(fresh.board_blocks(), ["page", "surface"]);
}

/// Two people draw on one shared canvas: each hears the other's block and
/// neither its own back.
#[tokio::test]
async fn two_board_writers_converge() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let shared = workspace_canvas(&env).await;
    share_canvas(&env, &shared.material, true).await;
    let mut a = Client::at_board(server.port, &shared.room, &shared.creator).await;
    let mut b = Client::at_board(server.port, &shared.room, &shared.editor).await;
    a.draw("a1", "affine:note", &[]).await;
    b.draw("b1", "affine:note", &[]).await;
    a.until(6).await.expect("ack");
    b.until(6).await.expect("ack");
    let both = ["a1", "b1", "page", "surface"];
    assert!(a.settle(|c| c.board_blocks() == both).await);
    assert!(b.settle(|c| c.board_blocks() == both).await);
    assert_eq!(board_json(&a.doc), board_json(&b.doc));
}

/// A board is held to `CANVAS_BOARD_MAX` bytes of live state at admission
/// (contract section 2, 9c): the update that would take it over is refused
/// with the size limit and its bound, only its writer's channel closes, and
/// an update of deletions alone still enters at the cap (C6), after which
/// the board takes growth again. Fails if a full board closes everyone, or
/// cannot be thinned.
#[tokio::test]
async fn a_board_over_its_cap_refuses_its_writer_and_still_takes_deletions() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, _, room) = canvas(&env).await;
    let mut a = Client::at_board(server.port, &room, &user).await;
    let mut b = Client::at_board(server.port, &room, &user).await;
    a.draw(
        "big",
        "affine:note",
        &[(
            "prop:text",
            &"x".repeat(notes::catalog::CANVAS_BOARD_MAX - 200_000),
        )],
    )
    .await;
    a.until(6).await.expect("ack");
    assert!(
        b.settle(|c| c.board_blocks().contains(&"big".to_owned()))
            .await
    );
    b.draw(
        "over",
        "affine:note",
        &[("prop:text", &"x".repeat(300_000))],
    )
    .await;
    let (notice, reason) = b.rejected().await;
    assert_eq!(notice["code"], "document_size_exceeded", "{notice}");
    let cap = notes::catalog::CANVAS_BOARD_MAX as u64;
    assert_eq!(notice["limits"]["maxContentBytes"], cap, "{notice}");
    assert!(
        notice["metrics"]["contentBytes"]
            .as_u64()
            .is_some_and(|bytes| bytes > cap),
        "{notice}"
    );
    assert!(reason.contains("invalid material document"), "{reason}");
    // The other writer's channel stays: it thins the board, then draws.
    let thinned = a.edited(|doc| {
        use yrs::Map as _;
        doc.get_or_insert_map("blocks")
            .remove(&mut doc.transact_mut(), "big");
    });
    assert!(
        Update::decode_v1(&thinned)
            .expect("update")
            .blocks()
            .next()
            .is_none(),
        "deletions alone"
    );
    a.send(5, &sync(2, &thinned)).await;
    a.until(6).await.expect("the deletion's ack");
    a.draw(
        "fits",
        "affine:note",
        &[("prop:text", &"x".repeat(300_000))],
    )
    .await;
    a.until(6).await.expect("ack");
    let c = Client::at_board(server.port, &room, &user).await;
    assert_eq!(c.board_blocks(), ["fits", "page", "surface"]);
}

/// Security regression (contract section 2, 9a): an update whose placement
/// costs yrs more than `ydoc::MAX_WORK` steps is refused on entry: 1,500
/// items each placed before a tombstone, from the last back, scan
/// 1,500 * 1,499 / 2 units. Fails if a board room applies it.
#[tokio::test]
async fn a_board_refuses_an_update_that_is_slow_to_place() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, _, room) = canvas(&env).await;
    let mut writer = Client::at_board(server.port, &room, &user).await;
    let tombstones = 1_500u32;
    // 1,500 characters each typed at the start of a block's text.
    let mut text = None;
    let typed = writer.edited(|doc| {
        use yrs::Map as _;
        let blocks = doc.get_or_insert_map("blocks");
        let made = {
            let mut txn = doc.transact_mut();
            let block = blocks.insert(&mut txn, "note", yrs::MapPrelim::default());
            block.insert(&mut txn, "prop:text", yrs::TextPrelim::new(""))
        };
        for _ in 0..tombstones {
            made.insert(&mut doc.transact_mut(), 0, "t");
        }
        text = Some(made);
    });
    let text = text.expect("the block's text");
    writer.send(5, &sync(2, &typed)).await;
    writer.until(6).await.expect("the typing's ack");
    let removed = writer.edited(|doc| text.remove_range(&mut doc.transact_mut(), 0, tombstones));
    writer.send(5, &sync(2, &removed)).await;
    writer.until(6).await.expect("the removal's ack");
    let ids: Vec<yrs::ID> = {
        let _txn = writer.doc.transact();
        let branch: &yrs::branch::Branch = text.as_ref();
        let mut ids = Vec::new();
        let mut next = branch.start();
        while let Some(item) = next {
            ids.push(*item.id());
            next = item.right();
        }
        ids
    };
    assert_eq!(ids.len(), tombstones as usize);
    let client = writer.doc.client_id();
    let clock = writer.doc.transact().state_vector().get(&client);
    let mut slow = Vec::new();
    var(&mut slow, 1);
    var(&mut slow, u64::from(tombstones));
    var(&mut slow, client.get());
    var(&mut slow, u64::from(clock));
    for right in ids.iter().rev() {
        slow.push(0x40 | 4); // a right origin, a string
        var(&mut slow, right.client.get());
        var(&mut slow, u64::from(right.clock));
        varbytes(&mut slow, b"x");
    }
    var(&mut slow, 0);
    writer.send(5, &sync(2, &slow)).await;
    let (notice, reason) = writer.rejected().await;
    assert_eq!(notice["code"], "invalid_document", "{notice}");
    assert!(reason.contains("steps to place"), "{reason}");
}

/// Security regression (Q213 on a board, contract section 4): a struct under
/// a client id the writer's user was not assigned is refused, and so is one
/// under client id 1, which the first state is written under and no user can
/// own. Fails if a board writer may extend the first state's client, or
/// write under any id.
#[tokio::test]
async fn a_board_refuses_structs_under_a_foreign_client_id() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, _, room) = canvas(&env).await;
    for client in [fresh_client_id() + 2, 1] {
        let mut writer = Client::at_board(server.port, &room, &user).await;
        let forgery = forged_block(&writer.doc, client, "forged");
        writer.send(5, &sync(2, &forgery)).await;
        let (notice, reason) = writer.rejected().await;
        assert_eq!(notice["code"], "unassigned", "{client}: {notice}");
        assert!(reason.contains("client id"), "{client}: {reason}");
    }
    let reader = Client::at_board(server.port, &room, &user).await;
    assert_eq!(reader.board_blocks(), ["page", "surface"]);
}

/// A board's editors write the `blocks` root alone (contract section 2,
/// 9b): an update writing any other root is refused on entry.
#[tokio::test]
async fn a_board_refuses_a_write_to_another_root() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, _, room) = canvas(&env).await;
    let mut writer = Client::at_board(server.port, &room, &user).await;
    let stray = writer.edited(|doc| {
        use yrs::Map as _;
        doc.get_or_insert_map("meta")
            .insert(&mut doc.transact_mut(), "k", "v");
    });
    writer.send(5, &sync(2, &stray)).await;
    let (notice, reason) = writer.rejected().await;
    assert_eq!(notice["code"], "invalid_document", "{notice}");
    assert!(reason.contains("blocks root"), "{reason}");
    let reader = Client::at_board(server.port, &room, &user).await;
    assert_eq!(reader.board_blocks(), ["page", "surface"]);
    let roots: Vec<String> = reader
        .doc
        .transact()
        .root_refs()
        .map(|(name, _)| name.to_string())
        .collect();
    assert_eq!(roots, ["blocks"]);
}

/// Security regression (board review 2.1): a GC struct claims any number of
/// clocks in eleven bytes, and two of them (4,000,000,000 then 400,000,000
/// clocks) wrapped their writer's clock in a release build and left a canvas
/// whose stored state no longer loaded. A struct ending past
/// `ydoc::MAX_CLOCK` is refused before anything reads it, as malformed: the
/// channel closes with the reason, and no `document-rejected` notice comes
/// (Epo 2026-12-03, "keep whatever we have is fine"). Fails if the room
/// takes it.
#[tokio::test]
async fn a_board_refuses_a_clock_past_the_ceiling() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, _, room) = canvas(&env).await;
    let mut writer = Client::at_board(server.port, &room, &user).await;
    let client = writer.doc.client_id();
    let mut collected = Vec::new();
    var(&mut collected, 1);
    var(&mut collected, 1);
    var(&mut collected, client.get());
    var(&mut collected, 0);
    collected.push(0); // a GC struct
    var(&mut collected, u64::from(ydoc::MAX_CLOCK) + 1);
    var(&mut collected, 0);
    writer.send(5, &sync(2, &collected)).await;
    let closed = writer.until(4).await.expect("the channel closes");
    let reason = String::from_utf8_lossy(&closed);
    assert!(reason.contains("past clock"), "{reason}");
    let reader = Client::at_board(server.port, &room, &user).await;
    assert_eq!(reader.board_blocks(), ["page", "surface"]);
    assert_eq!(reader.doc.transact().state_vector().get(&client), 0);
}

/// Security regression (board review 2.2): 320,000 one-character deletions
/// out of one text of 640,000 characters passed the work limit and held the
/// room for 27 s, since yrs copies an item's content at every split. What
/// the splits copy counts toward `ydoc::MAX_WORK`: the update is refused on
/// entry and the room answers its next writer. Fails if the room applies it.
#[tokio::test]
async fn a_board_refuses_deletions_that_split_one_text_over_and_over() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, _, room) = canvas(&env).await;
    let mut writer = Client::at_board(server.port, &room, &user).await;
    let client = writer.doc.client_id();
    let typed = writer.edited(|doc| {
        use yrs::Map as _;
        let blocks = doc.get_or_insert_map("blocks");
        let mut txn = doc.transact_mut();
        let block = blocks.insert(&mut txn, "note", yrs::MapPrelim::default());
        block.insert(
            &mut txn,
            "prop:text",
            yrs::TextPrelim::new("x".repeat(200_000)),
        );
    });
    writer.send(5, &sync(2, &typed)).await;
    writer.until(6).await.expect("the typing's ack");
    // The text is the writer's last item: every fourth character of it.
    let end = writer.doc.transact().state_vector().get(&client);
    let ranges = 49_000u32;
    let mut scattered = Vec::new();
    var(&mut scattered, 0);
    var(&mut scattered, 1);
    var(&mut scattered, client.get());
    var(&mut scattered, u64::from(ranges));
    for k in 0..ranges {
        var(&mut scattered, u64::from(end - 200_000 + 4 * k + 1));
        var(&mut scattered, 1);
    }
    writer.send(5, &sync(2, &scattered)).await;
    let (notice, reason) = writer.rejected().await;
    assert_eq!(notice["code"], "invalid_document", "{notice}");
    assert!(reason.contains("steps to place"), "{reason}");
    let mut next = Client::at_board(server.port, &room, &user).await;
    next.draw("n1", "affine:note", &[]).await;
    next.until(6).await.expect("ack");
}

/// A read channel of a board that sends a change is closed.
#[tokio::test]
async fn a_read_channel_that_writes_to_a_board_is_closed() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, _, room) = canvas(&env).await;
    let mut reader = Client::open(server.port).await;
    assert_eq!(reader.joined(&room, &token(&room, &user, "read")).await, 0);
    assert!(reader.settle(|c| c.board_blocks().len() == 2).await);
    reader.draw("r1", "affine:note", &[]).await;
    let closed = reader.until(4).await.expect("closed");
    assert!(String::from_utf8_lossy(&closed).contains("read-only"));
    let other = Client::at_board(server.port, &room, &user).await;
    assert_eq!(other.board_blocks(), ["page", "surface"]);
}

/// A board is stored as a note is (contract section 3): a store appends a
/// row, the unload folds the log into the base, and the next open reads the
/// same board.
#[tokio::test]
async fn a_board_stores_folds_unloads_and_reopens_the_same() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, material, room) = canvas(&env).await;
    let drawn = {
        let mut writer = Client::at_board(server.port, &room, &user).await;
        writer
            .draw("n1", "affine:note", &[("prop:text", "kept")])
            .await;
        writer.until(6).await.expect("ack");
        writer
            .draw("i1", "affine:image", &[("prop:sourceId", "asset_1")])
            .await;
        writer.until(6).await.expect("ack");
        persisted(&mut writer, "r1").await;
        assert!(stored_version(&env, &material).await > 1);
        assert!(log_rows(&env, &material).await >= 1);
        board_json(&writer.doc)
    };
    // The room unloads once its last channel left, and folds its log.
    assert!(log_folded(&env, &material).await);
    let reopened = Client::at_board(server.port, &room, &user).await;
    assert_eq!(reopened.board_blocks(), ["i1", "n1", "page", "surface"]);
    assert_eq!(board_json(&reopened.doc), drawn);
}

/// The board's stored base, as the last fold (or the first open) wrote it.
async fn board_base(env: &Env, material: &str) -> Vec<u8> {
    db(env)
        .await
        .query_one(
            "SELECT state FROM material_yjs_documents WHERE material_id=$1",
            &[&material],
        )
        .await
        .expect("base")
        .get(0)
}

/// The live contributor markers a tab holds.
fn live_markers(client: &Client) -> u32 {
    use yrs::Map as _;
    let txn = client.doc.transact();
    txn.get_map(ydoc::CONTRIBUTORS_ROOT)
        .map_or(0, |markers| markers.len(&txn))
}

/// Bytes-room step 2, the reader rule: two writers set the same block at
/// once, and every replica deletes the loser though no update names it, so
/// the board's delete-set index lacks that deletion until a fold. A reader
/// that heard both sends its step 2 (its whole delete set, the loser in it)
/// and is acknowledged, its channel staying open for the next edit. Fails
/// if a reader's deletions within held clocks count as a change.
#[tokio::test]
async fn a_readers_step2_after_a_concurrent_overwrite_stays_open() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, _, room) = canvas(&env).await;
    let mut a = Client::at_board(server.port, &room, &user).await;
    let mut b = Client::at_board(server.port, &room, &user).await;
    let mut reader = Client::open(server.port).await;
    assert_eq!(reader.joined(&room, &token(&room, &user, "read")).await, 0);
    assert!(reader.settle(|c| c.board_blocks().len() == 2).await);
    let one = a.edited(|doc| draw_block(doc, "same", "affine:note", &[("prop:by", "a")]));
    let two = b.edited(|doc| draw_block(doc, "same", "affine:note", &[("prop:by", "b")]));
    a.send(5, &sync(2, &one)).await;
    b.send(5, &sync(2, &two)).await;
    let writers = [
        yrs::block::ClientID::new(a.id()),
        yrs::block::ClientID::new(b.id()),
    ];
    let heard = |c: &Client| {
        let held = c.doc.transact().state_vector();
        writers.iter().all(|writer| held.get(writer) > 0)
    };
    assert!(reader.settle(heard).await);
    let step2 = {
        let txn = reader.doc.transact();
        txn.encode_state_as_update_v1(&txn.state_vector())
    };
    let loser = Update::decode_v1(&step2)
        .expect("step 2")
        .delete_set()
        .iter()
        .any(|(client, _)| writers.contains(client));
    assert!(loser, "the reader's step 2 names the loser");
    reader.inbox.retain(|message| message.kind != 6);
    reader.send(5, &sync(1, &step2)).await;
    reader.until(6).await.expect("the step 2 acknowledged");
    a.draw("after", "affine:note", &[]).await;
    assert!(
        reader
            .settle(|c| c.board_blocks().contains(&"after".to_owned()))
            .await
    );
    assert!(reader.inbox.iter().all(|message| message.kind != 4));
}

/// Bytes-room step 2, trimming: a writer's step 2 after a reconnect carries
/// its whole delete set beside the block it drew offline; its peer hears
/// only the new block, none of the deletions the board already holds.
/// Fails if a step 2 is relayed as sent.
#[tokio::test]
async fn a_reconnects_step2_relays_only_what_is_new() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, _, room) = canvas(&env).await;
    let mut writer = Client::at_board(server.port, &room, &user).await;
    let mut peer = Client::at_board(server.port, &room, &user).await;
    writer.draw("gone", "affine:note", &[]).await;
    writer.until(6).await.expect("ack");
    let removed = writer.edited(|doc| {
        use yrs::Map as _;
        doc.get_or_insert_map("blocks")
            .remove(&mut doc.transact_mut(), "gone");
    });
    writer.send(5, &sync(2, &removed)).await;
    writer.until(6).await.expect("ack");
    let id = yrs::block::ClientID::new(writer.id());
    let deleted = |c: &Client| {
        let state = c
            .doc
            .transact()
            .encode_state_as_update_v1(&StateVector::default());
        c.board_blocks() == ["page", "surface"]
            && Update::decode_v1(&state)
                .expect("state")
                .delete_set()
                .iter()
                .any(|(client, _)| *client == id)
    };
    assert!(peer.settle(deleted).await);

    // Gone with an edit unsent (a clean leave would expire its id).
    writer.leave(true).await;
    writer.edited(|doc| draw_block(doc, "new", "affine:note", &[]));
    let before = peer.received.len();
    assert_eq!(writer.joined(&room, &token(&room, &user, "write")).await, 1);
    writer.until(6).await.expect("its step 2's ack");
    assert!(
        peer.settle(|c| c.board_blocks().contains(&"new".to_owned()))
            .await
    );
    let relayed = &peer.received[before..];
    let mut at = 0;
    while at < relayed.len() {
        let _channel = read_var(relayed, &mut at);
        let kind = relayed[at];
        at += 1;
        let len = read_var(relayed, &mut at) as usize;
        let payload = &relayed[at..at + len];
        at += len;
        if kind != 5 {
            continue;
        }
        let mut inner = 0;
        let sync_kind = read_var(payload, &mut inner);
        let body_len = read_var(payload, &mut inner) as usize;
        let update = Update::decode_v1(&payload[inner..inner + body_len]).expect("update");
        assert_eq!(sync_kind, 2);
        assert!(
            update.delete_set().iter().all(|(client, _)| *client != id),
            "a deletion the board held was relayed again"
        );
    }
}

/// Bytes-room step 2, the load: a board loads on the indexes stored beside
/// its base and its rows, never decoding the base. With bytes no decoder
/// reads in the stored base's place, a tab holding the whole board joins
/// again, draws and stores. Fails if the load replays the base.
#[tokio::test]
async fn a_board_load_never_decodes_its_base() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, material, room) = canvas(&env).await;
    let mut tab = Client::at_board(server.port, &room, &user).await;
    tab.draw("kept", "affine:note", &[]).await;
    persisted(&mut tab, "kept").await;
    // An unclean leave keeps its id the tab's for its return.
    tab.leave(true).await;
    wait_unloaded(server.port).await;
    assert!(log_folded(&env, &material).await);
    let base = board_base(&env, &material).await;
    let unreadable = vec![0xff_u8; 64];
    assert!(Update::decode_v1(&unreadable).is_err());
    let client = db(&env).await;
    let set_base = "UPDATE material_yjs_documents SET state=$2 WHERE material_id=$1";
    client
        .execute(set_base, &[&material, &unreadable])
        .await
        .expect("unreadable base");

    assert_eq!(tab.joined(&room, &token(&room, &user, "write")).await, 1);
    tab.draw("after", "affine:note", &[]).await;
    persisted(&mut tab, "after").await;
    assert_eq!(tab.board_blocks(), ["after", "kept", "page", "surface"]);
    // The base back, so later projection scans read it.
    tab.leave(false).await;
    wait_unloaded(server.port).await;
    client
        .execute(set_base, &[&material, &base])
        .await
        .expect("base back");
}

/// Bytes-room step 2, the load: a board whose base has no indexes stored
/// beside it (a canvas saved before them) fails its load with that reason,
/// and its join is refused. Fails if the load falls back to decoding the
/// base.
#[tokio::test]
async fn a_board_with_no_stored_indexes_fails_its_load() {
    let Some(env) = env() else { return };
    let (server, logs) = start_logged(&env).await;
    let (user, material, room) = canvas(&env).await;
    let mut tab = Client::at_board(server.port, &room, &user).await;
    tab.leave(false).await;
    wait_unloaded(server.port).await;
    db(&env)
        .await
        .execute(
            "UPDATE material_yjs_documents SET base_indexes=NULL WHERE material_id=$1",
            &[&material],
        )
        .await
        .expect("indexes gone");
    let mut late = Client::open(server.port).await;
    late.join(&room, &token(&room, &user, "write")).await;
    late.until(2).await.expect("the join is refused");
    assert!(logs.has(&["room_load", "no stored indexes"]).await);
}

/// Bytes-room step 2, the fold swap: every store begins a fold (one row is
/// enough here), and each fold reads its rows 5 s after it began (debug
/// builds: `capy-it-fold-later`), while two writers keep drawing and
/// storing. The swapped-in base and the rows stored since hold every block:
/// a tab joining after the swap, and the next room life after the unload
/// fold, hold them all. Fails if a swap drops the rows stored after its
/// fold began, or the new base misses one.
#[tokio::test]
async fn a_fold_while_writers_keep_writing_keeps_every_row() {
    let Some(env) = env() else { return };
    let server = start_configured(
        &env,
        env.api.as_deref(),
        &[("COLLABORATION_FOLD_MAX_ROWS", "1")],
    )
    .await;
    let (user, material, room) = canvas_named(&env, "capy-it-fold-later").await;
    let mut a = Client::at_board(server.port, &room, &user).await;
    let mut b = Client::at_board(server.port, &room, &user).await;
    let mut drawn = vec!["page".to_owned(), "surface".to_owned()];
    for at in 0..16 {
        let writer = if at % 2 == 0 { &mut a } else { &mut b };
        let id = format!("n{at:02}");
        writer.draw(&id, "affine:note", &[]).await;
        persisted(writer, &id).await;
        drawn.push(id);
        tokio::time::sleep(Duration::from_millis(400)).await;
    }
    drawn.sort();
    assert_ne!(
        board_base(&env, &material).await,
        BOARD_FIRST_STATE,
        "a fold swapped in while the writers drew"
    );
    let mut joiner = Client::at_board(server.port, &room, &user).await;
    assert!(joiner.settle(|c| c.board_blocks() == drawn).await);
    assert!(a.settle(|c| c.board_blocks() == drawn).await);
    assert_eq!(board_json(&joiner.doc), board_json(&a.doc));

    for tab in [&mut a, &mut b, &mut joiner] {
        tab.leave(false).await;
    }
    wait_unloaded(server.port).await;
    assert!(log_folded(&env, &material).await);
    let mut reopened = Client::at_board(server.port, &room, &user).await;
    assert!(reopened.settle(|c| c.board_blocks() == drawn).await);
}

/// Waits until a store of `material` taken while its room's fold ran has
/// committed and is held (the debug hook `capy-it-hold-stored` says so in
/// Redis; bounded).
async fn store_held(env: &Env, material: &str) {
    let mut redis = redis_at(&env.redis).await;
    let key = format!("capy-it-hold-stored:{material}:held");
    for _ in 0..300 {
        let held: Option<String> = redis::AsyncCommands::get(&mut redis, &key)
            .await
            .expect("the hold");
        if held.is_some() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("no store of {material} was held");
}

/// Lets the held store of `material` tell its room it committed, and every
/// later one at once.
async fn store_released(env: &Env, material: &str) {
    let mut redis = redis_at(&env.redis).await;
    let key = format!("capy-it-hold-stored:{material}:release");
    let _: () = redis::AsyncCommands::set_ex(&mut redis, key, 1, 600)
        .await
        .expect("the release");
}

/// Reads (applying syncs) until `check` holds, for up to 20 s.
async fn settled_long(client: &mut Client, check: impl Fn(&Client) -> bool) -> bool {
    for _ in 0..4 {
        if client.settle(&check).await {
            return true;
        }
    }
    false
}

/// The loaded rooms' log bytes (`capy_collaboration_room_log_bytes`).
async fn room_log_bytes(port: u16) -> u64 {
    metrics_text(port)
        .await
        .lines()
        .find_map(|line| line.strip_prefix("capy_collaboration_room_log_bytes "))
        .and_then(|value| value.parse().ok())
        .expect("room log bytes")
}

/// Bytes-room step 2, markers across a fold (review of 0d41ab8e1, finding
/// B): every store begins a fold (one row is enough here) that reads its
/// rows 5 s later (debug builds: `capy-it-fold-later`), through the version
/// the room took as stored when it began, and a store taken while one runs
/// commits but tells its room only once the test lets it
/// (`capy-it-hold-stored`). The writer's second drawing goes in such a
/// store: its row, committed, hides the live marker, and the fold swaps in
/// its base without that row (the room's log bytes back to 0), so the base
/// deletes no live marker and nothing is written again. A tab joining then
/// holds the marker live, the marker map and the board as the writer does;
/// once the store is let go its clear removes the marker on both. Fails if
/// a fold reads a row whose store its room has not taken (a joiner holding
/// the new base would skip the live marker).
#[tokio::test]
async fn a_joiner_after_a_fold_sees_live_markers() {
    let Some(env) = env() else { return };
    let server = start_configured(
        &env,
        env.api.as_deref(),
        &[("COLLABORATION_FOLD_MAX_ROWS", "1")],
    )
    .await;
    let prefix = "capy-it-fold-later-capy-it-hold-stored";
    let (user, material, room) = canvas_named(&env, prefix).await;
    let mut writer = Client::at_board(server.port, &room, &user).await;
    writer.draw("one", "affine:note", &[]).await;
    persisted(&mut writer, "one").await;
    assert!(writer.settle(|c| live_markers(c) == 0).await);
    assert!(room_log_bytes(server.port).await > 0);
    writer.draw("two", "affine:note", &[]).await;
    assert!(writer.settle(|c| live_markers(c) == 1).await);
    store_held(&env, &material).await;
    let mut swapped = false;
    for _ in 0..200 {
        if room_log_bytes(server.port).await == 0 {
            swapped = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(swapped, "the fold never swapped in");
    let marked = writer.doc.transact().state_vector();
    let mut joiner = Client::at_board(server.port, &room, &user).await;
    assert!(
        joiner
            .settle(|c| c.board_blocks().contains(&"two".to_owned()))
            .await
    );
    assert_eq!(live_markers(&joiner), 1);
    use yrs::types::ToJson;
    let markers = |client: &Client| {
        client
            .doc
            .get_or_insert_map(ydoc::CONTRIBUTORS_ROOT)
            .to_json(&client.doc.transact())
    };
    assert_eq!(markers(&joiner), markers(&writer));
    assert_eq!(board_json(&joiner.doc), board_json(&writer.doc));
    assert_eq!(joiner.doc.transact().state_vector(), marked);
    store_released(&env, &material).await;
    assert!(settled_long(&mut writer, |c| live_markers(c) == 0).await);
    assert!(settled_long(&mut joiner, |c| live_markers(c) == 0).await);
}

/// Bytes-room step 2, a rejoin behind the base: a tab that left with the
/// board before another writer's block was folded into the base holds part
/// of it, so its answer diffs the whole base under the board work permit
/// (`WorkKind::Rejoin`). While another board's load holds the permit (3 s,
/// `capy-it-hold-work`) its join waits on `/metrics`, and once the permit
/// is back it holds the whole board. Fails if a rejoin behind the base
/// diffs it beside other whole-board work, or misses what the fold took in.
#[tokio::test]
async fn a_tab_behind_a_boards_base_rejoins_under_the_board_work() {
    let Some(env) = env() else { return };
    let (server, logs) = start_logged_with(&env, &[("COLLABORATION_FOLD_MAX_ROWS", "1")]).await;
    let (user, material, room) = canvas(&env).await;
    let mut behind = Client::at_board(server.port, &room, &user).await;
    let mut writer = Client::at_board(server.port, &room, &user).await;
    behind.draw("mine", "affine:note", &[]).await;
    persisted(&mut behind, "mine").await;
    // Gone with an edit unsent, so its id stays its own.
    behind.leave(true).await;
    writer.draw("theirs", "affine:note", &[]).await;
    persisted(&mut writer, "theirs").await;
    let mut folded = false;
    for _ in 0..100 {
        let base = Doc::new();
        ydoc::replay(&base, &board_base(&env, &material).await, &[] as &[Vec<u8>])
            .expect("the base");
        let blocks = base.get_or_insert_map("blocks");
        if yrs::Map::contains_key(&blocks, &base.transact(), "theirs") {
            folded = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(folded, "no fold took the other block in");
    assert!(!behind.board_blocks().contains(&"theirs".to_owned()));

    let mut held = hold_board_work(&env, server.port, &logs, 1).await;
    let asked = std::time::Instant::now();
    behind.join(&room, &token(&room, &user, "write")).await;
    assert_eq!(behind.until(1).await.expect("joined")[0], 1);
    let sv = behind.doc.transact().state_vector().encode_v1();
    behind.send(5, &sync(0, &sv)).await;
    let waits = |(held, waiting): (u64, u64)| held == 1 && waiting >= 1;
    let gauges = board_work(server.port, waits).await;
    assert!(waits(gauges), "the rejoin waits: {gauges:?}");
    assert!(
        behind
            .settle(|c| c.board_blocks().contains(&"theirs".to_owned()))
            .await
    );
    assert!(
        asked.elapsed() >= Duration::from_secs(2),
        "{:?}",
        asked.elapsed()
    );
    assert!(
        writer
            .settle(|c| c.board_blocks() == behind.board_blocks())
            .await
    );
    assert_eq!(board_json(&behind.doc), board_json(&writer.doc));
    board_synced(&mut held).await;
    let gauges = board_work(server.port, |gauges| gauges == (0, 0)).await;
    assert_eq!(gauges, (0, 0), "every permit given back");
}

/// A stand-in for the Go API's projection route: the bodies it was sent,
/// each with its material, and for a canvas the test owns ([Projections::own])
/// what Go writes (`ProjectMaterialContent`): its block as the content and
/// the version projected, unless Go projected a newer one, answering once
/// written. A board's room compares its images with that block, so it sends
/// nothing again until they change. A test may hold one body's answer
/// ([Projections::hold]). The server's pending scan posts other tests'
/// materials here too (they share the database); they are kept but not
/// written.
#[derive(Clone)]
struct Projections {
    bodies: std::sync::Arc<std::sync::Mutex<Vec<(String, serde_json::Value)>>>,
    /// Each body's material as it arrived, before it is written.
    arrived: std::sync::Arc<std::sync::Mutex<Vec<String>>>,
    /// The material whose body of this number (from 1) waits this long
    /// before it is written and answered.
    held: std::sync::Arc<std::sync::Mutex<Option<(String, usize, Duration)>>>,
    owned: std::sync::Arc<std::sync::Mutex<std::collections::HashSet<String>>>,
    db: std::sync::Arc<tokio_postgres::Client>,
}

impl Projections {
    /// The last body sent for `material`.
    fn last(&self, material: &str) -> Option<serde_json::Value> {
        let kept = self.bodies.lock().expect("bodies");
        kept.iter()
            .rev()
            .find(|(id, _)| id == material)
            .map(|(_, body)| body.clone())
    }

    /// The bodies sent for `material`, in order.
    fn of(&self, material: &str) -> Vec<serde_json::Value> {
        let kept = self.bodies.lock().expect("bodies");
        kept.iter()
            .filter(|(id, _)| id == material)
            .map(|(_, body)| body.clone())
            .collect()
    }

    /// The first `count` bodies sent for `material`, waiting up to 10 s for
    /// them.
    async fn first(&self, material: &str, count: usize) -> Vec<serde_json::Value> {
        for _ in 0..100 {
            let sent = self.of(material);
            if sent.len() >= count {
                return sent;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        panic!("{count} projections of {material}: {:?}", self.of(material));
    }

    /// Holds `material`'s `nth` body (from 1) for `wait` before it is
    /// written and answered.
    fn hold(&self, material: &str, nth: usize, wait: Duration) {
        *self.held.lock().expect("held") = Some((material.to_owned(), nth, wait));
    }

    /// Waits up to 10 s for `count` of `material`'s bodies to arrive,
    /// written or not.
    async fn arrivals(&self, material: &str, count: usize) {
        for _ in 0..100 {
            let arrived = self
                .arrived
                .lock()
                .expect("arrived")
                .iter()
                .filter(|id| *id == material)
                .count();
            if arrived >= count {
                return;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        panic!("{count} projections of {material} never arrived");
    }

    /// Writes `material`'s projections as Go does.
    fn own(&self, material: &str) {
        self.owned
            .lock()
            .expect("owned")
            .insert(material.to_owned());
    }
}

async fn projection_posted(
    axum::extract::State(kept): axum::extract::State<Projections>,
    axum::extract::Path(material): axum::extract::Path<String>,
    axum::Json(body): axum::Json<serde_json::Value>,
) -> axum::http::StatusCode {
    let nth = {
        let mut arrived = kept.arrived.lock().expect("arrived");
        arrived.push(material.clone());
        arrived.iter().filter(|id| **id == material).count()
    };
    let held = kept.held.lock().expect("held").clone();
    if let Some((_, _, wait)) = held.filter(|(id, at, _)| *id == material && *at == nth) {
        tokio::time::sleep(wait).await;
    }
    let owned = kept.owned.lock().expect("owned").contains(&material);
    if owned {
        // A canvas's projection at the version projected already replaces
        // the block too.
        let version = body["yjsVersion"].as_i64().expect("a version");
        kept.db
            .execute(
                "WITH projected AS (
                     UPDATE material_yjs_documents SET projected_version=$3
                     WHERE material_id=$1 AND projected_version <= $3 RETURNING material_id)
                 UPDATE materials m SET content=$2 FROM projected p WHERE m.id=p.material_id",
                &[&material, &body["content"], &version],
            )
            .await
            .expect("projected");
    }
    kept.bodies.lock().expect("bodies").push((material, body));
    axum::http::StatusCode::OK
}

/// The stand-in projection route, listening: its URL and what it keeps.
async fn projections(env: &Env) -> (String, Projections) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("listen");
    let url = format!("http://{}", listener.local_addr().expect("address"));
    let kept = Projections {
        bodies: Default::default(),
        arrived: Default::default(),
        held: Default::default(),
        owned: Default::default(),
        db: std::sync::Arc::new(db(env).await),
    };
    let app = axum::Router::new()
        .route(
            "/internal/collaboration/materials/{id}/projection",
            axum::routing::post(projection_posted),
        )
        .with_state(kept.clone());
    tokio::spawn(async move { axum::serve(listener, app).await.expect("serve") });
    (url, kept)
}

/// The images a projection's block names.
fn projected_images(body: &serde_json::Value) -> serde_json::Value {
    body["content"]["value"][0]["images"].clone()
}

/// `ids` as a block's `images`.
fn images_of(ids: &[&str]) -> serde_json::Value {
    ids.iter()
        .map(|id| serde_json::json!({ "assetId": id }))
        .collect()
}

/// A canvas owned by a fresh user with image assets of its own, one per
/// name in `names` (`{name}_{material}`, sorted as `names`); returns (user,
/// material, room, assets).
async fn canvas_with_assets(env: &Env, names: &[&str]) -> (String, String, String, Vec<String>) {
    let (user, material, room) = canvas(env).await;
    let client = db(env).await;
    let mut assets = Vec::new();
    for name in names {
        let asset = format!("{name}_{material}");
        image_asset(&client, &user, &asset, &material).await;
        assets.push(asset);
    }
    (user, material, room, assets)
}

/// What a board room sends Go at a projection (contract section 3): the
/// canvas's one `canvas_board` block, its `version` the stored version
/// projected (`yjsVersion`), and the assets its blocks name, whatever their
/// flavour (board review 3.5), each once and in byte order, with no
/// `assetIds` beside the content. Between folds, as here, it names the ids
/// the rows since wrote that are the canvas's own editor assets (Epo
/// 2026-11-26): a string shaped like one in a note's text and an asset of
/// another canvas are left out. Fails if an asset a block names is left out
/// for Go to prune, or another string is named.
#[tokio::test]
async fn a_board_projects_its_block_with_the_version_and_sorted_images() {
    let Some(env) = env() else { return };
    let (api, kept) = projections(&env).await;
    let server = start_configured(&env, Some(&api), &[]).await;
    let (user, material, room, assets) = canvas_with_assets(&env, &["a", "b", "later"]).await;
    kept.own(&material);
    let (.., others) = canvas_with_assets(&env, &["elsewhere"]).await;
    let [a, b, later] = [&assets[0], &assets[1], &assets[2]];
    let (text, elsewhere) = (format!("text_{material}"), &others[0]);
    let mut writer = Client::at_board(server.port, &room, &user).await;
    let drawn = writer.edited(|doc| {
        draw_block(doc, "i1", "affine:image", &[("prop:sourceId", b)]);
        draw_block(doc, "i2", "affine:image", &[("prop:sourceId", a)]);
        draw_block(doc, "i3", "affine:image", &[("prop:sourceId", b)]);
        draw_block(doc, "i4", "affine:image", &[("prop:sourceId", "not an id")]);
        draw_block(doc, "i5", "affine:image", &[("prop:sourceId", elsewhere)]);
        draw_block(doc, "n1", "affine:note", &[("prop:text", &text)]);
        draw_block(doc, "f1", "affine:later", &[("prop:sourceId", later)]);
    });
    writer.send(5, &sync(2, &drawn)).await;
    writer.until(6).await.expect("ack");
    persisted(&mut writer, "r1").await;
    let (projected, _) = writer.stateless("projection-updated").await;
    let version = projected["yjsVersion"].as_i64().expect("a version");
    assert_eq!(version, stored_version(&env, &material).await);
    assert_eq!(
        kept.last(&material),
        Some(serde_json::json!({
            "yjsVersion": version,
            "content": { "schemaVersion": 1, "value": [{
                "type": "canvas_board", "id": "board", "children": [{ "text": "" }],
                "version": version,
                "images": images_of(&[a, b, later]), "films": [],
            }] },
        }))
    );
}

/// Go trashes an editor asset no projection names, so an image erased and
/// brought back by Undo is not served until a projection names it again. A
/// board that takes an update naming an asset projects after its next store,
/// not at the idle projection (60 s in these tests). Fails if the image
/// waits for the idle projection.
#[tokio::test]
async fn a_board_that_names_an_asset_projects_after_its_store() {
    let Some(env) = env() else { return };
    let (api, kept) = projections(&env).await;
    let server = start_configured(&env, Some(&api), &[]).await;
    let (user, material, room, assets) = canvas_with_assets(&env, &["a"]).await;
    kept.own(&material);
    let mut writer = Client::at_board(server.port, &room, &user).await;
    writer
        .draw("i1", "affine:image", &[("prop:sourceId", &assets[0])])
        .await;
    writer.until(6).await.expect("ack");
    persisted(&mut writer, "r1").await;
    let (projected, _) = writer.stateless("projection-updated").await;
    let version = projected["yjsVersion"].as_i64().expect("a version");
    assert_eq!(version, stored_version(&env, &material).await);
    let sent = kept.last(&material).expect("a projection");
    assert_eq!(projected_images(&sent), images_of(&[&assets[0]]));
}

impl Projections {
    /// The body sent for `material` at `version`, waiting up to 10 s for it.
    async fn at(&self, material: &str, version: i64) -> Option<serde_json::Value> {
        for _ in 0..100 {
            let found = self
                .bodies
                .lock()
                .expect("bodies")
                .iter()
                .find(|(id, body)| id == material && body["yjsVersion"] == version)
                .map(|(_, body)| body.clone());
            if found.is_some() {
                return found;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        None
    }
}

impl Client {
    /// Erases block `id` and sends it.
    async fn erase(&mut self, id: &str) {
        use yrs::Map as _;
        let update = self.edited(|doc| {
            doc.get_or_insert_map("blocks")
                .remove(&mut doc.transact_mut(), id);
        });
        self.send(5, &sync(2, &update)).await;
    }

    /// Sends `update` as a step 2 and waits for its acknowledgement and for
    /// the store of checkpoint `id`.
    async fn stored(&mut self, update: &[u8], id: &str) {
        self.send(5, &sync(2, update)).await;
        self.until(6).await.expect("ack");
        persisted(self, id).await;
    }
}

/// The board projection rides on the fold (Epo 2026-11-26): between folds
/// a board projects from the projection its base was stored with and the
/// rows since, with no board work permit and no replay, so an image drawn
/// while another board's load holds the permit (3 s, the debug hook
/// `capy-it-hold-work`) is named within that hold. Fails if the projection
/// waits for the permit.
#[tokio::test]
async fn a_board_projects_between_folds_while_another_boards_load_holds_the_work() {
    let Some(env) = env() else { return };
    let (api, kept) = projections(&env).await;
    let (server, logs) = start_logged_at(&env, Some(&api), &[]).await;
    let (user, material, room, assets) = canvas_with_assets(&env, &["a"]).await;
    kept.own(&material);
    let mut writer = Client::at_board(server.port, &room, &user).await;
    writer.until(6).await.expect("its step 2's ack");
    let mut held = hold_board_work(&env, server.port, &logs, 1).await;
    writer
        .draw("i1", "affine:image", &[("prop:sourceId", &assets[0])])
        .await;
    writer.until(6).await.expect("ack");
    persisted(&mut writer, "r1").await;
    let (projected, _) = writer.stateless("projection-updated").await;
    let gauges = board_work(server.port, |(held, _)| held == 1).await;
    assert_eq!(gauges.0, 1, "the other board still holds the permit");
    let version = projected["yjsVersion"].as_i64().expect("a version");
    let sent = kept.at(&material, version).await.expect("a projection");
    assert_eq!(projected_images(&sent), images_of(&[&assets[0]]));
    board_synced(&mut held).await;
}

/// A board's fold stores the projection of the document it folded beside
/// its new base, at the version of the last row it folded, and the room
/// projects once it committed: an image drawn and then erased is named
/// between folds, and no longer once a fold (here at its second row,
/// `COLLABORATION_FOLD_MAX_ROWS` 2) took both rows. Fails if the fold's
/// list is not sent, or the base's projection is not the folded board's.
#[tokio::test]
async fn a_boards_fold_sends_the_projection_of_its_new_base() {
    let Some(env) = env() else { return };
    let (api, kept) = projections(&env).await;
    let server = start_configured(&env, Some(&api), &[("COLLABORATION_FOLD_MAX_ROWS", "2")]).await;
    let (user, material, room, assets) = canvas_with_assets(&env, &["a"]).await;
    kept.own(&material);
    let mut writer = Client::at_board(server.port, &room, &user).await;
    writer
        .draw("i1", "affine:image", &[("prop:sourceId", &assets[0])])
        .await;
    writer.until(6).await.expect("ack");
    persisted(&mut writer, "r1").await;
    let (projected, _) = writer.stateless("projection-updated").await;
    let drawn = projected["yjsVersion"].as_i64().expect("a version");
    let sent = kept.at(&material, drawn).await.expect("a projection");
    assert_eq!(projected_images(&sent), images_of(&[&assets[0]]));
    writer.erase("i1").await;
    writer.until(6).await.expect("ack");
    persisted(&mut writer, "r2").await;
    assert!(log_folded(&env, &material).await, "the second row folds");
    let erased = stored_version(&env, &material).await;
    let block = serde_json::json!({
        "type": "canvas_board", "id": "board", "children": [{ "text": "" }],
        "version": erased, "images": [], "films": [],
    });
    let sent = kept
        .at(&material, erased)
        .await
        .expect("the fold's projection");
    assert_eq!(sent["content"]["value"], serde_json::json!([block]));
    let stored: Option<serde_json::Value> = db(&env)
        .await
        .query_one(
            "SELECT base_projection FROM material_yjs_documents WHERE material_id=$1",
            &[&material],
        )
        .await
        .expect("document")
        .get(0);
    assert_eq!(stored, Some(serde_json::json!([block])));
}

/// A board whose base was stored before its projection was (migration
/// 0200, `base_projection` null) projects by a replay of its base and rows
/// under the board work permit, as before: an image erased since the base
/// is left out, which the projection between folds would still name. Fails
/// if a null projection is read as an empty one.
#[tokio::test]
async fn a_board_stored_without_its_projection_projects_by_a_replay() {
    let Some(env) = env() else { return };
    let (api, kept) = projections(&env).await;
    let server = start_configured(&env, Some(&api), &[]).await;
    let (user, material, room, assets) = canvas_with_assets(&env, &["a", "b"]).await;
    kept.own(&material);
    let mut writer = Client::at_board(server.port, &room, &user).await;
    db(&env)
        .await
        .execute(
            "UPDATE material_yjs_documents SET base_projection=NULL WHERE material_id=$1",
            &[&material],
        )
        .await
        .expect("no projection");
    writer
        .draw("i1", "affine:image", &[("prop:sourceId", &assets[0])])
        .await;
    writer.until(6).await.expect("ack");
    persisted(&mut writer, "r1").await;
    writer.stateless("projection-updated").await;
    writer.erase("i1").await;
    writer
        .draw("i2", "affine:image", &[("prop:sourceId", &assets[1])])
        .await;
    persisted(&mut writer, "r2").await;
    let version = stored_version(&env, &material).await;
    let sent = kept.at(&material, version).await.expect("a projection");
    assert_eq!(projected_images(&sent), images_of(&[&assets[1]]));
}

/// Draws a stroke `id` and types `text` into a note's text on a board, as
/// a person drawing and typing does: ids and text shaped like asset ids.
fn stroke_and_type(doc: &Doc, id: &str, text: &str) {
    use yrs::Map as _;
    draw_block(doc, id, "affine:brush", &[("prop:color", "black")]);
    let blocks = doc.get_or_insert_map("blocks");
    let mut txn = doc.transact_mut();
    let note = match blocks.get(&txn, "typed") {
        Some(yrs::Out::YMap(note)) => note,
        _ => blocks.insert(&mut txn, "typed", yrs::MapPrelim::default()),
    };
    let typed = match note.get(&txn, "prop:text") {
        Some(yrs::Out::YText(typed)) => typed,
        _ => note.insert(&mut txn, "prop:text", yrs::TextPrelim::new("")),
    };
    let end = typed.len(&txn);
    typed.insert(&mut txn, end, text);
}

/// The base's projection version: the version of the last fold's last row.
async fn folded_through(env: &Env, material: &str) -> i64 {
    db(env)
        .await
        .query_one(
            "SELECT (base_projection->0->>'version')::bigint FROM material_yjs_documents
             WHERE material_id=$1",
            &[&material],
        )
        .await
        .expect("document")
        .get(0)
}

/// Strokes and typing reach Go only at the idle projection, the cadence or
/// the unload, as every edit did before (Epo 2026-11-26), never at a store
/// or a fold: four stores of strokes and typed text in a row, one of them
/// folding (every third row), send nothing; the idle projection (3 s here)
/// then sends the stored version once, with no image; two stores more send
/// nothing, and the unload (or the idle projection, whichever comes first)
/// sends their version once. Fails if a store or a fold sends unchanged
/// images, or the idle projection or the unload leaves Go behind.
#[tokio::test]
async fn strokes_and_typing_reach_go_at_the_idle_projection_and_the_unload() {
    let Some(env) = env() else { return };
    let (api, kept) = projections(&env).await;
    let server = start_configured(
        &env,
        Some(&api),
        &[
            ("COLLABORATION_PROJECTION_IDLE_MS", "3000"),
            ("COLLABORATION_FOLD_MAX_ROWS", "3"),
        ],
    )
    .await;
    let (user, material, room, _) = canvas_with_assets(&env, &["a"]).await;
    kept.own(&material);
    {
        let mut writer = Client::at_board(server.port, &room, &user).await;
        for n in 0..4 {
            let update = writer.edited(|doc| stroke_and_type(doc, &format!("s{n}"), "hello"));
            writer.stored(&update, &format!("r{n}")).await;
        }
        assert!(folded_through(&env, &material).await > 1, "no fold ran");
        assert_eq!(kept.of(&material), Vec::<serde_json::Value>::new());
        let idle = stored_version(&env, &material).await;
        let sent = kept.first(&material, 1).await;
        assert_eq!(sent[0]["yjsVersion"], idle);
        assert_eq!(projected_images(&sent[0]), images_of(&[]));
        for n in 4..6 {
            let update = writer.edited(|doc| stroke_and_type(doc, &format!("s{n}"), "more"));
            writer.stored(&update, &format!("r{n}")).await;
        }
        assert_eq!(kept.of(&material).len(), 1);
    }
    unloaded(server.port).await;
    let version = stored_version(&env, &material).await;
    let sent = kept.first(&material, 2).await;
    assert_eq!(sent[1]["yjsVersion"], version);
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(kept.of(&material).len(), 2, "{:?}", kept.of(&material));
}

/// While strokes keep coming the idle projection never runs, and the
/// cadence (2 s here) sends the board at most once per its period, not at
/// every store: over 5 s of strokes stored every quarter second, at least
/// one projection and at most one for each 2 s since the room loaded.
/// Fails if a store sends unchanged images or the cadence sends nothing.
#[tokio::test]
async fn strokes_and_typing_reach_go_at_the_cadence() {
    let Some(env) = env() else { return };
    let (api, kept) = projections(&env).await;
    let server = start_configured(
        &env,
        Some(&api),
        &[("COLLABORATION_PROJECTION_CADENCE_MS", "2000")],
    )
    .await;
    let (user, material, room, _) = canvas_with_assets(&env, &["a"]).await;
    kept.own(&material);
    let loaded = std::time::Instant::now();
    let mut writer = Client::at_board(server.port, &room, &user).await;
    let mut stores = 0;
    while loaded.elapsed() < Duration::from_secs(5) {
        let update = writer.edited(|doc| stroke_and_type(doc, &format!("s{stores}"), "hi"));
        writer.stored(&update, &format!("r{stores}")).await;
        stores += 1;
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
    let periods = loaded.elapsed().as_millis() / 2000;
    let sent = kept.of(&material);
    assert!(
        !sent.is_empty() && sent.len() as u128 <= periods,
        "{} projections over {stores} stores and {periods} periods",
        sent.len()
    );
    assert!(
        sent.iter()
            .all(|body| projected_images(body) == images_of(&[]))
    );
}

/// A board reaches Go once per change of its images, right after the store
/// that made it (Epo 2026-11-26), long before the idle projection (60 s in
/// these tests): an image added, given another asset (both named between
/// folds), and, after a fold dropped it (the projection after the fold
/// sends that once), brought back by Undo each send one projection, and
/// strokes between them none. Fails if a change is sent twice, late or not
/// at all.
#[tokio::test]
async fn each_change_of_a_boards_images_reaches_go_once() {
    use yrs::Map as _;
    let Some(env) = env() else { return };
    let (api, kept) = projections(&env).await;
    let server = start_configured(&env, Some(&api), &[("COLLABORATION_FOLD_MAX_ROWS", "4")]).await;
    let (user, material, room, assets) = canvas_with_assets(&env, &["a", "b"]).await;
    kept.own(&material);
    let [a, b] = [assets[0].as_str(), assets[1].as_str()];
    let mut writer = Client::at_board(server.port, &room, &user).await;
    let added = writer.edited(|doc| draw_block(doc, "i1", "affine:image", &[("prop:sourceId", a)]));
    writer.stored(&added, "r1").await;
    kept.first(&material, 1).await;
    let stroke = writer.edited(|doc| stroke_and_type(doc, "s1", "hello"));
    writer.stored(&stroke, "r2").await;
    let renamed = writer.edited(|doc| {
        let blocks = doc.get_or_insert_map("blocks");
        let mut txn = doc.transact_mut();
        let Some(yrs::Out::YMap(image)) = blocks.get(&txn, "i1") else {
            panic!("no image");
        };
        image.insert(&mut txn, "prop:sourceId", b);
    });
    writer.stored(&renamed, "r3").await;
    kept.first(&material, 2).await;
    // The fourth row folds: the projection after it drops the image.
    let blocks = writer.doc.get_or_insert_map("blocks");
    let mut undo = yrs::undo::UndoManager::<()>::with_options(Default::default());
    undo.expand_scope(&writer.doc, &blocks);
    let erased = writer.edited(|doc| {
        doc.get_or_insert_map("blocks")
            .remove(&mut doc.transact_mut(), "i1");
    });
    writer.stored(&erased, "r4").await;
    assert!(log_folded(&env, &material).await, "the fourth row folds");
    kept.first(&material, 3).await;
    let back = writer.edited(|_| assert!(undo.undo_blocking()));
    writer.stored(&back, "r5").await;
    kept.first(&material, 4).await;
    let stroke = writer.edited(|doc| stroke_and_type(doc, "s2", "world"));
    writer.stored(&stroke, "r6").await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    let sent: Vec<serde_json::Value> = kept.of(&material).iter().map(projected_images).collect();
    assert_eq!(
        sent,
        [
            images_of(&[a]),
            images_of(&[a, b]),
            images_of(&[]),
            images_of(&[b]),
        ]
    );
}

/// The order of a board's projections (Epo 2026-11-26): an image erased in
/// the store that adds another is still named between folds, so the
/// projection after that store sends both. Its answer is held 2 s, and the
/// room unloads meanwhile: the unload's fold builds the exact list at the
/// same version, and its projection waits for the material's slot, so it
/// reads once the held one is written and is sent after it, replacing it
/// there (Go takes a canvas's projection at the version projected already
/// when it differs). Fails if the exact list is written first, or not sent.
#[tokio::test]
async fn an_unloads_exact_list_replaces_the_superset_sent_at_its_version() {
    let Some(env) = env() else { return };
    let (api, kept) = projections(&env).await;
    let server = start_configured(&env, Some(&api), &[]).await;
    let (user, material, room, assets) = canvas_with_assets(&env, &["a", "b"]).await;
    kept.own(&material);
    let [a, b] = [assets[0].as_str(), assets[1].as_str()];
    let version = {
        let mut writer = Client::at_board(server.port, &room, &user).await;
        let added =
            writer.edited(|doc| draw_block(doc, "i1", "affine:image", &[("prop:sourceId", a)]));
        writer.stored(&added, "r1").await;
        kept.first(&material, 1).await;
        let swapped = writer.edited(|doc| {
            use yrs::Map as _;
            doc.get_or_insert_map("blocks")
                .remove(&mut doc.transact_mut(), "i1");
            draw_block(doc, "i2", "affine:image", &[("prop:sourceId", b)]);
        });
        kept.hold(&material, 2, Duration::from_secs(2));
        writer.stored(&swapped, "r2").await;
        // The superset is on its way and held: the room unloads now.
        kept.arrivals(&material, 2).await;
        stored_version(&env, &material).await
    };
    unloaded(server.port).await;
    let sent = kept.first(&material, 3).await;
    assert_eq!(sent.len(), 3, "{sent:?}");
    assert_eq!(sent[1]["yjsVersion"], version);
    assert_eq!(projected_images(&sent[1]), images_of(&[a, b]));
    assert_eq!(sent[2]["yjsVersion"], version);
    assert_eq!(projected_images(&sent[2]), images_of(&[b]));
    let content: serde_json::Value = db(&env)
        .await
        .query_one("SELECT content FROM materials WHERE id=$1", &[&material])
        .await
        .expect("material")
        .get(0);
    assert_eq!(content["value"][0]["images"], images_of(&[b]));
}

/// An on-demand projection (`/internal/materials/{id}/project`) answers once
/// Go holds the stored version (review of the fold projection, finding 2):
/// asked of a board with unsaved strokes before the room read its assets,
/// it stores them, and that store's projection (asked for by the strokes'
/// id-shaped strings) finds the images unchanged and sends nothing; the
/// on-demand one, which came while it ran, catches Go up after it. Fails if
/// the caller is answered at Go's older version.
#[tokio::test]
async fn an_on_demand_projection_of_a_board_answers_once_go_holds_the_stored_version() {
    let Some(env) = env() else { return };
    let (api, kept) = projections(&env).await;
    let server = start_configured(
        &env,
        Some(&api),
        &[
            ("COLLABORATION_DEBOUNCE_MS", "5000"),
            ("COLLABORATION_MAX_DEBOUNCE_MS", "10000"),
        ],
    )
    .await;
    let (user, material, room, _) = canvas_with_assets(&env, &["a"]).await;
    kept.own(&material);
    let mut writer = Client::at_board(server.port, &room, &user).await;
    let stroke = writer.edited(|doc| stroke_and_type(doc, "s1", "hello"));
    writer.send(5, &sync(2, &stroke)).await;
    writer.until(6).await.expect("ack");
    let (status, body) = internal(
        server.port,
        &format!("/internal/materials/{material}/project"),
        &serde_json::json!({}),
    )
    .await;
    assert_eq!(status, 200, "{body}");
    let version = stored_version(&env, &material).await;
    assert!(version > 1, "the strokes were stored");
    assert_eq!(
        body,
        serde_json::json!({ "projected": true, "yjsVersion": version })
    );
    let projected: i64 = db(&env)
        .await
        .query_one(
            "SELECT projected_version FROM material_yjs_documents WHERE material_id=$1",
            &[&material],
        )
        .await
        .expect("document")
        .get(0);
    assert_eq!(projected, version);
}

/// A board whose base's projection is not its base's is replayed (review
/// of the fold projection, finding 1): a server older than 0200 that folds
/// after a rollback rewrites the base and leaves the projection. Here an
/// image is folded into the base at an unload and the base's projection is
/// set back to the seed's; on the next open the projection after a stroke's
/// store (asked for by its id-shaped strings) replays the board and finds
/// the image Go holds, so it sends nothing, and the unload sends the image
/// at the stored version. Fails if the stale projection is read, which names
/// no image and would have Go trash it.
#[tokio::test]
async fn a_board_with_a_stale_base_projection_is_replayed() {
    let Some(env) = env() else { return };
    let (api, kept) = projections(&env).await;
    let server = start_configured(&env, Some(&api), &[]).await;
    let (user, material, room, assets) = canvas_with_assets(&env, &["a"]).await;
    kept.own(&material);
    let a = assets[0].as_str();
    {
        let mut writer = Client::at_board(server.port, &room, &user).await;
        let added =
            writer.edited(|doc| draw_block(doc, "i1", "affine:image", &[("prop:sourceId", a)]));
        writer.stored(&added, "r1").await;
        kept.first(&material, 1).await;
    }
    unloaded(server.port).await;
    assert!(log_folded(&env, &material).await);
    let seed = serde_json::json!([{
        "type": "canvas_board", "id": "board", "children": [{ "text": "" }],
        "version": 1, "images": [], "films": [],
    }]);
    db(&env)
        .await
        .execute(
            "UPDATE material_yjs_documents SET base_projection=$2 WHERE material_id=$1",
            &[&material, &seed],
        )
        .await
        .expect("stale");
    {
        let mut writer = Client::at_board(server.port, &room, &user).await;
        let stroke = writer.edited(|doc| stroke_and_type(doc, "s1", "hello"));
        writer.stored(&stroke, "r2").await;
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
    unloaded(server.port).await;
    let version = stored_version(&env, &material).await;
    let sent = kept.first(&material, 2).await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    let sent_after = kept.of(&material);
    assert_eq!(sent_after.len(), 2, "{sent_after:?}");
    assert_eq!(sent[1]["yjsVersion"], version);
    assert_eq!(projected_images(&sent[1]), images_of(&[a]));
}

/// Go trashes an image asset no projection names and restores one named
/// again (`pruneMaterialAssetsTx`). An image erased from a board stays named
/// until the projection after the next fold (here at the second row), which
/// trashes its asset (completed over a minute ago); its Undo names the
/// asset, which the room's assets as read still hold, trashed, and the
/// projection after its store restores it. Against the API. Fails if the
/// Undo leaves the asset trashed.
#[tokio::test]
async fn a_trashed_asset_a_board_names_again_is_restored() {
    let Some(env) = env() else { return };
    if env.api.is_none() {
        return;
    }
    let server = start_configured(
        &env,
        env.api.as_deref(),
        &[("COLLABORATION_FOLD_MAX_ROWS", "2")],
    )
    .await;
    let (user, _, room, assets) = canvas_with_assets(&env, &["restored"]).await;
    let asset = assets[0].as_str();
    let client = db(&env).await;
    let mut writer = Client::at_board(server.port, &room, &user).await;
    let added =
        writer.edited(|doc| draw_block(doc, "i1", "affine:image", &[("prop:sourceId", asset)]));
    writer.stored(&added, "r1").await;
    writer.stateless("projection-updated").await;
    let blocks = writer.doc.get_or_insert_map("blocks");
    let mut undo = yrs::undo::UndoManager::<()>::with_options(Default::default());
    undo.expand_scope(&writer.doc, &blocks);
    let erased = writer.edited(|doc| {
        use yrs::Map as _;
        doc.get_or_insert_map("blocks")
            .remove(&mut doc.transact_mut(), "i1");
    });
    writer.stored(&erased, "r2").await;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
    while !asset_trashed(&client, asset).await {
        assert!(tokio::time::Instant::now() < deadline, "the asset stayed");
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
    let back = writer.edited(|_| assert!(undo.undo_blocking()));
    writer.stored(&back, "r3").await;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
    while asset_trashed(&client, asset).await {
        assert!(
            tokio::time::Instant::now() < deadline,
            "the asset stayed trashed"
        );
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
}

/// Contract section 7: no agent tool, command or detailed read reaches a
/// canvas. An edit, an inspection and the replace-block command are refused
/// for good (409 `unsupported_operation`: a 503 would tell Go its authority
/// is unavailable) before a room or a row is touched: the canvas still has
/// no Yjs document afterwards. The live read answers no content while no
/// room holds the board, as for any room not loaded, and the same refusal
/// once one does.
#[tokio::test]
async fn agent_edits_and_commands_are_refused_for_a_canvas() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, material, room) = canvas(&env).await;
    let target = serde_json::json!({ "id": material, "kind": "material" });
    let edit = serde_json::json!({
        "actorUserId": user,
        "commands": [{ "type": "replace_text", "blockId": "board", "expectedText": "", "text": "x" }],
        "operation": { "id": format!("op_{material}"), "requestHash": "h1", "toolVersion": 1 },
        "room": room,
        "target": target,
    });
    let inspect = serde_json::json!({ "actorUserId": user, "room": room, "target": target });
    for (path, body) in [
        ("/internal/documents/edit", &edit),
        ("/internal/documents/inspect", &inspect),
    ] {
        let (status, refusal) = internal(server.port, path, body).await;
        assert_eq!(status, 409, "{path}: {refusal}");
        assert_eq!(
            refusal["code"], "unsupported_operation",
            "{path}: {refusal}"
        );
    }
    let live = serde_json::json!({ "room": room });
    assert_eq!(
        internal(server.port, "/internal/materials/live", &live).await,
        (200, serde_json::json!({ "content": null }))
    );
    let command = serde_json::json!({
        "actorUserId": user,
        "expectedBlock": { "type": "canvas_board", "id": "board", "children": [{ "text": "" }], "version": 0, "images": [], "films": [] },
        "materialId": material,
        "replacementBlock": { "type": "canvas_board", "id": "board", "children": [{ "text": "" }], "version": 1, "images": [], "films": [] },
        "room": room,
        "type": "replace-block",
    });
    let (status, answer) = internal(server.port, "/internal/commands", &command).await;
    assert_eq!(status, 409, "{answer}");
    assert_eq!(answer["code"], "unsupported_operation", "{answer}");
    let documents: i64 = db(&env)
        .await
        .query_one(
            "SELECT count(*) FROM material_yjs_documents WHERE material_id=$1",
            &[&material],
        )
        .await
        .expect("documents")
        .get(0);
    assert_eq!(documents, 0);
    let _tab = Client::at_board(server.port, &room, &user).await;
    let (status, refusal) = internal(server.port, "/internal/materials/live", &live).await;
    assert_eq!(status, 409, "{refusal}");
    assert_eq!(refusal["code"], "unsupported_operation", "{refusal}");
}

/// The canvas role rule (contract section 1). A canvas on the account's
/// Canvas page is its creator's alone. One drawn in a workspace: its creator
/// owns it; until it is shared nobody else holds it; shared, each member
/// takes their workspace role (an editor draws, a viewer reads and cannot
/// write, the workspace's owner draws); and nobody without a role in the
/// workspace holds it, a creator who left included.
#[tokio::test]
async fn a_canvas_follows_its_workspace_roles_once_shared() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let ws = workspace_canvas(&env).await;
    let room = ws.room.as_str();
    let outsider = user(&env).await;
    let write = |user: &str| token(room, user, "write");
    let mut tab = Client::open(server.port).await;
    assert_eq!(tab.joined(room, &write(&ws.creator)).await, 1);
    // Not shared: the creator's alone.
    for other in [&ws.editor, &ws.viewer, &ws.owner, &outsider] {
        let mut tab = Client::open(server.port).await;
        assert_eq!(
            refused_join(&mut tab, room, &write(other)).await,
            "collaboration-forbidden"
        );
    }
    share_canvas(&env, &ws.material, true).await;
    for editor in [&ws.editor, &ws.owner] {
        let mut tab = Client::open(server.port).await;
        assert_eq!(tab.joined(room, &write(editor)).await, 1);
    }
    let mut viewer = Client::open(server.port).await;
    assert_eq!(
        viewer.joined(room, &token(room, &ws.viewer, "read")).await,
        0
    );
    assert_eq!(
        refused_join(&mut viewer, room, &write(&ws.viewer)).await,
        "collaboration-read-only"
    );
    let mut stranger = Client::open(server.port).await;
    assert_eq!(
        refused_join(&mut stranger, room, &write(&outsider)).await,
        "collaboration-forbidden"
    );
    // A creator with no role in the workspace holds it no more.
    db(&env)
        .await
        .execute(
            "DELETE FROM workspace_members WHERE user_id=$1",
            &[&ws.creator],
        )
        .await
        .expect("left");
    let mut left = Client::open(server.port).await;
    assert_eq!(
        refused_join(&mut left, room, &write(&ws.creator)).await,
        "collaboration-forbidden"
    );
    // One on the account's Canvas page: its creator's, and nobody else's.
    let (creator, _, own) = canvas(&env).await;
    let mut tab = Client::open(server.port).await;
    assert_eq!(tab.joined(&own, &token(&own, &creator, "write")).await, 1);
    let mut other = Client::open(server.port).await;
    assert_eq!(
        refused_join(&mut other, &own, &token(&own, &outsider, "write")).await,
        "collaboration-forbidden"
    );
}

/// Security regression (board review 5.4): a shared canvas's open channels
/// follow the workspace as its joins do. A lowered editor's write channel
/// closes with 4403 and comes back read-only; taking the canvas back from the
/// workspace closes everyone who held it by a workspace role and keeps its
/// creator. Fails if a canvas is left out of the workspace's evictions, the
/// flip queues none, or the revoke closes the creator.
#[tokio::test]
async fn a_shared_canvas_closes_those_who_lose_it_and_keeps_its_creator() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let ws = workspace_canvas(&env).await;
    let room = ws.room.as_str();
    share_canvas(&env, &ws.material, true).await;
    let write = token(room, &ws.editor, "write");
    let mut creator = Client::open(server.port).await;
    assert_eq!(
        creator
            .joined(room, &token(room, &ws.creator, "write"))
            .await,
        1
    );
    let mut editor = Client::open(server.port).await;
    assert_eq!(editor.joined(room, &write).await, 1);
    let mut viewer = Client::open(server.port).await;
    assert_eq!(
        viewer.joined(room, &token(room, &ws.viewer, "read")).await,
        0
    );

    db(&env)
        .await
        .execute(
            "UPDATE workspace_members SET role='viewer' WHERE user_id=$1",
            &[&ws.editor],
        )
        .await
        .expect("lowered");
    deliver_evictions(&env, room).await;
    closes_quietly(&mut editor).await;
    stays_connected(&mut creator).await;
    stays_connected(&mut viewer).await;
    assert_eq!(
        refused_join(&mut editor, room, &write).await,
        "collaboration-read-only"
    );
    let mut lowered = Client::open(server.port).await;
    assert_eq!(
        lowered.joined(room, &token(room, &ws.editor, "read")).await,
        0
    );

    share_canvas(&env, &ws.material, false).await;
    deliver_evictions(&env, room).await;
    closes_quietly(&mut lowered).await;
    closes_quietly(&mut viewer).await;
    stays_connected(&mut creator).await;
}

/// Security regression (board review 5.4): a workspace whose owner's account
/// is not live gives nobody its canvases, their creators included, as its
/// other materials are gone for its members. Fails if a suspended owner's
/// workspace still hands out roles on a canvas.
#[tokio::test]
async fn a_canvas_of_a_suspended_owners_workspace_is_nobodys() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let ws = workspace_canvas(&env).await;
    let room = ws.room.as_str();
    share_canvas(&env, &ws.material, true).await;
    db(&env)
        .await
        .execute(
            "UPDATE users SET suspended_at=now(), suspended_reason='it' WHERE id=$1",
            &[&ws.owner],
        )
        .await
        .expect("suspend");
    for member in [&ws.creator, &ws.editor, &ws.viewer] {
        let mut tab = Client::open(server.port).await;
        assert_eq!(
            refused_join(&mut tab, room, &token(room, member, "write")).await,
            "collaboration-forbidden"
        );
    }
}

/// Epo 2026-11-18 ("just the same presence events like others"; contract
/// section 6): a board room relays a state made of its four fields, the
/// sender's bytes as they came, and drops one with a pointer that is not two
/// whole numbers within the board, too many ids, uploads past a note's bounds,
/// or any other field (BlockSuite's own `selectionV2`), keeping the state it
/// held and the channel. Fails if a board keeps no presence, relays a field
/// outside its list, or closes a channel for one.
#[tokio::test]
async fn a_board_relays_only_presence_within_its_fields() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let shared = workspace_canvas(&env).await;
    share_canvas(&env, &shared.material, true).await;
    let mut sender = Client::at_board(server.port, &shared.room, &shared.creator).await;
    let mut peer = Client::at_board(server.port, &shared.room, &shared.editor).await;
    let id = sender.id();
    // A space a browser never writes: the relay keeps the sender's bytes.
    let held = r#"{"p":[120,-45], "b":["a1"],"s":"AQKS9tMIAQA=","f":"AQKS9tMIBwA="}"#;
    sender.send(7, &awareness_update(id, 1, held)).await;
    assert_eq!(peer.states_of(id, |_| true).await, [held]);
    let ids = |n: usize| serde_json::json!({ "b": vec!["a"; n] }).to_string();
    let dropped = [
        r#"{"p":[0.5,0]}"#.to_owned(),
        r#"{"p":[1000000001,0]}"#.to_owned(),
        r#"{"p":["a1",0,0]}"#.to_owned(),
        ids(17),
        r#"{"p":null,"selectionV2":[]}"#.to_owned(),
        serde_json::json!({ "uploads": vec!["u"; 101] }).to_string(),
        serde_json::json!({ "uploads": ["u".repeat(33)] }).to_string(),
    ];
    // Each one checked on its own (a flush sends a client's latest state):
    // the room still holds the first, and answers the sender's query.
    for (clock, state) in (2..).zip(&dropped) {
        sender.send(7, &awareness_update(id, clock, state)).await;
        assert_eq!(
            sender.awareness_states(1).await,
            [(id, held.to_owned())],
            "{state}"
        );
    }
    sender.send(7, &awareness_update(id, 8, &ids(16))).await;
    peer.states_of(id, |state| state == ids(16)).await;
    // The pointer left the board.
    sender
        .send(7, &awareness_update(id, 9, r#"{"p":null}"#))
        .await;
    peer.states_of(id, |state| state == r#"{"p":null}"#).await;
}

/// A board's presence carries the images a writer is uploading as a note's
/// does (`uploads`, the note's shape and bounds), so its peers show each as
/// uploading; a read-only channel (its creator's read token, a frozen or full
/// payer's) names none, so a state naming them is dropped whole and its caret
/// alone goes through. Fails if a board drops a writer's uploads or relays a
/// read-only channel's.
#[tokio::test]
async fn a_boards_presence_carries_a_writers_uploads_only() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let shared = workspace_canvas(&env).await;
    share_canvas(&env, &shared.material, true).await;
    let room = shared.room.as_str();
    let mut writer = Client::at_board(server.port, room, &shared.creator).await;
    let mut observer = Client::at_board(server.port, room, &shared.editor).await;
    let mut reader = Client::open(server.port).await;
    reader
        .joined(room, &token(room, &shared.creator, "read"))
        .await;
    let (writer_id, reader_id) = (writer.id(), reader.id());
    let uploading =
        serde_json::json!({ "p": [3, 4], "uploads": vec!["u".repeat(32); 100] }).to_string();
    writer
        .send(7, &awareness_update(writer_id, 1, &uploading))
        .await;
    assert_eq!(observer.states_of(writer_id, |_| true).await, [uploading]);
    reader
        .send(
            7,
            &awareness_update(reader_id, 1, r#"{"s":"AA==","uploads":["u1"]}"#),
        )
        .await;
    let held = reader.awareness_states(1).await;
    assert!(
        held.iter().all(|(client, _)| *client != reader_id),
        "{held:?}"
    );
    let caret = r#"{"s":"AQ=="}"#;
    reader.send(7, &awareness_update(reader_id, 2, caret)).await;
    assert_eq!(observer.states_of(reader_id, |_| true).await, [caret]);
}

/// A board's marks are named as a note's are (Epo 2026-11-18): the room's
/// presence gives each editor the others by their tokens' names with the
/// client ids their pointers go under, a workspace viewer on its read
/// channel is not listed, hears neither the presence nor a pointer, and its
/// own pointer reaches nobody. Fails if a board room sends no presence, lists
/// or tells a viewer, or relays a viewer's state.
#[tokio::test]
async fn a_boards_presence_names_its_editors_and_leaves_a_viewer_out() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let shared = workspace_canvas(&env).await;
    share_canvas(&env, &shared.material, true).await;
    let room = shared.room.as_str();
    let mut cara = Client::open(server.port).await;
    cara.joined(
        room,
        &identity_token(room, &shared.creator, "write", "Cara"),
    )
    .await;
    let cara_id = cara.id();
    cara.send(7, &awareness_update(cara_id, 1, r#"{"p":[10,20]}"#))
        .await;
    let mut eddie = Client::open(server.port).await;
    eddie
        .joined(
            room,
            &identity_token(room, &shared.editor, "write", "Eddie"),
        )
        .await;
    let mut vic = Client::open(server.port).await;
    assert_eq!(
        vic.joined(room, &identity_token(room, &shared.viewer, "read", "Vic"))
            .await,
        0
    );
    assert!(vic.settle(|c| c.board_blocks().len() >= 2).await);

    // The editor hears whose pointer the client id is.
    let at_eddie = eddie
        .presence(|connections| connections.iter().any(|c| c["clients"][0] == cara_id))
        .await;
    assert_eq!(at_eddie.len(), 1, "{at_eddie:?}");
    assert_eq!(at_eddie[0]["name"], "Cara");
    let at_cara = cara.presence(|connections| !connections.is_empty()).await;
    assert_eq!(at_cara.len(), 1, "{at_cara:?}");
    assert_eq!(at_cara[0]["name"], "Eddie");

    // The viewer sends a pointer and asks for the room's: neither answers.
    let vic_id = vic.id();
    vic.send(7, &awareness_update(vic_id, 1, r#"{"p":[1,2]}"#))
        .await;
    vic.send(8, &[]).await;
    cara.send(7, &awareness_update(cara_id, 2, r#"{"p":[30,40]}"#))
        .await;
    eddie
        .states_of(cara_id, |state| state == r#"{"p":[30,40]}"#)
        .await;
    assert!(!vic.hears(7, 1500).await, "a viewer heard a pointer");
    assert!(
        vic.inbox
            .iter()
            .all(|m| m.kind != 9 || !text_payload(&m.payload).contains("room-presence")),
        "a viewer heard the room's presence"
    );
    assert_eq!(
        cara.awareness_states(1).await,
        [(cara_id, r#"{"p":[30,40]}"#.to_owned())],
        "a viewer's pointer was kept"
    );
}

// ------------------------------------------------------------------ pieces

/// A SYNC payload carrying piece `index` of the `count` a step 2 (`kind` 1)
/// or an update (2) was cut in (`sync::PIECE`, as `pieceMessage` sends it).
fn piece(kind: u64, index: u64, count: u64, update: &[u8]) -> Vec<u8> {
    let mut body = Vec::new();
    for value in [kind, index, count] {
        var(&mut body, value);
    }
    body.extend_from_slice(update);
    sync(3, &body)
}

/// An update typing `text` into a fresh root of its own under `client`, an id
/// no one was assigned.
fn typed_under(client: u64, text: &str) -> Vec<u8> {
    let doc = Doc::with_options(ydoc::doc_options(client));
    doc.get_or_insert_text("elsewhere")
        .insert(&mut doc.transact_mut(), 0, text);
    doc.transact()
        .encode_state_as_update_v1(&StateVector::default())
}

impl Client {
    /// Sends `updates` as one group of pieces of a step 2 (`kind` 1) or an
    /// update (2), in order.
    async fn send_pieces(&mut self, kind: u64, updates: &[&[u8]]) {
        let count = updates.len() as u64;
        for (index, update) in updates.iter().enumerate() {
            self.send(5, &piece(kind, index as u64, count, update))
                .await;
        }
    }

    /// The next update the room sends within `ms`, applied; other messages
    /// wait in the inbox.
    async fn update_within(&mut self, ms: u64) -> Option<Vec<u8>> {
        let deadline = tokio::time::Instant::now() + Duration::from_millis(ms);
        loop {
            let Ok(Some(Ok(Ws::Binary(bytes)))) =
                tokio::time::timeout_at(deadline, self.ws.next()).await
            else {
                return None;
            };
            let mut at = 0;
            let mut found = None;
            while at < bytes.len() {
                let _channel = read_var(&bytes, &mut at);
                let kind = bytes[at];
                at += 1;
                let len = read_var(&bytes, &mut at) as usize;
                let payload = bytes[at..at + len].to_vec();
                at += len;
                if kind != 5 {
                    self.inbox.push(Msg { kind, payload });
                    continue;
                }
                self.on_sync(&payload).await;
                let mut head = 0;
                if read_var(&payload, &mut head) == 2 && found.is_none() {
                    let len = read_var(&payload, &mut head) as usize;
                    found = Some(payload[head..head + len].to_vec());
                }
            }
            if found.is_some() {
                return found;
            }
        }
    }

    /// Whether the next ACK comes before the channel closes (5 s at most).
    async fn acked_or_closed(&mut self) -> bool {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        loop {
            for (kind, acked) in [(6, true), (4, false)] {
                if self.inbox.iter().any(|m| m.kind == kind) {
                    return acked;
                }
            }
            let Ok(Some(Ok(Ws::Binary(bytes)))) =
                tokio::time::timeout_at(deadline, self.ws.next()).await
            else {
                panic!("neither an ack nor a close");
            };
            let mut at = 0;
            while at < bytes.len() {
                let _channel = read_var(&bytes, &mut at);
                let kind = bytes[at];
                at += 1;
                let len = read_var(&bytes, &mut at) as usize;
                let payload = bytes[at..at + len].to_vec();
                at += len;
                if kind == 5 {
                    self.on_sync(&payload).await;
                } else {
                    self.inbox.push(Msg { kind, payload });
                }
            }
        }
    }

    /// The count of the next ACK.
    async fn acked_count(&mut self) -> u64 {
        let ack = self.until(6).await.expect("an ack");
        read_var(&ack, &mut 0)
    }

    /// The ACK counts that come until they add up to `count`: a group's first
    /// piece is acknowledged on its own once held (round 4, finding 5).
    async fn acked_total(&mut self, count: u64) -> u64 {
        let mut total = 0;
        while total < count {
            total += self.acked_count().await;
        }
        total
    }
}

/// An action sent in pieces lands whole or not at all: a group whose second
/// piece the room refuses (structs under an id no one was assigned) leaves
/// the room, its peer and the store as they were, and only its writer's
/// channel closes. Fails if the first piece reaches the peer, a reader or a
/// stored row.
#[tokio::test]
async fn a_group_whose_second_piece_is_refused_leaves_the_room_as_it_was() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, room, mut writer) = writer(&env, server.port, "base").await;
    writer.until(6).await.expect("its step 2's ack");
    let mut peer = synced(server.port, &room, &user, "base").await;
    let rows = log_rows(&env, material_of(&room)).await;
    let first = writer.typed("-first");
    let foreign = typed_under(fresh_client_id(), "x");
    writer.send_pieces(2, &[&first, &foreign]).await;
    let (notice, reason) = writer.rejected().await;
    assert_eq!(notice["code"], "unassigned", "{notice}");
    assert!(reason.contains("not assigned"), "{reason}");
    assert!(
        peer.update_within(800).await.is_none(),
        "the peer heard a piece"
    );
    assert_eq!(peer.block_text(), "base");
    let reader = synced(server.port, &room, &user, "base").await;
    assert_eq!(reader.block_text(), "base");
    // Past the store's debounce (at most 1 s here) nothing was stored.
    tokio::time::sleep(Duration::from_millis(1500)).await;
    assert_eq!(log_rows(&env, material_of(&room)).await, rows);
}

/// A group the room admits reaches its peers once, whole, after its last
/// piece, and its writer hears an ACK for its first piece once held (round
/// 4, finding 5) and one counting the rest; nothing of it goes anywhere
/// before. Fails if a piece is applied or broadcast on its own, or a later
/// piece acknowledged before the last.
#[tokio::test]
async fn an_admitted_group_reaches_peers_once_whole_after_its_last_piece() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, room, mut writer) = writer(&env, server.port, "base").await;
    writer.until(6).await.expect("its step 2's ack");
    let mut peer = synced(server.port, &room, &user, "base").await;
    let first = writer.typed("-one");
    let second = writer.typed("-two");
    let third = writer.typed("-three");
    writer.send(5, &piece(2, 0, 3, &first)).await;
    assert_eq!(writer.acked_count().await, 1, "its first piece held");
    writer.send(5, &piece(2, 1, 3, &second)).await;
    assert!(
        !writer.hears(6, 500).await,
        "a later piece was acknowledged alone"
    );
    assert!(
        peer.update_within(500).await.is_none(),
        "the peer heard a piece"
    );
    writer.send(5, &piece(2, 2, 3, &third)).await;
    assert_eq!(writer.acked_count().await, 2);
    peer.update_within(5000).await.expect("the group");
    assert_eq!(peer.block_text(), "base-one-two-three");
    // What follows (the room's contributor markers) holds none of it.
    let id = yrs::block::ClientID::new(writer.id());
    while let Some(later) = peer.update_within(500).await {
        let later = Update::decode_v1(&later).expect("update");
        assert_eq!(later.state_vector().get(&id), 0, "the group came twice");
    }
}

/// A writer gone mid-group leaves nothing applied, and the browser's
/// reconnect (the same document joining again, its step 2 carrying what the
/// room lacks) still lands the edit. Fails if the first piece outlives its
/// channel, or the reconnect loses the edit.
#[tokio::test]
async fn a_writer_gone_mid_group_leaves_nothing_and_its_reconnect_lands_the_edit() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, room, mut writer) = writer(&env, server.port, "base").await;
    writer.until(6).await.expect("its step 2's ack");
    let mut peer = synced(server.port, &room, &user, "base").await;
    let first = writer.typed("-one");
    // The second piece never goes; the document holds it.
    writer.typed("-two");
    writer.send(5, &piece(2, 0, 2, &first)).await;
    let id = writer.id();
    let doc = std::mem::replace(&mut writer.doc, Doc::new());
    drop(writer);
    assert!(
        peer.update_within(800).await.is_none(),
        "the peer heard a piece"
    );
    let reader = synced(server.port, &room, &user, "base").await;
    assert_eq!(reader.block_text(), "base");
    let mut back = Client::open(server.port).await;
    back.doc = doc;
    back.joined(&room, &token_offering(&room, &user, "write", id))
        .await;
    back.until(6).await.expect("its step 2's ack");
    assert!(
        peer.settle(|c| c.block_text() == "base-one-two").await,
        "{}",
        peer.block_text()
    );
}

/// A step 2 cut in pieces is a group too: admitted as one step 2 after its
/// last piece. Fails if a piece of it is applied alone.
#[tokio::test]
async fn a_step2_in_pieces_is_admitted_as_one_after_its_last_piece() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, room, mut writer) = writer(&env, server.port, "base").await;
    writer.until(6).await.expect("its step 2's ack");
    let mut peer = synced(server.port, &room, &user, "base").await;
    let first = writer.typed("-one");
    let second = writer.typed("-two");
    writer.send(5, &piece(1, 0, 2, &first)).await;
    assert_eq!(writer.acked_count().await, 1, "its first piece held");
    assert!(
        peer.update_within(500).await.is_none(),
        "the peer heard a piece"
    );
    writer.send(5, &piece(1, 1, 2, &second)).await;
    assert_eq!(writer.acked_count().await, 1);
    assert!(
        peer.settle(|c| c.block_text() == "base-one-two").await,
        "{}",
        peer.block_text()
    );
}

/// A note room's group gathers at most what one sync message may carry there
/// (`NOTE_MAX_SYNC_BYTES`): the piece that takes it past is refused with the
/// size limit, as a document past it is, before anything of the group is
/// read or applied, so the editor shows its size refusal instead of joining
/// again to resend the group in a loop (review of 43fae032a, finding 3). A
/// group naming more pieces than that cap can hold is refused at its first,
/// as an invalid document with its own reason and the bytes that came (round
/// 3, finding 9). Fails if a group grows past the room's bound, its first
/// piece lands, the size refusal is a malformed update, or the count's
/// refusal is a size one.
#[tokio::test]
async fn a_group_past_the_rooms_bound_is_refused_whole() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, room, mut writer) = writer(&env, server.port, "base").await;
    writer.until(6).await.expect("its step 2's ack");
    let mut peer = synced(server.port, &room, &user, "base").await;
    let first = writer.typed("-one");
    let half = vec![0u8; 2 * 1024 * 1024];
    writer.send_pieces(2, &[&first, &half, &half]).await;
    let (notice, reason) = writer.rejected().await;
    assert_eq!(notice["code"], "document_size_exceeded", "{notice}");
    assert!(reason.contains("invalid material document"), "{reason}");
    assert!(
        peer.update_within(800).await.is_none(),
        "the peer heard a piece"
    );
    assert_eq!(peer.block_text(), "base");
    assert_eq!(
        notice["metrics"]["contentBytes"],
        first.len() + 2 * half.len(),
        "{notice}"
    );
    // Finding 1: 4 MiB holds at most 18 pieces (round 3, finding 9: a
    // quarter of a MiB each at least); 1,000 are refused at once as
    // malformed, with the bytes that came, never as a size past the limit.
    let (_, _, mut many) = writer_of(&env, server.port, &user, &room).await;
    many.send(5, &piece(2, 0, 1000, b"x")).await;
    let (notice, reason) = many.rejected().await;
    assert_eq!(notice["code"], "invalid_document", "{notice}");
    assert!(reason.contains("1000 pieces (1 bytes so far)"), "{reason}");
}

/// Round 2, finding 6, and round 3, finding 9: bytes are a group's bound,
/// its count only a sanity bound with margin. The browser's estimate counts
/// a delete range as 16 bytes against its real 2 to 7, so a delete-heavy
/// step 2 within the 4 MiB cap may come in more pieces than 4 MiB / 512 KiB
/// + 2: twelve small pieces land whole. Fails with a count bound that
/// assumes half a MiB a piece.
#[tokio::test]
async fn a_group_of_many_small_pieces_within_the_rooms_cap_lands() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, room, mut writer) = writer(&env, server.port, "base").await;
    writer.until(6).await.expect("its step 2's ack");
    let mut peer = synced(server.port, &room, &user, "base").await;
    let pieces: Vec<Vec<u8>> = (0..12).map(|n| writer.typed(&format!("-{n}"))).collect();
    let refs: Vec<&[u8]> = pieces.iter().map(Vec::as_slice).collect();
    writer.send_pieces(2, &refs).await;
    let mut acked = 0;
    while acked < 12 {
        acked += writer.acked_count().await;
    }
    assert_eq!(acked, 12);
    let text: String = (0..12).map(|n| format!("-{n}")).collect();
    assert!(
        peer.settle(|c| c.block_text() == format!("base{text}"))
            .await,
        "{}",
        peer.block_text()
    );
}

/// A further writer of `room` (as `user`), joined and synced, its step 2
/// acknowledged.
async fn writer_of(env: &Env, port: u16, user: &str, room: &str) -> (String, String, Client) {
    let _ = env;
    let mut client = Client::open(port).await;
    client.joined(room, &token(room, user, "write")).await;
    client.until(6).await.expect("its step 2's ack");
    (user.to_owned(), room.to_owned(), client)
}

/// Finding 1: a read-only channel's piece is checked on its own and never
/// kept, so a reader pins no memory with groups it never finishes: one that
/// changes anything is refused at once. Fails if a reader's pieces are kept
/// until a last that never comes.
#[tokio::test]
async fn a_readers_piece_that_changes_anything_is_refused_at_once() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, room, mut writer) = writer(&env, server.port, "base").await;
    writer.until(6).await.expect("its step 2's ack");
    let mut reader = Client::open(server.port).await;
    reader.joined(&room, &token(&room, &user, "read")).await;
    assert!(reader.settle(|c| c.block_text() == "base").await);
    let forged = typed_as(&writer, writer.id(), "forged");
    reader.send(5, &piece(2, 0, 3, &forged)).await;
    let closed = reader.until(4).await.expect("the reader closes");
    assert!(
        String::from_utf8_lossy(&closed).contains("read-only connection sent a document update"),
        "{closed:?}"
    );
}

impl Client {
    /// Whether the room sends this channel step 1 within `ms` (the client
    /// answers it with its step 2, as a browser does).
    async fn step1_within(&mut self, ms: u64) -> bool {
        let deadline = tokio::time::Instant::now() + Duration::from_millis(ms);
        loop {
            let Ok(Some(Ok(Ws::Binary(bytes)))) =
                tokio::time::timeout_at(deadline, self.ws.next()).await
            else {
                return false;
            };
            let mut at = 0;
            let mut step1 = false;
            while at < bytes.len() {
                let _channel = read_var(&bytes, &mut at);
                let kind = bytes[at];
                at += 1;
                let len = read_var(&bytes, &mut at) as usize;
                let payload = bytes[at..at + len].to_vec();
                at += len;
                if kind == 5 {
                    step1 |= read_var(&payload, &mut 0) == 0;
                    self.on_sync(&payload).await;
                } else {
                    self.inbox.push(Msg { kind, payload });
                }
            }
            if step1 {
                return true;
            }
        }
    }

    /// The texts the room's next frame of updates leaves this client at,
    /// one after each of its update messages (`text` reads the document).
    async fn texts_per_update(&mut self, ms: u64, text: fn(&Client) -> String) -> Vec<String> {
        let deadline = tokio::time::Instant::now() + Duration::from_millis(ms);
        loop {
            let Ok(Some(Ok(Ws::Binary(bytes)))) =
                tokio::time::timeout_at(deadline, self.ws.next()).await
            else {
                return Vec::new();
            };
            let mut at = 0;
            let mut texts = Vec::new();
            while at < bytes.len() {
                let _channel = read_var(&bytes, &mut at);
                let kind = bytes[at];
                at += 1;
                let len = read_var(&bytes, &mut at) as usize;
                let payload = bytes[at..at + len].to_vec();
                at += len;
                if kind == 5 {
                    let update = read_var(&payload, &mut 0) == 2;
                    self.on_sync(&payload).await;
                    if update {
                        texts.push(text(self));
                    }
                } else {
                    self.inbox.push(Msg { kind, payload });
                }
            }
            if !texts.is_empty() {
                return texts;
            }
        }
    }
}

/// Finding 7: a piece out of its group's order (here one whose group never
/// began) is acknowledged, and the channel hears step 1, whose answer
/// carries what the room lacks, as for an update the room cannot place; the
/// rest of that group is acknowledged and let go. Fails if the tab is left
/// waiting for an acknowledgement that never comes.
#[tokio::test]
async fn a_piece_out_of_its_groups_order_is_acknowledged_and_its_channel_resynced() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, room, mut writer) = writer(&env, server.port, "base").await;
    writer.until(6).await.expect("its step 2's ack");
    let mut peer = synced(server.port, &room, &user, "base").await;
    let one = writer.typed("-one");
    let two = writer.typed("-two");
    let three = writer.typed("-three");
    writer.send(5, &piece(2, 1, 3, &two)).await;
    assert!(writer.step1_within(2000).await, "no step 1");
    writer.send(5, &piece(2, 2, 3, &three)).await;
    // The stray piece, the step 2 answering the step 1, the group's last.
    let mut acked = 0;
    while acked < 3 {
        acked += writer.acked_count().await;
    }
    assert_eq!(acked, 3);
    assert!(!writer.hears(6, 300).await, "acknowledged twice");
    // The step 2 the step 1 asked for brought all of it.
    let _ = one;
    assert!(
        peer.settle(|c| c.block_text() == "base-one-two-three")
            .await,
        "{}",
        peer.block_text()
    );
}

/// Findings 1 and 7, round 2 finding 5: a group not finished by its deadline
/// (what the allowance takes to carry the room's group cap, plus the slack
/// after its latest piece) is dropped as late: its pieces are acknowledged
/// after a `group-dropped` notice, its bytes let go, and no step 1 asks for
/// a resend, which on an uplink too slow for one piece would be late again
/// with no end (the client sends it after its next join). Fails if an
/// abandoned group is kept, left unacknowledged, or answered with step 1.
#[tokio::test]
async fn an_unfinished_group_past_its_deadline_is_dropped_with_a_notice_and_no_resend() {
    let Some(env) = env() else { return };
    let server = start_configured(
        &env,
        env.api.as_deref(),
        &[
            ("COLLABORATION_GROUP_SLACK_MS", "300"),
            ("COLLABORATION_UPDATE_BYTES_PER_SECOND", "1073741824"),
        ],
    )
    .await;
    let (user, room, mut writer) = writer(&env, server.port, "base").await;
    writer.until(6).await.expect("its step 2's ack");
    let mut peer = synced(server.port, &room, &user, "base").await;
    let first = writer.typed("-one");
    writer.send(5, &piece(2, 0, 2, &first)).await;
    // Its first piece is acknowledged as held, and nothing more after.
    assert_eq!(writer.acked_count().await, 1);
    let (notice, _) = writer.stateless("group-dropped").await;
    assert_eq!(notice["room"], room.as_str(), "{notice}");
    assert!(!writer.hears(6, 300).await, "acknowledged twice");
    assert!(
        !writer.step1_within(1000).await,
        "a step 1 asked for the resend"
    );
    assert!(
        peer.update_within(300).await.is_none(),
        "a dropped piece landed"
    );
    assert_eq!(peer.block_text(), "base");
}

/// A note in a workspace that `count` users edit (the first owns it):
/// (users, room).
async fn note_of_users(env: &Env, text: &str, count: usize) -> (Vec<String>, String) {
    let (owner, _, room) = shared_note(env, text).await;
    let client = db(env).await;
    let material = room
        .strip_prefix("material:")
        .and_then(|rest| rest.split(':').next())
        .expect("material room");
    let workspace: String = client
        .query_one(
            "SELECT workspace_id FROM materials WHERE id=$1",
            &[&material],
        )
        .await
        .expect("material")
        .get(0);
    let mut users = vec![owner];
    while users.len() < count {
        let editor = user(env).await;
        client
            .execute(
                "INSERT INTO workspace_members (workspace_id,user_id,role) VALUES ($1,$2,'editor')",
                &[&workspace, &editor],
            )
            .await
            .expect("member");
        users.push(editor);
    }
    (users, room)
}

/// Finding 1, round 2: the room's unfinished groups hold at most twice its
/// group cap. Two users' groups of 4 MiB fill a note room's 8 MiB, and a
/// third user's piece drops that group alone as busy (round 3, finding 6):
/// acknowledged after a `group-busy` notice, its later piece let go, no step
/// 1 (whose resend would cross the bound again at once), and no one timed
/// out for others' groups (their typing still lands). The allowance is
/// raised so only the room's bound acts. Fails if the bound answers step 1
/// or times the writer out.
#[tokio::test]
async fn a_group_past_the_rooms_bound_on_unfinished_groups_is_dropped_alone() {
    let Some(env) = env() else { return };
    let server = start_configured(
        &env,
        env.api.as_deref(),
        &[("COLLABORATION_UPDATE_BURST_BYTES", "67108864")],
    )
    .await;
    let (users, room) = note_of_users(&env, "base", 3).await;
    let (_, _, mut first) = writer_of(&env, server.port, &users[0], &room).await;
    let (_, _, mut second) = writer_of(&env, server.port, &users[1], &room).await;
    let (_, _, mut third) = writer_of(&env, server.port, &users[2], &room).await;
    let half = vec![0u8; 2 * 1024 * 1024];
    for client in [&mut first, &mut second] {
        client.send(5, &piece(2, 0, 3, &half)).await;
        client.send(5, &piece(2, 1, 3, &half)).await;
    }
    assert!(!first.hears(4, 300).await && !second.hears(4, 300).await);
    third.send(5, &piece(2, 0, 2, b"x")).await;
    let (notice, _) = third.stateless("group-busy").await;
    assert_eq!(notice["room"], room.as_str(), "{notice}");
    assert_eq!(third.acked_count().await, 1);
    third.send(5, &piece(2, 1, 2, b"y")).await;
    assert_eq!(third.acked_count().await, 1, "the busy group's last");
    assert!(
        !third.step1_within(500).await,
        "a step 1 asked for the resend"
    );
    assert!(third.settle(|c| c.block_text() == "base").await);
    let typed = third.typed("-three");
    third.send(5, &sync(2, &typed)).await;
    assert_eq!(third.acked_count().await, 1, "its typing was not taken");
    let (_, _, mut reader) = writer_of(&env, server.port, &users[2], &room).await;
    assert!(
        reader.settle(|c| c.block_text() == "base-three").await,
        "{}",
        reader.block_text()
    );
}

/// Finding 6: an admitted source group reaches peers as its pieces, each a
/// message of its own that applies alone, in order, as they reached the
/// room before groups, never as one whole that could close a slow reader.
/// Fails if a group goes out merged.
#[tokio::test]
async fn a_source_groups_pieces_reach_peers_each_on_its_own() {
    let Some(env) = env() else { return };
    let gateway = gateway(&env).await;
    let server = start_with(&env, Some(&gateway.url)).await;
    let (user, file) = text_file(&env, &gateway, "base").await;
    let room = format!("source:{file}:epoch:1");
    let mut clients = Vec::new();
    for _ in 0..2 {
        let mut client = Client::open(server.port).await;
        assert_eq!(client.joined(&room, &token(&room, &user, "write")).await, 1);
        assert!(client.settle(|c| source_text(c) == "base").await);
        client.until(6).await.expect("its step 2's ack");
        clients.push(client);
    }
    let (mut writer, mut peer) = (clients.remove(0), clients.remove(0));
    let one = typed_as(&writer, writer.id(), "one-");
    writer
        .doc
        .transact_mut()
        .apply_update(Update::decode_v1(&one).expect("one"))
        .expect("apply");
    let two = typed_as(&writer, writer.id(), "two-");
    writer.send_pieces(2, &[&one, &two]).await;
    // The held first piece's ACK goes alone when the room's flush comes
    // before the last piece (a loaded machine), with it otherwise.
    assert_eq!(writer.acked_total(2).await, 2);
    let mut texts = Vec::new();
    while !texts.iter().any(|text| text == "two-one-base") {
        let more = peer.texts_per_update(5000, source_text).await;
        assert!(!more.is_empty(), "the group never came: {texts:?}");
        texts.extend(more);
    }
    assert!(texts.iter().any(|text| text == "one-base"), "{texts:?}");
}

/// The updates of a draft group in pieces: `edits`, each typed into the
/// note's first block after the one before, by the session of `from`, as
/// one update each (the first carries the state it grew from).
fn drafted_pieces(from: &Doc, edits: &[&str]) -> Vec<Vec<u8>> {
    let doc = Doc::with_options(ydoc::doc_options(from.client_id().get()));
    let state = from
        .transact()
        .encode_state_as_update_v1(&StateVector::default());
    doc.transact_mut()
        .apply_update(Update::decode_v1(&state).expect("state"))
        .expect("apply");
    let mut before = StateVector::default();
    let mut pieces = Vec::new();
    for edit in edits {
        typed_into_note(edit)(&doc);
        pieces.push(doc.transact().encode_state_as_update_v1(&before));
        before = doc.transact().state_vector();
    }
    pieces
}

/// Finding 2: a draft group sent in pieces (one request each, Epo 2026-10-18)
/// lands whole after its last or not at all. Its first piece answers
/// `piece-held` and reaches no one; the last lands both. A group whose
/// later piece is refused leaves nothing of it in the room or the store,
/// and a piece whose group the room does not hold is refused `unavailable`,
/// for the page to send the whole group again. Fails if a draft piece is
/// admitted alone.
#[tokio::test]
async fn a_draft_group_lands_whole_after_its_last_piece_or_not_at_all() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, material) = note(&env, "base").await;
    let room = format!("material:{material}:schema:1");
    let mut editor = synced(server.port, &room, &user, "base").await;
    let room_token = token(&room, &user, "write");
    let send = |body: Vec<u8>, group: &'static str| {
        let (room, token) = (room.clone(), room_token.clone());
        async move {
            send_drafts_over(
                server.port,
                &room,
                Some(&token),
                Some(ORIGIN),
                &[("x-capy-group", group)],
                body,
            )
            .await
        }
    };
    let pieces = drafted_pieces(&editor.doc, &[" one", " two"]);
    let (status, held) = send(pieces[0].clone(), "g1,0,2").await;
    assert_eq!(
        (status, held["type"].as_str()),
        (200, Some("piece-held")),
        "{held}"
    );
    assert!(
        editor.update_within(800).await.is_none(),
        "the editor heard a held piece"
    );
    let rows = log_rows(&env, &material).await;
    let (status, receipt) = send(pieces[1].clone(), "g1,1,2").await;
    assert_eq!(status, 200, "{receipt}");
    assert_eq!(receipt["type"], "checkpoint-persisted");
    assert!(
        editor.settle(|c| c.block_text() == "base one two").await,
        "{}",
        editor.block_text()
    );
    assert!(log_rows(&env, &material).await > rows);

    let lost = drafted_pieces(&editor.doc, &[" lost"]);
    let (status, _) = send(lost[0].clone(), "g2,0,2").await;
    assert_eq!(status, 200);
    let (status, refusal) = send(typed_under(fresh_client_id(), "x"), "g2,1,2").await;
    assert_eq!(
        (status, refusal["class"].as_str()),
        (409, Some("unassigned")),
        "{refusal}"
    );
    // Round 2, finding 7: what the editor hears meanwhile (g1's store under
    // load) is fine; none of it may hold the refused group's text.
    while editor.update_within(800).await.is_some() {}
    assert_eq!(editor.block_text(), "base one two");
    let (status, refusal) = send(lost[0].clone(), "g3,1,2").await;
    assert_eq!(
        (status, refusal["class"].as_str()),
        (503, Some("unavailable")),
        "{refusal}"
    );
}

/// Round 2, findings 1 and 4: a draft group's id is the same for every
/// send of the same rows, so a piece the room already holds (its answer
/// lost, another tab sending the same rows, a resend from piece 0) is taken
/// as held, not charged or kept twice, and the group goes on where it was;
/// its last lands the whole once. Fails if a repeated piece breaks the group.
#[tokio::test]
async fn a_draft_groups_repeated_pieces_are_taken_as_held() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, material) = note(&env, "base").await;
    let room = format!("material:{material}:schema:1");
    let mut editor = synced(server.port, &room, &user, "base").await;
    let room_token = token(&room, &user, "write");
    let send = |body: Vec<u8>, group: &'static str| {
        let (room, token) = (room.clone(), room_token.clone());
        async move {
            send_drafts_over(
                server.port,
                &room,
                Some(&token),
                Some(ORIGIN),
                &[("x-capy-group", group)],
                body,
            )
            .await
        }
    };
    let pieces = drafted_pieces(&editor.doc, &[" one", " two", " three"]);
    for (index, place) in [
        (0, "g,0,3"),
        (1, "g,1,3"),
        (1, "g,1,3"),
        (0, "g,0,3"),
        (1, "g,1,3"),
    ] {
        let (status, held) = send(pieces[index].clone(), place).await;
        assert_eq!(
            (status, held["type"].as_str()),
            (200, Some("piece-held")),
            "{place}: {held}"
        );
    }
    let (status, receipt) = send(pieces[2].clone(), "g,2,3").await;
    assert_eq!(
        (status, receipt["type"].as_str()),
        (200, Some("checkpoint-persisted")),
        "{receipt}"
    );
    assert!(
        editor
            .settle(|c| c.block_text() == "base one two three")
            .await,
        "{}",
        editor.block_text()
    );
}

/// Round 2, finding 1: a draft piece taking the room's unfinished groups
/// past twice its group cap drops that group alone as `busy` (round 3,
/// finding 6: the page sends it again 10 s later, not at its next load),
/// and its user is not timed out for others' groups: their next draft
/// lands. Fails if the bound answers anything but busy, or times them out.
#[tokio::test]
async fn a_draft_group_past_the_rooms_bound_is_dropped_without_a_timeout() {
    let Some(env) = env() else { return };
    let server = start_configured(
        &env,
        env.api.as_deref(),
        &[("COLLABORATION_UPDATE_BURST_BYTES", "67108864")],
    )
    .await;
    let (users, room) = note_of_users(&env, "base", 3).await;
    let (_, _, mut first) = writer_of(&env, server.port, &users[0], &room).await;
    let (_, _, mut second) = writer_of(&env, server.port, &users[1], &room).await;
    let (_, _, drafter) = writer_of(&env, server.port, &users[2], &room).await;
    let half = vec![0u8; 2 * 1024 * 1024];
    for client in [&mut first, &mut second] {
        client.send(5, &piece(2, 0, 3, &half)).await;
        client.send(5, &piece(2, 1, 3, &half)).await;
    }
    assert!(!first.hears(4, 300).await && !second.hears(4, 300).await);
    let room_token = token(&room, &users[2], "write");
    let send = |body: Vec<u8>, group: Option<&'static str>| {
        let (room, token) = (room.clone(), room_token.clone());
        async move {
            let headers: Vec<(&str, &str)> = group
                .map(|group| ("x-capy-group", group))
                .into_iter()
                .collect();
            send_drafts_over(
                server.port,
                &room,
                Some(&token),
                Some(ORIGIN),
                &headers,
                body,
            )
            .await
        }
    };
    let pieces = drafted_pieces(&drafter.doc, &[" one", " two"]);
    let (status, refusal) = send(pieces[0].clone(), Some("g,0,2")).await;
    assert_eq!(
        (status, refusal["class"].as_str()),
        (409, Some("busy")),
        "{refusal}"
    );
    let whole = drafted_pieces(&drafter.doc, &[" one"]);
    let (status, receipt) = send(whole[0].clone(), None).await;
    assert_eq!(
        (status, receipt["type"].as_str()),
        (200, Some("checkpoint-persisted")),
        "{receipt}"
    );
}

/// Round 2, finding 2: an admitted draft group reaches a source room's
/// peers as its pieces, each a message of its own that applies alone, as a
/// channel's group does (finding 6), never as one whole that could close a
/// slow reader. Fails if a draft group goes out merged.
#[tokio::test]
async fn a_source_draft_groups_pieces_reach_peers_each_on_its_own() {
    let Some(env) = env() else { return };
    let gateway = gateway(&env).await;
    let server = start_with(&env, Some(&gateway.url)).await;
    let (user, file) = text_file(&env, &gateway, "base").await;
    let room = format!("source:{file}:epoch:1");
    let mut clients = Vec::new();
    for _ in 0..2 {
        let mut client = Client::open(server.port).await;
        assert_eq!(client.joined(&room, &token(&room, &user, "write")).await, 1);
        assert!(client.settle(|c| source_text(c) == "base").await);
        client.until(6).await.expect("its step 2's ack");
        clients.push(client);
    }
    let (writer, mut peer) = (clients.remove(0), clients.remove(0));
    let one = typed_as(&writer, writer.id(), "one-");
    writer
        .doc
        .transact_mut()
        .apply_update(Update::decode_v1(&one).expect("one"))
        .expect("apply");
    let two = typed_as(&writer, writer.id(), "two-");
    let room_token = token(&room, &user, "write");
    for (body, place) in [(one, "g,0,2"), (two, "g,1,2")] {
        let (status, answer) = send_drafts_over(
            server.port,
            &room,
            Some(&room_token),
            Some(ORIGIN),
            &[("x-capy-group", place)],
            body,
        )
        .await;
        assert_eq!(status, 200, "{place}: {answer}");
    }
    let mut texts = Vec::new();
    while !texts.iter().any(|text| text == "two-one-base") {
        let more = peer.texts_per_update(5000, source_text).await;
        assert!(!more.is_empty(), "the group never came: {texts:?}");
        texts.extend(more);
    }
    assert!(texts.iter().any(|text| text == "one-base"), "{texts:?}");
}

/// Epo 2026-11-23: a user has one unfinished group at a time. Their group's
/// first piece in another room meanwhile is busy: the channel hears
/// `group-busy`, the group's pieces are acknowledged and let go, and nothing
/// reaches the peer; once the first group lands, the same group sent again
/// (the tab's resend 10 s later) lands. Fails with two groups held at once.
#[tokio::test]
async fn a_users_second_group_is_busy_until_the_first_lands() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, _, mut first) = writer(&env, server.port, "base").await;
    first.until(6).await.expect("its step 2's ack");
    let other = format!("material:{}:schema:1", note_for(&env, &user, "base").await);
    let (_, _, mut second) = writer_of(&env, server.port, &user, &other).await;
    assert!(second.settle(|c| c.block_text() == "base").await);
    let mut peer = synced(server.port, &other, &user, "base").await;
    let (one, two) = (first.typed("-one"), first.typed("-two"));
    first.send(5, &piece(2, 0, 2, &one)).await;
    assert_eq!(first.acked_count().await, 1, "its first piece held");
    let (three, four) = (second.typed("-three"), second.typed("-four"));
    second.send(5, &piece(2, 0, 2, &three)).await;
    let (notice, _) = second.stateless("group-busy").await;
    assert_eq!(notice["room"], other.as_str(), "{notice}");
    second.send(5, &piece(2, 1, 2, &four)).await;
    let mut acked = 0;
    while acked < 2 {
        acked += second.acked_count().await;
    }
    assert!(
        peer.update_within(300).await.is_none(),
        "a busy group landed"
    );
    assert_eq!(peer.block_text(), "base");
    first.send(5, &piece(2, 1, 2, &two)).await;
    assert_eq!(first.acked_count().await, 1);
    second.send_pieces(2, &[&three, &four]).await;
    assert_eq!(second.acked_total(2).await, 2);
    assert!(
        peer.settle(|c| c.block_text() == "base-three-four").await,
        "{}",
        peer.block_text()
    );
}

/// Epo 2026-11-23, for draft sends: a second draft group of the user's in
/// another room is `busy` while their first is unfinished, then lands
/// whole once the first did. Fails with two draft groups held at once.
#[tokio::test]
async fn a_users_second_draft_group_is_busy_until_the_first_lands() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, material) = note(&env, "base").await;
    let rooms = [
        format!("material:{material}:schema:1"),
        format!("material:{}:schema:1", note_for(&env, &user, "base").await),
    ];
    let editors = [
        synced(server.port, &rooms[0], &user, "base").await,
        synced(server.port, &rooms[1], &user, "base").await,
    ];
    let send = |at: usize, body: Vec<u8>, group: &'static str| {
        let room = rooms[at].clone();
        let token = token(&room, &user, "write");
        async move {
            send_drafts_over(
                server.port,
                &room,
                Some(&token),
                Some(ORIGIN),
                &[("x-capy-group", group)],
                body,
            )
            .await
        }
    };
    let first = drafted_pieces(&editors[0].doc, &[" one", " two"]);
    let second = drafted_pieces(&editors[1].doc, &[" three", " four"]);
    let (status, held) = send(0, first[0].clone(), "a,0,2").await;
    assert_eq!(
        (status, held["type"].as_str()),
        (200, Some("piece-held")),
        "{held}"
    );
    let (status, busy) = send(1, second[0].clone(), "b,0,2").await;
    assert_eq!(
        (status, busy["class"].as_str()),
        (409, Some("busy")),
        "{busy}"
    );
    let (status, receipt) = send(0, first[1].clone(), "a,1,2").await;
    assert_eq!(status, 200, "{receipt}");
    for (body, place) in [(second[0].clone(), "b,0,2"), (second[1].clone(), "b,1,2")] {
        let (status, answer) = send(1, body, place).await;
        assert_eq!(status, 200, "{place}: {answer}");
    }
    let [_, mut editor] = editors;
    assert!(
        editor.settle(|c| c.block_text() == "base three four").await,
        "{}",
        editor.block_text()
    );
}

/// Round 5, finding 4: a draft group refused for good waits in its user's
/// line no more. A user's draft group holds their slot; another's first
/// piece is `busy`, then refused (sent again naming 1,000 pieces:
/// `malformed`); once the first lands, a third room's draft group takes the
/// freed slot. Fails with the refused group left heading the line (the
/// third then `busy`).
#[tokio::test]
async fn a_draft_group_refused_for_good_waits_no_more() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, material) = note(&env, "base").await;
    let rooms = [
        format!("material:{material}:schema:1"),
        format!("material:{}:schema:1", note_for(&env, &user, "base").await),
        format!("material:{}:schema:1", note_for(&env, &user, "base").await),
    ];
    let editors = [
        synced(server.port, &rooms[0], &user, "base").await,
        synced(server.port, &rooms[1], &user, "base").await,
        synced(server.port, &rooms[2], &user, "base").await,
    ];
    let send = |at: usize, body: Vec<u8>, group: &'static str| {
        let room = rooms[at].clone();
        let token = token(&room, &user, "write");
        async move {
            send_drafts_over(
                server.port,
                &room,
                Some(&token),
                Some(ORIGIN),
                &[("x-capy-group", group)],
                body,
            )
            .await
        }
    };
    let first = drafted_pieces(&editors[0].doc, &[" one", " two"]);
    let second = drafted_pieces(&editors[1].doc, &[" three"]);
    let third = drafted_pieces(&editors[2].doc, &[" four", " five"]);
    let (status, held) = send(0, first[0].clone(), "a,0,2").await;
    assert_eq!((status, held["type"].as_str()), (200, Some("piece-held")));
    let (status, busy) = send(1, second[0].clone(), "b,0,2").await;
    assert_eq!((status, busy["class"].as_str()), (409, Some("busy")));
    let (status, refused) = send(1, second[0].clone(), "b,0,1000").await;
    assert_eq!(
        (status, refused["class"].as_str()),
        (400, Some("malformed"))
    );
    let (status, receipt) = send(0, first[1].clone(), "a,1,2").await;
    assert_eq!(status, 200, "{receipt}");
    let (status, held) = send(2, third[0].clone(), "c,0,2").await;
    assert_eq!(
        (status, held["type"].as_str()),
        (200, Some("piece-held")),
        "{held}"
    );
}

/// Round 6, finding 6: a draft group refused before its room hears it (here
/// sent under a read-only token: `permission`) waits in its user's line no
/// more, as one its room refuses. A user's draft group holds their slot;
/// another's first piece is `busy`, then refused; once the first lands, a
/// third room's draft group takes the freed slot. Fails with the refused
/// group left heading the line (the third then `busy`).
#[tokio::test]
async fn a_draft_group_refused_before_its_room_waits_no_more() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, material) = note(&env, "base").await;
    let rooms = [
        format!("material:{material}:schema:1"),
        format!("material:{}:schema:1", note_for(&env, &user, "base").await),
        format!("material:{}:schema:1", note_for(&env, &user, "base").await),
    ];
    let editors = [
        synced(server.port, &rooms[0], &user, "base").await,
        synced(server.port, &rooms[1], &user, "base").await,
        synced(server.port, &rooms[2], &user, "base").await,
    ];
    let send = |at: usize, body: Vec<u8>, group: &'static str, access: &'static str| {
        let room = rooms[at].clone();
        let token = token(&room, &user, access);
        async move {
            send_drafts_over(
                server.port,
                &room,
                Some(&token),
                Some(ORIGIN),
                &[("x-capy-group", group)],
                body,
            )
            .await
        }
    };
    let first = drafted_pieces(&editors[0].doc, &[" one", " two"]);
    let second = drafted_pieces(&editors[1].doc, &[" three"]);
    let third = drafted_pieces(&editors[2].doc, &[" four", " five"]);
    let (status, held) = send(0, first[0].clone(), "a,0,2", "write").await;
    assert_eq!((status, held["type"].as_str()), (200, Some("piece-held")));
    let (status, busy) = send(1, second[0].clone(), "b,0,2", "write").await;
    assert_eq!((status, busy["class"].as_str()), (409, Some("busy")));
    let (_, refused) = send(1, second[0].clone(), "b,0,2", "read").await;
    assert_eq!(refused["class"].as_str(), Some("permission"), "{refused}");
    let (status, receipt) = send(0, first[1].clone(), "a,1,2", "write").await;
    assert_eq!(status, 200, "{receipt}");
    let (status, held) = send(2, third[0].clone(), "c,0,2", "write").await;
    assert_eq!(
        (status, held["type"].as_str()),
        (200, Some("piece-held")),
        "{held}"
    );
}

/// Round 6, finding 1: two draft groups of one room (a document's rows of
/// two lineages, which one sweep sends), busy behind another group of their
/// user's, stand in for each other at the head of the line: once that group
/// lands, the first of them back takes the slot. Fails with each replacing
/// the other at the head (`busy` for good).
#[tokio::test]
async fn two_draft_groups_of_a_room_take_a_freed_slot() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, material) = note(&env, "base").await;
    let rooms = [
        format!("material:{material}:schema:1"),
        format!("material:{}:schema:1", note_for(&env, &user, "base").await),
    ];
    let editors = [
        synced(server.port, &rooms[0], &user, "base").await,
        synced(server.port, &rooms[1], &user, "base").await,
    ];
    let send = |at: usize, body: Vec<u8>, group: &'static str| {
        let room = rooms[at].clone();
        let token = token(&room, &user, "write");
        async move {
            send_drafts_over(
                server.port,
                &room,
                Some(&token),
                Some(ORIGIN),
                &[("x-capy-group", group)],
                body,
            )
            .await
        }
    };
    let first = drafted_pieces(&editors[0].doc, &[" one", " two"]);
    let ones = drafted_pieces(&editors[1].doc, &[" three", " four"]);
    let twos = drafted_pieces(&editors[1].doc, &[" five", " six"]);
    let (status, held) = send(0, first[0].clone(), "h,0,2").await;
    assert_eq!((status, held["type"].as_str()), (200, Some("piece-held")));
    for _ in 0..2 {
        for (body, group) in [(&ones[0], "one,0,2"), (&twos[0], "two,0,2")] {
            let (status, busy) = send(1, body.clone(), group).await;
            assert_eq!((status, busy["class"].as_str()), (409, Some("busy")));
        }
    }
    let (status, receipt) = send(0, first[1].clone(), "h,1,2").await;
    assert_eq!(status, 200, "{receipt}");
    let (status, held) = send(1, ones[0].clone(), "one,0,2").await;
    assert_eq!(
        (status, held["type"].as_str()),
        (200, Some("piece-held")),
        "{held}"
    );
}

/// Epo 2026-11-23: busy is not abuse. A user whose draft group finds their
/// channel's group unfinished is answered `busy` and never timed out: their
/// typing in a third room and a whole draft in the second still land, and
/// the channel's group lands after. Fails if busy times the user out.
#[tokio::test]
async fn a_busy_answer_never_times_its_user_out() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, _, mut first) = writer(&env, server.port, "base").await;
    first.until(6).await.expect("its step 2's ack");
    let second = format!("material:{}:schema:1", note_for(&env, &user, "base").await);
    let third = format!("material:{}:schema:1", note_for(&env, &user, "base").await);
    let editor = synced(server.port, &second, &user, "base").await;
    let (_, _, mut typist) = writer_of(&env, server.port, &user, &third).await;
    assert!(typist.settle(|c| c.block_text() == "base").await);
    let (one, two) = (first.typed("-one"), first.typed("-two"));
    first.send(5, &piece(2, 0, 2, &one)).await;
    assert_eq!(first.acked_count().await, 1, "its first piece held");
    let room_token = token(&second, &user, "write");
    let pieces = drafted_pieces(&editor.doc, &[" three", " four"]);
    let (status, busy) = send_drafts_over(
        server.port,
        &second,
        Some(&room_token),
        Some(ORIGIN),
        &[("x-capy-group", "g,0,2")],
        pieces[0].clone(),
    )
    .await;
    assert_eq!(
        (status, busy["class"].as_str()),
        (409, Some("busy")),
        "{busy}"
    );
    let typed = typist.typed("-typed");
    typist.send(5, &sync(2, &typed)).await;
    assert_eq!(typist.acked_count().await, 1, "its typing was not taken");
    let whole = drafted_pieces(&editor.doc, &[" whole"]);
    let (status, receipt) = send_drafts_over(
        server.port,
        &second,
        Some(&room_token),
        Some(ORIGIN),
        &[],
        whole[0].clone(),
    )
    .await;
    assert_eq!(
        (status, receipt["type"].as_str()),
        (200, Some("checkpoint-persisted")),
        "{receipt}"
    );
    first.send(5, &piece(2, 1, 2, &two)).await;
    assert_eq!(first.acked_count().await, 1);
}

/// Whether `client` heard `group-busy`.
fn busy_noticed(client: &Client) -> bool {
    client
        .inbox
        .iter()
        .any(|m| m.kind == 9 && text_payload(&m.payload).contains("group-busy"))
}

/// Round 4, finding 1: a group on a live connection is never taken over,
/// however long its next piece takes (below about 70 KB/s a 2 MiB piece
/// outlasts the pings, here 1 s): another tab's group in the room is busy,
/// and the slow group lands whole after it. Fails when a quiet connection's
/// group gives way to the user's next.
#[tokio::test]
async fn a_slow_live_connections_group_is_never_taken_over() {
    let Some(env) = env() else { return };
    let server = start_configured(
        &env,
        env.api.as_deref(),
        &[
            ("COLLABORATION_PING_SECONDS", "1"),
            ("COLLABORATION_SILENT_SECONDS", "30"),
        ],
    )
    .await;
    let (user, room, mut slow) = writer(&env, server.port, "base").await;
    slow.until(6).await.expect("its step 2's ack");
    let (one, two) = (slow.typed("-one"), slow.typed("-two"));
    slow.send(5, &piece(2, 0, 2, &one)).await;
    assert_eq!(slow.acked_count().await, 1, "its first piece held");
    // The slow tab reads nothing from here on, so it answers no ping.
    let (_, _, mut other) = writer_of(&env, server.port, &user, &room).await;
    tokio::time::sleep(Duration::from_millis(1500)).await;
    let three = other.typed("-three");
    other.send(5, &piece(2, 0, 2, &three)).await;
    let (notice, _) = other.stateless("group-busy").await;
    assert_eq!(notice["room"], room.as_str(), "{notice}");
    slow.send(5, &piece(2, 1, 2, &two)).await;
    assert_eq!(slow.acked_count().await, 1);
    synced(server.port, &room, &user, "base-one-two").await;
}

/// Round 4, finding 2: a busy channel that leaves waits no more, so the
/// user's next group takes the freed slot at once instead of waiting out
/// the gone channel's patience. Fails when the gone channel still heads the
/// line.
#[tokio::test]
async fn a_busy_channel_that_left_holds_up_no_group_after_it() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, room, mut holder) = writer(&env, server.port, "base").await;
    holder.until(6).await.expect("its step 2's ack");
    let (one, two) = (holder.typed("-one"), holder.typed("-two"));
    holder.send(5, &piece(2, 0, 2, &one)).await;
    assert_eq!(holder.acked_count().await, 1);
    let (_, _, mut gone) = writer_of(&env, server.port, &user, &room).await;
    let lost = gone.typed("-lost");
    gone.send(5, &piece(2, 0, 2, &lost)).await;
    gone.stateless("group-busy").await;
    gone.leave(true).await;
    drop(gone);
    tokio::time::sleep(Duration::from_millis(300)).await;
    holder.send(5, &piece(2, 1, 2, &two)).await;
    assert_eq!(holder.acked_count().await, 1);
    let (_, _, mut next) = writer_of(&env, server.port, &user, &room).await;
    assert!(next.settle(|c| c.block_text() == "base-one-two").await);
    let (three, four) = (next.typed("-three"), next.typed("-four"));
    next.send_pieces(2, &[&three, &four]).await;
    assert_eq!(next.acked_total(2).await, 2);
    assert!(!busy_noticed(&next), "the next group was busy");
    synced(server.port, &room, &user, "base-one-two-three-four").await;
}

/// Round 4, finding 2: a busy tab keeps its place in line on its next
/// connection, as its waiter is its JOIN session's: a reconnect whose old
/// connection the room has not seen close (its document's id changed, so
/// the JOIN takes nothing over, Q472) takes the freed slot before another
/// tab's group that asked after it. Fails when each connection waits on its
/// own.
#[tokio::test]
async fn a_busy_tab_keeps_its_place_in_line_on_its_next_connection() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, room, mut holder) = writer(&env, server.port, "base").await;
    holder.until(6).await.expect("its step 2's ack");
    let (one, two) = (holder.typed("-one"), holder.typed("-two"));
    holder.send(5, &piece(2, 0, 2, &one)).await;
    assert_eq!(holder.acked_count().await, 1);
    let session = session_id();
    let (old_id, new_id) = (fresh_client_id(), fresh_client_id());
    let offer = |id| token_offering(&room, &user, "write", id);
    let mut old = session_on(server.port, &room, &offer(old_id), old_id, session).await;
    let lost = old.typed("-lost");
    old.send(5, &piece(2, 0, 2, &lost)).await;
    old.stateless("group-busy").await;
    let mut new = session_on(server.port, &room, &offer(new_id), new_id, session).await;
    new.until(6).await.expect("its step 2's ack");
    let (_, _, mut later) = writer_of(&env, server.port, &user, &room).await;
    let late = later.typed("-late");
    later.send(5, &piece(2, 0, 2, &late)).await;
    later.stateless("group-busy").await;
    holder.send(5, &piece(2, 1, 2, &two)).await;
    assert_eq!(holder.acked_count().await, 1);
    assert!(new.settle(|c| c.block_text() == "base-one-two").await);
    later.send(5, &piece(2, 0, 2, &late)).await;
    later.stateless("group-busy").await;
    let (three, four) = (new.typed("-three"), new.typed("-four"));
    new.send_pieces(2, &[&three, &four]).await;
    assert_eq!(new.acked_total(2).await, 2);
    assert!(!busy_noticed(&new), "the reconnect lost its place");
    synced(server.port, &room, &user, "base-one-two-three-four").await;
}

/// Round 4, finding 5: a group's first piece is acknowledged once the room
/// holds it, so its client sends the rest only then and a busy answer costs
/// it one piece; the rest is acknowledged with the last, and nothing reaches
/// the peer before it. A step 2 in pieces too. Fails when the first piece's
/// acknowledgement waits for the last.
#[tokio::test]
async fn a_groups_first_piece_is_acknowledged_once_held() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, room, mut writer) = writer(&env, server.port, "base").await;
    writer.until(6).await.expect("its step 2's ack");
    let mut peer = synced(server.port, &room, &user, "base").await;
    let (one, two) = (writer.typed("-one"), writer.typed("-two"));
    writer.send(5, &piece(2, 0, 2, &one)).await;
    assert_eq!(writer.acked_count().await, 1, "its first piece held");
    assert!(
        peer.update_within(300).await.is_none(),
        "a held piece went out"
    );
    writer.send(5, &piece(2, 1, 2, &two)).await;
    assert_eq!(writer.acked_count().await, 1);
    assert!(peer.settle(|c| c.block_text() == "base-one-two").await);
    let (three, four) = (writer.typed("-three"), writer.typed("-four"));
    writer.send(5, &piece(1, 0, 2, &three)).await;
    assert_eq!(writer.acked_count().await, 1, "a step 2's first piece held");
    writer.send(5, &piece(1, 1, 2, &four)).await;
    assert_eq!(writer.acked_count().await, 1);
    assert!(
        peer.settle(|c| c.block_text() == "base-one-two-three-four")
            .await
    );
}

/// Round 4, finding 6: a draft piece its group does not expect (another
/// tab's send of the same rows, further along) is `unavailable` and leaves
/// the group the room holds as it is: the first sender's next pieces land
/// it. Fails when the stray piece drops the held group.
#[tokio::test]
async fn a_stray_draft_piece_leaves_the_group_another_send_builds() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, material) = note(&env, "base").await;
    let room = format!("material:{material}:schema:1");
    let mut editor = synced(server.port, &room, &user, "base").await;
    let room_token = token(&room, &user, "write");
    let send = |body: Vec<u8>, group: &'static str| {
        let (room, token) = (room.clone(), room_token.clone());
        async move {
            send_drafts_over(
                server.port,
                &room,
                Some(&token),
                Some(ORIGIN),
                &[("x-capy-group", group)],
                body,
            )
            .await
        }
    };
    let pieces = drafted_pieces(&editor.doc, &[" one", " two", " three"]);
    let (status, held) = send(pieces[0].clone(), "g,0,3").await;
    assert_eq!((status, held["type"].as_str()), (200, Some("piece-held")));
    let (status, stray) = send(pieces[2].clone(), "g,2,3").await;
    assert_eq!(
        (status, stray["class"].as_str()),
        (503, Some("unavailable")),
        "{stray}"
    );
    let (status, held) = send(pieces[1].clone(), "g,1,3").await;
    assert_eq!(
        (status, held["type"].as_str()),
        (200, Some("piece-held")),
        "{held}"
    );
    let (status, receipt) = send(pieces[2].clone(), "g,2,3").await;
    assert_eq!(status, 200, "{receipt}");
    assert_eq!(receipt["type"], "checkpoint-persisted");
    assert!(
        editor
            .settle(|c| c.block_text() == "base one two three")
            .await,
        "{}",
        editor.block_text()
    );
}

/// A slow uplink's windows, scaled down from production's (pings every 30 s,
/// the silent close at 60 s, 90 s of group slack): pings every second, the
/// silent close at 4 s, 4 s of slack, wide enough that a loaded machine's
/// pauses between a test's writes do not pass for a stall.
const SLOW_LINK: &[(&str, &str)] = &[
    ("COLLABORATION_PING_SECONDS", "1"),
    ("COLLABORATION_SILENT_SECONDS", "4"),
    ("COLLABORATION_GROUP_SLACK_MS", "4000"),
];

/// `message` as a browser's binary frame goes on the wire, masked with a
/// zero key (the payload as it is).
fn raw_frame(message: &[u8]) -> Vec<u8> {
    let len = message.len();
    let mut out = vec![0x82];
    if len < 126 {
        out.push(0x80 | len as u8);
    } else if let Ok(short) = u16::try_from(len) {
        out.push(0x80 | 126);
        out.extend_from_slice(&short.to_be_bytes());
    } else {
        out.push(0x80 | 127);
        out.extend_from_slice(&(len as u64).to_be_bytes());
    }
    out.extend_from_slice(&[0; 4]);
    out.extend_from_slice(message);
    out
}

impl Client {
    /// Writes `wire` under the WebSocket layer as a slow uplink sends it:
    /// `chunk` bytes every `every`. It reads nothing meanwhile, so the
    /// server's pings go unanswered, as a browser's pong waits behind the
    /// frame it is sending.
    async fn trickle(&mut self, wire: &[u8], chunk: usize, every: Duration) {
        use tokio::io::AsyncWriteExt;
        let MaybeTlsStream::Plain(stream) = self.ws.get_mut() else {
            panic!("a plain socket");
        };
        for part in wire.chunks(chunk) {
            stream.write_all(part).await.expect("trickle");
            tokio::time::sleep(every).await;
        }
    }
}

/// Round 4, finding 9: a slow but live uplink lands a large edit. A piece
/// of 1.8 MB (a note holds 2 MiB of content) goes in about 9 s, past the
/// scaled silent window and the group's deadline (2 s of carry and 4 s of
/// slack, [SLOW_LINK]) as a 2 MiB piece at 20 KB/s (105 s) is past
/// production's, with no pong meanwhile:
/// the socket stays open, as its bytes are heard, its group lives on while
/// the piece arrives, and the group lands whole. Fails if only whole
/// messages count as heard (closed as silent) or the group's deadline
/// ignores a message arriving (dropped as late).
#[tokio::test]
async fn a_slow_live_uplink_lands_a_large_piece() {
    let Some(env) = env() else { return };
    let server = start_configured(&env, env.api.as_deref(), SLOW_LINK).await;
    let (user, room, mut writer) = writer(&env, server.port, "base").await;
    writer.until(6).await.expect("its step 2's ack");
    let first = writer.typed("-one");
    writer.send(5, &piece(2, 0, 2, &first)).await;
    assert_eq!(writer.acked_count().await, 1);
    let large = "x".repeat(1_800_000);
    let update = writer.typed(&large);
    let wire = raw_frame(&frame(writer.channel, 5, &piece(2, 1, 2, &update)));
    writer
        .trickle(&wire, 48 << 10, Duration::from_millis(250))
        .await;
    assert_eq!(writer.acked_count().await, 1, "its last piece's ack");
    // A dropped group's last piece is acknowledged too: no notice said so.
    let notices: Vec<String> = writer
        .inbox
        .iter()
        .filter(|message| message.kind == 9)
        .map(|message| text_payload(&message.payload))
        .collect();
    assert!(
        notices.iter().all(|notice| !notice.contains("group-")),
        "{notices:?}"
    );
    let text = format!("base-one{large}");
    let mut reader = Client::open(server.port).await;
    reader.joined(&room, &token(&room, &user, "write")).await;
    // A large state may take a while to open on a loaded machine.
    let mut landed = false;
    for _ in 0..4 {
        landed = reader.settle(|c| c.block_text() == text).await;
        if landed {
            break;
        }
    }
    assert!(landed, "{} bytes landed", reader.block_text().len());
}

/// Round 4, finding 9: a tab that stops sending its group's pieces while its
/// browser still answers pings (a frozen tab) gets the late drop, and keeps
/// its socket: its pongs are heard, so it is not silent, but each comes
/// whole, so no message is arriving to keep the group. Fails if any byte
/// heard renews a group (it would never drop).
#[tokio::test]
async fn a_tab_that_stops_sending_gets_the_late_drop_while_its_pongs_come() {
    let Some(env) = env() else { return };
    let mut config = SLOW_LINK.to_vec();
    // No carry for the allowance: the group's deadline is its slack.
    config.push(("COLLABORATION_UPDATE_BYTES_PER_SECOND", "1073741824"));
    let server = start_configured(&env, env.api.as_deref(), &config).await;
    let (_user, room, mut writer) = writer(&env, server.port, "base").await;
    writer.until(6).await.expect("its step 2's ack");
    let first = writer.typed("-one");
    writer.send(5, &piece(2, 0, 2, &first)).await;
    assert_eq!(writer.acked_count().await, 1);
    // Reading answers the pings meanwhile.
    let dropped = tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            let Some(payload) = writer.until(9).await else {
                continue;
            };
            let notice: serde_json::Value =
                serde_json::from_str(&text_payload(&payload)).expect("json");
            if notice["type"] == "group-dropped" {
                return notice;
            }
        }
    })
    .await
    .expect("dropped as late");
    assert_eq!(dropped["room"], room.as_str(), "{dropped}");
    assert!(
        writer.still_open(Duration::from_secs(3)).await,
        "its socket was closed"
    );
}

/// Round 4, finding 9: a connection that dies mid-piece is closed as silent
/// once its bytes stop: half a frame comes over 2 s, then nothing, no pong
/// either, for longer than the silent window ([SLOW_LINK]). Fails if a
/// message left arriving keeps its socket open.
#[tokio::test]
async fn a_connection_dead_mid_piece_is_closed_as_silent() {
    let Some(env) = env() else { return };
    let server = start_configured(&env, env.api.as_deref(), SLOW_LINK).await;
    let (_user, _room, mut writer) = writer(&env, server.port, "base").await;
    writer.until(6).await.expect("its step 2's ack");
    let first = writer.typed("-one");
    writer.send(5, &piece(2, 0, 2, &first)).await;
    assert_eq!(writer.acked_count().await, 1);
    let update = writer.typed(&"x".repeat(256 << 10));
    let wire = raw_frame(&frame(writer.channel, 5, &piece(2, 1, 2, &update)));
    writer
        .trickle(
            &wire[..wire.len() / 2],
            16 << 10,
            Duration::from_millis(250),
        )
        .await;
    tokio::time::sleep(Duration::from_secs(6)).await;
    assert!(
        !writer.still_open(Duration::from_secs(1)).await,
        "the socket stayed open"
    );
}

/// Round 6, finding 4: a channel's group lives no longer than its room's
/// group cap takes at the slowest uplink, and the slack, however long a
/// message keeps arriving: a client trickling a piece's bytes for 12 s,
/// past a note's 4 MiB at 1 MiB/s and 4 s of slack ([SLOW_LINK]), gets the
/// late drop while it trickles. Fails with no limit (dropped only once its
/// bytes stop, 4 s after).
#[tokio::test]
async fn a_group_trickled_past_its_limit_is_dropped() {
    let Some(env) = env() else { return };
    let mut config = SLOW_LINK.to_vec();
    // No carry for the allowance: the group's limit is its cap's time.
    config.push(("COLLABORATION_UPDATE_BYTES_PER_SECOND", "1073741824"));
    config.push(("COLLABORATION_SLOWEST_UPLINK_BYTES", "1048576"));
    let server = start_configured(&env, env.api.as_deref(), &config).await;
    let (_user, _room, mut writer) = writer(&env, server.port, "base").await;
    writer.until(6).await.expect("its step 2's ack");
    let first = writer.typed("-one");
    writer.send(5, &piece(2, 0, 2, &first)).await;
    assert_eq!(writer.acked_count().await, 1);
    let update = writer.typed(&"x".repeat(256 << 10));
    let wire = raw_frame(&frame(writer.channel, 5, &piece(2, 1, 2, &update)));
    // 1 KiB each 100 ms: its socket hears bytes all along.
    writer
        .trickle(&wire[..120 << 10], 1 << 10, Duration::from_millis(100))
        .await;
    // Already told, before the trickle ended.
    let dropped = tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            if let Some(payload) = writer.until(9).await
                && text_payload(&payload).contains("group-dropped")
            {
                return;
            }
        }
    })
    .await;
    assert!(dropped.is_ok(), "not dropped while its piece trickled");
}

/// Round 6 review: a draft group lives no longer than a channel's, its
/// room's group cap at the slowest uplink and the slack (a note's 4 MiB at
/// 1 MiB/s and 4 s of slack: 8 s), however often its held piece comes
/// again. Sent again at 2, 4 and 6 s, each renewing it 6 s on (the slack
/// and one 2 MiB piece at that rate), it is dropped at 8 s, and its last
/// piece at 10 s finds nothing to join (`unavailable`). Fails with no limit
/// (the last piece lands).
#[tokio::test]
async fn a_draft_group_renewed_past_its_limit_is_dropped() {
    let Some(env) = env() else { return };
    let mut config = SLOW_LINK.to_vec();
    // No carry for the allowance: the group's limit is its cap's time.
    config.push(("COLLABORATION_UPDATE_BYTES_PER_SECOND", "1073741824"));
    config.push(("COLLABORATION_SLOWEST_UPLINK_BYTES", "1048576"));
    let server = start_configured(&env, env.api.as_deref(), &config).await;
    let (user, material) = note(&env, "base").await;
    let room = format!("material:{material}:schema:1");
    let editor = synced(server.port, &room, &user, "base").await;
    let token = token(&room, &user, "write");
    let send = |body: Vec<u8>, group: &'static str| {
        let (room, token) = (room.clone(), token.clone());
        async move {
            send_drafts_over(
                server.port,
                &room,
                Some(&token),
                Some(ORIGIN),
                &[("x-capy-group", group)],
                body,
            )
            .await
        }
    };
    let pieces = drafted_pieces(&editor.doc, &[" one", " two"]);
    let started = tokio::time::Instant::now();
    for at in [0, 2, 4, 6] {
        tokio::time::sleep_until(started + Duration::from_secs(at)).await;
        let (status, held) = send(pieces[0].clone(), "renewed,0,2").await;
        assert_eq!((status, held["type"].as_str()), (200, Some("piece-held")));
    }
    tokio::time::sleep_until(started + Duration::from_secs(10)).await;
    let (status, answer) = send(pieces[1].clone(), "renewed,1,2").await;
    assert_eq!(
        answer["class"].as_str(),
        Some("unavailable"),
        "{status} {answer}"
    );
}

/// Round 4, finding 9: a draft piece whose body arrives slower than its
/// group's slack lands: the room keeps the group while the body comes. The
/// first piece is held; the second's body comes over about 8 s, past the
/// group's deadline (2 s of carry, 4 s of slack, [SLOW_LINK]), and the
/// group lands whole. Fails if a body arriving renews nothing (the last
/// piece then finds no group: `unavailable`).
#[tokio::test]
async fn a_draft_piece_on_a_slow_uplink_lands() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let Some(env) = env() else { return };
    let server = start_configured(&env, env.api.as_deref(), SLOW_LINK).await;
    let (user, material) = note(&env, "base").await;
    let room = format!("material:{material}:schema:1");
    let mut editor = synced(server.port, &room, &user, "base").await;
    let long = " two".repeat(16_000);
    let pieces = drafted_pieces(&editor.doc, &[" one", &long]);
    // The editor's channel stays, answering pings, so its client id stays
    // bound while the drafts made under it land.
    let live = tokio::spawn(async move { editor.still_open(Duration::from_secs(60)).await });
    let write = token(&room, &user, "write");
    let (status, held) = send_drafts_over(
        server.port,
        &room,
        Some(&write),
        Some(ORIGIN),
        &[("x-capy-group", "slow,0,2")],
        pieces[0].clone(),
    )
    .await;
    assert_eq!((status, held["type"].as_str()), (200, Some("piece-held")));
    let mut stream = TcpStream::connect(("127.0.0.1", server.port))
        .await
        .expect("connect");
    let head = format!(
        "POST /drafts HTTP/1.1\r\nHost: 127.0.0.1\r\nOrigin: {ORIGIN}\r\nAuthorization: Bearer {write}\r\nX-Capy-Room: {room}\r\nX-Capy-Protocol: {}\r\nX-Capy-Version: 1\r\nX-Capy-Group: slow,1,2\r\nContent-Type: application/octet-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        client_protocol(),
        pieces[1].len()
    );
    stream.write_all(head.as_bytes()).await.expect("head");
    let every = pieces[1].len().div_ceil(16);
    for part in pieces[1].chunks(every) {
        stream.write_all(part).await.expect("part");
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
    let mut response = String::new();
    stream
        .read_to_string(&mut response)
        .await
        .expect("response");
    live.abort();
    assert!(response.starts_with("HTTP/1.1 200"), "{response}");
    assert!(response.contains("checkpoint-persisted"), "{response}");
    let reader = synced(server.port, &room, &user, &format!("base one{long}")).await;
    assert!(reader.block_text().ends_with(" two"));
}

/// Round 5, finding 2: a draft group waits for its next piece past the
/// slack as long as one whole piece takes at the slowest uplink, as an edge
/// may take a request's body before the room hears any of it. Scaled: 4 s
/// of slack and a 2 MiB piece at 350 KB/s (6 s) stand for 90 s and the 262 s
/// of 8 KB/s; the second piece comes 9 s after the first (150 s in
/// production) and lands the group. Fails with a wait of the slack alone
/// (the second piece then finds no group: `unavailable`).
#[tokio::test]
async fn a_draft_groups_next_piece_long_after_the_slack_lands() {
    let Some(env) = env() else { return };
    let mut config = SLOW_LINK.to_vec();
    config.push(("COLLABORATION_UPDATE_BYTES_PER_SECOND", "1073741824"));
    config.push(("COLLABORATION_SLOWEST_UPLINK_BYTES", "350000"));
    let server = start_configured(&env, env.api.as_deref(), &config).await;
    let (user, material) = note(&env, "base").await;
    let room = format!("material:{material}:schema:1");
    let mut editor = synced(server.port, &room, &user, "base").await;
    let pieces = drafted_pieces(&editor.doc, &[" one", " two"]);
    let live = tokio::spawn(async move { editor.still_open(Duration::from_secs(60)).await });
    let write = token(&room, &user, "write");
    let send = |body: Vec<u8>, place: &'static str| {
        let (room, write) = (room.clone(), write.clone());
        async move {
            send_drafts_over(
                server.port,
                &room,
                Some(&write),
                Some(ORIGIN),
                &[("x-capy-group", place)],
                body,
            )
            .await
        }
    };
    let (status, held) = send(pieces[0].clone(), "late,0,2").await;
    assert_eq!((status, held["type"].as_str()), (200, Some("piece-held")));
    tokio::time::sleep(Duration::from_secs(9)).await;
    let (status, receipt) = send(pieces[1].clone(), "late,1,2").await;
    live.abort();
    assert_eq!(status, 200, "{receipt}");
    synced(server.port, &room, &user, "base one two").await;
}

/// A TCP proxy to the server whose downlink (server to client) moves its next
/// `slow` bytes at `rate` bytes a second, then as fast as it goes. It takes
/// all the server sends at once and holds it, as cloudflared and Traefik in
/// front of the server do (and Linux's socket buffers: a 2 MiB send there
/// ends at once), so the server's send ends long before its client has it.
/// A send that waits on its client is `seats.rs`'s to test (`send_reading`).
struct SlowDownlink {
    port: u16,
    rate: std::sync::Arc<std::sync::atomic::AtomicU64>,
    slow: std::sync::Arc<std::sync::atomic::AtomicU64>,
}

async fn slow_downlink(server: u16) -> SlowDownlink {
    use std::sync::atomic::{AtomicU64, Ordering::Relaxed};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .expect("bind");
    let port = listener.local_addr().expect("address").port();
    let (rate, slow) = (
        std::sync::Arc::new(AtomicU64::new(0)),
        std::sync::Arc::new(AtomicU64::new(0)),
    );
    let (at, left) = (rate.clone(), slow.clone());
    tokio::spawn(async move {
        while let Ok((client, _)) = listener.accept().await {
            let Ok(upstream) = tokio::net::TcpStream::connect(("127.0.0.1", server)).await else {
                return;
            };
            let (mut from_client, mut to_client) = client.into_split();
            let (mut from_server, mut to_server) = upstream.into_split();
            tokio::spawn(async move {
                let _ = tokio::io::copy(&mut from_client, &mut to_server).await;
            });
            let (chunks, mut queued) = tokio::sync::mpsc::unbounded_channel::<Vec<u8>>();
            tokio::spawn(async move {
                let mut chunk = vec![0u8; 16 << 10];
                while let Ok(read @ 1..) = from_server.read(&mut chunk).await {
                    if chunks.send(chunk[..read].to_vec()).is_err() {
                        return;
                    }
                }
            });
            let (at, left) = (at.clone(), left.clone());
            tokio::spawn(async move {
                while let Some(chunk) = queued.recv().await {
                    if to_client.write_all(&chunk).await.is_err() {
                        return;
                    }
                    let slow = left.load(Relaxed);
                    if slow > 0 {
                        left.store(slow.saturating_sub(chunk.len() as u64), Relaxed);
                        let rate = at.load(Relaxed) as f64;
                        tokio::time::sleep(Duration::from_secs_f64(chunk.len() as f64 / rate))
                            .await;
                    }
                }
            });
        }
    });
    SlowDownlink { port, rate, slow }
}

/// The text [long_send_room] holds: 1.875 MiB, under the 2 MiB text cap by
/// the room its edits take. Its whole state reaches the client in about
/// 14 s: at 100 KiB/s but for its last 512 KiB.
const LONG_TEXT: usize = 15 << 17;

/// A text file of [LONG_TEXT] and its writer through a [SlowDownlink],
/// joined and synced, on a server pinging every second with a 6 s silent
/// window and 6 s of slack (no carry).
async fn long_send_room(env: &Env) -> (Gateway, Server, SlowDownlink, String, String, Client) {
    let gateway = gateway(env).await;
    let config = [
        ("COLLABORATION_PING_SECONDS", "1"),
        ("COLLABORATION_SILENT_SECONDS", "6"),
        ("COLLABORATION_GROUP_SLACK_MS", "6000"),
        ("COLLABORATION_UPDATE_BYTES_PER_SECOND", "1073741824"),
    ];
    let server = start_configured(env, Some(&gateway.url), &config).await;
    let base = "x".repeat(LONG_TEXT);
    let (user, file) = text_file(env, &gateway, &base).await;
    let room = format!("source:{file}:epoch:1");
    let downlink = slow_downlink(server.port).await;
    let mut writer = Client::open(downlink.port).await;
    assert_eq!(writer.joined(&room, &token(&room, &user, "write")).await, 1);
    assert!(writer.settle(|c| source_text(c).len() == base.len()).await);
    // Whatever the join still sends (an ACK of its step 2, if any) is read
    // and set aside, so the next ACK read is a piece's.
    writer.until(u8::MAX).await;
    writer.inbox.clear();
    (gateway, server, downlink, user, room, writer)
}

/// The client heartbeat of `protocol.rs` (protocol 41).
fn heartbeat() -> &'static str {
    include_str!("../src/protocol.rs")
        .lines()
        .find_map(|line| {
            line.strip_prefix("pub const HEARTBEAT: &str = \"")?
                .strip_suffix("\";")
        })
        .expect("HEARTBEAT in protocol.rs")
}

impl Client {
    /// Reads for up to 200 ms, applying what comes and answering pings,
    /// after sending its heartbeat if the next one's time (`beat`, none when
    /// it sends none) came, a second after the last: false once the socket
    /// closed.
    async fn read_beating(&mut self, beat: &mut Option<tokio::time::Instant>) -> bool {
        if let Some(at) = beat
            && *at <= tokio::time::Instant::now()
        {
            *at += Duration::from_secs(1);
            if self.ws.send(Ws::text(heartbeat())).await.is_err() {
                return false;
            }
        }
        match tokio::time::timeout(Duration::from_millis(200), self.ws.next()).await {
            Err(_) | Ok(Some(Ok(Ws::Ping(_) | Ws::Pong(_) | Ws::Text(_) | Ws::Frame(_)))) => true,
            Ok(Some(Ok(Ws::Binary(bytes)))) => {
                self.took(&bytes, u8::MAX).await;
                true
            }
            Ok(Some(Ok(Ws::Close(_)) | Err(_)) | None) => false,
        }
    }

    /// Asks the room for its whole state again (a step 1 naming nothing),
    /// about 14 s through its [SlowDownlink], and reads until all of it came:
    /// false if the socket closed first. A client that `beats` sends its
    /// heartbeat every second meanwhile (a tab's every 20 s, under the 60 s
    /// silent window); one that does not sends nothing until through, as the
    /// server's pings wait behind the frame.
    async fn whole_state_slowly(&mut self, downlink: &SlowDownlink, beats: bool) -> bool {
        use std::sync::atomic::Ordering::Relaxed;
        let empty = StateVector::default().encode_v1();
        downlink.rate.store(100 << 10, Relaxed);
        downlink.slow.store(LONG_TEXT as u64 - (512 << 10), Relaxed);
        let before = self.received.len();
        self.send(5, &sync(0, &empty)).await;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(60);
        let mut beat = beats.then(|| tokio::time::Instant::now() + Duration::from_secs(1));
        while self.received.len() < before + LONG_TEXT {
            assert!(
                tokio::time::Instant::now() < deadline,
                "the state never came"
            );
            if !self.read_beating(&mut beat).await {
                return false;
            }
        }
        true
    }

    /// Reads for `window` while sending its heartbeat every second: false
    /// if the socket closed.
    async fn beat_for(&mut self, window: Duration) -> bool {
        let end = tokio::time::Instant::now() + window;
        let mut beat = Some(tokio::time::Instant::now());
        while tokio::time::Instant::now() < end {
            if !self.read_beating(&mut beat).await {
                return false;
            }
        }
        true
    }

    /// The `group-` notices in its inbox.
    fn group_notices(&self) -> Vec<String> {
        self.inbox
            .iter()
            .filter(|message| message.kind == 9)
            .map(|message| text_payload(&message.payload))
            .filter(|notice| notice.contains("group-"))
            .collect()
    }
}

/// Round 5, finding 1, as the tab's heartbeats settle it (the 2026-11-23 CI
/// rerun): a client receiving a long frame while its group waits on its
/// first piece's acknowledgement keeps its socket and its group while it
/// sends heartbeats. Its first piece held, it asks for the room's whole
/// state again, which takes about 14 s to come through a proxy that took
/// the server's send at once, past the 6 s silent window and slack, with the
/// server's pings waiting behind it; its last piece then lands the group
/// whole. Fails if a heartbeat renews no group (dropped as late at 6 s).
#[tokio::test]
async fn a_beating_client_keeps_its_group_through_a_long_frame() {
    let Some(env) = env() else { return };
    let (_gateway, server, downlink, user, room, mut writer) = long_send_room(&env).await;
    let one = typed_as(&writer, writer.id(), "one ");
    writer
        .doc
        .transact_mut()
        .apply_update(Update::decode_v1(&one).expect("one"))
        .expect("apply");
    let two = typed_as(&writer, writer.id(), "two ");
    writer.send(5, &piece(2, 0, 2, &one)).await;
    assert_eq!(writer.acked_count().await, 1);
    assert!(writer.whole_state_slowly(&downlink, true).await, "closed");
    writer.send(5, &piece(2, 1, 2, &two)).await;
    assert_eq!(writer.acked_count().await, 1, "its last piece's ack");
    let notices = writer.group_notices();
    assert!(notices.is_empty(), "{notices:?}");
    let mut reader = Client::open(server.port).await;
    reader.joined(&room, &token(&room, &user, "write")).await;
    assert!(
        reader
            .settle(|c| source_text(c).starts_with("two one x"))
            .await,
        "{:?}",
        &source_text(&reader)[..16]
    );
}

/// The same long frame to a client that sends nothing, no heartbeat either,
/// as a frozen tab whose browser only answers pings (which wait behind the
/// frame): it is closed as silent and loses its group, so its user's next
/// group, from a new socket, is not busy and lands. Fails if anything but
/// the client's own bytes keeps a socket heard (round 5's send-time credit,
/// where a send waits on its client, or a credit for a frame's expected
/// delivery).
#[tokio::test]
async fn a_silent_client_loses_its_group_through_a_long_frame() {
    let Some(env) = env() else { return };
    let (_gateway, server, downlink, user, room, mut writer) = long_send_room(&env).await;
    let one = typed_as(&writer, writer.id(), "one ");
    writer.send(5, &piece(2, 0, 2, &one)).await;
    assert_eq!(writer.acked_count().await, 1);
    writer.whole_state_slowly(&downlink, false).await;
    assert!(
        !writer.still_open(Duration::from_secs(10)).await,
        "a silent client stayed open"
    );
    let mut next = Client::open(server.port).await;
    assert_eq!(next.joined(&room, &token(&room, &user, "write")).await, 1);
    assert!(next.settle(|c| source_text(c).len() == LONG_TEXT).await);
    next.until(u8::MAX).await;
    next.inbox.clear();
    let three = typed_as(&next, next.id(), "three ");
    next.doc
        .transact_mut()
        .apply_update(Update::decode_v1(&three).expect("three"))
        .expect("apply");
    let four = typed_as(&next, next.id(), "four ");
    next.send(5, &piece(2, 0, 2, &three)).await;
    assert_eq!(next.acked_count().await, 1);
    next.send(5, &piece(2, 1, 2, &four)).await;
    assert_eq!(next.acked_count().await, 1);
    let notices = next.group_notices();
    assert!(notices.is_empty(), "{notices:?}");
    let mut reader = Client::open(server.port).await;
    reader.joined(&room, &token(&room, &user, "write")).await;
    assert!(
        reader
            .settle(|c| source_text(c).starts_with("four three x"))
            .await,
        "{:?}",
        &source_text(&reader)[..16]
    );
}

/// The 2026-11-24 review: a tab's heartbeats renew its group only while its
/// first piece's acknowledgement waits, the one wait a long send to it
/// causes. A beating tab whose group of three stalls after its second piece
/// gets the late drop at the 4 s slack ([SLOW_LINK], no carry) and keeps
/// its socket. Fails if any heartbeat renews a group (it would hold its
/// user's one group slot to the group's limit, minutes on a note).
#[tokio::test]
async fn a_beating_tabs_group_stalled_after_its_first_ack_is_dropped_as_late() {
    let Some(env) = env() else { return };
    let mut config = SLOW_LINK.to_vec();
    config.push(("COLLABORATION_UPDATE_BYTES_PER_SECOND", "1073741824"));
    let server = start_configured(&env, env.api.as_deref(), &config).await;
    let (_user, _room, mut writer) = writer(&env, server.port, "base").await;
    writer.until(6).await.expect("its step 2's ack");
    let first = writer.typed("-one");
    let second = writer.typed("-two");
    writer.send(5, &piece(2, 0, 3, &first)).await;
    assert_eq!(writer.acked_count().await, 1);
    writer.send(5, &piece(2, 1, 3, &second)).await;
    assert!(
        writer.beat_for(Duration::from_secs(8)).await,
        "its socket was closed"
    );
    let notices = writer.group_notices();
    assert!(
        notices
            .iter()
            .any(|notice| notice.contains("group-dropped")),
        "{notices:?}"
    );
}

/// Round 3, finding 5: an admitted source group's pieces go with its update
/// to the broadcast, never left beside it: a group whose admission panics
/// (a debug hook) closes its writer, and the next writer's typing reaches
/// the peer as itself, with nothing of the panicked group. Fails if a
/// panic leaves the group's pieces for the next broadcast.
#[tokio::test]
async fn a_panicked_groups_pieces_never_reach_peers() {
    let Some(env) = env() else { return };
    let gateway = gateway(&env).await;
    let server = start_with(&env, Some(&gateway.url)).await;
    let (user, file) = text_file(&env, &gateway, "base").await;
    let room = format!("source:{file}:epoch:1");
    let source = async || {
        let mut client = Client::open(server.port).await;
        assert_eq!(client.joined(&room, &token(&room, &user, "write")).await, 1);
        assert!(client.settle(|c| source_text(c) == "base").await);
        client.until(6).await.expect("its step 2's ack");
        client
    };
    let mut panicking = source().await;
    let mut typist = source().await;
    let mut peer = source().await;
    let one = typed_as(&panicking, panicking.id(), "capy-it-panic-group ");
    panicking
        .doc
        .transact_mut()
        .apply_update(Update::decode_v1(&one).expect("one"))
        .expect("apply");
    let two = typed_as(&panicking, panicking.id(), "more ");
    panicking.send_pieces(2, &[&one, &two]).await;
    let closed = panicking.until(4).await.expect("the writer closes");
    assert!(
        String::from_utf8_lossy(&closed).contains("update cannot be checked"),
        "{closed:?}"
    );
    let typed = typed_as(&typist, typist.id(), "typed-");
    typist.send(5, &sync(2, &typed)).await;
    assert_eq!(typist.acked_count().await, 1);
    assert!(
        peer.settle(|c| source_text(c) == "typed-base").await,
        "{}",
        source_text(&peer)
    );
}

/// Round 3, finding 9: a draft group naming more pieces than one within the
/// room's group cap may have is `malformed` (its logged message names the
/// count and the bytes that came). Fails if it is refused as a size limit.
#[tokio::test]
async fn a_draft_group_of_too_many_pieces_is_malformed() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let (user, material) = note(&env, "base").await;
    let room = format!("material:{material}:schema:1");
    let editor = synced(server.port, &room, &user, "base").await;
    let pieces = drafted_pieces(&editor.doc, &[" one"]);
    let (status, refusal) = send_drafts_over(
        server.port,
        &room,
        Some(&token(&room, &user, "write")),
        Some(ORIGIN),
        &[("x-capy-group", "g,0,1000")],
        pieces[0].clone(),
    )
    .await;
    assert_eq!(
        (status, refusal["class"].as_str()),
        (400, Some("malformed")),
        "{refusal}"
    );
}

/// A source room's pieces (pieced Office updates, the Windows Editor's case)
/// land whole or not at all too: a group whose second piece is refused
/// leaves the room and its peer as they were, and an admitted group reaches
/// the peer once, whole, and the store. Fails if a refused group's first
/// piece lands, or an admitted one arrives in parts.
#[tokio::test]
async fn a_source_rooms_pieces_land_whole_or_not_at_all() {
    let Some(env) = env() else { return };
    let gateway = gateway(&env).await;
    let server = start_configured(
        &env,
        Some(&gateway.url),
        &[
            ("COLLABORATION_SOURCE_DEBOUNCE_MS", "200"),
            ("COLLABORATION_SOURCE_MAX_DEBOUNCE_MS", "400"),
        ],
    )
    .await;
    let (user, file) = text_file(&env, &gateway, "base").await;
    let room = format!("source:{file}:epoch:1");
    let source = async |user: &str| {
        let mut client = Client::open(server.port).await;
        assert_eq!(client.joined(&room, &token(&room, user, "write")).await, 1);
        assert!(client.settle(|c| source_text(c) == "base").await);
        client.until(6).await.expect("its step 2's ack");
        client
    };
    let mut refused = source(&user).await;
    let mut writer = source(&user).await;
    let mut peer = source(&user).await;
    let first = typed_as(&refused, refused.id(), "lost-");
    let foreign = typed_under(fresh_client_id(), "x");
    refused.send_pieces(2, &[&first, &foreign]).await;
    refused.until(4).await.expect("the refused writer closes");
    let (notice, _) = refused.stateless("source-checkpoint-failed").await;
    assert_eq!(notice["code"], "unassigned", "{notice}");
    assert!(
        peer.update_within(800).await.is_none(),
        "the peer heard a piece"
    );
    assert_eq!(source_text(&peer), "base");

    let one = typed_as(&writer, writer.id(), "one-");
    writer
        .doc
        .transact_mut()
        .apply_update(Update::decode_v1(&one).expect("one"))
        .expect("apply");
    let two = typed_as(&writer, writer.id(), "two-");
    writer.send(5, &piece(2, 0, 2, &one)).await;
    assert_eq!(writer.acked_count().await, 1, "its first piece held");
    assert!(
        peer.update_within(500).await.is_none(),
        "the peer heard a piece"
    );
    writer.send(5, &piece(2, 1, 2, &two)).await;
    assert_eq!(writer.acked_count().await, 1);
    peer.update_within(5000).await.expect("the group");
    assert_eq!(source_text(&peer), "two-one-base");
    drop((writer, peer, refused));
    wait_unloaded(server.port).await;
    let mut reader = Client::open(server.port).await;
    reader.joined(&room, &token(&room, &user, "write")).await;
    assert!(
        reader.settle(|c| source_text(c) == "two-one-base").await,
        "{}",
        source_text(&reader)
    );
}

/// A quiz's two documents count together against the material's limits
/// (REVIEW1 S3), measured fresh at admission: two writers growing its
/// content and its keys at once past the 2 MiB the two share keep the growth
/// admitted first and refuse the other, which alone would fit, and neither
/// room resets at its store. Fails if both are admitted on a stale measure
/// of the other document, after which the stores refused both and discarded
/// their rooms' unsaved edits.
#[tokio::test]
async fn two_writers_growing_a_quizs_documents_at_once_stay_within_their_shared_limit() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let owner = user(&env).await;
    let quiz = quiz_material(&env, &owner, "private").await;
    let content_room = format!("material:{quiz}:schema:1");
    let keys_room = format!("keys:{quiz}:schema:1");
    let mut content = Client::open(server.port).await;
    let mut keys = Client::open(server.port).await;
    content
        .joined(&content_room, &token(&content_room, &owner, "write"))
        .await;
    keys.joined(&keys_room, &token(&keys_room, &owner, "write"))
        .await;
    assert!(
        content
            .settle(|c| map_at(&c.doc, &["questions", "q1"]).is_some())
            .await
    );
    assert!(
        keys.settle(|c| map_at(&c.doc, &["keys", "q1-p"]).is_some())
            .await
    );
    content.until(6).await.expect("its step 2's ack");
    keys.until(6).await.expect("its step 2's ack");
    // Each grows its document by about 1.1 MB (47 blocks of 8,000
    // three-byte characters, twice the text cap a room takes): either alone
    // fits, both do not.
    let text = "漢".repeat(notes::limits::merged_cap(notes::catalog::QUESTION_TEXT_MAX));
    let blocks: Vec<serde_json::Value> = (0..47)
        .map(|_| serde_json::json!({ "type": "text", "text": text }))
        .collect();
    let (content_before, keys_before) = (
        content.doc.transact().state_vector(),
        keys.doc.transact().state_vector(),
    );
    {
        let mut content_txn = content.doc.transact_mut();
        let mut keys_txn = keys.doc.transact_mut();
        let mut questions =
            items::quiz::questions_json(&content_txn, Some(&items::quiz::KeysRead::new(&keys_txn)));
        questions[0]["parts"][0]["blocks"] = blocks.clone().into();
        questions[0]["parts"][0]["solution"] = blocks.into();
        items::quiz::set_questions(&mut content_txn, &mut keys_txn, &questions).expect("questions");
    }
    let grown_content = content
        .doc
        .transact()
        .encode_state_as_update_v1(&content_before);
    let grown_keys = keys.doc.transact().encode_state_as_update_v1(&keys_before);
    content.send(5, &sync(2, &grown_content)).await;
    keys.send(5, &sync(2, &grown_keys)).await;
    let mut admitted = Vec::new();
    let mut heard = Vec::new();
    for (name, client) in [("content", &mut content), ("keys", &mut keys)] {
        if client.acked_or_closed().await {
            admitted.push(name);
            // Its store keeps it, or the room resets.
            loop {
                let message: serde_json::Value = serde_json::from_str(&text_payload(
                    &client.until(9).await.expect("a store's word"),
                ))
                .expect("json");
                if message["type"] == "checkpoint-persisted"
                    || message["type"] == "document-rejected"
                {
                    heard.push(format!("{name}: {}", message["type"]));
                    break;
                }
            }
        } else {
            let (notice, _) = client.stateless("document-rejected").await;
            heard.push(format!("{name}: refused {}", notice["code"]));
        }
    }
    assert_eq!(admitted.len(), 1, "{heard:?}");
    assert!(
        heard
            .iter()
            .any(|line| line.ends_with("\"checkpoint-persisted\"")),
        "{heard:?}"
    );
    assert!(
        heard
            .iter()
            .any(|line| line.ends_with("refused \"document_size_exceeded\"")),
        "{heard:?}"
    );
}

/// Finding 4: a quiz room whose other room unloaded counts that document as
/// its room left it (it stored everything), not as it read it at its own
/// load: keys grown by 1.1 MB, stored, and unloaded, then content grown by
/// as much, is refused past the 2 MiB the two share. Fails if the unload
/// forgets the keys' bound, so the content room counts the keys as they
/// were when it loaded and admits the growth.
#[tokio::test]
async fn a_quiz_room_counts_its_other_document_as_stored_once_that_room_unloads() {
    let Some(env) = env() else { return };
    let server = start(&env).await;
    let owner = user(&env).await;
    let quiz = quiz_material(&env, &owner, "private").await;
    let content_room = format!("material:{quiz}:schema:1");
    let keys_room = format!("keys:{quiz}:schema:1");
    let mut content = Client::open(server.port).await;
    let mut keys = Client::open(server.port).await;
    content
        .joined(&content_room, &token(&content_room, &owner, "write"))
        .await;
    keys.joined(&keys_room, &token(&keys_room, &owner, "write"))
        .await;
    assert!(
        content
            .settle(|c| map_at(&c.doc, &["questions", "q1"]).is_some())
            .await
    );
    assert!(
        keys.settle(|c| map_at(&c.doc, &["keys", "q1-p"]).is_some())
            .await
    );
    content.until(6).await.expect("its step 2's ack");
    keys.until(6).await.expect("its step 2's ack");
    // 47 blocks of 8,000 three-byte characters (twice the text cap a room
    // takes): about 1.1 MB each time.
    let text = "漢".repeat(notes::limits::merged_cap(notes::catalog::QUESTION_TEXT_MAX));
    let blocks: Vec<serde_json::Value> = (0..47)
        .map(|_| serde_json::json!({ "type": "text", "text": text }))
        .collect();
    let grow = |content: &Doc, keys: &Doc, part: &str| {
        let (content_before, keys_before) = (
            content.transact().state_vector(),
            keys.transact().state_vector(),
        );
        {
            let mut content_txn = content.transact_mut();
            let mut keys_txn = keys.transact_mut();
            let mut questions = items::quiz::questions_json(
                &content_txn,
                Some(&items::quiz::KeysRead::new(&keys_txn)),
            );
            questions[0]["parts"][0][part] = blocks.clone().into();
            items::quiz::set_questions(&mut content_txn, &mut keys_txn, &questions)
                .expect("questions");
        }
        (
            content
                .transact()
                .encode_state_as_update_v1(&content_before),
            keys.transact().encode_state_as_update_v1(&keys_before),
        )
    };
    // The content written alongside is not sent: a copy takes it.
    let copy = Doc::new();
    let state = content
        .doc
        .transact()
        .encode_state_as_update_v1(&StateVector::default());
    copy.transact_mut()
        .apply_update(Update::decode_v1(&state).expect("state"))
        .expect("apply");
    let (_, grown_keys) = grow(&copy, &keys.doc, "solution");
    keys.send(5, &sync(2, &grown_keys)).await;
    assert!(keys.acked_or_closed().await, "the keys' growth was refused");
    loop {
        let word = text_payload(&keys.until(9).await.expect("a store's word"));
        if word.contains("checkpoint-persisted") {
            break;
        }
        assert!(!word.contains("document-rejected"), "{word}");
    }
    let keys_doc = std::mem::replace(&mut keys.doc, Doc::new());
    drop(keys);
    for _ in 0..50 {
        if active_rooms(server.port).await == 1 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert_eq!(active_rooms(server.port).await, 1, "the keys room stayed");
    let (grown_content, _) = grow(&content.doc, &keys_doc, "blocks");
    content.send(5, &sync(2, &grown_content)).await;
    assert!(!content.acked_or_closed().await, "admitted past the limit");
    let (notice, _) = content.stateless("document-rejected").await;
    assert_eq!(notice["code"], "document_size_exceeded", "{notice}");
}
