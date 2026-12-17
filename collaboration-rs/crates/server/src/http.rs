//! The HTTP listener: the WebSocket upgrade (origin checked here), health,
//! a liveness probe, metrics and the internal routes (service secret) and the
//! browser's draft send (`drafts.rs`: origin and room token).

use std::net::{IpAddr, SocketAddr};
use std::sync::atomic::Ordering;

use axum::body::{Bytes, HttpBody};
use axum::extract::ws::rejection::WebSocketUpgradeRejection;
use axum::extract::{ConnectInfo, FromRequest, Path, State, WebSocketUpgrade};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{any, get, post};
use axum::{Extension, Router};
use serde_json::{Value, json};

use crate::app::Shared;
use crate::auth::{self, RoomName};
use crate::health;
use crate::observe::{Level, log};
use crate::room::RoomCmd;
use crate::seats::Peer;

pub fn router(app: Shared) -> Router {
    Router::new()
        .route("/healthz", get(healthz))
        .route("/readyz", get(healthz))
        .route("/livez", get(livez))
        .route("/metrics", get(metrics))
        .route("/internal/materials/{id}/project", post(project))
        .route("/internal/source-changes", post(source_changes))
        .route(
            "/internal/source-changes/resolve",
            post(resolve_source_change),
        )
        .route(
            "/internal/source-refresh/publish",
            post(publish_source_refresh),
        )
        .route("/internal/documents/inspect", post(document))
        .route("/internal/documents/edit", post(document))
        // An Undo payload (8 MiB of updates, base64) is larger than commands.
        .route(
            "/internal/documents/undo",
            post(document).layer(axum::extract::DefaultBodyLimit::max(MAX_UNDO_BODY + 1)),
        )
        .route("/internal/documents/create", post(document))
        .route("/internal/boards/read", post(board))
        .route("/internal/boards/check", post(board))
        .route("/internal/boards/edit", post(board))
        // A question board comes with its pictures' files (P8).
        .route(
            "/internal/boards/question",
            post(board).layer(axum::extract::DefaultBodyLimit::max(
                crate::board_agent::MAX_QUESTION_BODY + 1,
            )),
        )
        .route("/internal/materials/live", post(live_note))
        .route("/internal/commands", post(command))
        .route("/internal/markdown/convert", post(markdown))
        // Reads its own body within a writer's sync cap (`drafts.rs`).
        .route(
            "/drafts",
            post(crate::drafts::send).options(crate::drafts::preflight),
        )
        .route_layer(axum::middleware::from_fn(request_trace))
        // Internal bodies reach MAX_INTERNAL_BODY; each handler refuses past it.
        .layer(axum::extract::DefaultBodyLimit::max(MAX_INTERNAL_BODY + 1))
        .fallback(any(fallback))
        .with_state(app)
}

/// Runs a request with its caller's trace id on everything it captures
/// (`observe::request_hub`); the routes' error captures happen inside it.
async fn request_trace(request: axum::extract::Request, next: axum::middleware::Next) -> Response {
    use sentry::SentryFutureExt;
    let hub = crate::observe::request_hub(
        request
            .headers()
            .get("traceparent")
            .and_then(|value| value.to_str().ok()),
    );
    next.run(request).bind_hub(hub).await
}

fn json_response(status: StatusCode, value: Value) -> Response {
    (
        status,
        [(header::CONTENT_TYPE, "application/json")],
        value.to_string(),
    )
        .into_response()
}

/// The client address a socket counts toward, read as the gateway's limiter
/// reads it (server/internal/obs/access.go `ClientIP`): Cloudflare's
/// `CF-Connecting-IP`, else the first `X-Forwarded-For` entry, else the
/// peer's. An IPv6 address counts by its /64, the block one host gets. The
/// headers are trusted while the origin is reachable through the tunnel alone
/// (deployment-runbook.md).
fn client_address(headers: &HeaderMap, peer: Option<SocketAddr>) -> Option<String> {
    let header = |name: &str| {
        headers
            .get(name)
            .and_then(|value| value.to_str().ok())
            .filter(|value| !value.is_empty())
    };
    let address = header("cf-connecting-ip")
        .map(str::to_owned)
        .or_else(|| {
            header("x-forwarded-for")
                .and_then(|forwarded| forwarded.split(',').next())
                .map(|first| first.trim().to_owned())
        })
        .or_else(|| peer.map(|peer| peer.ip().to_string()))?;
    Some(
        match address.parse::<IpAddr>().map(|ip| ip.to_canonical()) {
            Ok(IpAddr::V6(ip)) => {
                let [a, b, c, d, ..] = ip.segments();
                format!("{a:x}:{b:x}:{c:x}:{d:x}::/64")
            }
            Ok(ip) => ip.to_string(),
            Err(_) => address,
        },
    )
}

/// Any path upgrades to a WebSocket, as Hocuspocus listens; plain requests 404.
async fn fallback(
    State(app): State<Shared>,
    headers: HeaderMap,
    peer: Option<Extension<ConnectInfo<Peer>>>,
    upgrade: Result<WebSocketUpgrade, WebSocketUpgradeRejection>,
) -> Response {
    let Ok(upgrade) = upgrade else {
        return (
            StatusCode::NOT_FOUND,
            [(header::CONTENT_TYPE, "text/plain")],
            "Not found",
        )
            .into_response();
    };
    let origin = headers
        .get(header::ORIGIN)
        .and_then(|value| value.to_str().ok());
    if !origin.is_some_and(|origin| app.config.allowed_origins.contains(origin)) {
        return (StatusCode::FORBIDDEN, "origin is not allowed").into_response();
    }
    // Every served connection has it (`main.rs`); a socket without it could
    // not tell a stalled send.
    let Some(Extension(ConnectInfo(peer))) = peer else {
        return (StatusCode::INTERNAL_SERVER_ERROR, "no connection info").into_response();
    };
    let address = client_address(&headers, Some(peer.address));
    let Some(seat) = address.and_then(|address| app.address_sockets.take(&address)) else {
        app.stats.seat_refusals.fetch_add(1, Ordering::Relaxed);
        log(Level::Warn, "client address over its socket cap", json!({}));
        return (StatusCode::TOO_MANY_REQUESTS, "too many sockets").into_response();
    };
    let max = app.config.max_frame_bytes();
    upgrade
        .read_buffer_size(READ_BUFFER)
        .max_message_size(max)
        .max_frame_size(max)
        .on_upgrade(move |socket| crate::socket::serve(app, socket, seat, peer.traffic))
}

/// Each socket's read buffer, allocated when it opens (tungstenite's default
/// is 128 KiB: 1.5 GiB for 10,000 idle sockets in the production capacity
/// run). Presence and keystroke frames are a few hundred bytes; a larger
/// frame reserves its own length and is read 8 KiB at a time. The write side
/// allocates nothing up front, and each send flushes, so it holds one frame,
/// and gives a large one's room back once written (the vendored tungstenite,
/// `third_party/tungstenite`).
const READ_BUFFER: usize = 8 * 1024;

async fn healthz(State(app): State<Shared>) -> Response {
    let release = std::env::var("RELEASE_SHA").unwrap_or_default();
    let db = match app.db.get().await {
        Ok(client) => client.query_one("SELECT 1", &[]).await.is_ok(),
        Err(_) => false,
    };
    let mut redis = app.redis.clone();
    let redis_ok = redis::cmd("PING")
        .query_async::<String>(&mut redis)
        .await
        .is_ok();
    let (status, body) = if db && redis_ok {
        (StatusCode::OK, json!({ "status": "ok" }))
    } else {
        (
            StatusCode::SERVICE_UNAVAILABLE,
            json!({ "status": "unavailable" }),
        )
    };
    let mut response = json_response(status, body);
    if let Ok(value) = release.parse() {
        response.headers_mut().insert("x-capy-release", value);
    }
    response
}

/// Liveness for probes from outside: answered by the event loop alone, with
/// nothing about the server in it.
async fn livez() -> &'static str {
    "ok"
}

/// The counters are the service's own (service secret, or the metrics-only
/// one the ops service holds, Epo 2026-12-11): the collaboration host is
/// public for WebSockets.
async fn metrics(State(app): State<Shared>, headers: HeaderMap) -> Response {
    let provided = headers
        .get("x-collaboration-secret")
        .and_then(|value| value.to_str().ok());
    if !authorized(&app, &headers) && !auth::secret_matches(provided, &app.config.metrics_secret) {
        return json_response(
            StatusCode::UNAUTHORIZED,
            json!({ "message": "Unauthorized" }),
        );
    }
    (
        StatusCode::OK,
        [(header::CONTENT_TYPE, "text/plain; version=0.0.4")],
        health::metrics(&app).await,
    )
        .into_response()
}

fn authorized(app: &Shared, headers: &HeaderMap) -> bool {
    let provided = headers
        .get("x-collaboration-secret")
        .and_then(|value| value.to_str().ok());
    auth::secret_matches(provided, &app.config.secret)
}

/// The largest internal command body (two documents and their envelope).
pub const MAX_INTERNAL_BODY: usize = 2 * 2 * 1024 * 1024 + 1024 * 1024;

/// The largest Undo body: a payload of at most `ydoc::MAX_UPDATE_BYTES` in
/// base64 (4/3 of it) and its envelope.
pub const MAX_UNDO_BODY: usize = 12 * 1024 * 1024;

/// An internal route's JSON object body, or the 400 that answers it.
fn json_object(body: &[u8], invalid: &str) -> Result<Value, Box<Response>> {
    let refused = || {
        Box::new(json_response(
            StatusCode::BAD_REQUEST,
            json!({ "message": invalid }),
        ))
    };
    if body.len() > MAX_INTERNAL_BODY {
        return Err(refused());
    }
    match serde_json::from_slice::<Value>(body) {
        Ok(value) if value.is_object() => Ok(value),
        _ => Err(refused()),
    }
}

/// A source operation's answer: its value, or the gateway's status (5xx
/// reported) with the message.
fn source_answer(stage: &str, result: Result<Value, sources::SourceError>) -> Response {
    match result {
        Ok(value) => json_response(StatusCode::OK, value),
        Err(error) => {
            let status = error
                .status()
                .and_then(|status| StatusCode::from_u16(status).ok())
                .unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
            if status.is_server_error() {
                crate::observe::capture(&error.to_string(), None, &[("stage", stage)]);
            }
            json_response(status, json!({ "message": error.to_string() }))
        }
    }
}

/// `fileId`, `epoch` and `checkpoint` every source route names.
fn source_checkpoint(input: &Value) -> bool {
    input["fileId"].is_string() && input["epoch"].is_u64() && input["checkpoint"].is_u64()
}

/// The image of a pending effect, for the API's change review.
async fn resolve_source_change(
    State(app): State<Shared>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if !authorized(&app, &headers) {
        return json_response(
            StatusCode::UNAUTHORIZED,
            json!({ "message": "Unauthorized" }),
        );
    }
    let input = match json_object(&body, "Invalid source request") {
        Ok(input) => input,
        Err(response) => return *response,
    };
    if !source_checkpoint(&input) {
        return json_response(
            StatusCode::BAD_REQUEST,
            json!({ "message": "Invalid source checkpoint" }),
        );
    }
    let Ok(input) = serde_json::from_value::<sources::store::ResolveInput>(input) else {
        return json_response(
            StatusCode::BAD_REQUEST,
            json!({ "message": "Invalid source image request" }),
        );
    };
    let rooms = app.clone();
    let result = app
        .sources
        .resolve(&input, move |room| {
            let app = rooms.clone();
            Box::pin(async move { crate::edits::live_source(&app, &room).await })
        })
        .await
        .map(|asset| serde_json::to_value(asset).unwrap_or(Value::Null));
    source_answer("source_resolve", result)
}

/// The pending effects of a workspace's Office files, read when the agent
/// needs them and cached until an edit (Q405): `{workspaceId, fileIds}`.
async fn source_changes(State(app): State<Shared>, headers: HeaderMap, body: Bytes) -> Response {
    if !authorized(&app, &headers) {
        return json_response(
            StatusCode::UNAUTHORIZED,
            json!({ "message": "Unauthorized" }),
        );
    }
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Input {
        workspace_id: String,
        file_ids: Vec<String>,
    }
    let Ok(input) = serde_json::from_slice::<Input>(&body) else {
        return json_response(
            StatusCode::BAD_REQUEST,
            json!({ "message": "Invalid source changes request" }),
        );
    };
    let rooms = app.clone();
    let result = app
        .sources
        .office_changes(
            &input.workspace_id,
            &input.file_ids,
            move |room| {
                let app = rooms.clone();
                Box::pin(async move { crate::edits::live_source(&app, &room).await })
            },
            sources::pending::OFFICE_CHANGES_BUDGET,
        )
        .await
        .map(|changes| serde_json::to_value(changes).unwrap_or(Value::Null));
    source_answer("source_changes", result)
}

/// A finalized candidate's publication (the handoff).
async fn publish_source_refresh(
    State(app): State<Shared>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if !authorized(&app, &headers) {
        return json_response(
            StatusCode::UNAUTHORIZED,
            json!({ "message": "Unauthorized" }),
        );
    }
    let input = match json_object(&body, "Invalid source request") {
        Ok(input) => input,
        Err(response) => return *response,
    };
    if !source_checkpoint(&input) {
        return json_response(
            StatusCode::BAD_REQUEST,
            json!({ "message": "Invalid source checkpoint" }),
        );
    }
    if !(input["jobId"].is_string()
        && input["leaseToken"].is_string()
        && input["attemptId"].is_i64())
    {
        return json_response(
            StatusCode::BAD_REQUEST,
            json!({ "message": "Invalid source publication" }),
        );
    }
    let result = crate::source_rooms::publish(&app, input).await;
    source_answer("source_publish", result)
}

/// `/internal/documents/{inspect,edit,undo,create}`: direct AI
/// edits, their Undo and the agent's new Office files (`edits.rs`).
async fn document(
    State(app): State<Shared>,
    uri: axum::http::Uri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if !authorized(&app, &headers) {
        return json_response(
            StatusCode::UNAUTHORIZED,
            json!({ "message": "invalid service secret" }),
        );
    }
    let limit = if uri.path().ends_with("/undo") {
        MAX_UNDO_BODY
    } else {
        MAX_INTERNAL_BODY
    };
    if body.len() > limit {
        return json_response(
            StatusCode::BAD_REQUEST,
            json!({ "code": "invalid_input", "message": "command body is too large" }),
        );
    }
    // The work runs to its end once started (r1 M2): a gateway that went away
    // (its timeout, a restart) cannot cut an edit or an Undo between its
    // commit and its live room's update.
    let work = tokio::spawn({
        let (app, path) = (app.clone(), uri.path().to_owned());
        async move { crate::edits::document(&app, &path, &body).await }
    });
    let result = work
        .await
        .unwrap_or_else(|error| Err(crate::edits::DocumentError::Unknown(error.to_string())));
    match result {
        Ok(value) => json_response(StatusCode::OK, value),
        Err(error) => {
            let (status, body) = error.status_and_body();
            if let crate::edits::DocumentError::Unavailable(reason) = error {
                return unavailable(uri.path(), reason, body);
            }
            if status >= 500 {
                crate::observe::capture(error.message(), None, &[("stage", "document_request")]);
            }
            let status = StatusCode::from_u16(status).unwrap_or(StatusCode::SERVICE_UNAVAILABLE);
            json_response(status, body)
        }
    }
}

/// `/internal/boards/{read,edit,question}`: an MCP agent's canvas reads and
/// edits, and a question's canvas worked on as its bytes (`board_agent.rs`),
/// answered as the documents routes answer.
async fn board(
    State(app): State<Shared>,
    uri: axum::http::Uri,
    request: axum::extract::Request,
) -> Response {
    if !authorized(&app, request.headers()) {
        return json_response(
            StatusCode::UNAUTHORIZED,
            json!({ "message": "invalid service secret" }),
        );
    }
    let question = uri.path().ends_with("/question");
    let limit = if question {
        crate::board_agent::MAX_QUESTION_BODY
    } else {
        MAX_INTERNAL_BODY
    };
    // Reserve the parent buffers before reading. The wire body can coexist
    // with its parsed strings, then those strings with decoded files.
    // For a stream with no known size reserve the entire allowed body.
    let _buffers = if question {
        let bytes = request
            .body()
            .size_hint()
            .upper()
            .unwrap_or(limit as u64)
            .min(limit as u64);
        match app
            .memory
            .transient(
                crate::memory::Path::Edit,
                crate::board_agent::QUESTION_WORK,
                2 * bytes,
            )
            .await
        {
            Ok(charge) => Some(charge),
            Err(_) => {
                let reason = crate::edits::MEMORY_BUSY;
                let (_, body) = crate::edits::DocumentError::Unavailable(reason).status_and_body();
                return unavailable(uri.path(), reason, body);
            }
        }
    } else {
        None
    };
    let body = match Bytes::from_request(request, &app).await {
        Ok(body) => body,
        Err(error) => return error.into_response(),
    };
    if body.len() > limit {
        return json_response(
            StatusCode::BAD_REQUEST,
            json!({ "code": "invalid_input", "message": "board request body is too large" }),
        );
    }
    let result = if question {
        // Go stores the result. If it leaves, cancel the wait or child.
        crate::board_agent::board(&app, uri.path(), body).await
    } else {
        // Durable workspace edits still run to completion (r1 M2).
        let path = uri.path().to_owned();
        tokio::spawn(async move { crate::board_agent::board(&app, &path, body).await })
            .await
            .unwrap_or_else(|error| Err(crate::edits::DocumentError::Unknown(error.to_string())))
    };
    match result {
        Ok(value) if question => (
            StatusCode::OK,
            [(header::CONTENT_TYPE, "application/json")],
            crate::board_agent::question_text(value),
        )
            .into_response(),
        Ok(value) => json_response(StatusCode::OK, value),
        Err(error) => {
            let (status, body) = error.status_and_body();
            if let crate::edits::DocumentError::Unavailable(reason) = error {
                return unavailable(uri.path(), reason, body);
            }
            if status >= 500 {
                crate::observe::capture(error.message(), None, &[("stage", "board_request")]);
            }
            let status = StatusCode::from_u16(status).unwrap_or(StatusCode::SERVICE_UNAVAILABLE);
            json_response(status, body)
        }
    }
}

/// `/internal/materials/live`: a note room's live content when it holds edits
/// its projected content lacks, for a detailed read's note changes (Q417).
async fn live_note(State(app): State<Shared>, headers: HeaderMap, body: Bytes) -> Response {
    if !authorized(&app, &headers) {
        return json_response(
            StatusCode::UNAUTHORIZED,
            json!({ "message": "invalid service secret" }),
        );
    }
    #[derive(serde::Deserialize)]
    struct Room {
        room: String,
    }
    let Ok(Room { room }) = serde_json::from_slice(&body) else {
        return json_response(
            StatusCode::BAD_REQUEST,
            json!({ "code": "invalid_input", "message": "invalid live request" }),
        );
    };
    match crate::edits::live_note(&app, &room).await {
        Ok(value) => json_response(StatusCode::OK, value),
        Err(error) => {
            // A refusal of the request (a canvas's board) is the caller's, as
            // on the document routes.
            let (status, body) = error.status_and_body();
            if status >= 500 {
                crate::observe::capture(error.message(), None, &[("stage", "live_note")]);
            }
            let status = StatusCode::from_u16(status).unwrap_or(StatusCode::SERVICE_UNAVAILABLE);
            json_response(status, body)
        }
    }
}

/// An edit refused because its room is being reset: refused before anything
/// applied, so the caller may retry. An expected outcome, logged and not
/// reported.
fn unavailable(route: &str, reason: &str, body: Value) -> Response {
    crate::observe::log(
        crate::observe::Level::Info,
        "edit refused: room unavailable",
        json!({ "route": route, "reason": reason }),
    );
    json_response(StatusCode::SERVICE_UNAVAILABLE, body)
}

/// A projection the gateway refused because the material is in Trash, logged
/// at info already (Q778 A): an explicit refusal in the shape the gateway
/// expects (503 `unavailable_target`), which it neither reports nor, after a
/// replace-block, takes for a failed edit (Q784 A).
fn in_trash() -> Response {
    json_response(
        StatusCode::SERVICE_UNAVAILABLE,
        json!({ "code": "unavailable_target", "message": crate::projection::IN_TRASH }),
    )
}

/// `/internal/commands`: the replace-block command.
async fn command(State(app): State<Shared>, headers: HeaderMap, body: Bytes) -> Response {
    if !authorized(&app, &headers) {
        return json_response(
            StatusCode::UNAUTHORIZED,
            json!({ "message": "invalid service secret" }),
        );
    }
    let command = match json_object(&body, "invalid collaboration command") {
        Ok(command) => command,
        Err(response) => return *response,
    };
    match crate::edits::replace_block(&app, command).await {
        Ok(()) => json_response(StatusCode::OK, json!({ "status": "applied" })),
        Err(message) if message.starts_with("invalid collaboration command") => {
            json_response(StatusCode::BAD_REQUEST, json!({ "message": message }))
        }
        // Over the update cap: refused before anything committed, not reported.
        Err(message) if message == crate::edits::UPDATE_TOO_LARGE => json_response(
            StatusCode::PAYLOAD_TOO_LARGE,
            json!({ "code": "update_too_large", "message": message }),
        ),
        // Memory admission refused its build: nothing applied (review N4).
        Err(message) if message == crate::edits::MEMORY_BUSY => json_response(
            StatusCode::SERVICE_UNAVAILABLE,
            json!({ "code": "collaboration_busy", "message": message }),
        ),
        // A room no command writes: permanent, and the caller's to avoid.
        Err(message) if message == crate::edits::CANVAS_REFUSED => json_response(
            StatusCode::CONFLICT,
            json!({ "code": "unsupported_operation", "message": message }),
        ),
        Err(message) if message == crate::edits::ROOM_RESET => unavailable(
            "/internal/commands",
            &message,
            json!({ "code": "unavailable_target", "message": message }),
        ),
        // The edit applied; its projection was refused.
        Err(message) if message == crate::projection::IN_TRASH => in_trash(),
        Err(message) => {
            let conflict = message.contains("concurrently") || message.contains("no longer exists");
            if !conflict {
                crate::observe::capture(&message, None, &[("stage", "service_command")]);
            }
            let status = if conflict {
                StatusCode::CONFLICT
            } else {
                StatusCode::SERVICE_UNAVAILABLE
            };
            json_response(status, json!({ "message": message }))
        }
    }
}

/// `/internal/markdown/convert`: one edit's agent markdown (`markdown`, its
/// commands' sources in order) through the editor's import ported to Rust
/// (`notes::markdown`), all in one child process (`markdown.rs`). It answers
/// each source in order: the converted document, or `{"refused": message}`
/// (a fence that does not parse, a limit) failing that command. A refusal
/// of the whole (past the input limit, the deadline, the memory cap) fails
/// the agent's edit as is, never retried (Epo 2026-10-07). One
/// that found no free child within its wait gets memory
/// admission's busy refusal (503 `collaboration_busy`, `edits::MEMORY_BUSY`):
/// nothing was applied. A child that fails otherwise is reported and answers
/// unavailable.
async fn markdown(State(app): State<Shared>, headers: HeaderMap, body: Bytes) -> Response {
    if !authorized(&app, &headers) {
        return json_response(
            StatusCode::UNAUTHORIZED,
            json!({ "message": "invalid service secret" }),
        );
    }
    let invalid = |message: &str| {
        json_response(
            StatusCode::BAD_REQUEST,
            json!({ "code": "invalid_input", "message": message }),
        )
    };
    let Ok(request) = serde_json::from_slice::<Value>(&body) else {
        return invalid("invalid JSON");
    };
    let Some(sources) = request["markdown"]
        .as_array()
        .filter(|sources| !sources.is_empty())
        .and_then(|sources| {
            sources
                .iter()
                .map(|source| source.as_str().map(str::to_owned))
                .collect::<Option<Vec<String>>>()
        })
    else {
        return invalid("markdown is required");
    };
    match app.markdown.convert(&sources).await {
        crate::markdown::Outcome::Converted(json) => (
            StatusCode::OK,
            [(header::CONTENT_TYPE, "application/json")],
            json,
        )
            .into_response(),
        crate::markdown::Outcome::Refused(message) => invalid(&message),
        crate::markdown::Outcome::Busy => {
            crate::observe::log(
                crate::observe::Level::Info,
                "markdown conversion refused: busy",
                json!({}),
            );
            let (status, body) =
                crate::edits::DocumentError::Unavailable(crate::edits::MEMORY_BUSY)
                    .status_and_body();
            json_response(
                StatusCode::from_u16(status).unwrap_or(StatusCode::SERVICE_UNAVAILABLE),
                body,
            )
        }
        crate::markdown::Outcome::Failed(error) => {
            crate::observe::capture(&error, None, &[("stage", "markdown_convert")]);
            json_response(
                StatusCode::SERVICE_UNAVAILABLE,
                json!({ "message": "markdown conversion failed" }),
            )
        }
    }
}

/// On-demand projection (DESIGN.md 5): a room loaded here persists and
/// projects; otherwise the durable rows project. Answers once
/// `materials.content` holds the stored version.
async fn project(
    State(app): State<Shared>,
    Path(id): Path<String>,
    headers: HeaderMap,
    _body: Bytes,
) -> Response {
    if !authorized(&app, &headers) {
        return json_response(
            StatusCode::UNAUTHORIZED,
            json!({ "message": "invalid service secret" }),
        );
    }
    if RoomName::parse(&format!("material:{id}:schema:1")).is_none() {
        return json_response(
            StatusCode::BAD_REQUEST,
            json!({ "message": "invalid material id" }),
        );
    }
    let names = app.rooms.names();
    let loaded = |prefix: String| {
        names
            .iter()
            .find(|room| room.starts_with(&prefix))
            .and_then(|room| app.rooms.get(room))
    };
    // A quiz's keys room stores first, so the projection reads both
    // documents' edits (live-items).
    let keys = loaded(format!("keys:{id}:"));
    if let Some(keys) = &keys {
        let (reply, answer) = tokio::sync::oneshot::channel();
        if keys.tx.send(RoomCmd::Persist(reply)).await.is_ok()
            && let Ok(Err(message)) = answer.await
        {
            return json_response(
                StatusCode::SERVICE_UNAVAILABLE,
                json!({ "message": message }),
            );
        }
    }
    // A room no instance has loaded here projected when it unloaded (or the
    // pending scan does): nothing to do.
    let Some(handle) = loaded(format!("material:{id}:")).or(keys) else {
        return json_response(StatusCode::OK, json!({ "projected": false }));
    };
    let (reply, answer) = tokio::sync::oneshot::channel();
    if handle.tx.send(RoomCmd::Project(reply)).await.is_err() {
        return json_response(StatusCode::OK, json!({ "projected": false }));
    }
    let result = answer.await.unwrap_or_else(|_| Err("room unloaded".into()));
    match result {
        Ok(version) => json_response(
            StatusCode::OK,
            json!({ "projected": true, "yjsVersion": version }),
        ),
        Err(message) if message == crate::projection::IN_TRASH => in_trash(),
        Err(message) => json_response(
            StatusCode::SERVICE_UNAVAILABLE,
            json!({ "message": message }),
        ),
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use axum::body::Body;
    use axum::http::Request;
    use tower::ServiceExt;

    use super::*;

    /// An internal route's captures carry the caller's `traceparent` trace.
    #[test]
    fn a_routes_captures_carry_the_callers_trace() {
        let trace = "cd".repeat(16);
        let events = sentry::test::with_captured_events(|| {
            let router: Router = Router::new()
                .route(
                    "/internal/x",
                    post(|| async {
                        crate::observe::capture("in a request", None, &[]);
                        "ok"
                    }),
                )
                .route_layer(axum::middleware::from_fn(request_trace));
            let request = Request::post("/internal/x")
                .header("traceparent", format!("00-{trace}-{}-01", "e".repeat(16)))
                .body(Body::empty())
                .unwrap();
            tokio::runtime::Builder::new_current_thread()
                .build()
                .unwrap()
                .block_on(router.oneshot(request))
                .unwrap();
        });
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].tags.get("trace_id"), Some(&trace));
    }

    /// [offline_app]'s metrics-only secret.
    const METRICS_SECRET: &str = "offline-metrics-secret-0123456789";

    /// An app whose database, Redis and gateway are never reached (lazy
    /// connections), for requests answered by their checks alone.
    pub(crate) fn offline_app() -> Shared {
        static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let disk = std::env::temp_dir().join(format!(
            "capy-offline-app-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
        ));
        let config = crate::config::Config::load(
            &[
                ("COLLABORATION_ENGINE_SAVE_PROCESSES", "1"),
                ("COLLABORATION_ENGINE_BACKGROUND_PROCESSES", "1"),
                ("COLLABORATION_ENGINE_MEMORY_LIMIT_BYTES", "1"),
                ("COLLABORATION_MARKDOWN_PROCESSES", "1"),
                ("COLLABORATION_MARKDOWN_WAIT_MS", "1"),
                ("COLLABORATION_MARKDOWN_DEADLINE_MS", "1"),
                ("COLLABORATION_MARKDOWN_MEMORY_LIMIT_BYTES", "1"),
                ("COLLABORATION_SOURCE_DISK_DIR", disk.to_str().unwrap()),
                ("COLLABORATION_SOURCE_DISK_BYTES", "1"),
                ("COLLABORATION_PICTURE_FONTS", "unused"),
                // The admission below's 8 GiB share and 1 GiB reserve.
                ("COLLABORATION_MEMORY_SHARE_BYTES", "8589934592"),
                ("COLLABORATION_MEMORY_RESERVE_BYTES", "1073741824"),
                ("COLLABORATION_METRICS_SECRET", METRICS_SECRET),
            ]
            .map(|(key, value)| (key.to_owned(), value.to_owned()))
            .into(),
        )
        .unwrap();
        let pg: tokio_postgres::Config = config.database_url.parse().unwrap();
        let db = deadpool_postgres::Pool::builder(deadpool_postgres::Manager::new(
            pg,
            tokio_postgres::NoTls,
        ))
        .runtime(deadpool_postgres::Runtime::Tokio1)
        .build()
        .unwrap();
        let redis_client = redis::Client::open(config.redis_url.as_str()).unwrap();
        let redis = redis::aio::ConnectionManager::new_lazy_with_config(
            redis_client.clone(),
            Default::default(),
        )
        .unwrap();
        let http = reqwest::Client::new();
        let sources = std::sync::Arc::new(
            sources::Sources::new(
                sources::SourcesConfig {
                    api_url: config.api_url.clone(),
                    secret: config.secret.clone(),
                    engine: sources::engine::PoolConfig {
                        program: "unused".into(),
                        args: Vec::new(),
                        save_processes: 1,
                        background_processes: 1,
                        call_timeout: sources::engine::CALL_TIMEOUT,
                        replica_budget_bytes: 0,
                        memory_limit_bytes: None,
                    },
                    disk_dir: config.source_disk_dir.clone(),
                    disk_bytes: config.source_disk_bytes,
                },
                db.clone(),
                http.clone(),
            )
            .unwrap(),
        );
        let limits = config.update_limits;
        let (sockets, joined) = (config.sockets_per_address, config.joined_per_user);
        let per_document = config.connections_per_document;
        std::sync::Arc::new(crate::app::App {
            instance_id: "test".into(),
            config,
            db,
            redis,
            redis_client,
            http,
            rooms: Default::default(),
            evictions: Default::default(),
            stats: Default::default(),
            allowances: crate::rate::Allowances::new(limits, std::time::Instant::now()),
            address_sockets: crate::seats::Seats::new(sockets),
            joined: crate::seats::Joined::new(joined),
            per_document: crate::seats::Joined::new(per_document),
            health: Default::default(),
            unplaced: Default::default(),
            projection_failures: Default::default(),
            projection_refused: Default::default(),
            projection_slots: Default::default(),
            board_edits: Default::default(),
            pubsub: Default::default(),
            next_connection: Default::default(),
            next_channel: Default::default(),
            sources,
            handoff: Default::default(),
            source_joins: Default::default(),
            quiz_bounds: Default::default(),
            group_slots: Default::default(),
            board_work: crate::work::WorkLimit::new(
                crate::work::BOARD_WORK,
                crate::trim::give_back,
            ),
            // An 8 GiB share with a 1 GiB reserve, read as empty: nothing
            // a unit test does is refused for memory.
            memory: std::sync::Arc::new(crate::memory::Memory::new(
                8 << 30,
                1 << 30,
                Box::new(|| Ok(crate::memory::Reading::default())),
                std::sync::Arc::new(|| {}),
            )),
            // A stand-in child (unit tests have no server binary;
            // tests/picture_child.rs runs the real one): every board draws
            // as a 1568 × 980 picture of four bytes.
            pictures: crate::pictures::Drawer::new(
                "/bin/sh".into(),
                vec![
                    "-c".into(),
                    r"cat >/dev/null; printf 'P\040\006\000\000\324\003\000\000RIFF'".into(),
                ],
                "fonts".into(),
                1,
                std::time::Duration::from_secs(5),
                std::time::Duration::from_secs(10),
                1 << 30,
            ),
            // A stand-in child (unit tests have no server binary;
            // tests/markdown_child.rs runs the real one): an edit with a
            // quiz fence has it refused, a panic fails, anything else
            // converts to nothing.
            markdown: crate::markdown::Converter::new(
                "/bin/sh".into(),
                vec![
                    "-c".into(),
                    r#"input=$(cat); case "$input" in
                        *quiz*) printf '[{"refused":"fence 1 (quiz) is not YAML: x"}]' ;;
                        *panic*) echo 'thread main panicked' >&2; exit 101 ;;
                        *) printf '[{"document":{"schemaVersion":1,"value":[]},"embedded":[]}]' ;;
                    esac"#
                        .into(),
                ],
                1,
                std::time::Duration::from_secs(5),
                std::time::Duration::from_secs(10),
                1 << 30,
            ),
        })
    }

    fn question_request(app: &Shared, body: Body) -> Request<Body> {
        Request::post("/internal/boards/question")
            .header("x-collaboration-secret", &app.config.secret)
            .body(body)
            .unwrap()
    }

    #[tokio::test]
    async fn a_question_reserves_its_buffers_before_reading() {
        let app = offline_app();
        let _held = app
            .memory
            .transient(
                crate::memory::Path::Edit,
                "busy",
                (8 << 30) - crate::board_agent::MAX_QUESTION_BODY as u64,
            )
            .await
            .unwrap();
        // One copy fits, two don't. The chunked body has no upper bound.
        let stream = futures::stream::poll_fn::<Result<Bytes, std::io::Error>, _>(|_| {
            panic!("read an unadmitted body")
        });
        let request = question_request(&app, Body::from_stream(stream));
        let response = router(app.clone()).oneshot(request).await.unwrap();
        assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
        let body = axum::body::to_bytes(response.into_body(), 1024)
            .await
            .unwrap();
        assert_eq!(
            serde_json::from_slice::<Value>(&body).unwrap()["code"],
            "collaboration_busy"
        );

        // A known, small request still fits.
        let request = question_request(&app, Body::from("{}"));
        let response = router(app.clone()).oneshot(request).await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let _ = std::fs::remove_dir_all(&app.config.source_disk_dir);
    }

    #[tokio::test]
    async fn cancelled_questions_release_their_buffers_and_running_child() {
        use crate::pictures::{Drawer, MEMORY_LIMIT_BYTES};
        use std::time::Duration;

        let mut app = offline_app();
        let drawer = Drawer::new(
            "/bin/sleep".into(),
            vec!["30".into()],
            "fonts".into(),
            1,
            Duration::from_secs(10),
            Duration::from_secs(10),
            MEMORY_LIMIT_BYTES,
        )
        .admitted(app.memory.clone());
        std::sync::Arc::get_mut(&mut app).unwrap().pictures = drawer;
        let body = json!({"picture": true, "images": {"p": "AAAA".repeat(65536)}}).to_string();
        let buffers = body.len() as u64 * 2;
        let start = || {
            let request = question_request(&app, Body::from(body.clone()));
            tokio::spawn(router(app.clone()).oneshot(request))
        };
        let wait_for = |bytes| {
            let memory = app.memory.clone();
            tokio::time::timeout(Duration::from_secs(5), async move {
                while memory.in_flight() != bytes {
                    tokio::time::sleep(Duration::from_millis(5)).await;
                }
            })
        };
        let running = start();
        wait_for(MEMORY_LIMIT_BYTES + buffers).await.unwrap();
        let waiting = start();
        wait_for(MEMORY_LIMIT_BYTES + 2 * buffers).await.unwrap();
        waiting.abort();
        assert!(waiting.await.unwrap_err().is_cancelled());
        assert_eq!(app.memory.in_flight(), MEMORY_LIMIT_BYTES + buffers);
        running.abort();
        assert!(running.await.unwrap_err().is_cancelled());
        assert_eq!(app.memory.in_flight(), 0);
        let _ = std::fs::remove_dir_all(&app.config.source_disk_dir);
    }

    /// The unit tests' stand-in drawer starts and answers a 1568 × 980
    /// picture.
    #[tokio::test]
    async fn the_stand_in_drawer_draws() {
        let app = offline_app();
        assert_eq!(
            app.pictures.draw(b"board", &Default::default()).await,
            crate::pictures::Outcome::Drawn(picture::Picture {
                webp: b"RIFF".to_vec(),
                width: 1568,
                height: 980,
            })
        );
        let _ = std::fs::remove_dir_all(&app.config.source_disk_dir);
    }

    /// A room being reset (a discard, a rejected lineage) refuses an agent
    /// edit and the replace-block command before anything applies: a 503
    /// whose outcome is known (`unavailable_target` for an edit), so the
    /// caller may retry, and no Sentry event. Fails if either refusal is
    /// reported or the edit answers `outcome_unknown`.
    #[test]
    fn a_room_being_reset_refuses_edits_without_a_report() {
        let room = "material:m1:schema:1";
        let edit = json!({
            "actorUserId": "u1",
            "commands": [],
            "operation": { "id": "op1", "requestHash": "h1" },
            "room": room,
            "target": { "id": "m1", "kind": "material" },
        });
        let command = json!({
            "type": "replace-block",
            "actorUserId": "u1",
            "materialId": "m1",
            "room": room,
            "expectedBlock": {},
            "replacementBlock": {},
        });
        let mut answers = Vec::new();
        let events = sentry::test::with_captured_events(|| {
            let runtime = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap();
            runtime.block_on(async {
                let app = offline_app();
                app.evictions.reject(room);
                let secret = app.config.secret.clone();
                for (path, body) in [
                    ("/internal/documents/edit", &edit),
                    ("/internal/commands", &command),
                ] {
                    let request = Request::post(path)
                        .header("x-collaboration-secret", &secret)
                        .body(Body::from(body.to_string()))
                        .unwrap();
                    let response = router(app.clone()).oneshot(request).await.unwrap();
                    let status = response.status();
                    let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
                        .await
                        .unwrap();
                    answers.push((status, serde_json::from_slice::<Value>(&bytes).unwrap()));
                }
                let _ = std::fs::remove_dir_all(&app.config.source_disk_dir);
            });
        });
        assert_eq!(events.len(), 0, "{events:?}");
        let [(edit_status, edit_body), (command_status, command_body)] = answers.as_slice() else {
            panic!("{answers:?}");
        };
        assert_eq!(*edit_status, StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(
            *edit_body,
            json!({ "code": "unavailable_target", "message": crate::edits::ROOM_RESET })
        );
        assert_eq!(*command_status, StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(*command_body, *edit_body);
    }

    /// Security regression (Epo 2026-12-11): the metrics-only secret the ops
    /// service holds opens `/metrics`, as the service secret still does, and
    /// no other route: every internal route answers it 401, and a room token
    /// it signs (a JOIN's or a draft send's) does not verify. Fails if it
    /// opens anything but the counters.
    #[test]
    fn the_metrics_secret_opens_the_metrics_alone() {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        runtime.block_on(async {
            let app = offline_app();
            let status = |method: &str, path: &str, secret: &str| {
                let request = Request::builder()
                    .method(method)
                    .uri(path)
                    .header("x-collaboration-secret", secret)
                    .body(Body::from("{}"))
                    .unwrap();
                let router = router(app.clone());
                async move { router.oneshot(request).await.unwrap().status() }
            };
            let secret = app.config.secret.clone();
            assert_eq!(
                status("GET", "/metrics", METRICS_SECRET).await,
                StatusCode::OK
            );
            assert_eq!(status("GET", "/metrics", &secret).await, StatusCode::OK);
            assert_eq!(
                status("GET", "/metrics", "wrong").await,
                StatusCode::UNAUTHORIZED
            );
            for path in [
                "/internal/materials/m1/project",
                "/internal/source-changes",
                "/internal/source-changes/resolve",
                "/internal/source-refresh/publish",
                "/internal/documents/inspect",
                "/internal/documents/edit",
                "/internal/documents/undo",
                "/internal/documents/create",
                "/internal/boards/read",
                "/internal/boards/check",
                "/internal/boards/edit",
                "/internal/boards/question",
                "/internal/materials/live",
                "/internal/commands",
                "/internal/markdown/convert",
            ] {
                assert_eq!(
                    status("POST", path, METRICS_SECRET).await,
                    StatusCode::UNAUTHORIZED,
                    "{path}"
                );
            }
            let room = "material:m1:schema:1";
            let now = auth::now_seconds();
            let claims = auth::claims_for(room, "u1", auth::Access::Write, now, 60);
            let token = auth::mint(METRICS_SECRET, &claims);
            assert!(auth::verify(&token, &app.config.secret, room, now).is_err());
            let _ = std::fs::remove_dir_all(&app.config.source_disk_dir);
        });
    }

    /// Sockets read through 8 KiB (REVIEW5 final N4): the upgrade sets the
    /// buffer, so an idle connection costs about the runbook's 30 KiB, not
    /// tungstenite's default 128 KiB on top.
    #[test]
    fn sockets_read_through_an_8_kib_buffer() {
        assert_eq!(super::READ_BUFFER, 8 * 1024);
        let source = include_str!("http.rs");
        let code = &source[..source.find("#[cfg(test)]").unwrap()];
        assert!(code.contains(".read_buffer_size(READ_BUFFER)"));
    }

    /// Security regression (rate-limit review r3 S10): a socket counts toward
    /// the address the gateway's limiter reads, an IPv6 one toward its /64,
    /// so one host's block does not open sockets past the cap.
    #[test]
    fn a_socket_counts_toward_its_client_address_and_ipv6_toward_its_64() {
        let peer = Some(SocketAddr::from(([192, 0, 2, 9], 4000)));
        let address = |pairs: &[(&'static str, &str)]| {
            let mut headers = HeaderMap::new();
            for (name, value) in pairs {
                headers.insert(*name, value.parse().unwrap());
            }
            client_address(&headers, peer)
        };
        assert_eq!(address(&[]).as_deref(), Some("192.0.2.9"));
        assert_eq!(
            address(&[("x-forwarded-for", "198.51.100.7, 192.0.2.1")]).as_deref(),
            Some("198.51.100.7")
        );
        assert_eq!(
            address(&[
                ("cf-connecting-ip", "203.0.113.5"),
                ("x-forwarded-for", "198.51.100.7")
            ])
            .as_deref(),
            Some("203.0.113.5")
        );
        let first = address(&[("cf-connecting-ip", "2001:db8:1:2:aaaa::1")]);
        assert_eq!(first.as_deref(), Some("2001:db8:1:2::/64"));
        assert_eq!(
            first,
            address(&[("cf-connecting-ip", "2001:db8:1:2:bbbb::9")])
        );
    }

    /// The route answers what the conversion's child says: its answers as
    /// is (a refused command among them), a failure as unavailable (and a
    /// report); a command past 1 MiB is invalid input.
    #[cfg(unix)]
    #[test]
    fn markdown_answers_what_the_child_says() {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let answers = runtime.block_on(async {
            let app = offline_app();
            let secret = app.config.secret.clone();
            let mut answers = Vec::new();
            let past_the_limit = "a".repeat((1 << 20) + 1);
            for markdown in [
                vec!["# Notes"],
                vec!["```quiz\nquestions: [\n```"],
                vec!["panic"],
                vec!["a", past_the_limit.as_str()],
            ] {
                let request = Request::post("/internal/markdown/convert")
                    .header("x-collaboration-secret", &secret)
                    .body(Body::from(json!({ "markdown": markdown }).to_string()))
                    .unwrap();
                let response = router(app.clone()).oneshot(request).await.unwrap();
                let status = response.status();
                let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
                    .await
                    .unwrap();
                answers.push((status, serde_json::from_slice::<Value>(&bytes).unwrap()));
            }
            let _ = std::fs::remove_dir_all(&app.config.source_disk_dir);
            answers
        });
        assert_eq!(
            answers,
            [
                (
                    StatusCode::OK,
                    json!([{"document": {"schemaVersion": 1, "value": []}, "embedded": []}])
                ),
                (
                    StatusCode::OK,
                    json!([{"refused": "fence 1 (quiz) is not YAML: x"}])
                ),
                (
                    StatusCode::SERVICE_UNAVAILABLE,
                    json!({"message": "markdown conversion failed"})
                ),
                (
                    StatusCode::BAD_REQUEST,
                    json!({"code": "invalid_input", "message": "markdown is 1048577 bytes, over the 1048576-byte limit"})
                ),
            ]
        );
    }
}
