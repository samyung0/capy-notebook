//! The gateway's internal document routes (`server.ts` handleDocumentRequest,
//! handleServiceCommandRequest, handleMarkdownRequest): direct AI edits of a
//! material or a source, their Undo, the inspect view, the replace-block
//! command and agent markdown.
//!
//! An agent edit, Undo or Redo of a material or source whose room is loaded
//! is admitted by that room like a person's edit (Q402): computed on the
//! room's snapshot outside its task, admitted in its queue, answered at
//! admission with its receipt and Undo payload, its receipt and held
//! deletions written by the room's store, which starts at once (Q403). A
//! quiz's two rooms admit it together, the one not loaded loaded for it.
//! Agent edits are never forwarded between instances: one collaboration
//! process runs per environment (Q400, Q403), so a room not loaded here is
//! loaded nowhere.
//!
//! With no room loaded the edit runs on the stored document under the
//! material lock and commits its row with the receipt in one transaction,
//! and no room is opened for it (the no-room line). Right before it commits
//! it looks again: a room that opened meanwhile admits it instead, as above
//! (Q826 A), and a room loading from then on waits for the commit (a
//! material's on its lock, a source's on [sources::Sources::load]) and loads
//! the row, which it also hears as a service edit (DESIGN.md 3.2).
//! Every edit returns its Undo payload (`ydoc::undo`, Epo 2026-10-21 and
//! 2026-10-22), which the chat keeps for 24 h and sends back: the Undo (and
//! Redo) is written exactly as an edit is.

use std::collections::{BTreeMap, HashSet};
use std::time::Duration;

use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64;
use notes::edit::{DocumentCommand, EditError, EditOutcome};
use serde::Deserialize;
use serde_json::{Value, json};
use sources::pool::{Largest, Measured, Pooled};
use tokio::sync::oneshot;
use ydoc::undo::Captured;
use yrs::updates::decoder::Decode;
use yrs::{ReadTxn, Snapshot, StateVector, Transact, WriteTxn};

use crate::access::{self, AccessError};
use crate::app::Shared;
use crate::auth::RoomName;
use crate::markers;
use crate::model::Model;
use crate::note_store;
use crate::observe;
use crate::projection;
use crate::room::{AgentAnswer, AgentEdit, AgentStep, RoomCmd, ServiceEdit};
/// How long a live room may take to hand over its state.
const SNAPSHOT_WAIT: Duration = Duration::from_secs(10);

/// Why a document request failed, as the gateway reads it.
#[derive(Debug)]
pub enum DocumentError {
    /// 400: the request itself.
    Invalid(String),
    /// 409 with the edit's code (`stale_target`, `unavailable_target`, ...)
    /// and, for a missed target, what it looks like now (passed through to
    /// the agent by the gateway).
    Edit {
        code: String,
        message: String,
        details: Option<Value>,
    },
    /// 403 `lifecycle_rejected`: the actor or the owner may not change it.
    Lifecycle(String),
    /// 422 `quota_rejected`: a shape bound.
    Quota(String),
    /// A source refusal: its status, its code by status.
    Source { status: u16, message: String },
    /// 503 `unavailable_target`: the room is being reset, or a loaded room
    /// did not take the edit in time (Q826 A); 503 `collaboration_busy` for
    /// [MEMORY_BUSY]. The edit was refused before anything applied, so the
    /// outcome is known and the caller may retry; logged, not reported.
    Unavailable(&'static str),
    /// 503 `outcome_unknown` (reported).
    Unknown(String),
}

/// An edit's refusal while its room is reset or discarded ([DocumentError::Unavailable]).
pub const ROOM_RESET: &str = "collaboration room is being reset";

/// An edit, or an agent's board work, refused for memory
/// (todo-collab-memory.md, admission): a room it loads or a no-room write's
/// document would pass collab's share. Nothing was applied: 503
/// `collaboration_busy`, which the gateway gives the agent as busy. Logged
/// and counted, not reported ([DocumentError::Unavailable]).
pub const MEMORY_BUSY: &str = "collaboration server busy; nothing was applied";

/// Admits a whole document built with no room (review N4), estimated as a
/// room load from the `bytes` it read and counted until the build ends
/// ([crate::memory::Charge::blocking]). A no-room agent edit is a room load
/// (rule 1); a `short` build (an agent's read, a replace-block command, an
/// Undo or Redo's replay) is short-lived work that may use the reserve
/// (rule 3, Epo 2026-12-11). Refused, it is counted as an agent's edit and
/// answered [MEMORY_BUSY].
async fn admit_build(
    app: &Shared,
    room: &str,
    bytes: usize,
    short: bool,
) -> Result<crate::memory::Charge, DocumentError> {
    let estimate = crate::memory::load_estimate(false, bytes as u64);
    let admitted = match short {
        true => {
            app.memory
                .transient(crate::memory::Path::Edit, room, estimate)
                .await
        }
        false => app.memory.load(room, estimate).await.inspect_err(|_| {
            app.memory.refused(crate::memory::Path::Edit);
        }),
    };
    admitted.map_err(|_| DocumentError::Unavailable(MEMORY_BUSY))
}

/// A document's stored bytes: its base and rows.
fn stored_len(base: &[u8], rows: &[Vec<u8>]) -> usize {
    base.len() + rows.iter().map(Vec::len).sum::<usize>()
}

/// An agent edit, Undo or Redo refused while its room's saves fail (Q456),
/// before anything applied: an edit as `saves_failing`, which the agent's
/// tool tells the model not to retry this turn; an Undo or Redo as
/// `unavailable_target`, which keeps its button for later.
pub(crate) fn saves_failing(undo: bool) -> DocumentError {
    let message = "the document's saves are failing; nothing was applied";
    DocumentError::edit(
        if undo {
            "unavailable_target"
        } else {
            "saves_failing"
        },
        message,
    )
}
/// A write whose update is over `ydoc::MAX_UPDATE_BYTES` (Epo 2026-10-18),
/// refused before anything commits: the agent's `quota_rejected` reason, the
/// replace-block command's 413.
pub const UPDATE_TOO_LARGE: &str = "update_size_exceeded";

/// Whether any of an edit's writes, as stored or as sent to the live room,
/// is over the update cap.
fn over_update_cap(writes: &[Write]) -> bool {
    writes.iter().any(|write| {
        write.row.len() > ydoc::MAX_UPDATE_BYTES
            || write
                .live_update
                .as_ref()
                .is_some_and(|update| update.len() > ydoc::MAX_UPDATE_BYTES)
    })
}

impl DocumentError {
    pub fn status_and_body(&self) -> (u16, Value) {
        match self {
            DocumentError::Invalid(message) => {
                (400, json!({ "code": "invalid_input", "message": message }))
            }
            DocumentError::Edit {
                code,
                message,
                details,
            } => {
                let mut body = json!({ "code": code, "message": message });
                if let Some(details) = details {
                    body["details"] = details.clone();
                }
                (409, body)
            }
            DocumentError::Lifecycle(message) => (
                403,
                json!({ "code": "lifecycle_rejected", "message": message }),
            ),
            DocumentError::Quota(message) => {
                (422, json!({ "code": "quota_rejected", "message": message }))
            }
            DocumentError::Source { status, message } => {
                let code = match status {
                    409 => "stale_target",
                    423 => "office_editing_paused",
                    _ => "unavailable_target",
                };
                (*status, json!({ "code": code, "message": message }))
            }
            DocumentError::Unavailable(message) if *message == MEMORY_BUSY => (
                503,
                json!({ "code": "collaboration_busy", "message": message }),
            ),
            DocumentError::Unavailable(message) => (
                503,
                json!({ "code": "unavailable_target", "message": message }),
            ),
            DocumentError::Unknown(_) => (
                503,
                json!({ "code": "outcome_unknown", "message": "document edit failed" }),
            ),
        }
    }

    /// What went wrong, for the report of an unknown outcome.
    pub fn message(&self) -> &str {
        match self {
            DocumentError::Invalid(message)
            | DocumentError::Lifecycle(message)
            | DocumentError::Quota(message)
            | DocumentError::Unknown(message) => message,
            DocumentError::Edit { message, .. } | DocumentError::Source { message, .. } => message,
            DocumentError::Unavailable(message) => message,
        }
    }

    pub(crate) fn edit(code: &str, message: impl Into<String>) -> Self {
        DocumentError::Edit {
            code: code.to_owned(),
            message: message.into(),
            details: None,
        }
    }
}

impl From<EditError> for DocumentError {
    fn from(error: EditError) -> Self {
        match error {
            EditError::Edit {
                code,
                message,
                details,
            } => DocumentError::Edit {
                code: serde_json::to_value(code)
                    .ok()
                    .and_then(|code| code.as_str().map(str::to_owned))
                    .unwrap_or_else(|| "invalid_input".into()),
                message,
                details,
            },
            other => DocumentError::Unknown(other.to_string()),
        }
    }
}

impl From<AccessError> for DocumentError {
    fn from(error: AccessError) -> Self {
        match error {
            AccessError::Database(message) => DocumentError::Unknown(message),
            other => DocumentError::Lifecycle(other.to_string()),
        }
    }
}

impl From<note_store::StoreError> for DocumentError {
    fn from(error: note_store::StoreError) -> Self {
        match error {
            note_store::StoreError::Access(error) => error.into(),
            note_store::StoreError::Limit { code, .. } => {
                DocumentError::Quota(code.as_str().into())
            }
            other => DocumentError::Unknown(other.to_string()),
        }
    }
}

impl From<tokio_postgres::Error> for DocumentError {
    fn from(error: tokio_postgres::Error) -> Self {
        DocumentError::Unknown(error.to_string())
    }
}

impl From<sources::SourceError> for DocumentError {
    fn from(error: sources::SourceError) -> Self {
        match error {
            sources::SourceError::Edit {
                code,
                message,
                details,
            } => DocumentError::Edit {
                code,
                message,
                details,
            },
            sources::SourceError::Request {
                status, message, ..
            } => DocumentError::Source { status, message },
            other => DocumentError::Unknown(other.to_string()),
        }
    }
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Target {
    pub id: String,
    pub kind: String,
}

/// `DocumentRequest`.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DocumentRequest {
    pub actor_user_id: String,
    #[serde(default)]
    pub commands: Vec<Value>,
    /// An agent's scoped Office read (`inspect_office_document`).
    pub office: Option<Value>,
    pub operation: Option<Operation>,
    pub provenance: Option<Value>,
    pub room: Option<String>,
    pub target: Target,
    /// `/internal/documents/undo`: the Undo (or Redo) payload sent back.
    pub undo: Option<UndoPayload>,
    /// `/internal/documents/undo`: the step it reverses, which its receipt
    /// names (`agent_operations.undo_of`) in the write's transaction (r1 M2).
    pub undo_of: Option<String>,
}

#[derive(Clone, Debug, Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Operation {
    pub id: String,
    pub request_hash: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_version: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conversation_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub call_id: Option<String>,
}

/// An Undo payload as this server builds it and takes it back (Epo
/// 2026-10-21): per document the write changed ("content", a quiz's "keys",
/// a source's "source"), the update that reverses it, base64, the lineage it
/// was made in (a material's room schema, a source's epoch) and its agent
/// edit's time. Never stored here: the gateway signs it and the chat keeps it
/// for a day.
#[derive(Clone, Debug, Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UndoPayload {
    pub epoch: i64,
    /// Unix seconds of its agent edit (an Undo's Redo keeps it): offered
    /// until 24 h after (`ydoc::undo::expired`, Q385, r1 L4).
    pub issued_at: i64,
    pub updates: BTreeMap<String, String>,
}

/// A material document's name in a payload.
fn doc_name(doc: note_store::Doc) -> &'static str {
    match doc {
        note_store::Doc::Content => "content",
        note_store::Doc::Keys => "keys",
    }
}

impl UndoPayload {
    fn of(epoch: i64, issued_at: i64, updates: Vec<(note_store::Doc, Vec<u8>)>) -> Self {
        UndoPayload {
            epoch,
            issued_at,
            updates: updates
                .into_iter()
                .map(|(doc, update)| (doc_name(doc).to_owned(), BASE64.encode(update)))
                .collect(),
        }
    }

    /// The updates' bytes by document name; refused when one does not decode
    /// or all together pass the 8 MiB update cap (what an Undo may send).
    fn bytes(&self) -> Result<Vec<(&str, Vec<u8>)>, DocumentError> {
        let mut out = Vec::new();
        let mut total = 0usize;
        for (name, update) in &self.updates {
            let bytes = BASE64
                .decode(update)
                .map_err(|_| DocumentError::Invalid("invalid undo payload".into()))?;
            total = total.saturating_add(bytes.len());
            out.push((name.as_str(), bytes));
        }
        if total > ydoc::MAX_UPDATE_BYTES {
            return Err(undo_unavailable("this edit is too large to undo"));
        }
        Ok(out)
    }

    /// A material's updates by document; a name it does not have is
    /// invalid.
    fn material(
        &self,
        docs: &[note_store::Doc],
    ) -> Result<Vec<(note_store::Doc, Vec<u8>)>, DocumentError> {
        let invalid = || DocumentError::Invalid("invalid undo payload".into());
        let mut out = Vec::new();
        for (name, bytes) in self.bytes()? {
            let doc = docs
                .iter()
                .copied()
                .find(|doc| doc_name(*doc) == name)
                .ok_or_else(invalid)?;
            out.push((doc, bytes));
        }
        if out.is_empty() {
            return Err(invalid());
        }
        Ok(out)
    }
}

/// The Undo ref an agent step's receipt carries: offered until 24 h after
/// its agent edit (`issued_at`), when the chat hides it (Q385).
fn undo_ref(operation_id: &str, issued_at: i64) -> Value {
    let until = std::time::UNIX_EPOCH
        + Duration::from_secs(issued_at.max(0) as u64)
        + ydoc::undo::OFFERED_FOR;
    json!({
        "operationId": operation_id,
        "status": "available",
        "expiresAt": observe::iso(until),
    })
}

/// The time of an agent edit whose payload says `issued_at`.
fn edited_at(issued_at: i64) -> std::time::SystemTime {
    std::time::UNIX_EPOCH + Duration::from_secs(issued_at.max(0) as u64)
}

/// An Undo's refusal when its write would pass a size limit (r1 L2): the
/// same for a note as for a source.
pub(crate) const UNDO_TOO_LARGE: &str = "this edit is too large to undo";

fn parse<T: serde::de::DeserializeOwned>(value: Value, what: &str) -> Result<T, DocumentError> {
    serde_json::from_value(value)
        .map_err(|error| DocumentError::edit("invalid_input", format!("invalid {what}: {error}")))
}

/// The material room a request names (its material and lineage).
fn material_room(request: &DocumentRequest) -> Result<(String, String, i64), DocumentError> {
    let room = request
        .room
        .clone()
        .ok_or_else(|| DocumentError::edit("invalid_input", "room is required"))?;
    match RoomName::parse(&room) {
        Some(RoomName::Material {
            material_id,
            schema,
            keys: false,
        }) => Ok((room, material_id, schema)),
        _ => Err(DocumentError::edit(
            "invalid_input",
            "invalid material room",
        )),
    }
}

/// Why no agent tool, command or detailed read reaches a canvas: its board
/// is written and read by its editors' own tabs alone. Every route answers
/// it 409 `unsupported_operation`, unreported: the refusal is permanent and
/// the caller's to avoid.
pub const CANVAS_REFUSED: &str = "a canvas's board is edited only in its editor";

/// Whether the material is a canvas, read before any of its rooms or rows is
/// touched.
async fn is_canvas(app: &Shared, material_id: &str) -> Result<bool, DocumentError> {
    let client = app
        .db
        .get()
        .await
        .map_err(|error| DocumentError::Unknown(error.to_string()))?;
    let found = client
        .query_opt(
            "SELECT 1 FROM materials WHERE id=$1 AND kind='canvas'",
            &[&material_id],
        )
        .await?;
    Ok(found.is_some())
}

/// `inspectMaterialDocument`: the blocks as the editors see them now, the
/// stored document with this replica's live rooms merged in (unsaved
/// typing), as an edit reads it; no room load, no bootstrap write.
pub async fn inspect_material(
    app: &Shared,
    request: &DocumentRequest,
) -> Result<Value, DocumentError> {
    let (_, material_id, schema) = material_room(request)?;
    if is_canvas(app, &material_id).await? {
        return Err(DocumentError::edit("unsupported_operation", CANVAS_REFUSED));
    }
    let blocks = material_blocks(app, &material_id, schema).await?;
    Ok(json!({ "blocks": blocks, "roomSchema": schema }))
}

/// A material's blocks in the room of `schema`, as [inspect_material] shows
/// them.
async fn material_blocks(
    app: &Shared,
    material_id: &str,
    schema: i64,
) -> Result<Vec<notes::edit::InspectedBlock>, DocumentError> {
    let room = format!("material:{material_id}:schema:{schema}");
    let mut pooled = Pooled::new(
        app.db
            .get()
            .await
            .map_err(|error| DocumentError::Unknown(error.to_string()))?,
    );
    let (client, largest) = pooled.parts();
    // One snapshot of the base and its rows (a fold may commit between them).
    let tx = client
        .build_transaction()
        .isolation_level(tokio_postgres::IsolationLevel::RepeatableRead)
        .start()
        .await?;
    let found = tx
        .query(
            "SELECT d.state, d.room_schema, m.kind FROM material_yjs_documents d
             JOIN materials m ON m.id=d.material_id WHERE d.material_id=$1",
            &[&material_id],
        )
        .await?;
    let stored = !found.is_empty();
    let mut kind = found
        .first()
        .map(|row| row.get::<_, String>("kind"))
        .unwrap_or_default();
    let mut keys: Option<(Vec<u8>, Vec<Vec<u8>>)> = None;
    let (base, mut rows) = match found.first() {
        Some(row) => {
            largest.note(row.get::<_, &[u8]>("state").len());
            if i64::from(row.get::<_, i32>("room_schema")) != schema {
                let _ = tx.rollback().await;
                return Err(DocumentError::edit(
                    "stale_target",
                    "the material was rebuilt since it was opened",
                ));
            }
            let rows: Vec<Vec<u8>> = note_store::rows(&tx, material_id, None)
                .await?
                .into_iter()
                .map(|(_, row)| row)
                .collect();
            largest.note(note_store::longest(&rows));
            if kind == "quiz" {
                keys = Some(quiz_keys(&tx, material_id, largest).await?);
            }
            (row.get::<_, Vec<u8>>("state"), rows)
        }
        None => {
            let found = tx
                .query(
                    "SELECT content, kind FROM materials WHERE id=$1 AND trashed_at IS NULL",
                    &[&material_id],
                )
                .await?;
            let Some(row) = found.first() else {
                return Err(DocumentError::edit(
                    "unavailable_target",
                    "material not found",
                ));
            };
            kind = row.get("kind");
            // Its content, read: the states built from it never cross the
            // connection.
            let content: Measured<Value> = row.get("content");
            largest.note(content.bytes);
            let Ok(value) = note_store::envelope_value(&content.value) else {
                let _ = tx.rollback().await;
                return Err(DocumentError::edit(
                    "unavailable_target",
                    "material content is not a valid Plate envelope",
                ));
            };
            if kind == "quiz" {
                let (content, quiz_keys) = items::quiz::states_from_value(value, 0);
                keys = Some((quiz_keys, Vec::new()));
                (content, Vec::new())
            } else {
                (Model::of(&kind).state_from_value(value), Vec::new())
            }
        }
    };
    tx.commit().await?;
    drop(pooled);
    // A live room's state replays after the rows. A room stores its document
    // when it loads, so only a stored one can have a room; with none loaded,
    // this reads nothing more.
    if stored {
        rows.extend(live_state(app, &room).await?);
        if let Some((_, key_rows)) = &mut keys {
            let keys_room = format!("keys:{material_id}:schema:{schema}");
            key_rows.extend(live_state(app, &keys_room).await?);
        }
    }
    let bytes = stored_len(&base, &rows)
        + keys
            .as_ref()
            .map_or(0, |(base, rows)| stored_len(base, rows));
    let reading = admit_build(app, &room, bytes, true).await?;
    let blocks = reading.blocking(move || -> Result<_, DocumentError> {
        let doc = ydoc::scratch_doc();
        ydoc::replay(&doc, &base, &rows)
            .map_err(|error| DocumentError::Unknown(error.to_string()))?;
        // A live item reads as the Plate value it projects to; a quiz as
        // every question with its keys (its editors' view, incomplete ones
        // too).
        let doc = match Model::of(&kind) {
            Model::Note => doc,
            model => {
                let value = match &keys {
                    Some((base, rows)) => {
                        let keys = ydoc::scratch_doc();
                        ydoc::replay(&keys, base, rows)
                            .map_err(|error| DocumentError::Unknown(error.to_string()))?;
                        items::quiz::editor_value(&doc.transact(), &keys.transact())
                    }
                    None => model
                        .value(&doc.transact())
                        .map_err(DocumentError::Unknown)?,
                };
                let plate = ydoc::scratch_doc();
                ydoc::replay(
                    &plate,
                    &notes::slate_yjs::state_from_value(&value, 0),
                    &[] as &[Vec<u8>],
                )
                .map_err(|error| DocumentError::Unknown(error.to_string()))?;
                plate
            }
        };
        Ok(notes::edit::inspect_material(&doc.transact())?)
    });
    let blocks = blocks
        .await
        .map_err(|error| DocumentError::Unknown(error.to_string()))?;
    crate::trim::give_back();
    blocks
}

/// Q403, Q417: a note room's content as its projection would store it, for
/// a detailed read of the note (inspect_document), only when the room is
/// loaded here (one process holds every room) and holds edits its projected
/// content lacks; else none, and the read uses the stored content. One room
/// per request, so no answer nears the API's answer cap. A loaded canvas's
/// board is refused ([CANVAS_REFUSED]); one not loaded is none like any
/// room this process does not hold, as telling it from a note would cost
/// every note's read a query.
pub async fn live_note(app: &Shared, room: &str) -> Result<Value, DocumentError> {
    let none = json!({ "content": null });
    if !matches!(
        RoomName::parse(room),
        Some(RoomName::Material { keys: false, .. })
    ) {
        return Ok(none);
    }
    let Some(handle) = app.rooms.get(room) else {
        return Ok(none);
    };
    let (reply, answer) = oneshot::channel();
    if handle.tx.send(RoomCmd::LiveNote(reply)).await.is_err() {
        return Ok(none);
    }
    let state = match tokio::time::timeout(SNAPSHOT_WAIT, answer).await {
        Ok(Ok(Ok(Some(state)))) => state,
        Ok(Ok(Err(crate::room::IsBoard))) => {
            return Err(DocumentError::edit("unsupported_operation", CANVAS_REFUSED));
        }
        _ => return Ok(none),
    };
    let value = tokio::task::spawn_blocking(move || {
        let doc = ydoc::scratch_doc();
        ydoc::replay(&doc, &state, &[] as &[Vec<u8>]).map_err(|error| error.to_string())?;
        Model::Note.value(&doc.transact())
    })
    .await
    .map_err(|error| DocumentError::Unknown(error.to_string()))?
    .map_err(DocumentError::Unknown)?;
    Ok(json!({ "content": { "schemaVersion": 1, "value": value } }))
}

/// This instance's live copy of `room`, when it has the room loaded (none
/// for a room it does not hold or that does not answer in time, whose
/// callers read the stored state). A canvas's board room has none to give
/// and is refused ([CANVAS_REFUSED]), never taken for a room not loaded.
pub(crate) async fn live_state(app: &Shared, room: &str) -> Result<Option<Vec<u8>>, DocumentError> {
    let Some(handle) = app.rooms.get(room) else {
        return Ok(None);
    };
    let (reply, answer) = oneshot::channel();
    if handle.tx.send(RoomCmd::Snapshot(reply)).await.is_err() {
        return Ok(None);
    }
    match tokio::time::timeout(SNAPSHOT_WAIT, answer).await {
        Ok(Ok(Ok(state))) => Ok(Some(state)),
        Ok(Ok(Err(crate::room::IsBoard))) => {
            Err(DocumentError::edit("unsupported_operation", CANVAS_REFUSED))
        }
        _ => Ok(None),
    }
}

/// [live_state] of a source room, for the source crate's reads, which take
/// a copy or none. A source room holds a document, never a board: a board's
/// refusal here is reported and answers none.
pub(crate) async fn live_source(app: &Shared, room: &str) -> Option<Vec<u8>> {
    live_state(app, room).await.unwrap_or_else(|_| {
        observe::capture(
            "a source room holds a board, so its live copy was refused",
            None,
            &[("room", room), ("stage", "live_source")],
        );
        None
    })
}

/// The client ids bound to a loaded room's live channels (r2 N7): a
/// session's id is unrecorded until its first write, and a scratch id avoids
/// it too. An unloaded room has none.
pub(crate) async fn live_ids(app: &Shared, room: &str) -> HashSet<u64> {
    let Some(handle) = app.rooms.get(room) else {
        return HashSet::new();
    };
    let (reply, answer) = oneshot::channel();
    if handle.tx.send(RoomCmd::LiveIds(reply)).await.is_err() {
        return HashSet::new();
    }
    match tokio::time::timeout(SNAPSHOT_WAIT, answer).await {
        Ok(Ok(live)) => live,
        _ => HashSet::new(),
    }
}

/// One document a server edit changed: its row, the cover it makes, what
/// its live room lacks of it.
struct Write {
    doc: note_store::Doc,
    row: Vec<u8>,
    durable: ydoc::Durable,
    live_update: Option<Vec<u8>>,
}

/// What a server write of a material applies: the agent's commands, or an
/// Undo payload sent back (Epo 2026-10-21), its update per document.
#[derive(Clone)]
enum Change {
    Commands(Vec<DocumentCommand>),
    Undo(Vec<(note_store::Doc, Vec<u8>)>),
}

/// What an edit computed on its isolated documents.
struct Computed {
    /// One per changed document (a quiz may change both). None for an Undo
    /// payload applied before.
    writes: Vec<Write>,
    value: Vec<Value>,
    /// A quiz: every editor asset its documents reference (REVIEW1 S4).
    asset_ids: Option<Vec<String>>,
    outcome: EditOutcome,
    /// The payload that reverses this write, by document: an edit's Undo, an
    /// Undo's Redo ([undo_payload]).
    undo: Option<Vec<(note_store::Doc, Vec<u8>)>>,
    /// What a note's write deleted, held for its payloads (Q390; notes only,
    /// Q274).
    held: Option<yrs::IdSet>,
    /// The write holds asset or `material_ref` ids: a note's children pass
    /// runs for it (the no-room line).
    children: bool,
}

/// What an edit's Undo may send (`sources::undo_cost`, Epo 2026-10-21): its
/// commands read against the documents as they were (a quiz: both).
fn undo_cost(commands: &[DocumentCommand], before: &[&[Value]]) -> usize {
    commands
        .iter()
        .map(|command| sources::undo_cost::document(command, |id| touched(before, id)))
        .fold(0, usize::saturating_add)
}

/// The JSON size of the nodes with id `id` in `documents` (a quiz question
/// has one in each of its documents).
fn touched(documents: &[&[Value]], id: &str) -> usize {
    fn size(value: &Value, id: &str) -> usize {
        match value {
            Value::Object(map) if map.get("id").and_then(Value::as_str) == Some(id) => {
                serde_json::to_string(value).map_or(0, |json| json.len())
            }
            Value::Object(map) => map.values().map(|value| size(value, id)).sum(),
            Value::Array(values) => values.iter().map(|value| size(value, id)).sum(),
            _ => 0,
        }
    }
    documents
        .iter()
        .flat_map(|nodes| nodes.iter())
        .map(|node| size(node, id))
        .sum()
}

/// The payload reversing a write: each changed document's revert, made on
/// its working copy after its write was encoded (`ydoc::undo::payload`).
/// None when nothing reverts, or past the 8 MiB update cap in all.
fn undo_payload(
    parts: Vec<(note_store::Doc, &yrs::Doc, Captured)>,
) -> Option<Vec<(note_store::Doc, Vec<u8>)>> {
    let updates: Vec<_> = parts
        .into_iter()
        .filter_map(|(name, doc, captured)| Some((name, ydoc::undo::payload(doc, captured)?)))
        .collect();
    let total: usize = updates.iter().map(|(_, update)| update.len()).sum();
    (!updates.is_empty() && total <= ydoc::MAX_UPDATE_BYTES).then_some(updates)
}

/// A payload sent back, applied to `doc` (`ydoc::undo::apply_payload`): the
/// change it made, or None when it was applied before. Refused when nothing
/// of the edit is left or it names items this document does not hold.
fn sent_back(doc: &yrs::Doc, update: &[u8]) -> Result<Option<Captured>, DocumentError> {
    let update =
        ydoc::decode(update).map_err(|_| DocumentError::Invalid("invalid undo payload".into()))?;
    match ydoc::undo::apply_payload(doc, update).map_err(|_| undo_unavailable(UNDO_GONE))? {
        ydoc::undo::Applied::Changed(change) => Ok(Some(change)),
        ydoc::undo::Applied::Before => Ok(None),
        ydoc::undo::Applied::Nothing => {
            Err(undo_unavailable("nothing of this edit is left to undo"))
        }
        ydoc::undo::Applied::Unheld => Err(undo_unavailable(UNDO_GONE)),
    }
}

/// A document for a server edit: the durable state, then the live room
/// merged in, under a client the stored document does not hold.
struct Scratch {
    doc: yrs::Doc,
    durable: ydoc::Durable,
    live: Option<StateVector>,
    /// Inserts and deletions both: an edit that only removes moves no state
    /// vector.
    before: Snapshot,
    /// Made from a loaded room's snapshot (Q402): its write is the change
    /// that room admits, which leaves the room's live markers alone.
    on_room: bool,
}

impl Scratch {
    fn new(
        base: &[u8],
        rows: &[Vec<u8>],
        live: Option<&[u8]>,
        assigned: &HashSet<u64>,
    ) -> Result<Scratch, String> {
        // Choose the writer before replay. A live snapshot can name clients
        // that have never written a durable row.
        let stored = ydoc::Stored::decode(base, rows).map_err(|error| error.to_string())?;
        let live = live
            .map(yrs::Update::decode_v1)
            .transpose()
            .map_err(|error| error.to_string())?;
        let mut named = stored.clients();
        if let Some(update) = &live {
            named.extend(
                update
                    .blocks()
                    .map(|block| ydoc::struct_end(&block).0.get()),
            );
            named.extend(update.delete_set().iter().map(|(id, _)| id.get()));
        }
        let doc = loop {
            let doc = ydoc::scratch_doc();
            let id = doc.client_id().get();
            if !named.contains(&id) && !assigned.contains(&id) {
                break doc;
            }
        };
        drop(named);
        // Reject an incomplete log before the live snapshot could fill gaps.
        stored.replay(&doc).map_err(|error| error.to_string())?;
        let durable = ydoc::Durable::of(&doc.transact());
        let live = match live {
            Some(update) => {
                let vector = update.state_vector();
                ydoc::apply(&doc, update).map_err(|error| error.to_string())?;
                Some(vector)
            }
            None => None,
        };
        let before = doc.transact().snapshot();
        Ok(Scratch {
            doc,
            durable,
            live,
            before,
            on_room: false,
        })
    }

    /// The live markers its write carries deleted (no stored row carries
    /// one live); none on a room's snapshot, whose markers are the room's.
    fn hidden(&self) -> Vec<yrs::ID> {
        if self.on_room {
            Vec::new()
        } else {
            markers::live_items(&self.doc)
        }
    }

    /// Whether the edit inserted or deleted anything.
    fn changed(&self) -> bool {
        self.doc.transact().snapshot() != self.before
    }

    /// The document's write, or none when the edit left it as it was.
    fn write(&self, doc: note_store::Doc) -> Option<Write> {
        if !self.changed() {
            return None;
        }
        let hidden = self.hidden();
        let txn = self.doc.transact();
        let (row, durable) = ydoc::delta_update(&txn, &self.durable, &hidden);
        let live_update = self
            .live
            .as_ref()
            .map(|vector| txn.encode_state_as_update_v1(vector));
        Some(Write {
            doc,
            row,
            durable,
            live_update,
        })
    }
}

/// The client ids assigned to users in a material's documents (Q213): a
/// server edit's scratch id avoids them (Q226).
pub(crate) async fn assigned_ids<C: deadpool_postgres::GenericClient>(
    client: &C,
    material_id: &str,
) -> Result<HashSet<u64>, DocumentError> {
    let rows = client
        .query(
            "SELECT client_id FROM material_yjs_client_ids WHERE material_id=$1",
            &[&material_id],
        )
        .await?;
    Ok(rows.iter().map(|row| row.get::<_, i64>(0) as u64).collect())
}

/// A quiz's keys document base and log, under the caller's snapshot.
async fn quiz_keys(
    tx: &deadpool_postgres::Transaction<'_>,
    material_id: &str,
    largest: &Largest,
) -> Result<(Vec<u8>, Vec<Vec<u8>>), DocumentError> {
    let found = tx
        .query(
            "SELECT state FROM material_yjs_keys WHERE material_id=$1",
            &[&material_id],
        )
        .await?;
    let Some(row) = found.first() else {
        return Err(DocumentError::Unknown("quiz keys document missing".into()));
    };
    let state: Vec<u8> = row.get("state");
    largest.note(state.len());
    let rows: Vec<Vec<u8>> = note_store::doc_rows(tx, note_store::Doc::Keys, material_id, None)
        .await?
        .into_iter()
        .map(|(_, row)| row)
        .collect();
    largest.note(note_store::longest(&rows));
    Ok((state, rows))
}

/// A quiz's two documents for a server edit.
struct QuizInput {
    keys: (Vec<u8>, Vec<Vec<u8>>),
    live_keys: Option<Vec<u8>>,
}

/// What a quiz write did to its two documents: the outcome and each
/// document's change (an Undo payload applied before: none).
type QuizChanged = (EditOutcome, Option<(Captured, Captured)>);

/// A server write of a quiz (an agent edit, an Undo, the save API): `edit`
/// runs on both documents; caps hold for each and the limits for both
/// together (REVIEW1 S3); the projection is the complete questions.
///
/// A writer's edit (`writer`: an agent's, the content save API; not an Undo,
/// which puts back what was there) grows no count or text past its cap, as an
/// editor stops there; one a merge took past it may stay or shrink (Epo
/// 2026-11-22, "Yes, A everywhere").
fn compute_quiz(
    content: &Scratch,
    keys: &Scratch,
    writer: bool,
    edit: impl FnOnce(&yrs::Doc, &yrs::Doc) -> Result<QuizChanged, DocumentError>,
) -> Result<Computed, DocumentError> {
    let measure = || {
        let one = |kind: items::Kind, doc: &yrs::Doc| {
            notes::limits::measure_value(&kind.document_value(&doc.transact()))
        };
        items::combine(
            &one(items::Kind::Quiz, &content.doc),
            Some(&one(items::Kind::QuizKeys, &keys.doc)),
        )
    };
    let previous = measure();
    let held = writer.then(|| items::quiz::held(&content.doc.transact(), &keys.doc.transact()));
    let (outcome, changes) = edit(&content.doc, &keys.doc)?;
    let Some((content_items, keys_items)) = changes else {
        return Ok(Computed {
            writes: Vec::new(),
            value: Vec::new(),
            asset_ids: None,
            outcome,
            undo: None,
            held: None,
            children: false,
        });
    };
    for (kind, doc) in [
        (items::Kind::Quiz, &content.doc),
        (items::Kind::QuizKeys, &keys.doc),
    ] {
        kind.check_caps(&doc.transact())
            .map_err(|error| DocumentError::edit("invalid_input", &error))?;
    }
    if let Some(held) = &held {
        items::quiz::check_written(&content.doc.transact(), &keys.doc.transact(), held)
            .map_err(|error| DocumentError::edit("invalid_input", &error))?;
    }
    let metrics = measure();
    if let Some(code) = notes::limits::limit_code(&metrics)
        && !notes::limits::recovers(&metrics, Some(&previous))
    {
        return Err(DocumentError::Quota(code.as_str().into()));
    }
    // A block this version cannot read would leave the rebuilt quiz.
    if items::quiz::holds_unknown_block(&content.doc.transact())
        || items::quiz::holds_unknown_block(&keys.doc.transact())
    {
        return Err(DocumentError::edit(
            "unsupported_operation",
            "this quiz has a block this version can't edit",
        ));
    }
    // A live room projects its own accepted rows, including unfinished
    // questions' assets. The direct store path needs both lists here.
    let (value, asset_ids) = if content.on_room {
        (Vec::new(), None)
    } else {
        let content = content.doc.transact();
        let keys = keys.doc.transact();
        (
            items::quiz::value(&content, &keys),
            Some(items::quiz::asset_ids(&content, &keys)),
        )
    };
    let writes: Vec<Write> = [
        content.write(note_store::Doc::Content),
        keys.write(note_store::Doc::Keys),
    ]
    .into_iter()
    .flatten()
    .collect();
    let written = |doc| writes.iter().any(|write| write.doc == doc);
    let parts = [
        (note_store::Doc::Content, &content.doc, content_items),
        (note_store::Doc::Keys, &keys.doc, keys_items),
    ]
    .into_iter()
    .filter(|(doc, _, _)| written(*doc))
    .collect();
    Ok(Computed {
        undo: undo_payload(parts),
        writes,
        value,
        asset_ids,
        outcome,
        held: None,
        children: false,
    })
}

/// The quiz commands on both documents, keeping what they delete for the
/// Undo payload.
fn quiz_commands(
    content: &yrs::Doc,
    keys: &yrs::Doc,
    commands: &[DocumentCommand],
) -> Result<QuizChanged, DocumentError> {
    let (_content, _keys) = (ydoc::undo::keep(content), ydoc::undo::keep(keys));
    let mut content_txn = content.transact_mut_with(ydoc::undo::ORIGIN);
    let mut keys_txn = keys.transact_mut_with(ydoc::undo::ORIGIN);
    items::quiz::apply_commands(&mut content_txn, &mut keys_txn, commands)?;
    Ok((
        EditOutcome::default(),
        Some((Captured::of(&mut content_txn), Captured::of(&mut keys_txn))),
    ))
}

/// Only a roomless write can fold the log it just replayed. Capture the
/// durable state before any commands or Undo, without collecting history.
struct AgentFolds {
    min_bytes: u64,
    max_rows: u64,
    content: Option<Vec<u8>>,
    keys: Option<Vec<u8>>,
}

impl AgentFolds {
    fn new(min_bytes: u64, max_rows: u64) -> Self {
        Self {
            min_bytes,
            max_rows,
            content: None,
            keys: None,
        }
    }

    fn capture(
        &self,
        scratch: &Scratch,
        model: Model,
        base: &[u8],
        rows: &[Vec<u8>],
    ) -> Result<Option<Vec<u8>>, DocumentError> {
        if rows.is_empty()
            || scratch.live.is_some()
            || ((rows.len() as u64) < self.max_rows
                && rows.iter().map(|row| row.len() as u64).sum::<u64>()
                    < self.min_bytes.max(base.len() as u64))
        {
            return Ok(None);
        }
        let txn = scratch.doc.transact();
        model.assert_roots(&txn).map_err(DocumentError::Unknown)?;
        Ok(Some(txn.encode_state_as_update_v1(&StateVector::default())))
    }
}

/// The edit itself, on a document of the durable state plus the live room
/// (a quiz: on both its documents). An agent edit builds its Undo payload
/// when its estimate fits the update cap; an Undo always builds its Redo
/// payload.
#[allow(clippy::too_many_arguments)]
fn compute(
    base: Vec<u8>,
    rows: Vec<Vec<u8>>,
    live: Option<Vec<u8>>,
    kind: String,
    change: Change,
    quiz: Option<QuizInput>,
    assigned: &HashSet<u64>,
    mut stored: Option<&mut AgentFolds>,
) -> Result<Computed, DocumentError> {
    let on_room = stored.is_none();
    let unknown = |error: String| DocumentError::Unknown(error);
    let mut scratch = Scratch::new(&base, &rows, live.as_deref(), assigned).map_err(unknown)?;
    if let Some(folds) = stored.as_deref_mut() {
        folds.content = folds.capture(&scratch, Model::of(&kind), &base, &rows)?;
    }
    drop((base, rows, live));
    scratch.on_room = on_room;
    if let Some(quiz) = quiz {
        let mut keys = Scratch::new(
            &quiz.keys.0,
            &quiz.keys.1,
            quiz.live_keys.as_deref(),
            assigned,
        )
        .map_err(unknown)?;
        if let Some(folds) = stored {
            folds.keys = folds.capture(
                &keys,
                Model::Item(items::Kind::QuizKeys),
                &quiz.keys.0,
                &quiz.keys.1,
            )?;
        }
        drop(quiz);
        keys.on_room = on_room;
        let computed = match change {
            Change::Commands(commands) => {
                let cost = undo_cost(
                    &commands,
                    &[
                        &items::Kind::Quiz.document_value(&scratch.doc.transact()),
                        &items::Kind::QuizKeys.document_value(&keys.doc.transact()),
                    ],
                );
                let mut computed = compute_quiz(&scratch, &keys, true, |content, keys| {
                    quiz_commands(content, keys, &commands)
                })?;
                if cost > ydoc::MAX_UPDATE_BYTES {
                    computed.undo = None;
                }
                computed
            }
            Change::Undo(updates) => compute_quiz(&scratch, &keys, false, |content, keys| {
                let mut changes = (Captured::default(), Captured::default());
                for (doc, update) in updates {
                    let (target, slot) = match doc {
                        note_store::Doc::Content => (content, &mut changes.0),
                        note_store::Doc::Keys => (keys, &mut changes.1),
                    };
                    match sent_back(target, &update)? {
                        Some(change) => *slot = change,
                        None => return Ok((EditOutcome::default(), None)),
                    }
                }
                Ok((EditOutcome::default(), Some(changes)))
            })?,
        };
        return Ok(computed);
    }
    let doc = &scratch.doc;
    let model = Model::of(&kind);
    let before = model.document_value(&doc.transact()).map_err(unknown)?;
    let previous = notes::limits::measure_value(&before);
    let writer = matches!(change, Change::Commands(_));
    // Every edit's Undo payload is built here, from its working copy, whether
    // or not a room is loaded (Epo 2026-10-22), when its estimate fits the
    // update cap; an Undo's Redo payload always.
    let (outcome, captured, offered) = match change {
        Change::Commands(commands) => {
            let cost = undo_cost(&commands, &[&before]);
            let _keep = ydoc::undo::keep(doc);
            let mut txn = doc.transact_mut_with(ydoc::undo::ORIGIN);
            let outcome = match model {
                Model::Item(item) => {
                    item.apply_commands(&mut txn, &commands)?;
                    EditOutcome::default()
                }
                Model::Note => {
                    let root = txn.get_or_insert_text(notes::plate::CONTENT_ROOT);
                    let outcome = notes::edit::apply_material_commands(&mut txn, &root, &commands)?;
                    // A note the edit emptied gets its empty paragraph in the
                    // same transaction, so no editor sees it empty and its
                    // Undo takes the paragraph out again (Epo 2026-10-21).
                    // Other kinds require their block: the check below
                    // refuses one left without it.
                    notes::repair::emptied(&mut txn, &kind);
                    outcome
                }
                Model::Board => {
                    return Err(DocumentError::edit("unsupported_operation", CANVAS_REFUSED));
                }
            };
            let offered = cost <= ydoc::MAX_UPDATE_BYTES;
            (outcome, Some(Captured::of(&mut txn)), offered)
        }
        Change::Undo(updates) => {
            let mut captured = None;
            for (_, update) in updates {
                captured = sent_back(doc, &update)?;
            }
            if captured.is_none() {
                return Ok(Computed {
                    writes: Vec::new(),
                    value: Vec::new(),
                    asset_ids: None,
                    outcome: EditOutcome::default(),
                    undo: None,
                    held: None,
                    children: false,
                });
            }
            // An Undo or Redo that leaves a note with no block gets its empty
            // paragraph, the repair every writer gets (Epo 2026-10-22), in a
            // transaction of its own: the Redo payload holds only the revert,
            // so a Redo neither fails nor takes the paragraph out.
            if model == Model::Note {
                notes::repair::emptied(&mut doc.transact_mut(), &kind);
            }
            (EditOutcome::default(), captured, true)
        }
    };
    if let Model::Item(item) = model {
        item.check_caps(&doc.transact())
            .map_err(|error| DocumentError::edit("invalid_input", &error))?;
    }
    let document = model.document_value(&doc.transact()).map_err(unknown)?;
    // A whole document the check refuses (an 11th interactive block across a
    // note) is a refusal naming the rule; logged, since a command that built
    // a wrong document refuses the same way.
    notes::material::assert_canonical(&document, &kind).map_err(|error| {
        observe::log(
            observe::Level::Warn,
            "agent edit refused by the material check",
            json!({ "error": error.0, "kind": kind }),
        );
        DocumentError::edit("invalid_input", error.to_string())
    })?;
    if writer {
        notes::material::check_written(&before, &document, &outcome.rewrites)
            .map_err(|error| DocumentError::edit("invalid_input", error.to_string()))?;
    }
    let metrics = notes::limits::measure_value(&document);
    if let Some(code) = notes::limits::limit_code(&metrics)
        && !notes::limits::recovers(&metrics, Some(&previous))
    {
        return Err(DocumentError::Quota(code.as_str().into()));
    }
    drop(before);
    let value = match model {
        _ if on_room => Vec::new(),
        Model::Note | Model::Board => document,
        Model::Item(_) => model.value(&doc.transact()).map_err(unknown)?,
    };
    // An agent edit always writes (its markers at least), as before.
    let (row, durable) = ydoc::delta_update(&doc.transact(), &scratch.durable, &scratch.hidden());
    let live_update = scratch
        .live
        .as_ref()
        .map(|vector| doc.transact().encode_state_as_update_v1(vector));
    // Only a write naming children loads a note's room for its pass.
    let children = model == Model::Note
        && ydoc::decode(&row)
            .is_ok_and(|update| notes::children::child_writes(&doc.transact(), &update).is_some());
    let held = captured
        .as_ref()
        .filter(|_| kind == "note")
        .map(|captured| captured.deletions.clone());
    let undo = captured
        .filter(|_| offered)
        .and_then(|captured| undo_payload(vec![(note_store::Doc::Content, doc, captured)]));
    Ok(Computed {
        writes: vec![Write {
            doc: note_store::Doc::Content,
            row,
            durable,
            live_update,
        }],
        value,
        asset_ids: None,
        outcome,
        undo,
        held,
        children,
    })
}

/// The columns [receipt_from_row] reads.
const RECEIPT_COLUMNS: &str =
    "id, kind, tool_version, request_hash, workspace_id, call_id, outcome, effect";

/// `receiptFromRow`.
fn receipt_from_row(row: &tokio_postgres::Row) -> Value {
    let mut receipt = json!({
        "kind": row.get::<_, String>("kind"),
        "operationId": row.get::<_, String>("id"),
        "outcome": row.get::<_, String>("outcome"),
        "toolVersion": row.get::<_, i32>("tool_version"),
    });
    if let Some(call) = row.get::<_, Option<String>>("call_id") {
        receipt["callId"] = json!(call);
    }
    if let Some(effect) = row.get::<_, Option<Value>>("effect") {
        receipt["effect"] = effect;
    }
    if let Some(workspace) = row.get::<_, Option<String>>("workspace_id") {
        receipt["workspaceId"] = json!(workspace);
    }
    receipt
}

/// `applyMaterialEdit` plus its fan-out: the committed change reaches the
/// live room, then the children pass (only for a write naming children) and
/// the projection follow. With `undo` the write is an Undo (or Redo) payload
/// sent back: checked and committed as an agent edit is, under the same
/// locks and access, its `undo_edit` receipt naming the step it reverses in
/// the same transaction (r1 M2), and its Redo payload on the receipt. A
/// note's write holds what it deleted for 25 h from the agent edit (Q390).
pub async fn edit_material(
    app: &Shared,
    request: &DocumentRequest,
) -> Result<Value, DocumentError> {
    let (room, material_id, schema) = material_room(request)?;
    let operation = request
        .operation
        .clone()
        .ok_or_else(|| DocumentError::edit("invalid_input", "operation identity is required"))?;
    let undo = request.undo.as_ref();
    if let Some(undo) = undo
        && (ydoc::undo::refused_across_compaction(undo.epoch, schema)
            || ydoc::undo::expired(undo.issued_at, std::time::SystemTime::now()))
    {
        return Err(undo_unavailable(UNDO_GONE));
    }
    // The agent edit's time: its payload's, and its holds' start.
    let issued_at = undo.map_or_else(
        || ydoc::undo::unix(std::time::SystemTime::now()),
        |undo| undo.issued_at,
    );
    if app.evictions.blocks(&room, false) {
        return Err(DocumentError::Unavailable(ROOM_RESET));
    }
    if is_canvas(app, &material_id).await? {
        return Err(DocumentError::edit("unsupported_operation", CANVAS_REFUSED));
    }
    let change = match undo {
        Some(undo) => {
            Change::Undo(undo.material(&[note_store::Doc::Content, note_store::Doc::Keys])?)
        }
        None => Change::Commands(parse::<Vec<DocumentCommand>>(
            Value::Array(request.commands.clone()),
            "commands",
        )?),
    };
    let keys_room = format!("keys:{material_id}:schema:{schema}");
    // A loaded room (a quiz's either room) admits it like a person's edit
    // (Q402); one process holds every room (Q403), so a room not loaded
    // here is loaded nowhere. So does one that opened before a no-room edit
    // committed (Q826 A).
    for _ in 0..HANDOVERS {
        if (app.rooms.get(&room).is_some() || app.rooms.get(&keys_room).is_some())
            && let Some(answer) = edit_in_room(
                app,
                request,
                &operation,
                (&room, &keys_room),
                &material_id,
                schema,
                change.clone(),
                issued_at,
            )
            .await?
        {
            return Ok(answer);
        }
        if let Some(answer) = material_stored(
            app,
            request,
            &operation,
            (&room, &keys_room),
            &material_id,
            schema,
            change.clone(),
            issued_at,
        )
        .await?
        {
            return Ok(answer);
        }
    }
    Err(DocumentError::Unavailable(ROOM_RESET))
}

#[allow(clippy::too_many_arguments)]
/// A material edit with no room loaded: the stored document is written
/// directly with the receipt (the no-room line), under the material's lock,
/// which a room's load takes too, so a room loading meanwhile loads the
/// committed rows. None when a room was loaded before the commit, which
/// then admits it (Q826 A): nothing was written.
async fn material_stored(
    app: &Shared,
    request: &DocumentRequest,
    operation: &Operation,
    (room, keys_room): (&str, &str),
    material_id: &str,
    schema: i64,
    change: Change,
    issued_at: i64,
) -> Result<Option<Value>, DocumentError> {
    let undo = request.undo.as_ref();
    let live = live_state(app, room).await?;
    #[cfg(debug_assertions)]
    it_hold(app, room).await;
    let actor = request.actor_user_id.clone();
    let mut pooled = Pooled::new(
        app.db
            .get()
            .await
            .map_err(|error| DocumentError::Unknown(error.to_string()))?,
    );
    let (client, largest) = pooled.parts();
    let tx = client.transaction().await?;
    tx.execute(
        "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
        &[&format!("agent-operation:{}", operation.id)],
    )
    .await?;
    let replay = tx
        .query(
            &format!("SELECT {RECEIPT_COLUMNS} FROM agent_operations WHERE id=$1"),
            &[&operation.id],
        )
        .await?;
    if let Some(row) = replay.first() {
        if row.get::<_, String>("request_hash") != operation.request_hash {
            return Err(DocumentError::edit(
                "invalid_input",
                "operation id already used with a different request",
            ));
        }
        let receipt = receipt_from_row(row);
        tx.commit().await?;
        return Ok(Some(receipt));
    }
    access::lock_material(&tx, material_id).await?;
    // An Undo or Redo reverses a stored step of its own actor, as the room
    // checks one it holds (Q432): a missing step is gone, another user's is
    // refused, before any receipt answers it (Q451).
    let step_operation = match &request.undo_of {
        Some(step) => {
            let row = tx
                .query_opt(
                    "SELECT actor_user_id, effect->>'operation' FROM agent_operations WHERE id=$1",
                    &[step],
                )
                .await?;
            match row.as_ref().map(|row| row.get::<_, Option<String>>(0)) {
                None => return Err(undo_unavailable(UNDO_GONE)),
                Some(owner) if owner.as_deref() != Some(actor.as_str()) => {
                    return Err(DocumentError::Lifecycle(
                        "the step is another user's".into(),
                    ));
                }
                Some(_) => {}
            }
            row.and_then(|row| row.get::<_, Option<String>>(1))
        }
        None => None,
    };
    // A step reversed already (a retry whose answer was lost, another
    // request of the same actor's): its receipt answers, under the lock its
    // write took.
    if let Some(step) = &request.undo_of
        && let Some(row) = tx
            .query_opt(
                &format!("SELECT {RECEIPT_COLUMNS} FROM agent_operations WHERE undo_of=$1"),
                &[step],
            )
            .await?
    {
        let receipt = receipt_from_row(&row);
        tx.commit().await?;
        return Ok(Some(receipt));
    }
    access::lock_boundary(&tx, material_id, std::slice::from_ref(&actor), &[]).await?;
    access::assert_access(&tx, material_id, &actor, crate::auth::Access::Write).await?;
    let select = "SELECT d.state, d.room_schema, d.stored_version, m.kind
                  FROM material_yjs_documents d JOIN materials m ON m.id=d.material_id
                  WHERE d.material_id=$1 FOR UPDATE OF d";
    let mut found = tx.query(select, &[&material_id]).await?;
    if found.is_empty() {
        note_store::bootstrap(&tx, material_id, schema, largest).await?;
        found = tx.query(select, &[&material_id]).await?;
    }
    let Some(current) = found.first() else {
        return Err(DocumentError::edit(
            "unavailable_target",
            "material not found",
        ));
    };
    largest.note(current.get::<_, &[u8]>("state").len());
    let rebuilt = i64::from(current.get::<_, i32>("room_schema"));
    if undo.is_some() && ydoc::undo::refused_across_compaction(schema, rebuilt) {
        let _ = tx.rollback().await;
        return Err(undo_unavailable(UNDO_GONE));
    }
    if rebuilt != schema {
        // Its blocks as they are now, as a gone block's refusal lists them,
        // so the retry needs no inspect; read after the lock is let go. The
        // refusal stands without them when they cannot be read.
        let _ = tx.rollback().await;
        drop(pooled);
        return Err(DocumentError::Edit {
            code: "stale_target".into(),
            message: "the material was rebuilt since it was inspected".into(),
            details: material_blocks(app, material_id, rebuilt)
                .await
                .ok()
                .map(|blocks| notes::edit::listing(&blocks)),
        });
    }
    let base: Vec<u8> = current.get("state");
    let kind: String = current.get("kind");
    let stored = current.get::<_, i64>("stored_version");
    drop(found);
    let rows: Vec<Vec<u8>> = note_store::rows(&tx, material_id, None)
        .await?
        .into_iter()
        .map(|(_, row)| row)
        .collect();
    largest.note(note_store::longest(&rows));
    let quiz = if kind == "quiz" {
        Some(QuizInput {
            keys: quiz_keys(&tx, material_id, largest).await?,
            live_keys: live_state(app, keys_room).await?,
        })
    } else {
        None
    };
    let mut assigned = assigned_ids(&tx, material_id).await?;
    assigned.extend(live_ids(app, room).await);
    assigned.extend(live_ids(app, keys_room).await);
    let bytes = stored_len(&base, &rows)
        + quiz
            .as_ref()
            .map_or(0, |quiz| stored_len(&quiz.keys.0, &quiz.keys.1));
    let building = match admit_build(app, room, bytes, undo.is_some()).await {
        Ok(building) => building,
        Err(refused) => {
            let _ = tx.rollback().await;
            return Err(refused);
        }
    };
    // The charge goes with the build, not this request: a caller that stops
    // waiting leaves the build counted while it runs (review N3).
    let mut folds = AgentFolds::new(app.config.fold_min_bytes, app.config.fold_max_rows);
    let (computed, mut folds) = building
        .blocking(move || {
            let result = compute(
                base,
                rows,
                live,
                kind,
                change,
                quiz,
                &assigned,
                Some(&mut folds),
            );
            (result, folds)
        })
        .await
        .map_err(|error| DocumentError::Unknown(error.to_string()))?;
    // What the build freed goes back (todo-collab-memory.md step 2).
    crate::trim::give_back();
    let computed = match computed {
        // A note Undo past a size limit is refused as a source's is (r1 L2).
        Err(DocumentError::Quota(_)) if undo.is_some() => Err(undo_unavailable(UNDO_TOO_LARGE)),
        // A payload applied before with no receipt for its step: nothing to
        // write or answer (its step's receipt commits with the write, r1 M2).
        Ok(computed) if computed.writes.is_empty() && undo.is_some() => {
            Err(undo_unavailable(UNDO_GONE))
        }
        Ok(computed) if over_update_cap(&computed.writes) => Err(if undo.is_some() {
            undo_unavailable(UNDO_TOO_LARGE)
        } else {
            DocumentError::Quota(UPDATE_TOO_LARGE.into())
        }),
        other => other,
    };
    let computed = match computed {
        Ok(computed) => computed,
        Err(refused) => {
            let _ = tx.rollback().await;
            return Err(refused);
        }
    };
    // A room loaded before the material's lock was taken (it opened since
    // the first look) admits it instead (Q826 A); one loading from here
    // waits on the lock and loads the rows. Rolled back before the
    // connection may close (`Pooled`).
    if opened(app, room) || opened(app, keys_room) {
        let _ = tx.rollback().await;
        return Ok(None);
    }
    let mut version = stored;
    let mut versions = Vec::new();
    for write in &computed.writes {
        let base = match write.doc {
            note_store::Doc::Content => folds.content.take(),
            note_store::Doc::Keys => folds.keys.take(),
        };
        if let Some(base) = base {
            largest.note(base.len());
            note_store::fold_before_append(&tx, write.doc, material_id, stored, &base).await?;
        }
        version += 1;
        largest.note(write.row.len());
        note_store::append_row(&tx, write.doc, material_id, version, &write.row).await?;
        versions.push(version);
    }
    drop(folds);
    let payload = computed
        .undo
        .map(|updates| UndoPayload::of(schema, issued_at, updates));
    let mut receipt = material_receipt(
        &tx,
        request,
        operation,
        material_id,
        &computed.outcome,
        payload.is_some().then_some(issued_at),
        step_operation.as_deref(),
    )
    .await?;
    receipt.held = computed
        .held
        .clone()
        .map(|held| (held, edited_at(issued_at)));
    // Its own write: a receipt that cannot be written refuses it (unlike a
    // room's store, which passes the receipt over). One already stored is
    // unreachable here, under the operation's lock and the `undo_of` check.
    note_store::write_receipt(&tx, material_id, &receipt).await?;
    let mut receipt = receipt.answer();
    tx.commit().await?;
    drop(pooled);
    if let Some(payload) = payload {
        receipt["undoPayload"] = json!(payload);
    }
    // An AI edit or its Undo can bring back a quiz or image the note had
    // trashed (restored) or one purged since (dropped): its pass is queued
    // after the write reached its live room, so the room reads the write
    // first (a room the pass loads reads the stored row).
    let child_row = computed
        .writes
        .iter()
        .find(|write| computed.children && write.doc == note_store::Doc::Content)
        .map(|write| write.row.clone());
    // The committed changes go to the live rooms, whose durable covers take
    // them.
    send_writes(app, room, keys_room, computed.writes, &versions).await;
    if let Some(row) = child_row {
        crate::children::queue(app, room, &actor, row);
    }
    let content = projection::envelope(computed.value);
    match projection::project(
        app,
        material_id,
        version,
        content,
        computed.asset_ids,
        Some(&actor),
    )
    .await
    {
        Ok(()) => {
            if let Ok(client) = app.db.get().await {
                let _ = client
                    .execute(
                        "UPDATE agent_operations SET effect = effect || '{\"projectionPending\": false}'::jsonb
                         WHERE id=$1 AND effect IS NOT NULL",
                        &[&operation.id],
                    )
                    .await;
            }
            receipt["effect"]["projectionPending"] = json!(false);
            if let Some(handle) = app.rooms.get(room) {
                let _ = handle
                    .tx
                    .send(RoomCmd::Projected(Ok(projection::Checked::sent(version))))
                    .await;
            }
        }
        // Logged at info already: no failure (Q778 A).
        Err(error) if error == projection::IN_TRASH => {}
        // The change is durable; the pending scan catches the projection up
        // and the receipt keeps reporting projectionPending until then.
        Err(error) => observe::log(
            observe::Level::Warn,
            "service edit projection failed",
            json!({ "error": error, "room": room }),
        ),
    }
    Ok(Some(receipt))
}

/// An agent step's receipt for a material: `edited`, its block moves, and
/// its Undo ref when it has a payload (`offered`: its agent edit's time). An
/// Undo's (`request.undo_of`) is `undo_edit`, names the step it reverses and
/// says `edit_undone` (`edited` for a Redo, by `step_operation`, the step's
/// own effect) with no provenance: an undo restores the text only
/// (2026-09-17). The payload itself is never stored.
async fn material_receipt<C: deadpool_postgres::GenericClient>(
    client: &C,
    request: &DocumentRequest,
    operation: &Operation,
    material_id: &str,
    outcome: &EditOutcome,
    offered: Option<i64>,
    step_operation: Option<&str>,
) -> Result<note_store::AgentReceipt, DocumentError> {
    let material = client
        .query(
            "SELECT title, kind, workspace_id FROM materials WHERE id=$1",
            &[&material_id],
        )
        .await?;
    let (title, material_kind, workspace): (String, String, Option<String>) = match material.first()
    {
        Some(row) => (row.get("title"), row.get("kind"), row.get("workspace_id")),
        None => (String::new(), String::new(), None),
    };
    let (kind, done) = match &request.undo_of {
        Some(_) if step_operation == Some("edit_undone") => ("undo_edit", "edited"),
        Some(_) => ("undo_edit", "edit_undone"),
        None => ("edit_document", "edited"),
    };
    let mut effect = json!({
        "operation": done,
        "operationId": operation.id,
        "projectionPending": true,
        "resource": {
            "id": material_id,
            "kind": "material",
            "materialKind": material_kind,
            "title": title,
            "workspaceId": workspace.clone().unwrap_or_default(),
        },
    });
    // Inserts whose anchor block was gone say where they landed instead.
    if !outcome.relocated.is_empty() {
        effect["relocated"] = json!(outcome.relocated);
    }
    if let Some(issued_at) = offered {
        effect["undo"] = undo_ref(&operation.id, issued_at);
    }
    let mut receipt = agent_receipt(request, operation, kind, effect, workspace);
    // The gateway merged this edit's books into the stored record; written
    // with the receipt, the credit and the content commit together.
    receipt.provenance = request
        .provenance
        .clone()
        .filter(|_| request.undo_of.is_none());
    Ok(receipt)
}

/// The receipt row of `operation` (`agent_operations`), as `request` names it.
fn agent_receipt(
    request: &DocumentRequest,
    operation: &Operation,
    kind: &'static str,
    effect: Value,
    workspace: Option<String>,
) -> note_store::AgentReceipt {
    let given = |value: &Option<String>| value.clone().filter(|value| !value.is_empty());
    note_store::AgentReceipt {
        id: operation.id.clone(),
        kind,
        tool_version: operation.tool_version.unwrap_or(1) as i32,
        request_hash: operation.request_hash.clone(),
        actor: request.actor_user_id.clone(),
        workspace_id: workspace.filter(|workspace| !workspace.is_empty()),
        conversation_id: given(&operation.conversation_id),
        message_id: given(&operation.message_id),
        call_id: given(&operation.call_id),
        effect,
        undo_of: request.undo_of.clone(),
        provenance: None,
        held: None,
    }
}

/// The stored receipt of `operation`, refused when the id was used with
/// another request.
async fn stored_receipt<C: deadpool_postgres::GenericClient>(
    client: &C,
    operation: &Operation,
) -> Result<Option<Value>, DocumentError> {
    let Some(row) = client
        .query_opt(
            &format!("SELECT {RECEIPT_COLUMNS} FROM agent_operations WHERE id=$1"),
            &[&operation.id],
        )
        .await?
    else {
        return Ok(None);
    };
    if row.get::<_, String>("request_hash") != operation.request_hash {
        return Err(DocumentError::edit(
            "invalid_input",
            "operation id already used with a different request",
        ));
    }
    Ok(Some(receipt_from_row(&row)))
}

/// What an Undo reads of its step as stored: the receipt of another request
/// that reversed it already, or the step itself (none: not stored yet). A
/// step another user made, or reversed, is refused first, before any
/// receipt answers or anything computes (Q432, Q451).
async fn stored_step<C: deadpool_postgres::GenericClient>(
    client: &C,
    request: &DocumentRequest,
) -> Result<Result<Option<AgentStep>, Value>, DocumentError> {
    let Some(of) = &request.undo_of else {
        return Ok(Ok(None));
    };
    let others = client
        .query_one(
            "SELECT EXISTS (SELECT 1 FROM agent_operations
               WHERE (id=$1 OR undo_of=$1) AND actor_user_id IS DISTINCT FROM $2)",
            &[of, &request.actor_user_id],
        )
        .await?
        .get::<_, bool>(0);
    if others {
        return Err(DocumentError::Lifecycle(
            "the step is another user's".into(),
        ));
    }
    if let Some(row) = client
        .query_opt(
            &format!("SELECT {RECEIPT_COLUMNS} FROM agent_operations WHERE undo_of=$1"),
            &[of],
        )
        .await?
    {
        return Ok(Err(receipt_from_row(&row)));
    }
    let step = client
        .query_opt(
            "SELECT actor_user_id, conversation_id, message_id, effect->>'operation'
             FROM agent_operations WHERE id=$1",
            &[of],
        )
        .await?
        .map(|row| AgentStep {
            actor: row.get::<_, Option<String>>(0).unwrap_or_default(),
            conversation_id: row.get(1),
            message_id: row.get(2),
            operation: row.get(3),
        });
    Ok(Ok(step))
}

/// What is known already of an agent operation, under its lock (Q402): its
/// stored receipt, else what its loaded room holds of it (a retry's step, or
/// another request's reversing the same step). The caller holds the lock
/// from here to the room's answer, so a retry waits for the first request's
/// answer and no store commits the receipt in between.
pub(crate) async fn known(
    app: &Shared,
    tx: &deadpool_postgres::Transaction<'_>,
    room: &str,
    operation: &Operation,
    (undo_of, actor): (Option<&str>, &str),
) -> Result<Option<Value>, DocumentError> {
    note_store::lock_operations(tx, std::iter::once(operation.id.as_str())).await?;
    if let Some(receipt) = stored_receipt(tx, operation).await? {
        return Ok(Some(receipt));
    }
    let Some(handle) = app.rooms.get(room) else {
        return Ok(None);
    };
    let (reply, answer) = oneshot::channel();
    let probe = RoomCmd::AgentKnown {
        id: operation.id.clone(),
        request_hash: operation.request_hash.clone(),
        undo_of: undo_of.map(str::to_owned),
        actor: actor.to_owned(),
        reply,
    };
    if handle.tx.send(probe).await.is_err() {
        return Ok(None);
    }
    answer.await.unwrap_or(Ok(None))
}

/// [known] on a transaction of its own, committed at once: the operation's
/// lock and a pooled connection are held only while it reads (Q432).
async fn known_now(
    app: &Shared,
    room: &str,
    operation: &Operation,
    undo_of: (Option<&str>, &str),
) -> Result<Option<Value>, DocumentError> {
    let mut client = app
        .db
        .get()
        .await
        .map_err(|error| DocumentError::Unknown(error.to_string()))?;
    let tx = client.transaction().await?;
    let known = known(app, &tx, room, operation, undo_of).await?;
    tx.commit().await?;
    Ok(known)
}

/// A room-path refusal from the compute: a request racing one that landed
/// meanwhile answers with that one's receipt instead (Q432).
pub(crate) async fn refused_unless_known(
    app: &Shared,
    room: &str,
    operation: &Operation,
    undo_of: (Option<&str>, &str),
    refusal: DocumentError,
) -> Result<Option<Value>, DocumentError> {
    match known_now(app, room, operation, undo_of).await? {
        Some(receipt) => Ok(Some(receipt)),
        None => Err(refusal),
    }
}

/// An Undo or Redo with no room to hold its step reverses a stored step of
/// its own actor (Q432): a missing step is gone, another user's is refused.
async fn step_of_actor<C: deadpool_postgres::GenericClient>(
    client: &C,
    step: &str,
    actor: &str,
) -> Result<(), DocumentError> {
    let row = client
        .query_opt(
            "SELECT actor_user_id FROM agent_operations WHERE id=$1",
            &[&step],
        )
        .await?;
    match row.map(|row| row.get::<_, Option<String>>(0)) {
        None => Err(undo_unavailable(UNDO_GONE)),
        Some(owner) if owner.as_deref() == Some(actor) => Ok(()),
        Some(_) => Err(DocumentError::Lifecycle(
            "the step is another user's".into(),
        )),
    }
}

/// Whether `room` is loaded, as a no-room edit's last look before its commit
/// sees it (Q826 A). Debug builds only: one whose name holds
/// [crate::room::IT_ROOM_FLAPS] always is, as if rooms kept opening and
/// unloading.
fn opened(app: &Shared, room: &str) -> bool {
    #[cfg(debug_assertions)]
    if room.contains(crate::room::IT_ROOM_FLAPS) {
        return true;
    }
    app.rooms.get(room).is_some()
}

/// Debug builds only: a no-room edit of a room whose name holds
/// [crate::room::IT_HOLD_NO_ROOM], held after its snapshot while the test
/// opens the room (Q826 A). It sets `<marker>:<room>:held` in Redis and waits,
/// at most a minute, for `<marker>:<room>:release`.
#[cfg(debug_assertions)]
async fn it_hold(app: &Shared, room: &str) {
    if !room.contains(crate::room::IT_HOLD_NO_ROOM) {
        return;
    }
    let key = format!("{}:{room}", crate::room::IT_HOLD_NO_ROOM);
    let mut redis = app.redis.clone();
    let _: Result<(), _> =
        redis::AsyncCommands::set_ex(&mut redis, format!("{key}:held"), 1, 600).await;
    for _ in 0..600 {
        let released: Option<String> =
            redis::AsyncCommands::get(&mut redis, format!("{key}:release"))
                .await
                .unwrap_or(None);
        if released.is_some() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

/// A room-path edit whose room did not hand over its snapshot: None (the
/// stored write follows) when the room unloaded, else refused before
/// anything applied, as the edit may not write past a loaded room's
/// admission (Q826 A) and the agent may try again.
fn still_loaded(app: &Shared, room: &str) -> Result<Option<Value>, DocumentError> {
    match app.rooms.get(room) {
        Some(_) => Err(DocumentError::Unavailable(ROOM_RESET)),
        None => Ok(None),
    }
}

/// Hands an agent edit to its loaded room and waits for the answer (Q402).
/// None when the room unloaded before it took the edit (nothing admitted):
/// the caller writes it directly.
pub(crate) async fn admit(
    app: &Shared,
    room: &str,
    load: Option<&str>,
    edit: impl FnOnce(oneshot::Sender<AgentAnswer>) -> AgentEdit,
) -> Result<Option<(Value, bool)>, DocumentError> {
    // A quiz's room loaded for the edit is loaded again if it unloaded
    // since its snapshot (its stored state is then that snapshot's, Q403);
    // another room that unloaded meanwhile leaves the edit to the stored
    // write.
    let handle = match (load, RoomName::parse(room)) {
        (Some(actor), Some(name)) => Some(
            app.rooms
                .get_or_spawn(room, |id| crate::room::spawn(app, &name, id, actor)),
        ),
        _ => app.rooms.get(room),
    };
    let Some(handle) = handle else {
        return Ok(None);
    };
    let (reply, answer) = oneshot::channel();
    if handle
        .tx
        .send(RoomCmd::AgentEdit(Box::new(edit(reply))))
        .await
        .is_err()
    {
        return Ok(None);
    }
    let answer = answer
        .await
        .map_err(|_| DocumentError::Unavailable(ROOM_RESET))??;
    Ok(Some(answer))
}

#[allow(clippy::too_many_arguments)]
/// Q402: an agent edit, Undo or Redo of a material whose room is loaded,
/// admitted by that room like a person's edit, answered at admission; a
/// quiz by both its rooms, the one not loaded loaded for it (Q403). It is
/// computed on the room's snapshot, outside the room's task (Q403, Q-E),
/// with the checks of a stored write. A pooled connection is held only for
/// the receipt checks and the admission, never through the compute (Q432).
/// None when the room unloaded before it took the edit, or the material
/// moved lineage: the stored write follows.
async fn edit_in_room(
    app: &Shared,
    request: &DocumentRequest,
    operation: &Operation,
    (room, keys_room): (&str, &str),
    material_id: &str,
    schema: i64,
    change: Change,
    issued_at: i64,
) -> Result<Option<Value>, DocumentError> {
    let actor = &request.actor_user_id;
    let undo = request.undo.is_some();
    // The step an Undo names, and who asks (Q451).
    let undo_of = (request.undo_of.as_deref(), request.actor_user_id.as_str());
    let mut pooled = Pooled::new(
        app.db
            .get()
            .await
            .map_err(|error| DocumentError::Unknown(error.to_string()))?,
    );
    let (client, largest) = pooled.parts();
    let tx = client.transaction().await?;
    if let Some(known) = known(app, &tx, room, operation, undo_of).await? {
        return Ok(Some(known));
    }
    let Some(current) = tx
        .query_opt(
            "SELECT d.room_schema, m.kind FROM material_yjs_documents d
             JOIN materials m ON m.id=d.material_id WHERE d.material_id=$1",
            &[&material_id],
        )
        .await?
    else {
        return Ok(None);
    };
    if i64::from(current.get::<_, i32>("room_schema")) != schema {
        return Ok(None);
    }
    let kind: String = current.get("kind");
    access::assert_access(&tx, material_id, actor, crate::auth::Access::Write).await?;
    let step = match stored_step(&tx, request).await? {
        Ok(step) => step,
        Err(reversed) => return Ok(Some(reversed)),
    };
    // A note's Undo or Redo is checked against the stored state too: the
    // open room's document can keep a unit the stored base collected (before
    // it hears of the fold), and the room's rows load onto that base (Q419).
    // Read here, replayed once the transaction is done (Q451).
    let stored = match &change {
        Change::Undo(_) if kind == "note" => Some(stored_note(&tx, material_id, largest).await?),
        _ => None,
    };
    let mut assigned = assigned_ids(&tx, material_id).await?;
    tx.commit().await?;
    drop(pooled);
    if let (Some(stored), Change::Undo(updates)) = (stored, &change) {
        // Debug builds only: the integration test's slow replay, which must
        // hold neither the pooled connection nor the operation's lock.
        #[cfg(debug_assertions)]
        if material_id.contains(IT_SLOW_REPLAY) {
            tokio::time::sleep(std::time::Duration::from_secs(3)).await;
        }
        if stored_names_collected(app, room, stored, updates).await? {
            return Err(undo_unavailable(UNDO_GONE));
        }
    }
    let quiz = kind == "quiz";
    if quiz {
        // Both rooms admit it together: the one not loaded loads (Q403).
        for name in [room, keys_room] {
            if let Some(parsed) = RoomName::parse(name) {
                app.rooms
                    .get_or_spawn(name, |id| crate::room::spawn(app, &parsed, id, actor));
            }
        }
    }
    let Some(live) = live_state(app, room).await? else {
        return still_loaded(app, room);
    };
    let keys = if quiz {
        let Some(keys) = live_state(app, keys_room).await? else {
            return still_loaded(app, keys_room);
        };
        Some(QuizInput {
            keys: (keys, Vec::new()),
            live_keys: None,
        })
    } else {
        None
    };
    assigned.extend(live_ids(app, room).await);
    assigned.extend(live_ids(app, keys_room).await);
    // Debug builds only: the integration test's slow compute, which must
    // hold no pooled connection.
    #[cfg(debug_assertions)]
    if material_id.contains(crate::room::IT_SLOW_COMPUTE) {
        tokio::time::sleep(std::time::Duration::from_secs(3)).await;
    }
    let computed = tokio::task::spawn_blocking(move || {
        compute(live, Vec::new(), None, kind, change, keys, &assigned, None)
    })
    .await
    .map_err(|error| DocumentError::Unknown(error.to_string()))?
    .map_err(|error| match error {
        DocumentError::Quota(_) if undo => undo_unavailable(UNDO_TOO_LARGE),
        other => other,
    })
    .and_then(|computed| {
        if !over_update_cap(&computed.writes) {
            Ok(computed)
        } else if undo {
            Err(undo_unavailable(UNDO_TOO_LARGE))
        } else {
            Err(DocumentError::Quota(UPDATE_TOO_LARGE.into()))
        }
    });
    let computed = match computed {
        Ok(computed) => computed,
        Err(refusal) => {
            return refused_unless_known(app, room, operation, undo_of, refusal).await;
        }
    };
    let payload = computed
        .undo
        .map(|updates| UndoPayload::of(schema, issued_at, updates));
    let mut client = app
        .db
        .get()
        .await
        .map_err(|error| DocumentError::Unknown(error.to_string()))?;
    let tx = client.transaction().await?;
    if let Some(known) = known(app, &tx, room, operation, undo_of).await? {
        return Ok(Some(known));
    }
    // The actor's role again: it may have gone during the compute (Q634), and
    // the store no longer asks.
    access::assert_access(&tx, material_id, actor, crate::auth::Access::Write).await?;
    let mut receipt = material_receipt(
        &tx,
        request,
        operation,
        material_id,
        &computed.outcome,
        payload.is_some().then_some(issued_at),
        step.as_ref().and_then(|step| step.operation.as_deref()),
    )
    .await?;
    // The room projects it like a person's edit: nothing is pending (L3).
    if let Some(effect) = receipt.effect.as_object_mut() {
        effect.remove("projectionPending");
    }
    receipt.held = computed.held.map(|held| (held, edited_at(issued_at)));
    let (mut update, mut keys) = (None, None);
    for write in computed.writes {
        match write.doc {
            note_store::Doc::Content => update = Some(write.row),
            note_store::Doc::Keys => keys = Some(write.row),
        }
    }
    let answered = admit(app, room, quiz.then_some(actor.as_str()), |reply| {
        AgentEdit {
            actor: actor.clone(),
            receipt,
            step,
            update,
            keys,
            reply,
        }
    })
    .await?;
    tx.commit().await?;
    Ok(answered.map(|(mut receipt, admitted)| {
        if admitted && let Some(payload) = payload {
            receipt["undoPayload"] = json!(payload);
        }
        receipt
    }))
}

/// Debug builds only: a room-path Undo of a note whose id holds this replays
/// its stored state three seconds late (Q478).
#[cfg(debug_assertions)]
const IT_SLOW_REPLAY: &str = "capy-it-slow-replay";

/// A note's stored state (base and rows), read for [stored_names_collected]
/// under the edit's first transaction: the replay runs after it commits, so
/// neither the pooled connection nor the operation's lock waits on it (Q432,
/// Q451).
struct StoredNote {
    base: Vec<u8>,
    rows: Vec<Vec<u8>>,
}

async fn stored_note(
    tx: &deadpool_postgres::Transaction<'_>,
    material_id: &str,
    largest: &Largest,
) -> Result<StoredNote, DocumentError> {
    let base: Vec<u8> = tx
        .query_one(
            "SELECT state FROM material_yjs_documents WHERE material_id=$1",
            &[&material_id],
        )
        .await?
        .get(0);
    largest.note(base.len());
    let rows: Vec<Vec<u8>> = note_store::rows(tx, material_id, None)
        .await?
        .into_iter()
        .map(|(_, row)| row)
        .collect();
    largest.note(note_store::longest(&rows));
    Ok(StoredNote { base, rows })
}

/// Whether an Undo's content update names a unit the stored note holds
/// collected (`ydoc::gc::names_collected` over its base and rows), the
/// replay admitted by memory as a build with no room is.
async fn stored_names_collected(
    app: &Shared,
    room: &str,
    stored: StoredNote,
    updates: &[(note_store::Doc, Vec<u8>)],
) -> Result<bool, DocumentError> {
    let Some((_, update)) = updates
        .iter()
        .find(|(doc, _)| *doc == note_store::Doc::Content)
    else {
        return Ok(false);
    };
    let update = update.clone();
    let replay = admit_build(app, room, stored_len(&stored.base, &stored.rows), true).await?;
    let collected = replay
        .blocking(move || {
            let doc = ydoc::scratch_doc();
            ydoc::replay(&doc, &stored.base, &stored.rows).map_err(|error| error.to_string())?;
            let update = ydoc::decode(&update).map_err(|error| error.to_string())?;
            Ok::<_, String>(ydoc::gc::names_collected(&doc.transact(), &update))
        })
        .await
        .map_err(|error| DocumentError::Unknown(error.to_string()))?
        .map_err(DocumentError::Unknown);
    crate::trim::give_back();
    collected
}

/// Q402 for a source: an agent edit, Undo or Redo of a file whose room is
/// loaded, computed on the room's snapshot ([sources::Sources::edit_live])
/// and admitted by the room like a person's edit; its receipt goes with the
/// room's checkpoint. None when the room unloaded before it took the edit;
/// refused while a room that is still loaded does not hand over its state
/// ([still_loaded]).
async fn source_in_room(
    app: &Shared,
    request: &DocumentRequest,
    operation: &Operation,
    input: &sources::edit::EditInput,
    session: &sources::gateway::SourceSession,
    issued_at: i64,
) -> Result<Option<Value>, DocumentError> {
    // As a material's: the connection and the operation's lock for the
    // receipt checks and the admission only, never through the engine call
    // (Q432). Go's checkpoint takes the file's locks before the operation's,
    // and nothing here waits on the file's locks.
    let room = &session.room;
    // The step an Undo names, and who asks (Q451).
    let undo_of = (request.undo_of.as_deref(), request.actor_user_id.as_str());
    let (step, name) = {
        let mut client = app
            .db
            .get()
            .await
            .map_err(|error| DocumentError::Unknown(error.to_string()))?;
        let tx = client.transaction().await?;
        if let Some(known) = known(app, &tx, room, operation, undo_of).await? {
            return Ok(Some(known));
        }
        let step = match stored_step(&tx, request).await? {
            Ok(step) => step,
            Err(reversed) => return Ok(Some(reversed)),
        };
        let name: String = tx
            .query_opt("SELECT name FROM files WHERE id=$1", &[&request.target.id])
            .await?
            .map(|row| row.get(0))
            .unwrap_or_default();
        tx.commit().await?;
        (step, name)
    };
    let Some(live) = live_state(app, room).await? else {
        return still_loaded(app, room);
    };
    // Debug builds only: the integration test's slow compute, which must
    // come after the actor check.
    #[cfg(debug_assertions)]
    if request.target.id.contains(crate::room::IT_SLOW_COMPUTE) {
        tokio::time::sleep(std::time::Duration::from_secs(3)).await;
    }
    let edit = match app.sources.edit_live(input, session, live).await {
        Ok(edit) => edit,
        Err(refusal) => {
            return refused_unless_known(app, room, operation, undo_of, refusal.into()).await;
        }
    };
    // The actor's role again: it may have gone during the engine's call, up to
    // 2 minutes (Q634), and the store no longer asks.
    let source = sources::SourceRoom {
        file_id: request.target.id.clone(),
        epoch: session.epoch,
    };
    if let Err(error) = app
        .sources
        .assert_access(&source, &request.actor_user_id, true)
        .await
    {
        let refusal = if error.read_only() || matches!(error.status(), Some(403 | 404)) {
            sources::SourceError::request(403, sources::edit::NOT_EDITABLE, None)
        } else {
            error
        };
        return refused_unless_known(app, room, operation, undo_of, refusal.into()).await;
    }
    let payload = edit.undo.map(|update| UndoPayload {
        epoch: edit.epoch,
        issued_at,
        updates: BTreeMap::from([("source".to_owned(), BASE64.encode(update))]),
    });
    // As Go's checkpoint writes it (`commitSourceOperationTx`), with its
    // Undo ref.
    let kind = if request.undo_of.is_some() {
        "undo_edit"
    } else {
        "edit_document"
    };
    let done = match (&request.undo_of, step.as_ref()) {
        (None, _) => "edited",
        (Some(_), Some(step)) if step.operation.as_deref() == Some("edit_undone") => "edited",
        (Some(_), _) => "edit_undone",
    };
    let mut effect = json!({
        "operation": done,
        "operationId": operation.id,
        "resource": {
            "id": request.target.id,
            "kind": "source_file",
            "title": name,
            "workspaceId": session.workspace_id,
        },
    });
    if payload.is_some() {
        effect["undo"] = undo_ref(&operation.id, issued_at);
    }
    let receipt = agent_receipt(
        request,
        operation,
        kind,
        effect,
        Some(session.workspace_id.clone()),
    );
    let update = edit.update;
    let mut client = app
        .db
        .get()
        .await
        .map_err(|error| DocumentError::Unknown(error.to_string()))?;
    let tx = client.transaction().await?;
    if let Some(known) = known(app, &tx, room, operation, undo_of).await? {
        return Ok(Some(known));
    }
    let answered = admit(app, room, None, |reply| AgentEdit {
        actor: request.actor_user_id.clone(),
        receipt,
        step,
        update,
        keys: None,
        reply,
    })
    .await?;
    tx.commit().await?;
    Ok(answered.map(|(mut receipt, admitted)| {
        if admitted {
            if let Some(payload) = payload {
                receipt["undoPayload"] = json!(payload);
            }
            // Go passes the engine's note on the characters the agent's text
            // lost on to the tool result (Epo 2026-10-15).
            if let Some(notice) = edit.notice {
                receipt["notice"] = json!(notice);
            }
        }
        receipt
    }))
}

/// The `replace-block` command (`replaceMaterialContent` with an expected
/// revision, `executeServiceCommand` without): one stable block replaced and
/// committed as a row; the live room takes the change.
pub async fn replace_block(app: &Shared, command: Value) -> Result<(), String> {
    if command["type"] != "replace-block" {
        return Err("unsupported collaboration command".into());
    }
    let command: notes::commands::ReplaceBlock = serde_json::from_value(command)
        .map_err(|error| format!("invalid collaboration command: {error}"))?;
    let Some(RoomName::Material {
        material_id,
        schema,
        keys: false,
    }) = RoomName::parse(&command.room)
    else {
        return Err("collaboration command room does not match material".into());
    };
    if material_id != command.material_id {
        return Err("collaboration command room does not match material".into());
    }
    if app.evictions.blocks(&command.room, false) {
        return Err(ROOM_RESET.into());
    }
    if is_canvas(app, &material_id)
        .await
        .map_err(|error| error.message().to_owned())?
    {
        return Err(CANVAS_REFUSED.into());
    }
    let live = live_state(app, &command.room)
        .await
        .map_err(|error| error.message().to_owned())?;
    let mut pooled = Pooled::new(app.db.get().await.map_err(|error| error.to_string())?);
    let (client, largest) = pooled.parts();
    let tx = client
        .transaction()
        .await
        .map_err(|error| error.to_string())?;
    access::lock_material(&tx, &material_id)
        .await
        .map_err(|error| error.to_string())?;
    access::lock_boundary(
        &tx,
        &material_id,
        std::slice::from_ref(&command.actor_user_id),
        &[],
    )
    .await
    .map_err(|error| error.to_string())?;
    access::assert_access(
        &tx,
        &material_id,
        &command.actor_user_id,
        crate::auth::Access::Write,
    )
    .await
    .map_err(|error| error.to_string())?;
    if let Some(expected) = command.expected_revision {
        let revision = tx
            .query(
                "SELECT revision FROM materials WHERE id=$1 AND trashed_at IS NULL FOR UPDATE",
                &[&material_id],
            )
            .await
            .map_err(|error| error.to_string())?;
        if revision.first().map(|row| row.get::<_, i64>(0)) != Some(expected) {
            return Err("material changed concurrently".into());
        }
    }
    let select = "SELECT d.state, d.room_schema, d.stored_version, d.projected_version, m.kind
                  FROM material_yjs_documents d JOIN materials m ON m.id=d.material_id
                  WHERE d.material_id=$1 FOR UPDATE OF d";
    let mut found = tx
        .query(select, &[&material_id])
        .await
        .map_err(|error| error.to_string())?;
    if found.is_empty() {
        note_store::bootstrap(&tx, &material_id, schema, largest)
            .await
            .map_err(|error| error.to_string())?;
        found = tx
            .query(select, &[&material_id])
            .await
            .map_err(|error| error.to_string())?;
    }
    let Some(current) = found.first() else {
        return Err("target block no longer exists".into());
    };
    largest.note(current.get::<_, &[u8]>("state").len());
    let stored: i64 = current.get("stored_version");
    if i64::from(current.get::<_, i32>("room_schema")) != schema
        || (command.expected_revision.is_some()
            && stored != current.get::<_, i64>("projected_version"))
    {
        let _ = tx.rollback().await;
        return Err("material changed concurrently".into());
    }
    let base: Vec<u8> = current.get("state");
    let kind: String = current.get("kind");
    drop(found);
    let rows: Vec<Vec<u8>> = note_store::rows(&tx, &material_id, None)
        .await
        .map_err(|error| error.to_string())?
        .into_iter()
        .map(|(_, row)| row)
        .collect();
    largest.note(note_store::longest(&rows));
    let room = format!("material:{material_id}:schema:{schema}");
    let keys_room = format!("keys:{material_id}:schema:{schema}");
    let quiz = if kind == "quiz" {
        Some(QuizInput {
            keys: quiz_keys(&tx, &material_id, largest)
                .await
                .map_err(|error| error.message().to_owned())?,
            live_keys: live_state(app, &keys_room)
                .await
                .map_err(|error| error.message().to_owned())?,
        })
    } else {
        None
    };
    let mut assigned = assigned_ids(&tx, &material_id)
        .await
        .map_err(|error| error.message().to_owned())?;
    assigned.extend(live_ids(app, &room).await);
    assigned.extend(live_ids(app, &keys_room).await);
    let bytes = stored_len(&base, &rows)
        + quiz
            .as_ref()
            .map_or(0, |quiz| stored_len(&quiz.keys.0, &quiz.keys.1));
    let building = match admit_build(app, &room, bytes, true).await {
        Ok(building) => building,
        Err(_) => {
            let _ = tx.rollback().await;
            return Err(MEMORY_BUSY.into());
        }
    };
    let actor = command.actor_user_id.clone();
    let computed = building
        .blocking(move || -> Result<Option<Computed>, String> {
            replace_on(base, rows, live, kind, &command, quiz, &assigned)
        })
        .await
        .map_err(|error| error.to_string())?;
    crate::trim::give_back();
    let computed = match computed {
        Ok(Some(computed)) if over_update_cap(&computed.writes) => Err(UPDATE_TOO_LARGE.into()),
        other => other,
    };
    let computed = match computed {
        Ok(computed) => computed,
        Err(refused) => {
            let _ = tx.rollback().await;
            return Err(refused);
        }
    };
    // Nothing to change (the block already holds the replacement).
    let Some(computed) = computed else {
        tx.commit().await.map_err(|error| error.to_string())?;
        return Ok(());
    };
    let mut version = stored;
    let mut versions = Vec::new();
    for write in &computed.writes {
        version += 1;
        largest.note(write.row.len());
        note_store::append_row(&tx, write.doc, &material_id, version, &write.row)
            .await
            .map_err(|error| error.to_string())?;
        versions.push(version);
    }
    tx.commit().await.map_err(|error| error.to_string())?;
    drop(pooled);
    send_writes(app, &room, &keys_room, computed.writes, &versions).await;
    let content = projection::envelope(computed.value);
    projection::project(
        app,
        &material_id,
        version,
        content,
        computed.asset_ids,
        Some(&actor),
    )
    .await?;
    if let Some(handle) = app.rooms.get(&room) {
        let _ = handle
            .tx
            .send(RoomCmd::Projected(Ok(projection::Checked::sent(version))))
            .await;
    }
    Ok(())
}

/// Each write to its live room (the content room, or a quiz's keys room)
/// with the version its row took.
async fn send_writes(
    app: &Shared,
    room: &str,
    keys_room: &str,
    writes: Vec<Write>,
    versions: &[i64],
) {
    // Debug builds only: the integration tests' server edit whose rooms hear
    // of it only after a later store committed (a gap, audit B1), for a
    // material whose id holds IT_SERVICE_LATER.
    #[cfg(debug_assertions)]
    if room.contains(crate::room::IT_SERVICE_LATER) {
        tokio::time::sleep(Duration::from_secs(3)).await;
    }
    for (write, version) in writes.into_iter().zip(versions) {
        let (name, other) = match write.doc {
            note_store::Doc::Content => (room, keys_room),
            note_store::Doc::Keys => (keys_room, room),
        };
        match app.rooms.get(name) {
            Some(handle) => {
                let edit = ServiceEdit {
                    update: write.live_update.unwrap_or_else(|| write.row.clone()),
                    durable: write.durable,
                    version: *version as u64,
                    row_bytes: write.row.len(),
                };
                let _ = handle.tx.send(RoomCmd::ServiceEdit(Box::new(edit))).await;
            }
            // A quiz document whose room is not loaded changed: the other
            // one's room reads it (its metrics; the keys' readers' lists).
            None => {
                if let Some(handle) = app.rooms.get(other) {
                    let _ = handle.tx.send(RoomCmd::PeerReload).await;
                }
            }
        }
    }
}

/// The Undo ref of a source edit (or Undo) with a payload, stored on Go's
/// receipt (the checkpoint wrote it), then shown on it (a receipt whose ref
/// did not store has none, and gets no payload).
async fn offer_undo(app: &Shared, operation_id: &str, issued_at: i64, receipt: &mut Value) -> bool {
    let undo = undo_ref(operation_id, issued_at);
    let Ok(client) = app.db.get().await else {
        return false;
    };
    let stored = client
        .execute(
            "UPDATE agent_operations SET effect = jsonb_set(effect, '{undo}', $2)
             WHERE id=$1 AND effect IS NOT NULL",
            &[&operation_id, &undo],
        )
        .await;
    let offered = matches!(stored, Ok(1));
    if offered {
        receipt["effect"]["undo"] = undo;
    }
    offered
}

/// The replace-block command on an isolated document (a quiz: both its
/// documents); `None` when the block already holds the replacement.
fn replace_on(
    base: Vec<u8>,
    rows: Vec<Vec<u8>>,
    live: Option<Vec<u8>>,
    kind: String,
    command: &notes::commands::ReplaceBlock,
    quiz: Option<QuizInput>,
    assigned: &HashSet<u64>,
) -> Result<Option<Computed>, String> {
    let scratch = Scratch::new(&base, &rows, live.as_deref(), assigned)?;
    drop((base, rows, live));
    if let Some(quiz) = quiz {
        let keys = Scratch::new(
            &quiz.keys.0,
            &quiz.keys.1,
            quiz.live_keys.as_deref(),
            assigned,
        )?;
        drop(quiz);
        let questions = items::quiz::block_questions(&command.replacement_block)?;
        let computed = compute_quiz(&scratch, &keys, true, |content, keys| {
            let mut content_txn = content.transact_mut();
            let mut keys_txn = keys.transact_mut();
            items::quiz::set_questions(&mut content_txn, &mut keys_txn, &questions)
                .map_err(|error| DocumentError::edit("invalid_input", error))?;
            Ok((
                EditOutcome::default(),
                Some((Captured::default(), Captured::default())),
            ))
        })
        .map_err(|error| error.message().to_owned())?;
        return Ok((!computed.writes.is_empty()).then_some(computed));
    }
    let doc = &scratch.doc;
    let model = Model::of(&kind);
    let before = model.document_value(&doc.transact())?;
    let previous = notes::limits::measure_value(&before);
    match model {
        Model::Note => {
            let root = doc.get_or_insert_text(notes::plate::CONTENT_ROOT);
            let mut txn = doc.transact_mut();
            notes::commands::replace_block(&mut txn, &root, command)
                .map_err(|error| error.to_string())?;
        }
        // The content save API: the fewest changes, no revision check (D7).
        Model::Item(item) => {
            let mut txn = doc.transact_mut();
            item.replace_block(&mut txn, &command.replacement_block)?;
        }
        Model::Board => return Err(CANVAS_REFUSED.into()),
    }
    if !scratch.changed() {
        return Ok(None);
    }
    if let Model::Item(item) = model {
        item.check_caps(&doc.transact())?;
    }
    let document = model.document_value(&doc.transact())?;
    notes::material::assert_canonical(&document, &kind).map_err(|error| error.0)?;
    notes::material::check_written(&before, &document, &Default::default())
        .map_err(|error| error.0)?;
    let metrics = notes::limits::measure_value(&document);
    if let Some(code) = notes::limits::limit_code(&metrics)
        && !notes::limits::recovers(&metrics, Some(&previous))
    {
        return Err(format!("invalid material document: {}", code.as_str()));
    }
    let value = match model {
        Model::Note | Model::Board => document,
        Model::Item(_) => model.value(&doc.transact())?,
    };
    Ok(Some(Computed {
        writes: scratch
            .write(note_store::Doc::Content)
            .into_iter()
            .collect(),
        value,
        asset_ids: None,
        outcome: EditOutcome::default(),
        undo: None,
        held: None,
        children: false,
    }))
}

/// Inspect or edit of a source file (the sources crate): admitted by its
/// loaded room, else written with no room (Q826 A: unless a room opened
/// before the commit). With `undo`, an Undo (or Redo) payload sent back,
/// written as an edit is; its answer is the Redo payload.
pub async fn source_request(
    app: &Shared,
    request: &DocumentRequest,
    inspect: bool,
) -> Result<Value, DocumentError> {
    if inspect {
        let rooms = app.clone();
        let inspection = app
            .sources
            .inspect(
                &request.target.id,
                &request.actor_user_id,
                request.office.clone(),
                move |room| Box::pin(async move { live_source(&rooms, &room).await }),
            )
            .await?;
        return Ok(serde_json::to_value(inspection).unwrap_or(Value::Null));
    }
    let operation = request
        .operation
        .clone()
        .ok_or_else(|| DocumentError::edit("invalid_input", "operation identity is required"))?;
    let undo = match (&request.undo, &request.undo_of) {
        (Some(undo), Some(step)) => {
            if ydoc::undo::expired(undo.issued_at, std::time::SystemTime::now()) {
                return Err(undo_unavailable(UNDO_GONE));
            }
            let mut bytes = undo.bytes()?;
            let invalid = || DocumentError::Invalid("invalid undo payload".into());
            let (name, update) = bytes.pop().ok_or_else(invalid)?;
            if name != "source" || !bytes.is_empty() {
                return Err(invalid());
            }
            Some(sources::edit::SentBack {
                epoch: undo.epoch,
                update,
                undo_of: step.clone(),
            })
        }
        _ => None,
    };
    // The agent edit's time: its payload's (Q385).
    let issued_at = request.undo.as_ref().map_or_else(
        || ydoc::undo::unix(std::time::SystemTime::now()),
        |undo| undo.issued_at,
    );
    let input = sources::edit::EditInput {
        actor_user_id: request.actor_user_id.clone(),
        commands: request.commands.clone(),
        file_id: request.target.id.clone(),
        operation: serde_json::to_value(&operation).unwrap_or(Value::Null),
        undo,
    };
    // A loaded room admits it like a person's edit (Q402; one process holds
    // every room, Q403), and so does one that opened before a no-room edit
    // committed (Q826 A). The session comes first: the operation's lock is
    // taken after it, and Go's checkpoint takes the file's locks before the
    // operation's.
    for _ in 0..HANDOVERS {
        let session = app
            .sources
            .gateway()
            .session(&input.file_id, &input.actor_user_id)
            .await?;
        if app.rooms.get(&session.room).is_some()
            && let Some(answer) =
                source_in_room(app, request, &operation, &input, &session, issued_at).await?
        {
            return Ok(answer);
        }
        if let Some(answer) = source_stored(app, request, &operation, &input, issued_at).await? {
            return Ok(answer);
        }
    }
    Err(DocumentError::Unavailable(ROOM_RESET))
}

/// How often an agent edit goes between the no-room write and a room that
/// opened before its commit and unloaded before it admitted the edit (Q826
/// A): past it the edit is refused before anything applied.
const HANDOVERS: usize = 3;

/// A source edit with no room loaded: written through the checkpoint with
/// its receipt, as before. None when a room opened before the commit, which
/// then admits it (Q826 A): nothing was written.
async fn source_stored(
    app: &Shared,
    request: &DocumentRequest,
    operation: &Operation,
    input: &sources::edit::EditInput,
    issued_at: i64,
) -> Result<Option<Value>, DocumentError> {
    // A retry after that checkpoint gets its stored receipt here (the
    // checkpoint's own lock cannot be held from here); one racing it gets
    // Go's replay, answered without a payload of its own (review r2 M1).
    let stored = {
        let client = app
            .db
            .get()
            .await
            .map_err(|error| DocumentError::Unknown(error.to_string()))?;
        if let Some(step) = &request.undo_of {
            step_of_actor(&client, step, &request.actor_user_id).await?;
        }
        stored_receipt(&client, operation).await?
    };
    if let Some(receipt) = stored {
        return Ok(Some(receipt));
    }
    // Debug builds only: the integration test's retry, held after its check
    // while its first request lands.
    #[cfg(debug_assertions)]
    if operation.id.contains(crate::room::IT_SLOW_RECHECK) {
        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
    }
    let rooms = app.clone();
    let applied = app
        .sources
        .apply_edit(
            input,
            move |room| {
                let app = rooms.clone();
                let room = room.to_owned();
                Box::pin(async move {
                    let live = live_source(&app, &room).await;
                    #[cfg(debug_assertions)]
                    it_hold(&app, &room).await;
                    live
                })
            },
            |room| opened(app, room),
        )
        .await;
    let result = match applied {
        Ok(Some(result)) => result,
        // A room opened while it computed: that room admits it (Q826 A).
        Ok(None) => return Ok(None),
        Err(error) => {
            // A retry that raced the edit's first checkpoint is refused on
            // the text that edit left: the edit's stored receipt answers it
            // (Q432).
            let refusal = DocumentError::from(error);
            if matches!(&refusal, DocumentError::Edit { code, .. }
                if code == "stale_target" || code == "invalid_input")
            {
                let client = app
                    .db
                    .get()
                    .await
                    .map_err(|error| DocumentError::Unknown(error.to_string()))?;
                if let Some(receipt) = stored_receipt(&client, operation).await? {
                    return Ok(Some(receipt));
                }
            }
            return Err(refusal);
        }
    };
    // A room that loaded since waited for the commit and holds the row
    // already ([sources::Sources::load]); this only repeats it.
    if let (Some(handle), Some(update)) = (app.rooms.get(&result.room), result.update) {
        let edit = ServiceEdit {
            update,
            durable: result.durable,
            version: result.checkpoint,
            row_bytes: result.row_bytes,
        };
        let _ = handle.tx.send(RoomCmd::ServiceEdit(Box::new(edit))).await;
    }
    let payload = result.undo.map(|update| UndoPayload {
        epoch: result.epoch,
        issued_at,
        updates: BTreeMap::from([("source".to_owned(), BASE64.encode(update))]),
    });
    // A payload applied before with no receipt for its step (its receipt
    // commits with the checkpoint, r1 M2): nothing to answer.
    if result.receipt.is_null() {
        return Err(undo_unavailable(UNDO_GONE));
    }
    // Go passes the engine's note on the characters the agent's text lost
    // on to the tool result (Epo 2026-10-15).
    let mut receipt = result.receipt;
    if let Some(payload) = payload
        && offer_undo(app, &operation.id, issued_at, &mut receipt).await
    {
        receipt["undoPayload"] = json!(payload);
    }
    if let Some(notice) = result.notice {
        receipt["notice"] = json!(notice);
    }
    Ok(Some(receipt))
}

/// The refusal of an Undo whose payload can no longer apply.
pub(crate) const UNDO_GONE: &str = "this edit can no longer be undone";

pub(crate) fn undo_unavailable(message: &str) -> DocumentError {
    DocumentError::edit("undo_unavailable", message)
}

/// `CreateRequest`: a new Office file for the agent's `create`.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateRequest {
    pub format: Value,
    #[serde(default)]
    pub commands: Vec<Value>,
}

/// `/internal/documents/create` after the secret check: the new file's bytes
/// (base64) and the removed-characters notice. The API stores the file.
pub async fn create(app: &Shared, body: &[u8]) -> Result<Value, DocumentError> {
    use base64::Engine;
    let request: CreateRequest = serde_json::from_slice(body)
        .map_err(|_| DocumentError::Invalid("invalid create request".into()))?;
    let (bytes, notice) = app
        .sources
        .create_office(request.format, request.commands)
        .await?;
    Ok(json!({
        "content": base64::engine::general_purpose::STANDARD.encode(bytes),
        "notice": notice,
    }))
}

/// `/internal/documents/{create,inspect,edit,undo}` after the secret check.
/// An Undo carries its payload (`undo`); an edit never does.
pub async fn document(app: &Shared, path: &str, body: &[u8]) -> Result<Value, DocumentError> {
    if path.ends_with("/create") {
        return create(app, body).await;
    }
    let invalid = || DocumentError::Invalid("invalid document request".into());
    let request: DocumentRequest = serde_json::from_slice(body).map_err(|_| invalid())?;
    if request.target.kind != "material" && request.target.kind != "source_file" {
        return Err(invalid());
    }
    let undo = path.ends_with("/undo");
    if undo != request.undo.is_some() || undo != request.undo_of.is_some() {
        return Err(invalid());
    }
    let inspect = path.ends_with("/inspect");
    if !inspect && request.operation.is_none() {
        return Err(DocumentError::edit(
            "invalid_input",
            "operation identity is required",
        ));
    }
    if request.target.kind == "source_file" {
        return source_request(app, &request, inspect).await;
    }
    if inspect {
        return inspect_material(app, &request).await;
    }
    edit_material(app, &request).await
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]

    use std::collections::HashSet;

    use serde_json::json;

    use super::{
        Change, DocumentError, Model, Scratch, Write, compute, compute_quiz, over_update_cap,
    };

    #[test]
    fn scratch_replays_durable_rows_before_merging_live_edits() {
        use yrs::{GetString, ReadTxn, StateVector, Text, Transact};

        let live = ydoc::scratch_doc();
        let text = live.get_or_insert_text("body");
        text.push(&mut live.transact_mut(), "ab");
        let base = live
            .transact()
            .encode_state_as_update_v1(&StateVector::default());
        let version = live.transact().state_vector();
        text.push(&mut live.transact_mut(), "c");
        let row = live.transact().encode_state_as_update_v1(&version);
        text.remove_range(&mut live.transact_mut(), 0, 1);
        text.push(&mut live.transact_mut(), "d");
        let snapshot = live
            .transact()
            .encode_state_as_update_v1(&StateVector::default());
        let ids = HashSet::new();
        // A complete live snapshot must never hide a gap in the stored input.
        assert!(Scratch::new(&[], std::slice::from_ref(&row), Some(&snapshot), &ids).is_err());
        let scratch =
            Scratch::new(&base, std::slice::from_ref(&row), Some(&snapshot), &ids).unwrap();
        let body = scratch.doc.get_or_insert_text("body");
        body.push(&mut scratch.doc.transact_mut(), "e");
        let write = scratch.write(crate::note_store::Doc::Content).unwrap();
        let stored = ydoc::scratch_doc();
        ydoc::replay(&stored, &base, &[row, write.row]).unwrap();
        ydoc::apply(&live, ydoc::decode(&write.live_update.unwrap()).unwrap()).unwrap();
        let saved = stored.get_or_insert_text("body");
        assert_eq!(saved.get_string(&stored.transact()), "bcde");
        assert_eq!(text.get_string(&live.transact()), "bcde");
        assert_eq!(stored.transact().snapshot(), live.transact().snapshot());
    }

    /// An agent edit or content-API write whose update, stored or sent live,
    /// is over the cap is refused before it commits; one at the cap goes (Epo
    /// 2026-10-18).
    #[test]
    fn writes_over_the_update_cap_are_refused() {
        let write = |row: usize, live: Option<usize>| Write {
            doc: crate::note_store::Doc::Content,
            row: vec![0; row],
            durable: Default::default(),
            live_update: live.map(|bytes| vec![0; bytes]),
        };
        let cap = ydoc::MAX_UPDATE_BYTES;
        assert!(!over_update_cap(&[write(cap, Some(cap))]));
        assert!(over_update_cap(&[write(10, None), write(cap + 1, None)]));
        assert!(over_update_cap(&[write(10, Some(cap + 1))]));
    }

    /// A text source's ambiguous span keeps the lines it occurs in on its way
    /// to the gateway: the notes refusal, the sources error, the body.
    #[test]
    fn a_text_source_refusal_keeps_its_lines() {
        use yrs::{Text, Transact};
        let doc = yrs::Doc::new();
        let root = doc.get_or_insert_text("source");
        root.insert(&mut doc.transact_mut(), 0, "a cat\na cat");
        let command = notes::edit::DocumentCommand::ReplaceText {
            block_id: None,
            expected_text: "cat".into(),
            text: "dog".into(),
        };
        let refusal = notes::edit::apply_text_commands(&mut doc.transact_mut(), &root, &[command])
            .unwrap_err();
        let (status, body) =
            DocumentError::from(sources::SourceError::from(refusal)).status_and_body();
        assert_eq!(status, 409);
        assert_eq!(
            body["details"],
            json!({ "lines": [{ "start": 0, "text": "a cat" }, { "start": 6, "text": "a cat" }] }),
            "{body}"
        );
    }

    /// A note edit whose result the whole-note check refuses (here an 11th
    /// interactive block across the note) is an `invalid_input` refusal
    /// naming the rule, not an unknown outcome the agent cannot act on.
    #[test]
    fn a_note_the_whole_note_check_refuses_is_refused_naming_the_rule() {
        let embed = |id: &str| json!({ "type": "html_embed", "id": id, "html": "<p>x</p>", "children": [{ "text": "" }] });
        let value: Vec<_> = (0..10).map(|i| embed(&format!("e{i}"))).collect();
        let insert = notes::edit::DocumentCommand::InsertBlock {
            after_block_id: Some("e9".into()),
            blocks: vec![embed("e10")],
        };
        let refusal = compute(
            Model::Note.state_from_value(&value),
            Vec::new(),
            None,
            "note".into(),
            Change::Commands(vec![insert]),
            None,
            &HashSet::new(),
            Some(&mut super::AgentFolds::new(1, 1)),
        )
        .err();
        assert!(
            matches!(&refusal, Some(DocumentError::Edit { code, message, .. })
                if code == "invalid_input"
                    && message == "invalid material document: 11 interactive blocks over 10"),
            "{refusal:?}"
        );
    }

    /// A note edit stops at a count's cap, as an editor does: an 11th
    /// interactive block is refused naming the cap, while a note a merge
    /// already took past it (12) takes an edit that leaves the count as it
    /// is, and the whole-note check refuses past twice the cap. Fails if
    /// server writes may grow a count past its cap again, or refuse a note a
    /// merge left past it.
    #[test]
    fn a_note_edit_grows_no_count_past_its_cap() {
        let embed = |id: &str| json!({ "type": "html_embed", "id": id, "html": "<p>x</p>", "children": [{ "text": "" }] });
        let edit = |held: usize, block: serde_json::Value| {
            let value: Vec<_> = (0..held).map(|i| embed(&format!("e{i}"))).collect();
            compute(
                Model::Note.state_from_value(&value),
                Vec::new(),
                None,
                "note".into(),
                Change::Commands(vec![notes::edit::DocumentCommand::InsertBlock {
                    after_block_id: Some("e0".into()),
                    blocks: vec![block],
                }]),
                None,
                &HashSet::new(),
                Some(&mut super::AgentFolds::new(1, 1)),
            )
        };
        let paragraph = json!({ "type": "p", "id": "p1", "children": [{ "text": "more" }] });
        assert!(edit(12, paragraph).is_ok());
        for (held, message) in [
            (
                12,
                "invalid material document: 13 interactive blocks over 10",
            ),
            (
                20,
                "invalid material document: 21 interactive blocks over 20",
            ),
        ] {
            let refusal = edit(held, embed("new")).err();
            assert!(
                matches!(&refusal, Some(DocumentError::Edit { code, message: sent, .. })
                    if code == "invalid_input" && sent == message),
                "{refusal:?}"
            );
        }
    }

    /// An agent's replace_block rewriting a chart a merge took past its
    /// series cap keeps the series it held: the replacement takes a new id,
    /// and its caps compare with the block it replaced. Fails if the rewrite
    /// is compared with nothing (refused as "8 chart series over 6"), or may
    /// add a series past what the block held.
    #[test]
    fn a_replaced_block_keeps_what_the_block_it_rewrites_held() {
        let chart = |id: &str, title: &str, series: usize| {
            json!({
                "type": "chart", "id": id, "children": [{ "text": "" }],
                "block": {
                    "type": "chart", "kind": "bar", "title": title, "labels": ["Jan", "Feb"],
                    "series": (0..series).map(|n| json!({ "name": format!("S{n}"), "values": [1, 2] })).collect::<Vec<_>>(),
                },
            })
        };
        let replace = |series: usize| {
            let value = [
                json!({ "type": "p", "id": "p1", "children": [{ "text": "Intro" }] }),
                chart("c1", "Sales", 8),
            ];
            compute(
                Model::Note.state_from_value(&value),
                Vec::new(),
                None,
                "note".into(),
                Change::Commands(vec![notes::edit::DocumentCommand::ReplaceBlock {
                    block_id: "c1".into(),
                    expected_text: String::new(),
                    blocks: vec![chart("c2", "Sales by month", series)],
                }]),
                None,
                &HashSet::new(),
                Some(&mut super::AgentFolds::new(1, 1)),
            )
        };
        let kept = replace(8).map(|computed| computed.value);
        assert!(
            kept.as_ref()
                .is_ok_and(|value| value[1]["block"]["series"].as_array().unwrap().len() == 8),
            "{kept:?}"
        );
        let refusal = replace(9).err();
        assert!(
            matches!(&refusal, Some(DocumentError::Edit { code, message, .. })
                if code == "invalid_input"
                    && message == "invalid material document: 9 chart series over 6"),
            "{refusal:?}"
        );
    }

    /// MCP's update_block holds a table view's lists to their caps as an
    /// editor does: one at its row cap takes no new row, while one a merge
    /// took past its view cap takes an edit that adds no view, and refuses
    /// one that does. Fails if an update may grow a list past its cap, or
    /// refuses a block a merge left past one.
    #[test]
    fn an_updated_table_view_grows_no_list_past_its_cap() {
        use notes::catalog::{TABLE_VIEW_ROWS_MAX, TABLE_VIEW_VIEWS_MAX};
        let table = |rows: usize, views: usize| {
            json!({
                "type": "table_view", "id": "tv", "children": [{ "text": "" }],
                "block": {
                    "title": "Topics",
                    "columns": [{ "id": "name", "name": "Name", "kind": "title" }],
                    "rows": (0..rows).map(|i| json!({ "id": format!("r{i}"), "name": "x" })).collect::<Vec<_>>(),
                    "views": (0..views).map(|i| json!({ "id": format!("v{i}"), "name": "V", "kind": "table" })).collect::<Vec<_>>(),
                },
            })
        };
        let update = |held: serde_json::Value, block: serde_json::Value| {
            compute(
                Model::Note.state_from_value(&[held]),
                Vec::new(),
                None,
                "note".into(),
                Change::Commands(vec![notes::edit::DocumentCommand::UpdateBlock {
                    block_id: "tv".into(),
                    block: block.as_object().cloned(),
                    remove: None,
                }]),
                None,
                &HashSet::new(),
                Some(&mut super::AgentFolds::new(1, 1)),
            )
        };
        let refused = |result: Result<_, DocumentError>, want: String| {
            let refusal = result.err();
            assert!(
                matches!(&refusal, Some(DocumentError::Edit { code, message, .. })
                    if code == "invalid_input" && *message == want),
                "{refusal:?}"
            );
        };
        let row = json!({ "rows": [{ "id": "new", "name": "New" }] });
        refused(
            update(table(TABLE_VIEW_ROWS_MAX, 1), row.clone()),
            format!(
                "invalid material document: {} table view rows over {TABLE_VIEW_ROWS_MAX}",
                TABLE_VIEW_ROWS_MAX + 1
            ),
        );
        let past = TABLE_VIEW_VIEWS_MAX + 2;
        let kept = update(table(1, past), row).map(|computed| computed.value);
        assert!(
            kept.as_ref().is_ok_and(|value| {
                let block = &value[0]["block"];
                block["views"].as_array().unwrap().len() == past
                    && block["rows"][1] == json!({ "id": "new", "name": "New" })
            }),
            "{kept:?}"
        );
        let view = json!({ "views": [{ "id": "vn", "name": "V", "kind": "table" }] });
        refused(
            update(table(1, past), view),
            format!(
                "invalid material document: {} views in a table view over {TABLE_VIEW_VIEWS_MAX}",
                past + 1
            ),
        );
    }

    /// An agent's replace_card holds a face to its cap against what the card
    /// held: a front two people's typing took to 250 characters may be cut to
    /// 240, while a front at the cap may not grow. Fails if the card's held
    /// face is not what the edit is compared with.
    #[test]
    fn a_replaced_card_face_is_held_to_what_the_card_held() {
        let replace = |held: usize, front: usize| {
            let face =
                |kind: &str, text: String| json!({ "type": kind, "children": [{ "text": text }] });
            let value = [json!({
                "type": "flashcards", "id": "set", "children": [{
                    "type": "flashcard", "id": "c1",
                    "children": [face("flashcard_front", "f".repeat(held)), face("flashcard_back", "b".into())],
                }],
            })];
            compute(
                Model::of("flashcards").state_from_value(&value),
                Vec::new(),
                None,
                "flashcards".into(),
                Change::Commands(vec![notes::edit::DocumentCommand::ReplaceCard {
                    card_id: "c1".into(),
                    front: Some("f".repeat(front)),
                    back: None,
                    expected_front: Some("f".repeat(held)),
                    expected_back: None,
                    image: None,
                    back_image: None,
                    film: None,
                    back_film: None,
                }]),
                None,
                &HashSet::new(),
                Some(&mut super::AgentFolds::new(1, 1)),
            )
        };
        let cap = notes::catalog::CARD_FRONT_MAX;
        assert!(replace(cap + 50, cap + 40).is_ok());
        let refusal = replace(cap, cap + 1).err();
        assert!(
            matches!(&refusal, Some(DocumentError::Edit { code, message, .. })
                if code == "invalid_input"
                    && message == &format!("invalid material document: {} flashcard front characters over {cap}", cap + 1)),
            "{refusal:?}"
        );
    }

    /// A quiz edit by a writer (an agent's) stops at a list's cap, as the
    /// editor does, and keeps a list a merge took past it: replacing the
    /// question with one more option than the cap is refused, the same
    /// question re-sent unchanged once a merge left it past the cap is not.
    /// Fails if server quiz writes may grow a list past its cap again.
    #[test]
    fn a_quiz_writer_grows_no_list_past_its_cap() {
        let question = |options: usize| {
            json!({
                "type": "quiz_question", "id": "q1", "children": [{ "text": "" }],
                "question": {
                    "id": "q1", "labels": "letters", "layout": "paper", "stem": [],
                    "parts": [{
                        "id": "q1-p", "marks": 1, "solution": [],
                        "blocks": [{ "type": "text", "text": "Pick" }],
                        "answer": {
                            "type": "mcq",
                            "options": (0..options).map(|i| format!("o{i}")).collect::<Vec<_>>(),
                            "correct": [0],
                        },
                    }],
                },
            })
        };
        let cap = notes::catalog::QUESTION_ANSWERS_MAX;
        let replace = |held: usize, sent: usize| {
            let value = [json!({ "type": "quiz", "id": "quiz", "children": [question(held)] })];
            let (content, keys) = items::quiz::states_from_value(&value, 0);
            let content = Scratch::new(&content, &[], None, &HashSet::new()).unwrap();
            let keys = Scratch::new(&keys, &[], None, &HashSet::new()).unwrap();
            let command = notes::edit::DocumentCommand::ReplaceChild {
                parent_type: "quiz".into(),
                node_id: "q1".into(),
                node: question(sent),
            };
            compute_quiz(&content, &keys, true, |content, keys| {
                super::quiz_commands(content, keys, &[command])
            })
        };
        let refusal = replace(cap, cap + 1).err();
        assert!(
            matches!(&refusal, Some(DocumentError::Edit { code, message, .. })
                if code == "invalid_input"
                    && message == &format!("part q1-p: an answer list: at most {cap}")),
            "{refusal:?}"
        );
        assert!(replace(cap + 2, cap + 2).is_ok());
        assert!(replace(cap + 2, cap + 1).is_ok());
    }

    /// A note an agent edit empties gets one empty paragraph in the edit's
    /// own transaction (Epo 2026-10-21), so no editor sees it empty and its
    /// Undo takes the paragraph out with the edit; a diagram left without
    /// its mermaid block is refused by the store's check instead. Fails if
    /// the edit refuses the removal of the last block again or stores an
    /// empty note.
    #[test]
    fn an_agent_edit_that_empties_a_note_leaves_an_empty_paragraph() {
        let remove = |kind: &str, value: serde_json::Value| {
            let id = value["id"].as_str().unwrap().to_owned();
            // As inspect shows it: the paragraph's text, the Mermaid source.
            let expected = value["source"].as_str().unwrap_or("last").to_owned();
            compute(
                Model::Note.state_from_value(&[value]),
                Vec::new(),
                None,
                kind.into(),
                Change::Commands(vec![notes::edit::DocumentCommand::RemoveBlock {
                    block_id: id,
                    expected_text: expected,
                }]),
                None,
                &HashSet::new(),
                Some(&mut super::AgentFolds::new(1, 1)),
            )
        };
        let computed = remove(
            "note",
            json!({ "type": "p", "id": "b1", "children": [{ "text": "last" }] }),
        )
        .unwrap();
        assert_eq!(computed.value.len(), 1, "{:?}", computed.value);
        assert_eq!(computed.value[0]["type"], "p");
        assert_eq!(computed.value[0]["children"], json!([{ "text": "" }]));
        assert_ne!(computed.value[0]["id"], "b1");
        let diagram = remove(
            "diagram",
            json!({
                "type": "mermaid", "id": "m1", "source": "flowchart LR\n  A --> B",
                "children": [{ "type": "mermaid_caption", "children": [{ "text": "" }] }],
            }),
        );
        assert!(
            matches!(&diagram, Err(DocumentError::Edit { code, .. }) if code == "invalid_input"),
            "{:?}",
            diagram.as_ref().err()
        );
    }

    /// A server write of a quiz (an agent edit, the save API) whose documents
    /// hold a block kind its rooms do not admit is refused, so no rebuilt
    /// quiz drops the block (review M1). Fails if the quiz is rebuilt.
    #[test]
    fn a_quiz_holding_an_unknown_block_is_not_rebuilt() {
        let rebuilt = |stem: serde_json::Value| {
            let value = [json!({ "type": "quiz", "id": "quiz", "children": [{
                "type": "quiz_question", "id": "q1", "children": [{ "text": "" }],
                "question": {
                    "id": "q1", "labels": "letters", "layout": "paper", "stem": stem,
                    "parts": [{
                        "id": "q1:part:1", "marks": 1, "solution": [],
                        "blocks": [{ "type": "text", "text": "True?" }],
                        "answer": { "type": "boolean", "correct": true },
                    }],
                },
            }] })];
            let (content, keys) = items::quiz::states_from_value(&value, 0);
            let content = Scratch::new(&content, &[], None, &HashSet::new()).unwrap();
            let keys = Scratch::new(&keys, &[], None, &HashSet::new()).unwrap();
            compute_quiz(&content, &keys, true, |_, _| {
                Ok((
                    notes::edit::EditOutcome::default(),
                    Some(Default::default()),
                ))
            })
        };
        assert!(matches!(
            rebuilt(json!([{ "type": "timeline", "events": [] }])),
            Err(DocumentError::Edit { code, .. }) if code == "unsupported_operation"
        ));
        assert!(rebuilt(json!([{ "type": "text", "text": "Stem" }])).is_ok());
    }

    /// A quiz edit that only removes a question writes both documents, though
    /// a deletion moves neither state vector.
    #[test]
    fn a_removal_only_quiz_edit_writes_both_documents() {
        let question = |id: &str| {
            json!({
                "type": "quiz_question", "id": id, "children": [{ "text": "" }],
                "question": {
                    "id": id, "labels": "letters", "layout": "paper", "stem": [],
                    "parts": [{
                        "id": format!("{id}-p"), "marks": 1, "solution": [],
                        "blocks": [{ "type": "text", "text": "True?" }],
                        "answer": { "type": "boolean", "correct": true },
                    }],
                },
            })
        };
        let value =
            [json!({ "type": "quiz", "id": "quiz", "children": [question("q1"), question("q2")] })];
        let (content, keys) = items::quiz::states_from_value(&value, 0);
        let content = Scratch::new(&content, &[], None, &HashSet::new()).unwrap();
        let keys = Scratch::new(&keys, &[], None, &HashSet::new()).unwrap();
        let remove = notes::edit::DocumentCommand::RemoveChild {
            parent_type: "quiz".into(),
            node_id: "q2".into(),
        };
        let computed = compute_quiz(&content, &keys, true, |content, keys| {
            super::quiz_commands(content, keys, &[remove])
        })
        .unwrap();
        let docs: Vec<_> = computed.writes.iter().map(|write| write.doc).collect();
        assert_eq!(
            docs,
            [
                crate::note_store::Doc::Content,
                crate::note_store::Doc::Keys
            ]
        );
    }

    /// The Redo payload's size of `undo`, a document's Undo payload, sent
    /// back to `base` with the edit's write applied (the stored document).
    fn redo_sent(base: &[u8], write: &Write, undo: &[u8]) -> usize {
        let room = ydoc::scratch_doc();
        ydoc::apply(&room, ydoc::decode(base).unwrap()).unwrap();
        let update = write.live_update.as_ref().unwrap();
        ydoc::apply(&room, ydoc::decode(update).unwrap()).unwrap();
        match ydoc::undo::apply_payload(&room, ydoc::decode(undo).unwrap()).unwrap() {
            ydoc::undo::Applied::Changed(change) => {
                ydoc::undo::payload(&room, change).map_or(0, |redo| redo.len())
            }
            other => panic!("{other:?}"),
        }
    }

    /// `commands` computed as an agent edit of a loaded room (a quiz: with
    /// its keys room): the edit's Undo cost and the most any of its
    /// documents' Undo or Redo payload sends; none when the commands are
    /// refused.
    fn cost_and_sent(
        kind: &str,
        base: &[u8],
        keys: Option<&[u8]>,
        commands: Vec<notes::edit::DocumentCommand>,
    ) -> Option<(usize, usize)> {
        let quiz = keys.map(|keys| super::QuizInput {
            keys: (keys.to_vec(), Vec::new()),
            live_keys: Some(keys.to_vec()),
        });
        let live = Some(base.to_vec());
        let doc = |state: &[u8]| {
            let doc = ydoc::scratch_doc();
            ydoc::apply(&doc, ydoc::decode(state).unwrap()).unwrap();
            doc
        };
        use yrs::Transact;
        let cost = match keys {
            Some(keys) => super::undo_cost(
                &commands,
                &[
                    &items::Kind::Quiz.document_value(&doc(base).transact()),
                    &items::Kind::QuizKeys.document_value(&doc(keys).transact()),
                ],
            ),
            None => super::undo_cost(
                &commands,
                &[&Model::of(kind)
                    .document_value(&doc(base).transact())
                    .unwrap()],
            ),
        };
        let computed = compute(
            base.to_vec(),
            Vec::new(),
            live,
            kind.into(),
            Change::Commands(commands),
            quiz,
            &HashSet::new(),
            Some(&mut super::AgentFolds::new(1, 1)),
        )
        .ok()?;
        let sent = computed
            .undo
            .expect("an accepted edit of a loaded room offers its payload")
            .into_iter()
            .map(|(doc, undo)| {
                let base = match doc {
                    crate::note_store::Doc::Keys => keys.unwrap(),
                    crate::note_store::Doc::Content => base,
                };
                let write = computed
                    .writes
                    .iter()
                    .find(|write| write.doc == doc)
                    .unwrap();
                undo.len().max(redo_sent(base, write, &undo))
            })
            .max()
            .unwrap_or(0);
        Some((cost, sent))
    }

    /// Every `id` in `node` made new, for a copy to insert beside it.
    fn copy_of(node: &serde_json::Value) -> serde_json::Value {
        match node {
            serde_json::Value::Object(map) => map
                .iter()
                .map(|(key, value)| match (key.as_str(), value) {
                    ("id", serde_json::Value::String(id)) => (key.clone(), json!(format!("{id}c"))),
                    _ => (key.clone(), copy_of(value)),
                })
                .collect(),
            serde_json::Value::Array(values) => values.iter().map(copy_of).collect(),
            other => other.clone(),
        }
    }

    /// Epo 2026-10-21: an agent edit's Undo is sized from its commands
    /// (`sources::undo_cost`) before its payload is built. On the notes
    /// corpus's seeded notes (paragraphs, lists, tables, math), a Mermaid
    /// block with a long caption rewritten as a small one (the kept caption
    /// rides its Redo), a card set and a quiz, every material command's cost
    /// is at least what the edit's Undo payload and its Redo payload send
    /// for each of its documents. The lowest and highest ratio per command
    /// print (STATE.md keeps them).
    /// Fails if a rule under-estimates.
    #[test]
    fn every_material_command_costs_at_least_what_its_undo_and_redo_send() {
        use base64::Engine;
        use notes::edit::DocumentCommand;
        use std::io::Read;
        use yrs::Transact;
        let mut ratios: std::collections::BTreeMap<&str, (f64, f64, usize)> = Default::default();
        let mut short = Vec::new();
        let mut check = |name: &'static str, result: Option<(usize, usize)>| {
            let Some((cost, sent)) = result else { return };
            if cost < sent {
                short.push(format!("{name}: cost {cost} < sent {sent}"));
            }
            let ratio = cost as f64 / sent.max(1) as f64;
            let entry = ratios.entry(name).or_insert((f64::MAX, 0.0, 0));
            *entry = (entry.0.min(ratio), entry.1.max(ratio), entry.2 + 1);
        };

        let mut text = String::new();
        flate2::read::GzDecoder::new(
            std::fs::File::open(concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/../notes/tests/corpus/commands.json.gz"
            ))
            .unwrap(),
        )
        .read_to_string(&mut text)
        .unwrap();
        let corpus: serde_json::Value = serde_json::from_str(&text).unwrap();
        let mut seen = std::collections::HashSet::new();
        for case in corpus.as_array().unwrap() {
            let state = case["state"].as_str().unwrap();
            if !seen.insert(state.to_owned()) {
                continue;
            }
            let base = base64::engine::general_purpose::STANDARD
                .decode(state)
                .unwrap();
            let doc = ydoc::scratch_doc();
            ydoc::apply(&doc, ydoc::decode(&base).unwrap()).unwrap();
            let blocks = notes::edit::inspect_material(&doc.transact()).unwrap();
            let value = notes::plate::value(&doc.transact()).unwrap();
            for block in blocks {
                let Some(node) = value.iter().find(|node| node["id"] == block.id.as_str()) else {
                    continue;
                };
                let (id, expected) = (block.id.clone(), block.text.clone());
                let note = |commands| cost_and_sent("note", &base, None, commands);
                check(
                    "remove_block",
                    note(vec![DocumentCommand::RemoveBlock {
                        block_id: id.clone(),
                        expected_text: expected.clone(),
                    }]),
                );
                check(
                    "replace_block",
                    note(vec![DocumentCommand::ReplaceBlock {
                        block_id: id.clone(),
                        expected_text: expected.clone(),
                        blocks: vec![copy_of(node)],
                    }]),
                );
                check(
                    "insert_block",
                    note(vec![DocumentCommand::InsertBlock {
                        after_block_id: Some(id.clone()),
                        blocks: vec![copy_of(node)],
                    }]),
                );
                if !expected.is_empty() {
                    check(
                        "replace_text",
                        note(vec![DocumentCommand::ReplaceText {
                            block_id: Some(id),
                            text: format!("{expected} and a little more"),
                            expected_text: expected,
                        }]),
                    );
                }
            }
        }

        // A front holds at most 200 characters and a back 1000.
        let card = |id: &str, words: usize| {
            json!({
                "type": "flashcard", "id": id,
                "children": [
                    { "type": "flashcard_front", "children": [{ "text": "front ".repeat(words.min(30)) }] },
                    { "type": "flashcard_back", "children": [{ "text": "back ".repeat(words) }] },
                ],
            })
        };
        let set = items::flashcards::state_from_value(
            &[json!({
                "type": "flashcards", "id": "flashcards_1",
                "children": [card("c1", 3), card("c2", 40), card("c3", 190)],
            })],
            0,
        );
        let cards = |command| cost_and_sent("flashcards", &set, None, vec![command]);
        for (id, words) in [("c1", 3), ("c2", 40), ("c3", 190)] {
            check(
                "replace_card",
                cards(DocumentCommand::ReplaceCard {
                    card_id: id.into(),
                    front: Some("new front ".repeat(15)),
                    back: Some("new back ".repeat(60)),
                    expected_front: Some("front ".repeat(words.min(30))),
                    expected_back: Some("back ".repeat(words)),
                    image: None,
                    back_image: None,
                    film: None,
                    back_film: None,
                }),
            );
            check(
                "remove_child",
                cards(DocumentCommand::RemoveChild {
                    parent_type: "flashcards".into(),
                    node_id: id.into(),
                }),
            );
            check(
                "insert_child",
                cards(DocumentCommand::InsertChild {
                    parent_type: "flashcards".into(),
                    after_node_id: Some(id.into()),
                    node: card(&format!("{id}n"), 100),
                }),
            );
        }

        // A rewrite keeps the old block's caption (`keep_caption`): a long
        // caption moves onto a small new block, so the Redo carries it.
        let mermaid = |id: &str, source: &str, caption: &str| {
            json!({
                "type": "mermaid", "id": id, "source": source, "width": "60%",
                "children": [{ "type": "mermaid_caption", "children": [{ "text": caption }] }],
            })
        };
        let captioned = Model::Note.state_from_value(&[mermaid(
            "m1",
            "flowchart LR\n  A --> B",
            &"A long caption. ".repeat(4000),
        )]);
        let kept = cost_and_sent(
            "note",
            &captioned,
            None,
            vec![DocumentCommand::ReplaceBlock {
                block_id: "m1".into(),
                expected_text: "flowchart LR\n  A --> B".into(),
                blocks: vec![mermaid("m2", "flowchart LR\n  A --> C", "")],
            }],
        );
        assert!(kept.is_some(), "the captioned rewrite was refused");
        check("replace_block", kept);

        // An update (MCP) writes what differs from the block it names: a
        // table view's long cell, a new row, a removed row and a removed
        // column with its cells; a graph's moved point and removed segment.
        let rows: Vec<_> = (0..40)
            .map(|i| json!({ "id": format!("r{i}"), "name": format!("Topic {i}"), "notes": "Read it. ".repeat(20) }))
            .collect();
        let tables = Model::Note.state_from_value(&[json!({
            "type": "table_view", "id": "tv", "children": [{ "text": "" }],
            "block": {
                "title": "Topics",
                "columns": [
                    { "id": "name", "name": "Name", "kind": "title" },
                    { "id": "notes", "name": "Notes", "kind": "text" },
                ],
                "rows": rows, "views": [{ "id": "v1", "name": "All", "kind": "table" }],
            },
        })]);
        let changed = cost_and_sent(
            "note",
            &tables,
            None,
            vec![DocumentCommand::UpdateBlock {
                block_id: "tv".into(),
                block: json!({ "rows": [
                    { "id": "r1", "name": "A much longer name. ".repeat(40) },
                    { "id": "rn", "name": "New" },
                ] })
                .as_object()
                .cloned(),
                remove: Some(
                    [
                        ("rows".to_owned(), vec!["r2".to_owned()]),
                        ("columns".to_owned(), vec!["notes".to_owned()]),
                    ]
                    .into(),
                ),
            }],
        );
        assert!(changed.is_some(), "the table view update was refused");
        check("update_block", changed);
        let graph = Model::Note.state_from_value(&[json!({
            "type": "graph", "id": "g1", "children": [{ "text": "" }],
            "block": {
                "type": "graph", "width": 320, "height": 190,
                "board": { "bbox": [-5, 5, 5, -5], "axis": true, "grid": true },
                "elements": [
                    { "type": "point", "id": "p1", "coords": [0, 0] },
                    { "type": "point", "id": "p2", "coords": [1, 1] },
                    { "type": "segment", "id": "s1", "points": ["p1", "p2"] },
                ],
            },
        })]);
        let moved = cost_and_sent(
            "note",
            &graph,
            None,
            vec![DocumentCommand::UpdateBlock {
                block_id: "g1".into(),
                block: json!({ "elements": [{ "id": "p2", "coords": [3, 2] }] })
                    .as_object()
                    .cloned(),
                remove: Some([("elements".to_owned(), vec!["s1".to_owned()])].into()),
            }],
        );
        assert!(moved.is_some(), "the graph update was refused");
        check("update_block", moved);

        let question = |id: &str, words: usize| {
            json!({
                "type": "quiz_question", "id": id, "children": [{ "text": "" }],
                "question": {
                    "id": id, "labels": "letters", "layout": "paper",
                    "stem": [{ "type": "text", "text": "Why is that so? ".repeat(words) }],
                    "parts": [{
                        "id": format!("{id}-p"), "marks": 2,
                        "solution": [{ "type": "text", "text": "Because. ".repeat(words) }],
                        "blocks": [{ "type": "text", "text": "True? ".repeat(words) }],
                        "answer": { "type": "boolean", "correct": true },
                    }],
                },
            })
        };
        let (content, keys) = items::quiz::states_from_value(
            &[
                json!({ "type": "quiz", "id": "quiz", "children": [question("q1", 2), question("q2", 80)] }),
            ],
            0,
        );
        let quiz = |command| cost_and_sent("quiz", &content, Some(&keys), vec![command]);
        for id in ["q1", "q2"] {
            check(
                "quiz replace_child",
                quiz(DocumentCommand::ReplaceChild {
                    parent_type: "quiz".into(),
                    node_id: id.into(),
                    node: question(id, 50),
                }),
            );
            check(
                "quiz remove_child",
                quiz(DocumentCommand::RemoveChild {
                    parent_type: "quiz".into(),
                    node_id: id.into(),
                }),
            );
            check(
                "quiz insert_child",
                quiz(DocumentCommand::InsertChild {
                    parent_type: "quiz".into(),
                    after_node_id: Some(id.into()),
                    node: question(&format!("{id}n"), 50),
                }),
            );
        }

        for (name, (lowest, highest, count)) in &ratios {
            eprintln!(
                "undo_cost {name}: {count} cases, cost/sent from {lowest:.1} to {highest:.1}"
            );
        }
        for name in [
            "remove_block",
            "replace_block",
            "update_block",
            "insert_block",
            "replace_text",
            "replace_card",
            "remove_child",
            "insert_child",
            "quiz replace_child",
            "quiz remove_child",
            "quiz insert_child",
        ] {
            assert!(ratios.contains_key(name), "no {name} case ran");
        }
        assert!(short.is_empty(), "{short:#?}");
    }
}
