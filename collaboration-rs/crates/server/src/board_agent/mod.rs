//! Canvas boards for MCP agents (todo-canvas-mcp.md §6.2-§6.4): the
//! internal routes `/internal/boards/read` and `/internal/boards/edit`,
//! under the documents routes' secret.
//!
//! A read takes the live board room's state when the room is loaded here
//! (one process holds every room, Q400), else the stored board, else the
//! first state of a canvas never opened; a loaded room that does not hand
//! its board over in time refuses the read or edit ([ROOM_SILENT]), as the
//! stored board lacks its unsaved updates. A read answers a page of its records
//! ([records]), one record whole, or its whole state. The records built are
//! kept a short while by the board's mark ([cache]), so the next page of an
//! unchanged board is no rebuild. An edit applies the ops to a copy of the
//! board (the loaded room's state, else the stored one) under a client id no
//! one holds ([write]) and hands the update to the room, loaded for it if
//! need be (boards have no no-room write: loading to admit is simpler than
//! writing rows, and a canvas never opened loads from its first state),
//! which admits it as a person's update (`RoomCmd::AgentEdit`, Q402) and
//! stores its receipt (`agent_operations`) with its next store, which starts
//! at once. A retry of the same operation id answers the first answer, read
//! from the receipt (stored, or held by the room until stored); the
//! receipt's effect carries it as `board`. A canvas's edits take turns
//! from their snapshot to their admission (`App::board_edits`), so each is
//! computed on the board the one before it left: two calls taking one id,
//! or passing one seen, never both land. These edits have no Undo (Epo
//! D14).

pub mod area;
pub mod board_json;
mod cache;
mod preview;
pub mod records;
pub mod rules;
pub mod server_drawn;
pub mod settle;
pub mod shape_marks;
pub mod solid;
pub mod write;

use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64;
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::sync::oneshot;
use yrs::{ReadTxn, StateVector, Transact};

use crate::access;
use crate::app::Shared;
use crate::auth::{Access, RoomName};
use crate::edits::{DocumentError, Operation, ROOM_RESET, UPDATE_TOO_LARGE};
use crate::memory::Path;
use crate::note_store;
use crate::observe::{Level, log};
use crate::room::{AgentEdit, MarkedBoard as Marked, RoomCmd};
use crate::work::WorkKind;

/// How long a loaded room may take to hand over its board.
const STATE_WAIT: std::time::Duration = std::time::Duration::from_secs(10);

/// A loaded board room that did not hand over its board or mark in time:
/// the read or edit is refused before anything is read or applied, never
/// answered from the stored board, which lacks the room's unsaved updates
/// (a seen read from the room would come back stale for nothing).
pub const ROOM_SILENT: &str = "the canvas's live copy did not answer in time, so nothing was read or changed; try again shortly";

/// `/internal/boards/read`.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ReadRequest {
    pub actor_user_id: String,
    pub material_id: String,
    /// The whole state, base64, instead of the records (the viewer's
    /// `drawBoardPreview` input).
    #[serde(default)]
    pub state: bool,
    /// Top left of a temporary picture for MCP.
    pub preview: Option<[i64; 2]>,
    /// The page's first record, by its place in z-order (from 0).
    #[serde(default)]
    pub from: usize,
    /// The most bytes of record JSON a page holds, a comma each beside
    /// (none: every record from `from`). A page holds one record at least,
    /// and a record over the budget alone comes cut ([cut]).
    #[serde(default)]
    pub budget: Option<usize>,
    /// One record, whole, instead of a page.
    #[serde(default)]
    pub id: Option<String>,
}

/// An edit's operation identity (§6.4), as the documents routes' receipts
/// take it.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BoardOperation {
    pub id: String,
    pub request_hash: String,
    #[serde(default)]
    pub tool_version: Option<i64>,
    #[serde(default)]
    pub conversation_id: Option<String>,
    #[serde(default)]
    pub message_id: Option<String>,
    #[serde(default)]
    pub call_id: Option<String>,
}

/// `/internal/boards/edit`.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct EditRequest {
    pub actor_user_id: String,
    pub material_id: String,
    pub operation: BoardOperation,
    pub ops: Vec<Value>,
}

/// `/internal/boards/question`: a quiz or bank question's canvas, which lives
/// in no room (its board is board JSON in the question's `board` asset row,
/// [board_json]).
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct QuestionRequest {
    /// The board as board JSON ([board_json]); none for a new one.
    #[serde(default)]
    pub board: Option<Value>,
    /// The ops to apply; none reads the board.
    #[serde(default)]
    pub ops: Vec<Value>,
    /// The files of the pictures the board may hold, base64, by their id on
    /// the board (an `affine:image` block's `sourceId`): Go sends the ones
    /// the question's block names and the ones the ops add (Epo 2026-12-10,
    /// P8), read through its disk cache. A picture whose file is not here is
    /// drawn as missing.
    #[serde(default)]
    pub images: HashMap<String, String>,
    /// Draw the picture of the board as it is, with no ops: publishing draws
    /// one whose file is gone (todo-canvas-picture-renderer.md §7), a
    /// canvas's or a drawn sample answer's. An edit always draws it.
    #[serde(default)]
    pub picture: bool,
    /// Placement-only MCP preview, never used for saved boards.
    #[serde(default)]
    pub small: bool,
}

/// The code of a board the picture renderer refuses (`picture::Refusal`):
/// something on it the renderer cannot draw, a picture past 1 MiB even
/// lossy, or a draw past its child's deadline or memory cap, or one that
/// crashed it (`pictures.rs`).
pub const PICTURE_REFUSED: &str = "picture_refused";

/// The most bytes a question board request carries: the documents routes'
/// cap for the board and ops, and its aggregate picture budget in base64.
pub const MAX_QUESTION_BODY: usize = crate::http::MAX_INTERNAL_BODY
    + board_catalog::limits::BOARD_IMAGES_BYTES_MAX as usize * 4 / 3
    + 64 * 1024;

/// `/internal/boards/{read,edit,question}` after the secret check.
pub async fn board(app: &Shared, path: &str, body: bytes::Bytes) -> Result<Value, DocumentError> {
    let invalid = || DocumentError::Invalid("invalid board request".into());
    if path.ends_with("/read") {
        let request: ReadRequest = serde_json::from_slice(&body).map_err(|_| invalid())?;
        read(app, &request).await
    } else if path.ends_with("/check") {
        let raw: Vec<Value> = serde_json::from_slice(&body).map_err(|_| invalid())?;
        let charge = WorkKind::Agent.charge(body.len() as u64);
        drop(body);
        let work = admitted_work(app, WorkKind::Agent, Path::Edit, QUESTION_WORK, charge).await?;
        tokio::task::spawn_blocking(move || {
            let _work = work;
            check_new(&raw)
        })
        .await
        .map_err(|error| DocumentError::Unknown(error.to_string()))?
    } else if path.ends_with("/question") {
        let request: QuestionRequest = serde_json::from_slice(&body).map_err(|_| invalid())?;
        drop(body);
        question(app, request).await
    } else {
        let request: EditRequest = serde_json::from_slice(&body).map_err(|_| invalid())?;
        edit(app, &request).await
    }
}

// The same writer and initial document as a new workspace board, without
// room admission or persistence. The actual edit still checks current state.
fn check_new(raw: &[Value]) -> Result<Value, DocumentError> {
    let ops = write::parse_ops(raw)?;
    let doc = scratch(&[crate::model::BOARD_FIRST_STATE.to_vec()], &HashSet::new())
        .map_err(unreadable)?;
    let edited = write::apply(&doc, &ops, rules::Board::Workspace, &mut rand::rng())?;
    if edited
        .update
        .as_ref()
        .is_some_and(|update| update.len() > ydoc::MAX_UPDATE_BYTES)
    {
        return Err(DocumentError::Quota(UPDATE_TOO_LARGE.into()));
    }
    Ok(json!({"valid":true}))
}

/// A canvas's room name, read before anything else touches it: its stored
/// lineage, or the one its first open makes (1 + its trash restores, as Go's
/// `store.MaterialRoom`). A material that is no canvas is refused.
async fn board_room(app: &Shared, material_id: &str) -> Result<String, DocumentError> {
    let client = app
        .db
        .get()
        .await
        .map_err(|error| DocumentError::Unknown(error.to_string()))?;
    let row = client
        .query_opt(
            "SELECT m.kind, m.trash_restores, d.room_schema
             FROM materials m LEFT JOIN material_yjs_documents d ON d.material_id=m.id
             WHERE m.id=$1 AND m.trashed_at IS NULL",
            &[&material_id],
        )
        .await?
        .ok_or_else(|| DocumentError::Lifecycle("material not found".into()))?;
    if row.get::<_, String>("kind") != "canvas" {
        return Err(DocumentError::edit(
            "unsupported_operation",
            "the material is not a canvas",
        ));
    }
    let schema = row.get::<_, Option<i32>>("room_schema").map_or_else(
        || 1 + i64::from(row.get::<_, i32>("trash_restores")),
        i64::from,
    );
    Ok(RoomName::Material {
        material_id: material_id.to_owned(),
        schema,
        keys: false,
    }
    .to_string())
}

/// A loaded board room's whole state, as updates in order (`Board::join` for
/// a joiner holding nothing), and its mark: none when the room is not loaded
/// ([silent] when it does not answer).
async fn live_board(app: &Shared, room: &str) -> Result<Option<Marked>, DocumentError> {
    let Some(handle) = app.rooms.get(room) else {
        return Ok(None);
    };
    let (reply, answer) = oneshot::channel();
    if handle.tx.send(RoomCmd::BoardState(reply)).await.is_err() {
        return silent(app, room);
    }
    match tokio::time::timeout(STATE_WAIT, answer).await {
        Ok(Ok(Ok(state))) => Ok(Some(state)),
        Ok(Ok(Err(error))) => Err(DocumentError::Unknown(error)),
        _ => silent(app, room),
    }
}

/// A loaded board room's mark alone, no state read: none when the room is
/// not loaded ([silent] when it does not answer).
async fn live_mark(app: &Shared, room: &str) -> Result<Option<String>, DocumentError> {
    let Some(handle) = app.rooms.get(room) else {
        return Ok(None);
    };
    let (reply, answer) = oneshot::channel();
    if handle.tx.send(RoomCmd::BoardMark(reply)).await.is_err() {
        return silent(app, room);
    }
    match tokio::time::timeout(STATE_WAIT, answer).await {
        Ok(Ok(mark)) => Ok(mark),
        _ => silent(app, room),
    }
}

/// A loaded room that did not answer: refused ([ROOM_SILENT]) while it is
/// still loaded; none (the stored board) once it unloaded, as a room leaves
/// only once its updates are stored (`app::Registry`).
fn silent<T>(app: &Shared, room: &str) -> Result<Option<T>, DocumentError> {
    if app.rooms.get(room).is_none() {
        return Ok(None);
    }
    log(
        Level::Warn,
        "board room did not answer an agent",
        json!({ "room": room }),
    );
    Err(DocumentError::edit("unavailable_target", ROOM_SILENT))
}

/// A stored board's mark: its lineage and stored version (every store moves
/// it), or `first` for a canvas never stored.
fn stored_mark(row: Option<&tokio_postgres::Row>) -> String {
    match row {
        Some(row) => format!(
            "stored:{}:{}",
            row.get::<_, i32>("room_schema"),
            row.get::<_, i64>("stored_version")
        ),
        None => "first".to_owned(),
    }
}

/// The stored board's mark alone ([stored_mark]).
async fn stored_mark_of(app: &Shared, material_id: &str) -> Result<String, DocumentError> {
    let client = app
        .db
        .get()
        .await
        .map_err(|error| DocumentError::Unknown(error.to_string()))?;
    let row = client
        .query_opt(
            "SELECT room_schema, stored_version FROM material_yjs_documents WHERE material_id=$1",
            &[&material_id],
        )
        .await?;
    Ok(stored_mark(row.as_ref()))
}

/// The stored board (base and rows, in one snapshot) and its mark, or the
/// first state of a canvas never opened. Nothing is written.
async fn stored_board(app: &Shared, material_id: &str) -> Result<Marked, DocumentError> {
    let mut client = app
        .db
        .get()
        .await
        .map_err(|error| DocumentError::Unknown(error.to_string()))?;
    let tx = client
        .build_transaction()
        .isolation_level(tokio_postgres::IsolationLevel::RepeatableRead)
        .read_only(true)
        .start()
        .await?;
    let Some(base) = tx
        .query_opt(
            "SELECT state, room_schema, stored_version FROM material_yjs_documents
             WHERE material_id=$1",
            &[&material_id],
        )
        .await?
    else {
        return Ok((
            vec![crate::model::BOARD_FIRST_STATE.to_vec()],
            stored_mark(None),
        ));
    };
    let mark = stored_mark(Some(&base));
    let mut state = vec![base.get::<_, Vec<u8>>("state")];
    state.extend(
        note_store::rows(&tx, material_id, None)
            .await?
            .into_iter()
            .map(|(_, row)| row),
    );
    tx.commit().await?;
    Ok((state, mark))
}

/// A board's updates replayed into a working document under `client` (0: a
/// random one).
fn replayed(state: &[Vec<u8>], client: u64) -> Result<yrs::Doc, String> {
    let doc = yrs::Doc::with_options(ydoc::doc_options(client));
    let (base, rows) = state.split_first().ok_or("a board with no state")?;
    ydoc::replay(&doc, base, rows).map_err(|error| error.to_string())?;
    Ok(doc)
}

/// `/internal/boards/read` (§6.4): read access, the live room's state when
/// it is loaded, else the stored board: its whole state, one record, or a
/// page of its records.
pub async fn read(app: &Shared, request: &ReadRequest) -> Result<Value, DocumentError> {
    if let Some(at) = request.preview
        && (request.state
            || request.from != 0
            || request.budget.is_some()
            || request.id.is_some()
            || at
                .iter()
                .any(|v| v.unsigned_abs() > board_catalog::limits::NUMBER_MAX as u64))
    {
        return Err(DocumentError::Invalid("invalid canvas preview".into()));
    }
    if request.state && (request.from != 0 || request.budget.is_some() || request.id.is_some()) {
        return Err(DocumentError::Invalid(
            "a state read takes no from, budget or id".into(),
        ));
    }
    if request.budget == Some(0) {
        return Err(DocumentError::Invalid("budget is at least 1".into()));
    }
    let room = board_room(app, &request.material_id).await?;
    {
        let client = app
            .db
            .get()
            .await
            .map_err(|error| DocumentError::Unknown(error.to_string()))?;
        access::assert_access(
            &client,
            &request.material_id,
            &request.actor_user_id,
            Access::Read,
        )
        .await?;
    }
    let preview_at = request.preview;
    if request.state || preview_at.is_some() {
        let (state, _) = match live_board(app, &room).await? {
            Some(state) => state,
            None => stored_board(app, &request.material_id).await?,
        };
        let work = agent_work(app, &room, &state).await?;
        return tokio::task::spawn_blocking(move || {
            let _work = work;
            if let Some(at) = preview_at {
                let doc = scratch(&state, &HashSet::new()).map_err(unreadable)?;
                drop(state);
                return preview::prepare(doc, at);
            }
            let doc = replayed(&state, 0).map_err(DocumentError::Unknown)?;
            drop(state);
            let txn = doc.transact();
            Ok(json!({
                "version": records::version(&txn),
                "state": BASE64.encode(txn.encode_state_as_update_v1(&StateVector::default())),
            }))
        })
        .await
        .map_err(|error| DocumentError::Unknown(error.to_string()))?;
    }
    let built = built_board(app, &request.material_id, &room).await?;
    page(&built, request)
}

/// The board's records as built, from the cache while the board's mark is
/// the one they were built at (a loaded room's mark costs no read of its
/// state), else built from the board and kept.
async fn built_board(
    app: &Shared,
    material_id: &str,
    room: &str,
) -> Result<Arc<cache::Built>, DocumentError> {
    let mark = match live_mark(app, room).await? {
        Some(mark) => mark,
        None => stored_mark_of(app, material_id).await?,
    };
    if let Some(built) = cache::get(material_id, &mark) {
        return Ok(built);
    }
    let (state, mark) = match live_board(app, room).await? {
        Some(state) => state,
        None => stored_board(app, material_id).await?,
    };
    let work = agent_work(app, room, &state).await?;
    let built = tokio::task::spawn_blocking(move || {
        let _work = work;
        let doc = replayed(&state, 0)?;
        drop(state);
        records::read(&doc.transact()).map(|read| Arc::new(cache::Built::of(&read)))
    })
    .await
    .map_err(|error| DocumentError::Unknown(error.to_string()))?
    .map_err(DocumentError::Unknown)?;
    cache::put(material_id, &mark, built.clone());
    Ok(built)
}

/// A read's answer: the board's version, bounds and record count, and the
/// page from `from` within `budget` with the next page's first record
/// (`next`, null after the last), or with `id` that record alone, whole.
fn page(built: &cache::Built, request: &ReadRequest) -> Result<Value, DocumentError> {
    let count = built.records.len();
    let (records, next) = match &request.id {
        Some(id) => {
            let record = built
                .records
                .iter()
                .find(|record| record["id"] == **id)
                .ok_or_else(|| DocumentError::Edit {
                    code: "not_found".into(),
                    message: format!("no record {id} on the board"),
                    details: Some(json!({ "id": id })),
                })?;
            (vec![record.clone()], None)
        }
        None => {
            if request.from > count {
                return Err(DocumentError::Invalid(format!(
                    "from is past the board's {count} records"
                )));
            }
            let budget = request.budget.unwrap_or(usize::MAX);
            let (mut out, mut used, mut next) = (Vec::new(), 0usize, None);
            for at in request.from..count {
                let (record, size) = if built.sizes[at] > budget {
                    let cut = cut(&built.records[at]);
                    let size = cut.to_string().len();
                    (cut, size)
                } else {
                    (built.records[at].clone(), built.sizes[at])
                };
                let cost = size.saturating_add(1);
                if !out.is_empty() && used.saturating_add(cost) > budget {
                    next = Some(at);
                    break;
                }
                used = used.saturating_add(cost);
                out.push(record);
            }
            (out, next)
        }
    };
    Ok(json!({
        "version": built.version,
        "bounds": built.bounds,
        "count": count,
        "records": records,
        "next": next,
    }))
}

/// A record too large for a page alone: its id, type, seen and box, marked
/// `cut` (read whole with `id`).
fn cut(record: &Value) -> Value {
    let mut cut = serde_json::Map::from_iter([("cut".to_owned(), Value::Bool(true))]);
    for key in ["id", "type", "seen", "x", "y", "w", "h"] {
        if let Some(value) = record.get(key) {
            cut.insert(key.to_owned(), value.clone());
        }
    }
    Value::Object(cut)
}

/// The answer an edit's receipt carries (its effect's `board`).
fn answer_of(receipt: &Value) -> Result<Value, DocumentError> {
    match receipt.get("effect").and_then(|effect| effect.get("board")) {
        Some(board) => Ok(board.clone()),
        None => Err(DocumentError::edit(
            "invalid_input",
            "operation id already used by another kind of request",
        )),
    }
}

impl From<write::Refusal> for DocumentError {
    fn from(refusal: write::Refusal) -> Self {
        match refusal.code {
            "broken" => DocumentError::Unknown(refusal.message),
            code => DocumentError::Edit {
                code: code.to_owned(),
                message: refusal.message,
                details: refusal.details,
            },
        }
    }
}

/// The receipt of a board edit (`agent_operations`): kind `edit_document`
/// (the kinds the table takes), effect `edited` on the canvas, with the
/// answer as `board`. The canvas's workspace is named only once the canvas
/// is shared with it (Go's `canvasInfo.place`): a private canvas's edits are
/// no workspace's activity. No Undo (D14).
async fn receipt<C: deadpool_postgres::GenericClient>(
    client: &C,
    request: &EditRequest,
    answer: Value,
) -> Result<note_store::AgentReceipt, DocumentError> {
    let row = client
        .query_opt(
            "SELECT title, canvas_workspace_id, canvas_shared FROM materials WHERE id=$1",
            &[&request.material_id],
        )
        .await?;
    let (title, workspace) = match &row {
        Some(row) => (
            row.get::<_, String>("title"),
            row.get::<_, Option<String>>("canvas_workspace_id")
                .filter(|_| row.get::<_, bool>("canvas_shared")),
        ),
        None => (String::new(), None),
    };
    let operation = &request.operation;
    let given = |value: &Option<String>| value.clone().filter(|value| !value.is_empty());
    Ok(note_store::AgentReceipt {
        id: operation.id.clone(),
        kind: "edit_document",
        tool_version: operation.tool_version.unwrap_or(1) as i32,
        request_hash: operation.request_hash.clone(),
        actor: request.actor_user_id.clone(),
        workspace_id: given(&workspace),
        conversation_id: given(&operation.conversation_id),
        message_id: given(&operation.message_id),
        call_id: given(&operation.call_id),
        effect: json!({
            "operation": "edited",
            "operationId": operation.id,
            "resource": {
                "id": request.material_id,
                "kind": "material",
                "materialKind": "canvas",
                "title": title,
                "workspaceId": workspace.unwrap_or_default(),
            },
            "board": answer,
        }),
        undo_of: None,
        provenance: None,
        held: None,
    })
}

/// `/internal/boards/edit` (§6.4): write access, the ops applied to the
/// loaded board room's state, else the stored board's, the update admitted
/// by the room as an agent edit, the room loaded for it if need be (one load
/// a call: a closed canvas's edit is computed on its stored board). A pooled
/// connection is held for the receipt checks and the admission only, never
/// through the compute, as `edit_in_room` holds one.
///
/// The canvas's turn (`App::board_edits`) is held from before the receipt
/// checks to the admission's answer: an edit's snapshot is taken after the
/// edit before it was admitted, so its id and seen checks see that edit
/// (Yjs would keep one of two maps added under one id, and both calls would
/// answer theirs). A person's updates meanwhile are not waited for: the
/// seen of each record an op names covers them. The turn is taken before
/// the operation's lock and the board work permit, and only here: nothing
/// holding either waits for a turn.
pub async fn edit(app: &Shared, request: &EditRequest) -> Result<Value, DocumentError> {
    let ops = write::parse_ops(&request.ops)?;
    let _turn = app.board_edits.take(&request.material_id).await;
    let room = board_room(app, &request.material_id).await?;
    if app.evictions.blocks(&room, false) {
        return Err(DocumentError::Unavailable(ROOM_RESET));
    }
    let actor = request.actor_user_id.as_str();
    let operation = Operation {
        id: request.operation.id.clone(),
        request_hash: request.operation.request_hash.clone(),
        tool_version: request.operation.tool_version,
        conversation_id: request.operation.conversation_id.clone(),
        message_id: request.operation.message_id.clone(),
        call_id: request.operation.call_id.clone(),
    };
    let mut taken = {
        let mut client = app
            .db
            .get()
            .await
            .map_err(|error| DocumentError::Unknown(error.to_string()))?;
        let tx = client.transaction().await?;
        if let Some(known) = crate::edits::known(app, &tx, &room, &operation, (None, actor)).await?
        {
            return answer_of(&known);
        }
        access::assert_access(&tx, &request.material_id, actor, Access::Write).await?;
        let assigned = crate::edits::assigned_ids(&tx, &request.material_id).await?;
        tx.commit().await?;
        assigned
    };
    // A closed canvas's edit is computed on its stored board (or the first
    // state of one never opened); the admission loads its room.
    let state = match live_board(app, &room).await? {
        Some((state, _)) => {
            taken.extend(crate::edits::live_ids(app, &room).await);
            state
        }
        None => stored_board(app, &request.material_id).await?.0,
    };
    let work = agent_work(app, &room, &state).await?;
    let edited = tokio::task::spawn_blocking(move || -> Result<write::Edited, DocumentError> {
        let _work = work;
        let doc = scratch(&state, &taken).map_err(DocumentError::Unknown)?;
        drop(state);
        Ok(write::apply(
            &doc,
            &ops,
            rules::Board::Workspace,
            &mut rand::rng(),
        )?)
    })
    .await
    .map_err(|error| DocumentError::Unknown(error.to_string()))?
    .and_then(|edited| {
        if edited
            .update
            .as_ref()
            .is_some_and(|update| update.len() > ydoc::MAX_UPDATE_BYTES)
        {
            Err(DocumentError::Quota(UPDATE_TOO_LARGE.into()))
        } else {
            Ok(edited)
        }
    });
    let edited = match edited {
        Ok(edited) => edited,
        Err(refusal) => {
            return match crate::edits::refused_unless_known(
                app,
                &room,
                &operation,
                (None, actor),
                refusal,
            )
            .await?
            {
                Some(known) => answer_of(&known),
                None => Err(DocumentError::Unavailable(ROOM_RESET)),
            };
        }
    };
    let mut client = app
        .db
        .get()
        .await
        .map_err(|error| DocumentError::Unknown(error.to_string()))?;
    let tx = client.transaction().await?;
    if let Some(known) = crate::edits::known(app, &tx, &room, &operation, (None, actor)).await? {
        return answer_of(&known);
    }
    // The actor's role again: it may have gone during the compute (Q634).
    access::assert_access(&tx, &request.material_id, actor, Access::Write).await?;
    let receipt = receipt(&tx, request, edited.answer).await?;
    let update = edited.update;
    let answered = crate::edits::admit(app, &room, Some(actor), |reply| AgentEdit {
        actor: actor.to_owned(),
        receipt,
        step: None,
        update,
        keys: None,
        reply,
    })
    .await?;
    tx.commit().await?;
    match answered {
        Some((receipt, _)) => answer_of(&receipt),
        None => Err(DocumentError::Unavailable(ROOM_RESET)),
    }
}

/// What the board work permits name a question's canvas by: it has no room.
pub(crate) const QUESTION_WORK: &str = "question-board";

/// An agent's read or edit of a board of `state`, charged 25 times its
/// bytes ([WorkKind::charge]).
async fn agent_work(
    app: &Shared,
    room: &str,
    state: &[Vec<u8>],
) -> Result<(crate::work::Permit, crate::memory::Charge), DocumentError> {
    let bytes = state.iter().map(Vec::len).sum::<usize>() as u64;
    admitted_work(
        app,
        WorkKind::Agent,
        Path::Edit,
        room,
        WorkKind::Agent.charge(bytes),
    )
    .await
}

/// The board work pool's permit for `kind` of work on `room` charged
/// `charge` bytes, then memory's admission of it as a transient
/// (todo-collab-memory.md, rule 3), both held until the work ends. Past
/// collab's share it is refused busy ([crate::edits::MEMORY_BUSY]) with
/// nothing done.
async fn admitted_work(
    app: &Shared,
    kind: WorkKind,
    path: Path,
    room: &str,
    charge: u64,
) -> Result<(crate::work::Permit, crate::memory::Charge), DocumentError> {
    let permit = app.board_work.acquire(kind, room, charge).await;
    let charged = app
        .memory
        .transient(path, room, charge)
        .await
        .map_err(|_| DocumentError::Unavailable(crate::edits::MEMORY_BUSY))?;
    Ok((permit, charged))
}

/// `/internal/boards/question` (Epo 2026-12-08): a quiz or bank question's
/// canvas, worked on as its board JSON alone ([board_json], Epo
/// 2026-12-12), with no room, receipt or access
/// check (Go admits the caller to the quiz or bank and stores the result).
/// With ops they are applied as a canvas edit's are, under the question
/// board's rules (no mind map or card, at most 16 pictures
/// ([server_drawn::pictures]), and everything written inside the answer
/// area, [area]), and the answer carries
/// the whole board after them (`board`, board JSON), the edit's answer
/// (`edited`) and the board's picture (Epo 2026-12-10: every agent write
/// redraws); without, the board is read, and with `picture` drawn. Either way
/// it carries the area, the version and every record. The picture is the
/// picture renderer's, drawn in a child process (`pictures.rs`;
/// `picture::draw`, Done's picture of the board, the
/// parts a board holds locked faded under the rest as in an answer's: a
/// drawn sample answer's board holds its canvas so), WebP lossless up to
/// 400 KiB and lossy at 0.75 past it, base64 (`picture`, with its `width`
/// and `height`); a board it refuses is a [PICTURE_REFUSED] refusal with its
/// message.
async fn question(app: &Shared, request: QuestionRequest) -> Result<Value, DocumentError> {
    let ops = match request.ops.is_empty() {
        true => None,
        false => Some(write::parse_ops(&request.ops)?),
    };
    if request.small && (ops.is_some() || !request.picture || request.board.is_none()) {
        return Err(DocumentError::Invalid(
            "small requires a read-only picture of an existing board".into(),
        ));
    }
    let draw = ops.is_some() || request.picture;
    drop(request.ops);
    let images = question_images(request.images, draw)?;
    // The board's work is an agent's on it, charged on its board JSON's
    // bytes, and the JSON is built into the update the rest works on within
    // it (in time linear in its size, [board_json]); a draw's child is
    // charged at its cap when it starts (`pictures.rs`), after the work is
    // done and its charges dropped.
    let bytes = match &request.board {
        Some(board) => serde_json::to_vec(board)
            .map_err(|error| DocumentError::Unknown(error.to_string()))?
            .len(),
        None => crate::model::BOARD_FIRST_STATE.len(),
    };
    let charge = WorkKind::Agent.charge(bytes as u64);
    let work = admitted_work(app, WorkKind::Agent, Path::Edit, QUESTION_WORK, charge).await?;
    let board = request.board;
    let (mut answer, drawn) = tokio::task::spawn_blocking(move || {
        let _work = work;
        let state = match board {
            Some(board) => board_json::update_of(&board).map_err(unreadable)?,
            None => crate::model::BOARD_FIRST_STATE.to_vec(),
        };
        question_board(state, ops.as_deref(), draw)
    })
    .await
    .map_err(|error| DocumentError::Unknown(error.to_string()))??;
    if let Some(board) = drawn {
        let outcome = if request.small {
            app.pictures.draw_frame(&board, &images, true).await
        } else {
            app.pictures.draw(&board, &images).await
        };
        let picture = match outcome {
            crate::pictures::Outcome::Drawn(picture) => picture,
            crate::pictures::Outcome::Refused(message) => {
                return Err(DocumentError::edit(PICTURE_REFUSED, message));
            }
            crate::pictures::Outcome::Busy => {
                return Err(DocumentError::Unavailable(crate::edits::MEMORY_BUSY));
            }
            crate::pictures::Outcome::Failed(message) => {
                return Err(DocumentError::Unknown(message));
            }
        };
        with_picture(&mut answer, &picture);
    }
    Ok(answer)
}

/// The board's picture in a question answer: the WebP in base64, its width
/// and height.
/// The question route's answer as text, its board written as the browser
/// writes it ([board_json::text]), so a board Go stores is the same text
/// whichever side wrote it.
pub fn question_text(mut answer: Value) -> String {
    let board = answer
        .as_object_mut()
        .and_then(|answer| answer.remove("board"));
    let mut text = answer.to_string();
    if let Some(board) = board {
        text.pop();
        if text.len() > 1 {
            text.push(',');
        }
        text.push_str("\"board\":");
        text.push_str(&board_json::text(&board));
        text.push('}');
    }
    text
}

fn with_picture(answer: &mut Value, picture: &picture::Picture) {
    answer["picture"] = Value::from(BASE64.encode(&picture.webp));
    answer["width"] = Value::from(picture.width);
    answer["height"] = Value::from(picture.height);
}

/// The pictures' files a question request sent, decoded: at most a board's
/// pictures, each within their bytes ([server_drawn]; Go refuses a board
/// past them, naming the picture, before it reads any). Only a draw takes
/// them.
fn question_images(
    sent: HashMap<String, String>,
    draw: bool,
) -> Result<HashMap<String, Vec<u8>>, DocumentError> {
    let refused = |refused: server_drawn::Refused| DocumentError::Invalid(refused.message());
    if !draw && !sent.is_empty() {
        return Err(DocumentError::Invalid(
            "images are sent only with a draw".into(),
        ));
    }
    server_drawn::pictures(sent.len()).map_err(refused)?;
    // In id order, so the same request names the same picture every time.
    let mut sent: Vec<_> = sent.into_iter().collect();
    sent.sort_unstable_by(|(a, _), (b, _)| a.cmp(b));
    let images = sent
        .into_iter()
        .map(|(id, file)| {
            let bytes = BASE64
                .decode(file)
                .map_err(|_| DocumentError::Invalid(format!("picture {id} is not base64")))?;
            server_drawn::picture_bytes(&id, bytes.len()).map_err(refused)?;
            Ok((id, bytes))
        })
        .collect::<Result<HashMap<_, _>, DocumentError>>()?;
    server_drawn::pictures_bytes(images.values().map(Vec::len).sum()).map_err(refused)?;
    Ok(images)
}

/// A board that does not load, with why.
fn unreadable(error: String) -> DocumentError {
    DocumentError::Invalid(format!("the canvas's board does not load: {error}"))
}

/// [question]'s work on the board, a Yjs update built from its board JSON
/// ([board_json::update_of]) or the first state: the blocks root alone, its
/// types nested at most a room's depth. After ops the board comes back as
/// board JSON; with `draw` the board as it stands comes back too, as an
/// update, for its picture.
fn question_board(
    state: Vec<u8>,
    ops: Option<&[write::Op]>,
    draw: bool,
) -> Result<(Value, Option<Vec<u8>>), DocumentError> {
    let doc = scratch(&[state], &HashSet::new()).map_err(unreadable)?;
    let edited = match ops {
        Some(ops) => Some(write::apply(
            &doc,
            ops,
            rules::Board::Question,
            &mut rand::rng(),
        )?),
        None => None,
    };
    let txn = doc.transact();
    let layout = records::layout(&txn).map_err(unreadable)?;
    let read = records::read(&txn).map_err(unreadable)?;
    let mut out = json!({
        "area": area::Area::of(&txn, &layout).json(),
        "version": read.version,
        "bounds": read.bounds(),
        "count": read.records.len(),
        "records": read.records.iter().map(|found| found.record.clone()).collect::<Vec<_>>(),
    });
    let board =
        (edited.is_some() || draw).then(|| txn.encode_state_as_update_v1(&StateVector::default()));
    if let Some(edited) = edited {
        out["board"] = board_json::json_of(&txn).map_err(unreadable)?;
        out["edited"] = edited.answer;
    }
    Ok((out, board.filter(|_| draw)))
}

/// A working copy of the board's `state` under a client id it names nowhere
/// and no user holds (`taken`): the edit's writes are its own.
fn scratch(state: &[Vec<u8>], taken: &HashSet<u64>) -> Result<yrs::Doc, String> {
    let stored = ydoc::Stored::decode(
        state.first().map_or(&[][..], Vec::as_slice),
        state.get(1..).unwrap_or_default(),
    )
    .map_err(|error| error.to_string())?;
    let named = stored.clients();
    let doc = loop {
        let doc = ydoc::scratch_doc();
        let client = doc.client_id().get();
        if !named.contains(&client) && !taken.contains(&client) {
            break doc;
        }
    };
    stored.replay(&doc).map_err(|error| error.to_string())?;
    // An id the state names through a deletion alone stays out too.
    debug_assert_eq!(doc.transact().state_vector().get(&doc.client_id()), 0);
    Ok(doc)
}

#[cfg(test)]
mod tests;
