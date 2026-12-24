//! Note persistence with delta saves (DESIGN.md 3): a base state in
//! `material_yjs_documents.state` and an append-only log in
//! `material_yjs_updates`. Every write takes the material's advisory lock, as
//! the Node server's `persistence.ts` does.

use std::collections::HashSet;
use std::sync::{Arc, LazyLock, Mutex};

use deadpool_postgres::{Pool, Transaction};
use serde_json::Value;
use sources::pool::{Largest, Measured, Pooled};
use ydoc::gc::Window;
use yrs::block::ClientID;
use yrs::updates::decoder::Decode;
use yrs::updates::encoder::Encode;
use yrs::{IdSet, ReadTxn, StateVector, Transact};

use crate::access::{self, AccessError};
use crate::board::{Indexes, StoredIndexes};
use crate::model::{BoardIds, Model};
use crate::observe::{self, Level, log};
use crate::sessions;

#[derive(Debug, thiserror::Error)]
pub enum StoreError {
    /// A shape bound the document crossed without recovering.
    #[error("invalid material document: {}", .code.as_str())]
    Limit {
        code: notes::limits::LimitCode,
        metrics: notes::limits::Metrics,
    },
    /// Not a canonical material (`MaterialDocumentValidationError`).
    #[error("invalid material document: {0}")]
    Invalid(String),
    #[error(transparent)]
    Access(AccessError),
    #[error("{0}")]
    Other(String),
}

impl From<tokio_postgres::Error> for StoreError {
    fn from(error: tokio_postgres::Error) -> Self {
        StoreError::Other(error.to_string())
    }
}

impl From<deadpool_postgres::PoolError> for StoreError {
    fn from(error: deadpool_postgres::PoolError) -> Self {
        StoreError::Other(error.to_string())
    }
}

impl From<AccessError> for StoreError {
    fn from(error: AccessError) -> Self {
        match error {
            AccessError::Database(message) => StoreError::Other(message),
            other => StoreError::Access(other),
        }
    }
}

impl StoreError {
    /// A refusal no retry can change: the room is discarded.
    pub fn permanent(&self) -> bool {
        matches!(
            self,
            StoreError::Limit { .. } | StoreError::Invalid(_) | StoreError::Access(_)
        )
    }

    /// `errorReason` for incidents.
    pub fn incident_reason(&self) -> String {
        match self {
            StoreError::Limit { code, .. } => code.as_str().to_owned(),
            StoreError::Invalid(_) => "invalid_document".into(),
            StoreError::Access(error) => error.incident_reason().into(),
            StoreError::Other(_) => "error".into(),
        }
    }
}

/// Which of a material's documents: its content, or a quiz's keys document
/// (live-items), stored in its own tables beside the content's. Both share
/// the material's `stored_version` (each append takes the next version), so
/// the projection's version and every Go rule about it stay as they were.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Doc {
    Content,
    Keys,
}

impl Doc {
    /// The base state's table and the log's.
    fn tables(self) -> (&'static str, &'static str) {
        match self {
            Doc::Content => ("material_yjs_documents", "material_yjs_updates"),
            Doc::Keys => ("material_yjs_keys", "material_yjs_key_updates"),
        }
    }

    /// The document's name in `material_yjs_windows`.
    fn name(self) -> &'static str {
        match self {
            Doc::Content => "content",
            Doc::Keys => "keys",
        }
    }
}

/// A note's durable state as a room loads it.
pub struct Loaded {
    pub base: Vec<u8>,
    pub rows: Vec<Vec<u8>>,
    pub stored_version: i64,
    pub projected_version: i64,
    pub log_bytes: i64,
    pub material_kind: String,
    /// The stored version of the latest collection's window (0: none yet).
    pub window: i64,
    /// That window's delete set: every unit a collection discarded from this
    /// document is in it (empty: none yet; Q446).
    pub collected: IdSet,
    /// A board base's indexes as stored beside it (`board::Board::load`);
    /// none for every other document, and for a board saved before they
    /// were stored, whose load fails.
    pub indexes: Option<StoredIndexes>,
}

/// The Plate envelope of `materials.content`, refused unless canonical in shape.
pub(crate) fn envelope_value(content: &Value) -> Result<&Vec<Value>, StoreError> {
    match (content.get("schemaVersion"), content.get("value")) {
        (Some(version), Some(Value::Array(value))) if version.as_i64() == Some(1) => Ok(value),
        _ => Err(StoreError::Other(
            "material content is not a valid Plate envelope".into(),
        )),
    }
}

/// First open, agent edit or command on a material without a Yjs row: seed
/// the document from its projection under the lock the caller holds. The
/// content read and the states written are noted on `largest`.
pub(crate) async fn bootstrap(
    tx: &Transaction<'_>,
    material_id: &str,
    schema: i64,
    largest: &Largest,
) -> Result<(), StoreError> {
    let rows = tx
        .query(
            "SELECT content, kind, trash_restores FROM materials WHERE id=$1 AND trashed_at IS NULL FOR UPDATE",
            &[&material_id],
        )
        .await?;
    let Some(row) = rows.first() else {
        // A trashed material keeps its content but nothing may open it.
        return Err(StoreError::Other("material not found".into()));
    };
    let content: Measured<Value> = row.get("content");
    largest.note(content.bytes);
    // A material without a Yjs row lives at schema 1 + trash_restores
    // (store.MaterialRoom). A token for an older room (minted before a trash
    // and restore, or before the cutover reset raised the floor) must not seed
    // a second lineage under that name (cutover-reset REVIEW1 L1).
    if schema < 1 + i64::from(row.get::<_, i32>("trash_restores")) {
        return Err(StoreError::Other("stale collaboration room schema".into()));
    }
    let kind: String = row.get("kind");
    let value = envelope_value(&content.value)?;
    let model = Model::of(&kind);
    // A quiz's two documents seed together from the stored questions.
    let (state, keys) = if kind == "quiz" {
        let (content, keys) = items::quiz::states_from_value(value, 0);
        (content, Some(keys))
    } else {
        (model.state_from_value(value), None)
    };
    largest.note(state.len());
    largest.note(keys.as_ref().map_or(0, Vec::len));
    let schema = i32::try_from(schema)
        .map_err(|_| StoreError::Other("invalid collaboration room schema".into()))?;
    // A board's seed (a few hundred bytes) is stored with its indexes and
    // its projection at version 1, which names no image.
    let (state_vector, delete_set, indexes, projection) = match model {
        Model::Board => {
            let seed = ydoc::scratch_doc();
            ydoc::replay(&seed, &state, &[] as &[&[u8]])
                .map_err(|error| StoreError::Other(error.to_string()))?;
            let txn = seed.transact();
            let stored = Indexes::of_doc(&txn).stored();
            let projection = Model::Board
                .projection(&txn, 1)
                .map_err(StoreError::Other)?;
            (
                Some(stored.state_vector),
                Some(stored.delete_set),
                Some(stored.rest),
                Some(Value::Array(projection)),
            )
        }
        _ => (None, None, None, None),
    };
    let inserted = tx
        .execute(
            "INSERT INTO material_yjs_documents
               (material_id, room_schema, state, stored_version, projected_version, projected_at,
                base_state_vector, base_delete_set, base_indexes, base_projection)
             VALUES ($1,$2,$3,1,1,now(),$4,$5,$6,$7)
             ON CONFLICT (material_id) DO NOTHING",
            &[
                &material_id,
                &schema,
                &state,
                &state_vector,
                &delete_set,
                &indexes,
                &projection,
            ],
        )
        .await?;
    if let Some(keys) = keys
        && inserted > 0
    {
        tx.execute(
            "INSERT INTO material_yjs_keys (material_id, state) VALUES ($1,$2)",
            &[&material_id, &keys],
        )
        .await?;
    }
    Ok(())
}

pub(crate) async fn rows(
    tx: &Transaction<'_>,
    material_id: &str,
    through: Option<i64>,
) -> Result<Vec<(i64, Vec<u8>)>, StoreError> {
    doc_rows(tx, Doc::Content, material_id, through).await
}

pub(crate) async fn doc_rows(
    tx: &Transaction<'_>,
    doc: Doc,
    material_id: &str,
    through: Option<i64>,
) -> Result<Vec<(i64, Vec<u8>)>, StoreError> {
    let (_, log) = doc.tables();
    let found = tx
        .query(
            &format!(
                "SELECT seq, update FROM {log}
                 WHERE material_id=$1 AND ($2::bigint IS NULL OR seq <= $2)
                 ORDER BY seq"
            ),
            &[&material_id, &through],
        )
        .await?;
    Ok(found
        .iter()
        .map(|row| (row.get("seq"), row.get("update")))
        .collect())
}

/// A material's stored document bytes, read without its rows (memory
/// admission, review N5): the content's base and log and its keys' (a
/// quiz's load replays its other document too), with its kind. None before
/// a first load stored it.
pub async fn stored_bytes(
    pool: &Pool,
    material_id: &str,
) -> Result<Option<(String, u64)>, StoreError> {
    let client = pool.get().await?;
    let found = client
        .query_opt(
            "SELECT m.kind, octet_length(d.state)::bigint + d.log_bytes
                    + coalesce((SELECT octet_length(k.state)::bigint + k.log_bytes
                                FROM material_yjs_keys k WHERE k.material_id=d.material_id), 0)
                    AS bytes
             FROM material_yjs_documents d JOIN materials m ON m.id=d.material_id
             WHERE d.material_id=$1",
            &[&material_id],
        )
        .await?;
    Ok(found.map(|row| (row.get("kind"), row.get::<_, i64>("bytes").max(0) as u64)))
}

/// Loads a room's base and log, bootstrapping the row on first open.
pub async fn load(
    pool: &Pool,
    material_id: &str,
    schema: i64,
    doc: Doc,
) -> Result<Loaded, StoreError> {
    let mut pooled = Pooled::new(pool.get().await?);
    let (client, largest) = pooled.parts();
    let tx = client.transaction().await?;
    access::lock_material(&tx, material_id).await?;
    let select = match doc {
        Doc::Content => {
            "SELECT d.state, d.room_schema, d.stored_version, d.projected_version, d.log_bytes,
                    d.collected_window, m.kind,
                    (SELECT w.delete_set FROM material_yjs_windows w
                     WHERE w.material_id=d.material_id AND w.document='content'
                       AND d.collected_window > 0 AND w.stored_version >= d.collected_window
                     ORDER BY w.stored_version LIMIT 1) AS collected,
                    d.base_state_vector, d.base_delete_set, d.base_indexes
             FROM material_yjs_documents d JOIN materials m ON m.id=d.material_id
             WHERE d.material_id=$1 FOR UPDATE OF d"
        }
        Doc::Keys => {
            "SELECT k.state, d.room_schema, d.stored_version, d.projected_version, k.log_bytes,
                    d.collected_window, m.kind, NULL::bytea AS collected,
                    NULL::bytea AS base_state_vector, NULL::bytea AS base_delete_set,
                    NULL::bytea AS base_indexes
             FROM material_yjs_keys k
             JOIN material_yjs_documents d ON d.material_id=k.material_id
             JOIN materials m ON m.id=k.material_id
             WHERE k.material_id=$1 FOR UPDATE OF d"
        }
    };
    let mut found = tx.query(select, &[&material_id]).await?;
    if found.is_empty() {
        bootstrap(&tx, material_id, schema, largest).await?;
        found = tx.query(select, &[&material_id]).await?;
    }
    let Some(row) = found.first() else {
        return Err(StoreError::Other("material not found".into()));
    };
    let indexes = match (
        row.get("base_state_vector"),
        row.get("base_delete_set"),
        row.get("base_indexes"),
    ) {
        (Some(state_vector), Some(delete_set), Some(rest)) => Some(StoredIndexes {
            state_vector,
            delete_set,
            rest,
        }),
        _ => None,
    };
    largest.note(row.get::<_, &[u8]>("state").len() + indexes.as_ref().map_or(0, stored_len));
    if i64::from(row.get::<_, i32>("room_schema")) != schema {
        let _ = tx.rollback().await;
        return Err(StoreError::Other("stale collaboration room schema".into()));
    }
    let rows: Vec<Vec<u8>> = doc_rows(&tx, doc, material_id, None)
        .await?
        .into_iter()
        .map(|(_, update)| update)
        .collect();
    largest.note(longest(&rows));
    let loaded = Loaded {
        base: row.get("state"),
        rows,
        stored_version: row.get("stored_version"),
        projected_version: row.get("projected_version"),
        log_bytes: row.get("log_bytes"),
        material_kind: row.get("kind"),
        window: row.get("collected_window"),
        collected: collected_deletes(row, doc)?,
        indexes,
    };
    tx.commit().await?;
    Ok(loaded)
}

/// The bytes a base's stored indexes add to its row.
fn stored_len(stored: &StoredIndexes) -> usize {
    stored.state_vector.len() + stored.delete_set.len() + stored.rest.len()
}

/// The bytes of a document's longest row.
pub(crate) fn longest(rows: &[Vec<u8>]) -> usize {
    rows.iter().map(Vec::len).max().unwrap_or(0)
}

/// A content document's delete set of the window the latest collection
/// used, or of the earliest window kept after it (a superset): the fold that
/// collects stores its own later window with it, and the newest window is
/// never pruned, so one is there whenever a collection ran. Keys documents
/// are never collected (Q274).
fn collected_deletes(row: &tokio_postgres::Row, doc: Doc) -> Result<IdSet, StoreError> {
    let window: i64 = row.get("collected_window");
    match (row.get::<_, Option<Vec<u8>>>("collected"), window) {
        _ if doc == Doc::Keys => Ok(IdSet::new()),
        (Some(set), _) => IdSet::decode_v1(&set)
            .map_err(|error| StoreError::Other(format!("invalid window snapshot: {error}"))),
        (None, 0) => Ok(IdSet::new()),
        (None, window) => Err(StoreError::Other(format!(
            "no window snapshot at or after the collected window {window}"
        ))),
    }
}

/// One store: rechecks the accounts of every contributor in the snapshot, then
/// appends the row and advances `stored_version`, with the note sessions'
/// changed rows (`sessions.rs`) and the agent steps the room admitted (`receipts`, Q402)
/// in the same transaction, so a held deletion and a step's receipt are
/// durable with the state that holds them. Returns the new version.
#[allow(clippy::too_many_arguments)]
pub async fn append(
    pool: &Pool,
    material_id: &str,
    schema: i64,
    doc: Doc,
    row: &[u8],
    actors: &[String],
    sessions: &sessions::Unsaved,
    receipts: &[AgentReceipt],
) -> Result<i64, StoreError> {
    if cfg!(debug_assertions) && material_id.contains(IT_STORE_LATER) {
        tokio::time::sleep(std::time::Duration::from_secs(3)).await;
    }
    let mut pooled = Pooled::new(pool.get().await?);
    let (client, largest) = pooled.parts();
    let tx = client.transaction().await?;
    lock_operations(&tx, receipts.iter().map(|receipt| receipt.id.as_str())).await?;
    access::lock_material(&tx, material_id).await?;
    // The sessions' users are locked with the accounts, in their order,
    // before the material (review r2 M2); none of them refuses the store.
    let mut session_users: Vec<String> = sessions.rows.iter().map(|row| row.user.clone()).collect();
    session_users.sort();
    session_users.dedup();
    // Frozen, the storage limit and the role are enforced at admission, so
    // updates already admitted save even if their writer froze or lost the role
    // since (Epo 2026-11-05; up to the writer recheck's 30 s of them, Epo
    // 2026-11-24): refusing them would discard the room under everyone else.
    access::lock_boundary(&tx, material_id, actors, &session_users).await?;
    // Every store's statements are prepared once per pooled connection.
    let current = tx
        .prepare_cached(
            // No key update: a client id's first-write insert checks its key
            // against this row (FOR KEY SHARE) and may race the sessions'
            // write below, so a stronger lock would deadlock with it (review
            // r2 M1).
            "SELECT room_schema, stored_version FROM material_yjs_documents WHERE material_id=$1 FOR NO KEY UPDATE",
        )
        .await?;
    let current = tx.query(&current, &[&material_id]).await?;
    let Some(current) = current.first() else {
        return Err(StoreError::Other("material not found".into()));
    };
    if i64::from(current.get::<_, i32>("room_schema")) != schema {
        return Err(StoreError::Other("stale collaboration room schema".into()));
    }
    let version = current.get::<_, i64>("stored_version") + 1;
    largest.note(row.len());
    append_row(&tx, doc, material_id, version, row).await?;
    save_sessions(&tx, material_id, sessions).await?;
    write_receipts(&tx, material_id, receipts).await?;
    tx.commit().await?;
    Ok(version)
}

/// An agent step's receipt (`agent_operations`), written with the write that
/// holds its change: a direct write's own transaction, or the store of the
/// room that admitted it (Q402). The Undo payload itself is never stored.
#[derive(Clone, Debug)]
pub struct AgentReceipt {
    pub id: String,
    /// `edit_document`, or `undo_edit` for an Undo or Redo.
    pub kind: &'static str,
    pub tool_version: i32,
    pub request_hash: String,
    pub actor: String,
    pub workspace_id: Option<String>,
    pub conversation_id: Option<String>,
    pub message_id: Option<String>,
    pub call_id: Option<String>,
    pub effect: Value,
    /// The step an Undo or Redo reverses.
    pub undo_of: Option<String>,
    /// The books the gateway merged into the material's record (an edit's).
    pub provenance: Option<Value>,
    /// What a note's write deleted, and its agent edit's time (Q390).
    pub held: Option<(yrs::IdSet, std::time::SystemTime)>,
}

impl AgentReceipt {
    /// The receipt as the gateway reads it.
    pub fn answer(&self) -> Value {
        let mut receipt = serde_json::json!({
            "effect": self.effect,
            "kind": self.kind,
            "operationId": self.id,
            "outcome": "succeeded",
            "toolVersion": self.tool_version,
        });
        if let Some(call) = &self.call_id {
            receipt["callId"] = serde_json::json!(call);
        }
        if let Some(workspace) = &self.workspace_id {
            receipt["workspaceId"] = serde_json::json!(workspace);
        }
        receipt
    }
}

/// The agent operations' advisory locks, in id order and before any other
/// lock (the direct write takes its own first too): a retry holds its lock
/// from its receipt check to its room's answer, so a store never commits a
/// receipt between the two (Q402).
pub(crate) async fn lock_operations<'a>(
    tx: &Transaction<'_>,
    ids: impl Iterator<Item = &'a str>,
) -> Result<(), StoreError> {
    let mut ids: Vec<&str> = ids.collect();
    ids.sort_unstable();
    ids.dedup();
    for id in ids {
        tx.execute(
            "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
            &[&format!("agent-operation:{id}")],
        )
        .await?;
    }
    Ok(())
}

/// Writes a room store's agent receipts in its transaction, which holds the
/// material's lock, each under a savepoint: one that cannot be written (its
/// chat deleted, its actor purged) is rolled back alone, reported, and
/// passed over, so the store still saves everyone's edits (Q432).
pub(crate) async fn write_receipts(
    tx: &Transaction<'_>,
    material_id: &str,
    receipts: &[AgentReceipt],
) -> Result<(), StoreError> {
    for receipt in receipts {
        tx.batch_execute("SAVEPOINT agent_receipt").await?;
        match write_receipt(tx, material_id, receipt).await {
            Ok(()) => tx.batch_execute("RELEASE SAVEPOINT agent_receipt").await?,
            Err(error) => {
                tx.batch_execute("ROLLBACK TO SAVEPOINT agent_receipt")
                    .await?;
                crate::observe::log(
                    crate::observe::Level::Warn,
                    "agent receipt passed over",
                    serde_json::json!({
                        "error": error.to_string(),
                        "operation": receipt.id,
                        "room": material_id,
                    }),
                );
                crate::observe::capture(
                    "agent receipt passed over",
                    None,
                    &[("material_id", material_id)],
                );
            }
        }
    }
    Ok(())
}

/// One agent receipt in the caller's transaction, which holds the
/// material's lock: the provenance its edit credits, the receipt row and the
/// holds of what it deleted. One already stored, or naming a step another
/// receipt reversed, is passed over and logged.
pub(crate) async fn write_receipt(
    tx: &Transaction<'_>,
    material_id: &str,
    receipt: &AgentReceipt,
) -> Result<(), StoreError> {
    if let Some(provenance) = &receipt.provenance {
        tx.execute(
            "UPDATE materials SET provenance=$2 WHERE id=$1",
            &[&material_id, provenance],
        )
        .await?;
    }
    let written = tx
        .execute(
            "INSERT INTO agent_operations
             (id, kind, tool_version, request_hash, actor_user_id, workspace_id, conversation_id,
              message_id, call_id, outcome, effect, undo_of)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'succeeded',$10,$11)
             ON CONFLICT DO NOTHING",
            &[
                &receipt.id,
                &receipt.kind,
                &receipt.tool_version,
                &receipt.request_hash,
                &receipt.actor,
                &receipt.workspace_id,
                &receipt.conversation_id,
                &receipt.message_id,
                &receipt.call_id,
                &receipt.effect,
                &receipt.undo_of,
            ],
        )
        .await?;
    if written == 0 {
        crate::observe::log(
            crate::observe::Level::Warn,
            "agent receipt passed over",
            serde_json::json!({ "operation": receipt.id, "room": material_id }),
        );
    }
    if let Some((held, edited)) = &receipt.held
        && !held.is_empty()
    {
        hold_agent(tx, material_id, held.clone(), *edited).await?;
    }
    Ok(())
}

/// A note's sessions as stored (`sessions.rs`): those seen within the cap
/// and the ids whose records were lost. A session record that cannot be read
/// is dropped alone (Q382, Epo 2026-10-26): its row is written lost
/// (`sessions::LOST`, its tab late when it returns, Q385) and the caller
/// reports it. The agent holds are not the room's (see [hold_agent]).
pub async fn load_sessions(
    pool: &Pool,
    material_id: &str,
) -> Result<(sessions::Sessions, sessions::Damaged), StoreError> {
    let client = pool.get().await?;
    let rows = client
        .query(
            "SELECT client_id, user_id, acked_version, seen_at, held FROM material_yjs_client_ids
             WHERE material_id=$1 AND document='content' AND NOT expired
               AND seen_at > now() - make_interval(hours => $2)",
            &[
                &material_id,
                &((sessions::COUNTED_FOR.as_secs() / 3600) as i32),
            ],
        )
        .await?;
    let lost = client
        .query(
            "SELECT client_id FROM material_yjs_client_ids
             WHERE material_id=$1 AND document='content' AND acked_version=$2",
            &[&material_id, &sessions::LOST],
        )
        .await?;
    let (sessions, damaged) = sessions::Sessions::load(
        rows.iter().map(|row| {
            (
                row.get::<_, i64>(0) as u64,
                row.get(1),
                row.get(2),
                row.get(3),
                row.get(4),
            )
        }),
        lost.iter().map(|row| row.get::<_, i64>(0) as u64),
    );
    if !damaged.sessions.is_empty() {
        let clients: Vec<i64> = damaged.sessions.iter().map(|&id| id as i64).collect();
        client
            .execute(
                "UPDATE material_yjs_client_ids SET acked_version=$3, seen_at=NULL, held=NULL
                 WHERE material_id=$1 AND document='content' AND client_id = ANY($2)",
                &[&material_id, &clients, &sessions::LOST],
            )
            .await?;
    }
    Ok((sessions, damaged))
}

/// Writes what changed of a note's sessions beside their client ids'
/// records, in one statement (review r1 L2): a live session's version and
/// last seen, its held deletions only when they changed (review r2 L4), an
/// ended one's cleared (the record's row is made if its first write's has
/// not landed yet). Never for an
/// account whose deletion began or ended (review r1 L5): a store locked the
/// live ones first (`lock_boundary`'s bystanders), so a purge waits for it
/// and then deletes what it wrote; the unload write (`save_sessions_now`)
/// only leaves out the accounts whose deletion began before its statement
/// (review r3 N2).
pub(crate) async fn save_sessions(
    tx: &Transaction<'_>,
    material_id: &str,
    unsaved: &sessions::Unsaved,
) -> Result<(), StoreError> {
    if !unsaved.rows.is_empty() {
        let (mut clients, mut users, mut versions, mut seen, mut changed, mut held) = (
            Vec::new(),
            Vec::new(),
            Vec::new(),
            Vec::new(),
            Vec::new(),
            Vec::new(),
        );
        for row in &unsaved.rows {
            clients.push(row.client);
            users.push(row.user.as_str());
            versions.push(row.version);
            seen.push(row.seen);
            changed.push(row.held_changed);
            held.push(row.held.as_deref());
        }
        let upsert = tx
            .prepare_cached(
                "INSERT INTO material_yjs_client_ids
               (material_id, document, client_id, user_id, acked_version, seen_at, held)
             SELECT $1, 'content', r.client, r.user_id, r.version, r.seen, r.held
             FROM unnest($2::bigint[], $3::text[], $4::bigint[], $5::timestamptz[],
                         $6::boolean[], $7::bytea[])
               AS r(client, user_id, version, seen, changed, held)
             JOIN users u ON u.id = r.user_id
               AND u.deleted_at IS NULL AND u.deletion_requested_at IS NULL
             ON CONFLICT (material_id, document, client_id) DO UPDATE
             SET acked_version=EXCLUDED.acked_version, seen_at=EXCLUDED.seen_at,
                 held=CASE WHEN (SELECT changed FROM unnest($2::bigint[], $6::boolean[])
                                   AS c(client, changed) WHERE c.client=EXCLUDED.client_id)
                      THEN EXCLUDED.held ELSE material_yjs_client_ids.held END
             WHERE material_yjs_client_ids.user_id=EXCLUDED.user_id",
            )
            .await?;
        tx.execute(
            &upsert,
            &[
                &material_id,
                &clients,
                &users,
                &versions,
                &seen,
                &changed,
                &held,
            ],
        )
        .await?;
    }
    Ok(())
}

/// Holds what an agent edit, or its Undo or Redo, deleted in a note
/// (`sessions::agent_held`, Q390): written in the write's own transaction,
/// which holds the document row, whether or not a room is loaded, so no
/// fold collects what its Undo payload may restore (P2). `edited` is the
/// agent edit's time. A stored record that cannot be read is dropped and
/// reported, and the write goes on (Q386).
pub(crate) async fn hold_agent(
    tx: &Transaction<'_>,
    material_id: &str,
    ids: yrs::IdSet,
    edited: std::time::SystemTime,
) -> Result<(), StoreError> {
    let stored: Option<Vec<u8>> = tx
        .query_one(
            "SELECT agent_held FROM material_yjs_documents WHERE material_id=$1",
            &[&material_id],
        )
        .await?
        .get(0);
    let now = std::time::SystemTime::now();
    let (held, damaged) = sessions::agent_held(stored.as_deref(), ids, edited, now);
    if damaged {
        unreadable_agent_holds(material_id);
    }
    if held != stored {
        tx.execute(
            "UPDATE material_yjs_documents SET agent_held=$2 WHERE material_id=$1",
            &[&material_id, &held],
        )
        .await?;
    }
    Ok(())
}

/// Q386 (Epo 2026-10-26): an agent holds record that cannot be read is
/// dropped and reported; the note loads and is written as before.
fn unreadable_agent_holds(material_id: &str) {
    crate::observe::capture(
        "unreadable agent holds",
        None,
        &[("room", material_id), ("stage", "agent_holds")],
    );
}

/// The sessions' rows when a note room unloads (the acknowledgements and
/// departures after its last store): best effort, since older rows only
/// count a session for less long or at an older version.
pub async fn save_sessions_now(
    pool: &Pool,
    material_id: &str,
    unsaved: &sessions::Unsaved,
) -> Result<(), StoreError> {
    let mut client = pool.get().await?;
    let tx = client.transaction().await?;
    // The document row first, as a store takes it (review r2 L5); the
    // users are filtered, not locked, so no account lock follows it.
    tx.execute(
        "SELECT 1 FROM material_yjs_documents WHERE material_id=$1 FOR NO KEY UPDATE",
        &[&material_id],
    )
    .await?;
    save_sessions(&tx, material_id, unsaved).await?;
    tx.commit().await?;
    Ok(())
}

/// The caller holds the material lock and replayed the entire prior log.
/// Leave the version, agent holds and collection windows untouched. The
/// next row is appended in this same transaction.
pub(crate) async fn fold_before_append(
    tx: &Transaction<'_>,
    doc: Doc,
    material_id: &str,
    through: i64,
    base: &[u8],
) -> Result<(), StoreError> {
    let (state_table, log) = doc.tables();
    tx.execute(
        &format!(
            "WITH folded AS (DELETE FROM {log} WHERE material_id=$1 AND seq <= $2)
                  UPDATE {state_table} SET state=$3, log_rows=0, log_bytes=0 WHERE material_id=$1"
        ),
        &[&material_id, &through, &base],
    )
    .await?;
    Ok(())
}

/// Appends `row` as version `version` of `doc` under the caller's lock: the
/// material's version moves for either document, the log counters are the
/// document's own.
pub(crate) async fn append_row(
    tx: &Transaction<'_>,
    doc: Doc,
    material_id: &str,
    version: i64,
    row: &[u8],
) -> Result<(), StoreError> {
    let (_, log) = doc.tables();
    // A store's statements, prepared once per pooled connection.
    let insert = tx
        .prepare_cached(&format!(
            "INSERT INTO {log} (material_id, seq, update) VALUES ($1,$2,$3)"
        ))
        .await?;
    tx.execute(&insert, &[&material_id, &version, &row]).await?;
    let bytes = row.len() as i64;
    match doc {
        Doc::Content => {
            let advance = tx
                .prepare_cached(
                    "UPDATE material_yjs_documents
                     SET stored_version=$2, log_bytes=log_bytes+$3, log_rows=log_rows+1,
                         projection_error=NULL, updated_at=now()
                     WHERE material_id=$1",
                )
                .await?;
            tx.execute(&advance, &[&material_id, &version, &bytes])
                .await?;
        }
        Doc::Keys => {
            let advance = tx
                .prepare_cached(
                    "UPDATE material_yjs_documents
                     SET stored_version=$2, projection_error=NULL, updated_at=now()
                     WHERE material_id=$1",
                )
                .await?;
            tx.execute(&advance, &[&material_id, &version]).await?;
            let counters = tx
                .prepare_cached(
                    "UPDATE material_yjs_keys SET log_bytes=log_bytes+$2, log_rows=log_rows+1
                     WHERE material_id=$1",
                )
                .await?;
            tx.execute(&counters, &[&material_id, &bytes]).await?;
        }
    }
    Ok(())
}

/// What a fold removed from the log, and the new base size; with a
/// collection, its window and held set, at which the open room collects its
/// own document (Q401).
pub struct Folded {
    pub rows: usize,
    pub log_bytes: i64,
    pub base_bytes: i64,
    pub collected: Option<(Window, IdSet)>,
    /// A board's new base, at its length, and the indexes stored with it,
    /// for the board room's swap (`board::Board::folded`).
    pub board: Option<(Vec<u8>, Indexes)>,
}

/// A board's new base as its fold built it: its indexes, as built and as
/// stored, and its projection (`Model::projection` at the fold's version).
struct BoardBase {
    indexes: Indexes,
    stored: StoredIndexes,
    projection: Vec<Value>,
}

/// What a fold's collection must keep (`ydoc::gc`), from the room's
/// sessions (`sessions::Holds`).
pub struct Holds {
    /// The oldest stored_version every counted session has reached: the
    /// window is the newest snapshot stored at or before it. None when no
    /// session is counted: the window is the folded document itself.
    pub reached: Option<i64>,
    /// H: what may still be restored, so nothing next to it is collected:
    /// what counted sessions deleted (their Undo) and what agent steps
    /// deleted (their Undo and Redo re-create it, naming the deleted items).
    pub held: IdSet,
    /// The open room's own client, whose contributor-marker chains stay.
    pub live_room: Option<ClientID>,
    /// Whether no other life of the room is loaded, asked under the
    /// material's lock: one loaded before this fold checks JOINs against
    /// the window it read, so the fold then collects nothing; one loading
    /// after it waits for the lock and reads the window this fold writes.
    /// False too while another collaboration process is seen (L1).
    pub alone: Box<dyn Fn() -> bool + Send>,
}

/// Window snapshots a document keeps (`material_yjs_windows`): the newest of
/// each hour, for the latest this many hours that have one (Q400), so a
/// collection can reach a session counted up to 24 h back.
const WINDOW_HOURS: i64 = 25;

/// Debug builds only: the integration tests' collection that panics, for a
/// material whose id holds this.
const IT_PANIC_COLLECTION: &str = "capy-it-panic-collection";

/// Debug builds only: the integration tests' fold that waits 5 s before it
/// starts, for a material whose id holds this.
const IT_FOLD_LATER: &str = "capy-it-fold-later";

/// Debug builds only: the integration tests' store that waits 3 s before it
/// starts, for a material whose id holds this.
const IT_STORE_LATER: &str = "capy-it-store-later";

/// Debug builds only: the integration tests' fold that, having discarded
/// units, returns 3 s after it committed, for a material whose id holds
/// this: its open room still holds what the stored copy collected meanwhile.
const IT_FOLDED_LATER: &str = "capy-it-folded-later";

/// A room can reopen before its unload runs. Check the durable log under
/// the same lock as a writer, even when the closing board saw no rows.
/// Release both the lock and the connection before waiting for memory.
/// A dirty board goes through the regular locked fold, which reads the
/// current rows and rechecks the schema after the wait.
pub async fn fold_unloaded_board(
    pool: &Pool,
    material_id: &str,
    schema: i64,
    work: &crate::work::WorkLimit,
) -> Result<(), StoreError> {
    let pending = {
        let mut client = pool.get().await?;
        let tx = client.transaction().await?;
        access::lock_material(&tx, material_id).await?;
        let row = tx
            .query_opt(
                "SELECT octet_length(d.state)::bigint + d.log_bytes
                 FROM material_yjs_documents d
                 WHERE d.material_id=$1 AND d.room_schema::bigint=$2 AND EXISTS (
                     SELECT 1 FROM material_yjs_updates WHERE material_id=$1
                 ) FOR UPDATE OF d",
                &[&material_id, &schema],
            )
            .await?;
        tx.commit().await?;
        row
    };
    let Some(row) = pending else {
        return Ok(());
    };
    let kind = crate::work::WorkKind::UnloadFold;
    let bytes = row.get::<_, i64>(0).max(0) as u64;
    let permit = work.acquire(kind, material_id, kind.charge(bytes)).await;
    fold(
        pool,
        material_id,
        schema,
        Doc::Content,
        None,
        None,
        Some(permit),
    )
    .await?;
    Ok(())
}

/// Merges the base and the rows up to `through` (all when `None`) into a new
/// base after the load check (DESIGN.md 3.5). Rows appended meanwhile stay.
/// With `holds` (the collection's switch on, notes only) the new base is
/// collected in place at the window the holds choose, when one qualifies,
/// that window's version is kept as the latest (`collected_window`), and
/// the folded document is stored as a later window candidate. A collection
/// the guard refuses, or that panics, folds uncollected and is reported once
/// per material (human/ 2026-10-24); the next fold collects again. A board's
/// new base is stored with its indexes (`board::Indexes::stored`) and its
/// projection at the version of the last row folded (`base_projection`,
/// which every board projection after it reads), and returned with its
/// indexes (`Folded::board`). A board's fold brings its board
/// work `permit` (`work.rs`), taken before the material's lock, and gives it
/// back once the new base is stored and the replay freed.
#[allow(clippy::too_many_arguments)]
pub async fn fold(
    pool: &Pool,
    material_id: &str,
    schema: i64,
    doc: Doc,
    through: Option<i64>,
    holds: Option<Holds>,
    permit: Option<crate::work::Permit>,
) -> Result<Option<Folded>, StoreError> {
    if cfg!(debug_assertions) && material_id.contains(IT_FOLD_LATER) {
        tokio::time::sleep(std::time::Duration::from_secs(5)).await;
    }
    let mut pooled = Pooled::new(pool.get().await?);
    let (client, largest) = pooled.parts();
    let tx = client.transaction().await?;
    access::lock_material(&tx, material_id).await?;
    let (state_table, log) = doc.tables();
    // A clean close still checks the schema and releases damaged holds.
    // Keep the (possibly multi-MiB) base in Postgres when no row qualifies.
    let current = tx
        .query_opt(
            &format!(
                "SELECT CASE WHEN EXISTS (
                     SELECT 1 FROM {log} WHERE material_id=$1 AND ($2::bigint IS NULL OR seq <= $2)
                 ) THEN s.state END AS state, d.room_schema, d.agent_held, m.kind
                 FROM {state_table} s
                 JOIN material_yjs_documents d ON d.material_id=s.material_id
                 JOIN materials m ON m.id=s.material_id
                 WHERE s.material_id=$1 FOR UPDATE OF d"
            ),
            &[&material_id, &through],
        )
        .await?;
    let Some(current) = current else {
        return Ok(None);
    };
    let base: Option<&[u8]> = current.get("state");
    if let Some(base) = base {
        largest.note(base.len());
    }
    if i64::from(current.get::<_, i32>("room_schema")) != schema {
        let _ = tx.rollback().await;
        return Ok(None);
    }
    let model = match doc {
        Doc::Content => Model::of(current.get("kind")),
        Doc::Keys => Model::Item(items::Kind::QuizKeys),
    };
    // What the agent holds keep, read under the document row this fold
    // holds, so it covers every row it folds: the collection's part of H
    // beside the room's session holds (never from room memory: holds of an
    // edit not stored yet belong to rows past `through`). The open room's
    // live pass takes the same H (`Folded::collected`).
    let mut holds = holds;
    if doc == Doc::Content && current.get::<_, String>("kind") == "note" {
        let stored: Option<Vec<u8>> = current.get("agent_held");
        let (held, damaged) =
            sessions::agent_holds(stored.as_deref(), std::time::SystemTime::now());
        // Dropped once reported (Q386, review r2 L1): later folds read none.
        if damaged {
            unreadable_agent_holds(material_id);
            tx.execute(
                "UPDATE material_yjs_documents SET agent_held=NULL WHERE material_id=$1",
                &[&material_id],
            )
            .await?;
        }
        if let Some(holds) = holds.as_mut() {
            holds.held.merge_with(held);
        }
    }
    if base.is_none() {
        tx.commit().await?;
        return Ok(None);
    }
    let rows = doc_rows(&tx, doc, material_id, through).await?;
    for (_, row) in &rows {
        largest.note(row.len());
    }
    let Some(&(last, _)) = rows.last() else {
        // Nothing to fold; a dropped holds record still commits.
        tx.commit().await?;
        return Ok(None);
    };
    let windows = match holds {
        Some(_) => windows(&tx, material_id, doc).await?,
        None => Vec::new(),
    };
    let alone = holds.as_ref().is_some_and(|holds| (holds.alone)());
    let folded_bytes: i64 = rows.iter().map(|(_, row)| row.len() as i64).sum();
    let count = rows.len();
    let it_panic = cfg!(debug_assertions) && material_id.contains(IT_PANIC_COLLECTION);
    let board = model == Model::Board;
    // The state, the folded document as a window candidate, the window and
    // held set of a collection, why the guard refused one, the units it
    // discarded, and a board's base indexes and projection.
    type Built = (
        Vec<u8>,
        Option<Window>,
        Option<(Window, IdSet)>,
        Option<String>,
        u64,
        Option<BoardBase>,
    );
    let (state, window, collected, refused, discarded, board_base) =
        tokio::task::spawn_blocking(move || -> Result<Built, StoreError> {
            let scratch = ydoc::scratch_doc();
            let updates: Vec<Vec<u8>> = rows.into_iter().map(|(_, row)| row).collect();
            let base: &[u8] = current.get("state");
            ydoc::replay(&scratch, base, &updates)
                .map_err(|error| StoreError::Other(error.to_string()))?;
            drop((current, updates));
            let txn = scratch.transact();
            model.assert_roots(&txn).map_err(StoreError::Invalid)?;
            // A board keeps no sessions, so it never collects: its base is
            // the whole scratch document, whose indexes and projection go
            // with it. The fold is where a board's document becomes content:
            // between folds only its images and version move
            // (`model::board_projection_since`).
            let Some(holds) = holds else {
                let indexes = board
                    .then(|| {
                        let indexes = Indexes::of_doc(&txn);
                        let stored = indexes.stored();
                        let projection = model.projection(&txn, last)?;
                        Ok(BoardBase {
                            indexes,
                            stored,
                            projection,
                        })
                    })
                    .transpose()
                    .map_err(StoreError::Other)?;
                drop(txn);
                let mut state = whole(&scratch);
                // A board's base is its room's until the next fold, so it is
                // kept at its length: the encoder doubled its buffer as it
                // grew (an 8 MiB allocation for a 4.3 MB base).
                if board {
                    state.shrink_to_fit();
                }
                return Ok((state, None, None, None, 0, indexes));
            };
            let now = Window::of(&txn, last);
            drop(txn);
            let window = match holds.reached {
                None => Some(&now),
                Some(reached) => ydoc::gc::window_for(&windows, reached),
            }
            .filter(|_| alone);
            let Some(window) = window else {
                return Ok((whole(&scratch), Some(now), None, None, 0, None));
            };
            let collected = guarded(|| {
                if it_panic {
                    panic!("integration test collection panic");
                }
                let collected = ydoc::gc::collect(&scratch, window, &holds.held, holds.live_room);
                loaded(&collected.state, &scratch, model, 0)?;
                Ok(collected)
            });
            Ok(match collected {
                Ok(collected) => {
                    let at = (window.clone(), holds.held);
                    (
                        collected.state,
                        Some(now),
                        Some(at),
                        None,
                        collected.units,
                        None,
                    )
                }
                Err(why) => (whole(&scratch), Some(now), None, Some(why), 0, None),
            })
        })
        .await
        .map_err(|error| StoreError::Other(error.to_string()))??;
    let after_bytes = state.len() as i64;
    let indexes = if board {
        let Some(BoardBase {
            indexes,
            stored,
            projection,
        }) = board_base
        else {
            return Err(StoreError::Other(
                "a board's fold built no base indexes".into(),
            ));
        };
        largest.note(state.len() + stored_len(&stored));
        let projection = Value::Array(projection);
        tx.execute(
            "UPDATE material_yjs_documents
             SET state=$2, log_bytes=log_bytes-$3, log_rows=log_rows-$4,
                 base_state_vector=$5, base_delete_set=$6, base_indexes=$7, base_projection=$8
             WHERE material_id=$1",
            &[
                &material_id,
                &state,
                &folded_bytes,
                &(count as i32),
                &stored.state_vector,
                &stored.delete_set,
                &stored.rest,
                &projection,
            ],
        )
        .await?;
        Some(indexes)
    } else {
        largest.note(state.len());
        tx.execute(
            &format!(
                "UPDATE {state_table}
                 SET state=$2, log_bytes=log_bytes-$3, log_rows=log_rows-$4
                 WHERE material_id=$1"
            ),
            &[&material_id, &state, &folded_bytes, &(count as i32)],
        )
        .await?;
        None
    };
    tx.execute(
        &format!("DELETE FROM {log} WHERE material_id=$1 AND seq <= $2"),
        &[&material_id, &last],
    )
    .await?;
    if let Some(window) = window {
        store_window(&tx, material_id, doc, &window).await?;
    }
    if let Some((window, _)) = &collected {
        tx.execute(
            "UPDATE material_yjs_documents SET collected_window=GREATEST(collected_window, $2)
             WHERE material_id=$1",
            &[&material_id, &window.stored_version],
        )
        .await?;
    }
    tx.commit().await?;
    // The connection's buffers and a note's new base go before the permit,
    // whose drop asks for a trim; a board's new base is the board room's
    // next base.
    drop(pooled);
    let board = match indexes {
        Some(indexes) => Some((state, indexes)),
        None => {
            drop(state);
            None
        }
    };
    drop(permit);
    if let Some(why) = refused {
        report_refusal(material_id, doc, "fold", &why);
    }
    if cfg!(debug_assertions) && discarded > 0 && material_id.contains(IT_FOLDED_LATER) {
        tokio::time::sleep(std::time::Duration::from_secs(3)).await;
    }
    Ok(Some(Folded {
        rows: count,
        log_bytes: folded_bytes,
        base_bytes: after_bytes,
        collected,
        board,
    }))
}

/// The open room's document collected at its threshold fold's window and
/// held set (Q401), loaded into a new document under the room's client id,
/// whose own marker chains stay. None when nothing was discarded; the
/// guard's reason (or the panic's) when the new document loads with
/// something pending, lacks the model's roots or holds another value.
pub fn collect_live(
    doc: &yrs::Doc,
    window: &Window,
    held: &IdSet,
    model: Model,
) -> Result<Option<(yrs::Doc, u64)>, String> {
    guarded(|| {
        let client = doc.client_id();
        let collected = ydoc::gc::collect(doc, window, held, Some(client));
        if collected.units == 0 {
            return Ok(None);
        }
        let live = loaded(&collected.state, doc, model, client.get())?;
        Ok(Some((live, collected.units)))
    })
}

fn whole(doc: &yrs::Doc) -> Vec<u8> {
    doc.transact()
        .encode_state_as_update_v1(&StateVector::default())
}

/// The guard: the collected `state` loaded into a new document under
/// `client` (0: any), if it loads with nothing pending, keeps the model's
/// roots and holds the state vector and document value of `before`
/// (joiners, open tabs and the room's durable cover rely on the vector);
/// otherwise why not.
fn loaded(state: &[u8], before: &yrs::Doc, model: Model, client: u64) -> Result<yrs::Doc, String> {
    let loaded = yrs::Doc::with_options(ydoc::doc_options(client));
    ydoc::replay(&loaded, state, &[] as &[&[u8]]).map_err(|error| error.to_string())?;
    {
        let (before, after) = (before.transact(), loaded.transact());
        model.assert_roots(&after)?;
        let equal = match model {
            Model::Note => notes::plate::same_value(&before, &after).map_err(|e| e.to_string())?,
            _ => model.document_value(&before)? == model.document_value(&after)?,
        };
        if !equal {
            return Err("the collected state holds another value".into());
        }
        if before.state_vector() != after.state_vector() {
            return Err("the collected state holds another state vector".into());
        }
    }
    Ok(loaded)
}

/// `collect` (a collection and its guard) with a panic in it counted as a
/// refusal, with why. Its panic event is muted (no client on the hub it runs
/// under), so it reaches Sentry once, as a refusal.
fn guarded<T>(collect: impl FnOnce() -> Result<T, String>) -> Result<T, String> {
    let muted = Arc::new(sentry::Hub::new(None, Arc::new(Default::default())));
    let ran = sentry::Hub::run(muted, || {
        std::panic::catch_unwind(std::panic::AssertUnwindSafe(collect))
    });
    ran.unwrap_or_else(|panic| {
        let why = panic
            .downcast_ref::<&str>()
            .map(|why| (*why).to_owned())
            .or_else(|| panic.downcast_ref::<String>().cloned())
            .unwrap_or_default();
        Err(format!("panicked: {why}"))
    })
}

/// Materials whose refused collection this process reported.
static REPORTED: LazyLock<Mutex<HashSet<String>>> = LazyLock::new(Default::default);

/// Reports a refused collection (`stage`: the stored fold's, or the open
/// room's live one) to Sentry the first time for its material in this
/// process, and logs every one; whether it reported.
pub fn report_refusal(material_id: &str, doc: Doc, stage: &str, why: &str) -> bool {
    let first = REPORTED
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .insert(material_id.to_owned());
    log(
        Level::Info,
        "in-place collection refused",
        serde_json::json!({
            "room": material_id,
            "document": doc.name(),
            "error": why,
            "reported": first,
            "stage": stage,
        }),
    );
    if first {
        observe::capture(
            &format!("in-place collection refused, kept uncollected: {why}"),
            None,
            &[
                ("room", material_id),
                ("file_id", material_id),
                ("document", doc.name()),
                ("stage", stage),
            ],
        );
    }
    first
}

/// A document's window snapshots.
async fn windows(
    tx: &Transaction<'_>,
    material_id: &str,
    doc: Doc,
) -> Result<Vec<Window>, StoreError> {
    let rows = tx
        .query(
            "SELECT stored_version, state_vector, delete_set FROM material_yjs_windows
             WHERE material_id=$1 AND document=$2",
            &[&material_id, &doc.name()],
        )
        .await?;
    let invalid = |error: yrs::encoding::read::Error| {
        StoreError::Other(format!("invalid window snapshot: {error}"))
    };
    rows.iter()
        .map(|row| {
            Ok(Window {
                stored_version: row.get("stored_version"),
                state_vector: StateVector::decode_v1(row.get("state_vector")).map_err(invalid)?,
                delete_set: IdSet::decode_v1(row.get("delete_set")).map_err(invalid)?,
            })
        })
        .collect()
}

/// Stores `window` as a later collection's candidate and keeps the newest of
/// each hour, for the latest [WINDOW_HOURS] hours that have one.
async fn store_window(
    tx: &Transaction<'_>,
    material_id: &str,
    doc: Doc,
    window: &Window,
) -> Result<(), StoreError> {
    tx.execute(
        "INSERT INTO material_yjs_windows
           (material_id, document, stored_version, state_vector, delete_set)
         VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING",
        &[
            &material_id,
            &doc.name(),
            &window.stored_version,
            &window.state_vector.encode_v1(),
            &window.delete_set.encode_v1(),
        ],
    )
    .await?;
    tx.execute(
        "DELETE FROM material_yjs_windows
         WHERE material_id=$1 AND document=$2 AND stored_version NOT IN (
           SELECT DISTINCT ON (date_trunc('hour', created_at)) stored_version
           FROM material_yjs_windows
           WHERE material_id=$1 AND document=$2
           ORDER BY date_trunc('hour', created_at) DESC, stored_version DESC
           LIMIT $3)",
        &[&material_id, &doc.name(), &WINDOW_HOURS],
    )
    .await?;
    Ok(())
}

/// Moves a material to its next room schema after a discard threw unsaved
/// state away (`resetLineage`).
pub async fn reset_lineage(
    pool: &Pool,
    material_id: &str,
    schema: i64,
) -> Result<bool, StoreError> {
    let mut client = pool.get().await?;
    let tx = client.transaction().await?;
    access::lock_material(&tx, material_id).await?;
    let schema = i32::try_from(schema)
        .map_err(|_| StoreError::Other("invalid collaboration room schema".into()))?;
    let moved = tx
        .execute(
            "UPDATE material_yjs_documents SET room_schema=room_schema+1, updated_at=now()
             WHERE material_id=$1 AND room_schema=$2",
            &[&material_id, &schema],
        )
        .await?;
    // The old lineage's sessions end with it: their tabs never rejoin this
    // one (review r2 L3).
    if moved > 0 {
        tx.execute(
            "UPDATE material_yjs_client_ids SET seen_at=NULL, held=NULL
             WHERE material_id=$1 AND document='content'",
            &[&material_id],
        )
        .await?;
    }
    tx.commit().await?;
    Ok(moved > 0)
}

/// The room a material's editors use now (`currentRoom`).
pub async fn current_room(pool: &Pool, material_id: &str) -> Result<Option<String>, StoreError> {
    let client = pool.get().await?;
    let rows = client
        .query(
            "SELECT room_schema FROM material_yjs_documents WHERE material_id=$1",
            &[&material_id],
        )
        .await?;
    Ok(rows.first().map(|row| {
        format!(
            "material:{material_id}:schema:{}",
            row.get::<_, i32>("room_schema")
        )
    }))
}

/// Records why a projection failed (`recordProjectionError`).
pub async fn record_projection_error(
    pool: &Pool,
    material_id: &str,
    version: i64,
    message: &str,
) -> Result<(), StoreError> {
    let client = pool.get().await?;
    let message: String = message.chars().take(2000).collect();
    client
        .execute(
            "UPDATE material_yjs_documents SET projection_error=$3
             WHERE material_id=$1 AND projected_version < $2 AND stored_version >= $2",
            &[&material_id, &version, &message],
        )
        .await?;
    Ok(())
}

/// Whether a material is in Trash.
pub async fn in_trash(pool: &Pool, material_id: &str) -> Result<bool, StoreError> {
    let client = pool.get().await?;
    let rows = client
        .query(
            "SELECT trashed_at IS NOT NULL FROM materials WHERE id=$1",
            &[&material_id],
        )
        .await?;
    Ok(rows.first().is_some_and(|row| row.get(0)))
}

/// Rows whose projection lags, idle for `idle_seconds`, oldest first. A
/// material in Trash is left out, as the gateway refuses its projection
/// (Q778 A): restored, it lags again and is taken up.
pub async fn pending_projections(
    pool: &Pool,
    idle_seconds: f64,
    limit: i64,
) -> Result<Vec<(String, i64)>, StoreError> {
    let client = pool.get().await?;
    let rows = client
        .query(
            "SELECT d.material_id, d.stored_version FROM material_yjs_documents d
             JOIN materials m ON m.id=d.material_id AND m.trashed_at IS NULL
             WHERE d.projected_version < d.stored_version
               AND d.updated_at < now() - make_interval(secs => $1)
             ORDER BY d.updated_at LIMIT $2",
            &[&idle_seconds, &limit],
        )
        .await?;
    Ok(rows
        .iter()
        .map(|row| (row.get("material_id"), row.get("stored_version")))
        .collect())
}

/// A material's durable documents: the content's base and log, and a
/// quiz's keys base and log.
pub struct Durable {
    pub version: i64,
    pub base: Vec<u8>,
    pub rows: Vec<Vec<u8>>,
    pub kind: String,
    pub keys: Option<(Vec<u8>, Vec<Vec<u8>>)>,
    /// A canvas's: what Go holds and the canvas's assets.
    pub held: Option<Held>,
}

/// A board's projection between folds, read without its base: the
/// projection stored with the base, the rows since, and the stored version
/// they reach (`model::board_projection_since`), with what Go holds.
pub struct BoardRows {
    pub version: i64,
    pub base_projection: Value,
    pub rows: Vec<Vec<u8>>,
    pub held: Held,
}

/// What a board projection compares against, read in its snapshot: Go's
/// projected version and what its stored `canvas_board` block names; every
/// editor asset of the canvas, pending or ready, in its hidden trash or not (a
/// purged one is gone), which its images are matched against; and every film
/// it links or did (`file_links`), which its films are.
pub struct Held {
    pub projected_version: i64,
    pub named: BoardIds,
    pub assets: HashSet<String>,
    pub films: HashSet<String>,
}

/// What a projection reads of a material's durable state.
pub enum Stored {
    /// A background quiz projection already covered by another writer.
    Current(i64),
    /// A board whose base was stored with its projection.
    Board(BoardRows),
    /// Every other material, and a board whose base was stored before its
    /// projection was (`base_projection` null), which a replay projects.
    Replay(Durable),
}

/// What a projection from the durable rows reads: a board's base projection
/// and log, or else the base and the whole log. `None` when the material
/// has no Yjs row.
pub async fn durable(
    pool: &Pool,
    material_id: &str,
    skip_current_quiz: bool,
) -> Result<Option<Stored>, StoreError> {
    let mut pooled = Pooled::new(pool.get().await?);
    let (client, largest) = pooled.parts();
    // One snapshot: a fold committing between the base and the rows would
    // otherwise pair the old base with no rows.
    let tx = client
        .build_transaction()
        .isolation_level(tokio_postgres::IsolationLevel::RepeatableRead)
        .read_only(true)
        .start()
        .await?;
    // A board with its base's projection never reads its base.
    let found = tx
        .query(
            "SELECT d.stored_version, d.projected_version, m.kind, d.base_projection,
                    CASE WHEN ($2 AND m.kind='quiz' AND d.stored_version=d.projected_version)
                           OR (m.kind='canvas' AND d.base_projection IS NOT NULL)
                         THEN NULL ELSE d.state END AS state,
                    CASE WHEN m.kind='canvas' THEN m.content->'value'->0->'images' END AS images,
                    -- A block stored before it listed its films names none.
                    CASE WHEN m.kind='canvas'
                         THEN COALESCE(m.content->'value'->0->'films', '[]') END AS films
             FROM material_yjs_documents d JOIN materials m ON m.id=d.material_id
             WHERE d.material_id=$1",
            &[&material_id, &skip_current_quiz],
        )
        .await?;
    let Some(row) = found.first() else {
        return Ok(None);
    };
    let version: i64 = row.get("stored_version");
    let kind: String = row.get("kind");
    if skip_current_quiz && kind == "quiz" && row.get::<_, i64>("projected_version") == version {
        tx.commit().await?;
        return Ok(Some(Stored::Current(version)));
    }
    let log = rows(&tx, material_id, Some(version)).await?;
    let first = log.first().map(|(seq, _)| *seq);
    let log: Vec<Vec<u8>> = log.into_iter().map(|(_, update)| update).collect();
    largest.note(longest(&log));
    let held = match Model::of(&kind) {
        Model::Board => {
            // `editor_assets_material_idx` (material_id, status) and
            // `file_links` (material_id, file_id).
            let known = tx
                .query(
                    "SELECT id, false AS film FROM editor_assets WHERE material_id=$1
                     UNION ALL SELECT file_id, true FROM file_links WHERE material_id=$1",
                    &[&material_id],
                )
                .await?;
            let ids = |film: bool| {
                known
                    .iter()
                    .filter(|row| row.get::<_, bool>("film") == film)
                    .map(|row| row.get("id"))
                    .collect()
            };
            // A canvas's content is its one `canvas_board` block; null fails.
            let list = |key: &str| row.get::<_, Option<Value>>(key).unwrap_or_default();
            Some(Held {
                projected_version: row.get("projected_version"),
                named: BoardIds::of(&list("images"), &list("films")).map_err(StoreError::Other)?,
                assets: ids(false),
                films: ids(true),
            })
        }
        _ => None,
    };
    // A fold stores the base's projection at the version of the last row it
    // folded, and a store appends the stored version plus one, so the rows
    // left start right after it, or there are none and it is the stored
    // version. One that does not match is not this base's (a fold by a
    // server older than 0200, after a rollback, rewrote the base and the
    // rows and left it): the board is replayed, as with none.
    let expected = first.map_or(version, |seq| seq - 1);
    let base_projection: Option<Value> =
        row.get::<_, Option<Value>>("base_projection")
            .filter(|projection| {
                let at = crate::model::projection_version(projection);
                let current = at == Some(expected);
                if !current {
                    observe::log(
                        Level::Warn,
                        "board base projection stale",
                        serde_json::json!({ "expected": expected, "materialId": material_id, "version": at }),
                    );
                }
                current
            });
    let held = match (held, base_projection) {
        (Some(held), Some(base_projection)) => {
            tx.commit().await?;
            return Ok(Some(Stored::Board(BoardRows {
                version,
                base_projection,
                rows: log,
                held,
            })));
        }
        (held, _) => held,
    };
    // The read leaves out a board's base when it has a projection: a stale
    // one's is read now, in the same snapshot.
    let base: Vec<u8> = match row.get::<_, Option<Vec<u8>>>("state") {
        Some(base) => base,
        None => tx
            .query_one(
                "SELECT state FROM material_yjs_documents WHERE material_id=$1",
                &[&material_id],
            )
            .await?
            .get("state"),
    };
    largest.note(base.len());
    let keys = if kind == "quiz" {
        let found = tx
            .query(
                "SELECT state FROM material_yjs_keys WHERE material_id=$1",
                &[&material_id],
            )
            .await?;
        let Some(row) = found.first() else {
            return Err(StoreError::Other("quiz keys document missing".into()));
        };
        let state: Vec<u8> = row.get("state");
        largest.note(state.len());
        let rows: Vec<Vec<u8>> = doc_rows(&tx, Doc::Keys, material_id, Some(version))
            .await?
            .into_iter()
            .map(|(_, update)| update)
            .collect();
        largest.note(longest(&rows));
        Some((state, rows))
    } else {
        None
    };
    tx.commit().await?;
    Ok(Some(Stored::Replay(Durable {
        version,
        base,
        rows: log,
        kind,
        keys,
        held,
    })))
}

#[cfg(test)]
mod tests {
    use yrs::Text;

    use super::*;

    fn note(text: &str) -> yrs::Doc {
        let doc = ydoc::scratch_doc();
        let value = [serde_json::json!({"type": "p", "id": "b1", "children": [{"text": text}]})];
        ydoc::replay(&doc, &Model::Note.state_from_value(&value), &[] as &[&[u8]]).unwrap();
        doc
    }

    fn state(doc: &yrs::Doc) -> Vec<u8> {
        doc.transact()
            .encode_state_as_update_v1(&StateVector::default())
    }

    /// The guard (human/ 2026-10-24): a collected state passes only when it
    /// loads, with nothing pending, to the value it was collected from, under
    /// the client asked for (the open room's own, Q401); otherwise why not,
    /// and the fold writes its document whole.
    #[test]
    fn the_guard_passes_only_the_same_value_with_nothing_pending() {
        let folded = note("kept");
        let live = loaded(&state(&folded), &folded, Model::Note, 77).unwrap();
        assert_eq!(live.client_id().get(), 77);
        let lost = loaded(&state(&note("lost")), &folded, Model::Note, 0);
        assert!(lost.is_err_and(|why| why.contains("another value")));
        // An update naming structs the state does not hold.
        let later = ydoc::scratch_doc();
        ydoc::replay(&later, &state(&folded), &[] as &[&[u8]]).unwrap();
        let before = later.transact().state_vector();
        later
            .get_or_insert_text(notes::CONTENT_ROOT)
            .insert(&mut later.transact_mut(), 0, "x");
        let tail = later.transact().encode_state_as_update_v1(&before);
        assert!(loaded(&tail, &folded, Model::Note, 0).is_err());
        // The same value with a letter typed and deleted: another state vector.
        let typed = ydoc::scratch_doc();
        ydoc::replay(&typed, &state(&folded), &[] as &[&[u8]]).unwrap();
        let block = first_block(&typed);
        block.insert(&mut typed.transact_mut(), 0, "x");
        block.remove_range(&mut typed.transact_mut(), 0, 1);
        let moved = loaded(&state(&typed), &folded, Model::Note, 0);
        assert!(moved.is_err_and(|why| why.contains("state vector")));
    }

    /// The note's first block (a Plate paragraph's text).
    fn first_block(doc: &yrs::Doc) -> yrs::XmlTextRef {
        let root = doc.get_or_insert_text(notes::CONTENT_ROOT);
        root.diff(&doc.transact(), yrs::types::text::YChange::identity)
            .into_iter()
            .find_map(|chunk| match chunk.insert {
                yrs::Out::YXmlText(block) => Some(block),
                _ => None,
            })
            .unwrap()
    }

    /// The open room's own collection (Q401) keeps the room's client and its
    /// contributor-marker chain, claimed or not, while it drops a run no one
    /// holds: the room writes on under its id, against the chain the stored
    /// fold keeps too (Q419). Fails if the live pass collects as the unload
    /// fold does (no live room: the chain goes whole) or loads under another
    /// client.
    #[test]
    fn the_open_rooms_collection_keeps_its_client_and_marker_chain() {
        let client = ClientID::new(4242);
        let room = yrs::Doc::with_options(ydoc::doc_options(client.get()));
        ydoc::replay(&room, &state(&note("base")), &[] as &[&[u8]]).unwrap();
        // "xz", then "y" typed between and all three deleted: y is an item
        // nothing names.
        let block = first_block(&room);
        block.insert(&mut room.transact_mut(), 4, "xz");
        let y = yrs::ID::new(client, room.transact().state_vector().get(&client));
        block.insert(&mut room.transact_mut(), 5, "y");
        block.remove_range(&mut room.transact_mut(), 4, 3);
        // A writer's marker, written and claimed.
        let markers = room.get_or_insert_map(ydoc::CONTRIBUTORS_ROOT);
        let marker = yrs::ID::new(client, room.transact().state_vector().get(&client));
        yrs::Map::insert(&markers, &mut room.transact_mut(), "w", "write");
        yrs::Map::remove(&markers, &mut room.transact_mut(), "w");
        let window = Window::of(&room.transact(), 1);
        let (live, units) = collect_live(&room, &window, &IdSet::new(), Model::Note)
            .unwrap()
            .expect("a collection");
        assert!(units > 0);
        assert_eq!(live.client_id(), client);
        let txn = live.transact();
        assert!(matches!(txn.store().get_block_range(&y), Some((_, None))));
        assert!(
            matches!(txn.store().get_block_range(&marker), Some((_, Some(_)))),
            "the room's own marker chain was collected"
        );
    }

    /// A panic in the collection or its guard is a refusal, with why, and no
    /// Sentry event of its own (the refusal is reported once instead).
    #[test]
    fn a_panicking_collection_is_a_refusal() {
        let mut result = None;
        let events = sentry::test::with_captured_events_options(
            || result = Some(guarded::<()>(|| panic!("collector bug"))),
            sentry::ClientOptions::new()
                .add_integration(sentry::integrations::panic::PanicIntegration::new()),
        );
        assert_eq!(result.unwrap(), Err("panicked: collector bug".to_owned()));
        assert!(events.is_empty(), "{events:?}");
    }

    /// A material's refusals reach Sentry once, tagged with its id as
    /// `file_id` (what the UAT journeys' Sentry gate and operators search);
    /// another material's still do.
    #[test]
    fn a_refusal_is_reported_once_per_material() {
        let events = sentry::test::with_captured_events(|| {
            assert!(report_refusal(
                "m_refused_once",
                Doc::Content,
                "fold",
                "why"
            ));
            assert!(!report_refusal(
                "m_refused_once",
                Doc::Content,
                "live",
                "why"
            ));
            assert!(!report_refusal("m_refused_once", Doc::Keys, "fold", "why"));
            assert!(report_refusal(
                "m_refused_other",
                Doc::Content,
                "fold",
                "why"
            ));
        });
        let files: Vec<_> = events
            .iter()
            .map(|event| event.tags.get("file_id").map(String::as_str))
            .collect();
        assert_eq!(files, [Some("m_refused_once"), Some("m_refused_other")]);
    }

    /// The rooms tests' Postgres (`CAPY_IT_DATABASE_URL`, migrated): none
    /// skips the test, unless `CAPY_IT_REQUIRED` is set (CI).
    fn it_pool() -> Option<Pool> {
        let Ok(url) = std::env::var("CAPY_IT_DATABASE_URL") else {
            assert!(
                std::env::var_os("CAPY_IT_REQUIRED").is_none(),
                "CAPY_IT_REQUIRED is set but CAPY_IT_DATABASE_URL is not"
            );
            return None;
        };
        let config: tokio_postgres::Config = url.parse().unwrap();
        let manager = deadpool_postgres::Manager::new(config, tokio_postgres::NoTls);
        Some(Pool::builder(manager).max_size(10).build().unwrap())
    }

    /// A note of a fresh user's holding `text`, as the rooms tests make one.
    async fn it_note(pool: &Pool, text: &str) -> String {
        let value = serde_json::json!({"type": "p", "id": "b1", "children": [{"text": text}]});
        it_material(pool, "note", value).await
    }

    /// A material of `kind` holding the one block `block`, of a fresh user's.
    async fn it_material(pool: &Pool, kind: &str, block: Value) -> String {
        static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let next = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let (user, material) = (
            format!("u_it_{nanos:x}{next:x}"),
            format!("m_it_{nanos:x}{next:x}"),
        );
        let content = serde_json::json!({ "schemaVersion": 1, "value": [block] });
        let client = pool.get().await.unwrap();
        client
            .execute("INSERT INTO users (id, name) VALUES ($1, 'IT')", &[&user])
            .await
            .unwrap();
        client
            .execute(
                "INSERT INTO materials (id, created_by, kind, title, content) VALUES ($1, $2, $3, 'IT', $4)",
                &[&material, &user, &kind, &content],
            )
            .await
            .unwrap();
        material
    }

    #[tokio::test]
    async fn only_a_current_background_quiz_skips_both_replays() {
        let Some(pool) = it_pool() else { return };
        let block = serde_json::json!({"type":"quiz","id":"quiz","children":[]});
        let quiz = it_material(&pool, "quiz", block).await;
        let loaded = load(&pool, &quiz, 1, Doc::Content).await.unwrap();
        assert!(
            matches!(durable(&pool, &quiz, true).await.unwrap(), Some(Stored::Current(v)) if v == loaded.stored_version)
        );
        assert!(matches!(
            durable(&pool, &quiz, false).await.unwrap(),
            Some(Stored::Replay(Durable { keys: Some(_), .. }))
        ));
        let client = pool.get().await.unwrap();
        client.execute(
            "UPDATE material_yjs_documents SET stored_version=stored_version+1 WHERE material_id=$1",
            &[&quiz],
        ).await.unwrap();
        assert!(matches!(
            durable(&pool, &quiz, true).await.unwrap(),
            Some(Stored::Replay(Durable { keys: Some(_), .. }))
        ));
        client.execute(
            "UPDATE material_yjs_documents SET projected_version=stored_version WHERE material_id=$1",
            &[&quiz],
        ).await.unwrap();
    }

    /// A board's stored base and its stored indexes, checked against the
    /// state: they read back as the indexes of the document the state
    /// decodes to (`board::Indexes::of_doc`), its state vector and delete
    /// set those the state itself names.
    async fn stored_indexes_match(pool: &Pool, material_id: &str) -> (Vec<u8>, Indexes) {
        let row = pool
            .get()
            .await
            .unwrap()
            .query_one(
                "SELECT state, base_state_vector, base_delete_set, base_indexes
                 FROM material_yjs_documents WHERE material_id=$1",
                &[&material_id],
            )
            .await
            .unwrap();
        let state: Vec<u8> = row.get(0);
        let indexes = StoredIndexes {
            state_vector: row.get(1),
            delete_set: row.get(2),
            rest: row.get(3),
        }
        .decode()
        .unwrap();
        let update = yrs::Update::decode_v1(&state).unwrap();
        assert_eq!(indexes.sv, update.state_vector());
        assert_eq!(&indexes.deleted, update.delete_set());
        let doc = ydoc::scratch_doc();
        ydoc::replay(&doc, &state, &[] as &[&[u8]]).unwrap();
        assert_eq!(indexes, Indexes::of_doc(&doc.transact()));
        (state, indexes)
    }

    #[tokio::test]
    async fn board_unload_skips_clean_work_and_folds_writes_during_the_wait() {
        use crate::work::{WorkKind, WorkLimit};
        use tokio::time::{Duration, timeout};
        use yrs::Map as _;

        let Some(pool) = it_pool() else { return };
        let block = serde_json::json!({
            "type": "canvas_board", "id": "board", "children": [{ "text": "" }],
            "version": 0, "images": [], "films": [],
        });
        let board = it_material(&pool, "canvas", block).await;
        let loaded = load(&pool, &board, 1, Doc::Content).await.unwrap();
        let work = WorkLimit::new(1024, || {});
        let held = work.acquire(WorkKind::Fold, "other", 1024).await;
        let limit = Duration::from_secs(5);
        timeout(limit, fold_unloaded_board(&pool, &board, 1, &work))
            .await
            .expect("a clean unload does not need the pool")
            .unwrap();

        let writer = yrs::Doc::with_options(ydoc::doc_options(7));
        ydoc::replay(&writer, &loaded.base, &loaded.rows).unwrap();
        let blocks = writer.get_or_insert_map("blocks");
        let draw = |id: &'static str| {
            let before = writer.transact().state_vector();
            blocks.insert(&mut writer.transact_mut(), id, yrs::MapPrelim::default());
            writer.transact().encode_state_as_update_v1(&before)
        };
        let none = sessions::Unsaved::default();
        append(
            &pool,
            &board,
            1,
            Doc::Content,
            &draw("first"),
            &[],
            &none,
            &[],
        )
        .await
        .unwrap();
        let closing = fold_unloaded_board(&pool, &board, 1, &work);
        let concurrent_write = async {
            while work.queue() == 0 {
                tokio::task::yield_now().await;
            }
            // This append needs the same material lock. It must commit
            // while the unload is queued for memory.
            append(
                &pool,
                &board,
                1,
                Doc::Content,
                &draw("second"),
                &[],
                &none,
                &[],
            )
            .await
            .unwrap();
            drop(held);
        };
        timeout(limit, async {
            let (folded, ()) = tokio::join!(closing, concurrent_write);
            folded.unwrap();
        })
        .await
        .expect("the memory wait leaves the material unlocked");
        let loaded = load(&pool, &board, 1, Doc::Content).await.unwrap();
        assert!(loaded.rows.is_empty());
        let reopened = ydoc::scratch_doc();
        ydoc::replay(&reopened, &loaded.base, &loaded.rows).unwrap();
        let blocks = reopened.get_or_insert_map("blocks");
        for id in ["first", "second"] {
            assert!(blocks.contains_key(&reopened.transact(), id));
        }
    }

    /// Bytes-room steps 1b and 2: a board's base is stored with all its
    /// indexes (the state vector and delete set, and the rest in
    /// `base_indexes`), at its seed and after each fold, equal to those of
    /// the document its state decodes to (the board room loads from them
    /// without decoding the base); a load reads them and the fold returns
    /// its new base with them. Against the rooms tests' Postgres. Fails if
    /// the seed or a fold leaves one out or stores another document's.
    #[tokio::test]
    async fn a_boards_base_is_stored_with_its_indexes() {
        let Some(pool) = it_pool() else { return };
        let block = serde_json::json!({
            "type": "canvas_board", "id": "board", "children": [{ "text": "" }],
            "version": 0, "images": [], "films": [],
        });
        let board = it_material(&pool, "canvas", block).await;
        let loaded = load(&pool, &board, 1, Doc::Content).await.unwrap();
        let (_, seeded) = stored_indexes_match(&pool, &board).await;
        assert_eq!(loaded.indexes.unwrap().decode().unwrap(), seeded);
        // A block drawn and erased by another client: the fold's base holds
        // a deletion too.
        let doc = ydoc::scratch_doc();
        ydoc::replay(&doc, &loaded.base, &loaded.rows).unwrap();
        let writer = yrs::Doc::with_options(ydoc::doc_options(7));
        ydoc::replay(&writer, &state(&doc), &[] as &[&[u8]]).unwrap();
        let before = writer.transact().state_vector();
        let blocks = writer.get_or_insert_map("blocks");
        yrs::Map::insert(&blocks, &mut writer.transact_mut(), "b1", "drawn");
        yrs::Map::remove(&blocks, &mut writer.transact_mut(), "b1");
        let row = writer.transact().encode_state_as_update_v1(&before);
        let none = sessions::Unsaved::default();
        append(&pool, &board, 1, Doc::Content, &row, &[], &none, &[])
            .await
            .unwrap();
        let folded = fold(&pool, &board, 1, Doc::Content, None, None, None)
            .await
            .unwrap()
            .unwrap();
        let (state, indexes) = stored_indexes_match(&pool, &board).await;
        assert!(indexes.deleted.contains(&yrs::ID::new(ClientID::new(7), 0)));
        assert_eq!(folded.board, Some((state, indexes)));
        let note = it_note(&pool, "no indexes").await;
        let loaded = load(&pool, &note, 1, Doc::Content).await.unwrap();
        assert!(loaded.indexes.is_none());
    }

    /// The board projection rides on the fold (Epo 2026-11-26): a board's
    /// seed is stored with its projection at version 1, naming no image,
    /// and each fold stores the projection of the document it folded at the
    /// version of its last row; between folds a projection reads that
    /// projection and the rows since, never the base, with Go's projected
    /// version and images and every editor asset of the canvas, one in its
    /// hidden trash too, and a board stored without one reads its base for a
    /// replay. Against the rooms tests' Postgres. Fails if the seed or a
    /// fold leaves the projection out or stores another document's.
    #[tokio::test]
    async fn a_boards_base_is_stored_with_its_projection() {
        let Some(pool) = it_pool() else { return };
        let block = serde_json::json!({
            "type": "canvas_board", "id": "board", "children": [{ "text": "" }],
            "version": 0, "images": [], "films": [],
        });
        let board = it_material(&pool, "canvas", block).await;
        let (asset, trashed) = (format!("asset_{board}"), format!("trashed_{board}"));
        pool.get()
            .await
            .unwrap()
            .execute(
                "INSERT INTO editor_assets (id, material_id, user_id, created_by, name, purpose,
                     object_path, content_type, size_bytes, status, completed_at, trashed_at)
                 SELECT a.id, m.id, m.created_by, m.created_by, 'asset', 'image',
                     'editor-assets/it/' || a.id, 'image/png', 10, 'ready', now(), a.trashed_at
                 FROM materials m,
                     (VALUES ($2, NULL::timestamptz), ($3, now())) AS a(id, trashed_at)
                 WHERE m.id=$1",
                &[&board, &asset, &trashed],
            )
            .await
            .unwrap();
        let loaded = load(&pool, &board, 1, Doc::Content).await.unwrap();
        let stored = |pool: &Pool| {
            let (pool, board) = (pool.clone(), board.clone());
            async move {
                pool.get()
                    .await
                    .unwrap()
                    .query_one(
                        "SELECT base_projection FROM material_yjs_documents WHERE material_id=$1",
                        &[&board],
                    )
                    .await
                    .unwrap()
                    .get::<_, Option<Value>>(0)
            }
        };
        let seed = serde_json::json!([{
            "type": "canvas_board", "id": "board", "children": [{ "text": "" }],
            "version": 1, "images": [], "films": [],
        }]);
        assert_eq!(stored(&pool).await, Some(seed.clone()));
        // An image drawn by another client, stored as a row.
        let doc = ydoc::scratch_doc();
        ydoc::replay(&doc, &loaded.base, &loaded.rows).unwrap();
        let writer = yrs::Doc::with_options(ydoc::doc_options(7));
        ydoc::replay(&writer, &state(&doc), &[] as &[&[u8]]).unwrap();
        let before = writer.transact().state_vector();
        let blocks = writer.get_or_insert_map("blocks");
        {
            let mut txn = writer.transact_mut();
            let image = yrs::Map::insert(&blocks, &mut txn, "i1", yrs::MapPrelim::default());
            yrs::Map::insert(&image, &mut txn, "prop:sourceId", asset.as_str());
        }
        let row = writer.transact().encode_state_as_update_v1(&before);
        let none = sessions::Unsaved::default();
        let version = append(&pool, &board, 1, Doc::Content, &row, &[], &none, &[])
            .await
            .unwrap();
        let Some(Stored::Board(between)) = durable(&pool, &board, true).await.unwrap() else {
            panic!("a board with its projection reads it");
        };
        assert_eq!(
            (between.version, between.base_projection, between.rows),
            (version, seed, vec![row])
        );
        let held = between.held;
        assert_eq!(
            (held.projected_version, held.named),
            (1, BoardIds::default())
        );
        assert_eq!(held.assets, HashSet::from([asset.clone(), trashed]));
        fold(&pool, &board, 1, Doc::Content, None, None, None)
            .await
            .unwrap()
            .unwrap();
        let projection = serde_json::json!([{
            "type": "canvas_board", "id": "board", "children": [{ "text": "" }],
            "version": version, "images": [{ "assetId": asset }], "films": [],
        }]);
        assert_eq!(stored(&pool).await, Some(projection));
        // A base stored before its projection was is read for a replay.
        pool.get()
            .await
            .unwrap()
            .execute(
                "UPDATE material_yjs_documents SET base_projection=NULL WHERE material_id=$1",
                &[&board],
            )
            .await
            .unwrap();
        let Some(Stored::Replay(replay)) = durable(&pool, &board, true).await.unwrap() else {
            panic!("a board without its projection is replayed");
        };
        assert_eq!(replay.base, stored_indexes_match(&pool, &board).await.0);
    }

    /// A base's projection that is not this base's is replayed (review of
    /// the fold projection, finding 1): a server older than 0200 that folds
    /// after a rollback rewrites the base and the rows and leaves the
    /// projection, which would leave out an image drawn meanwhile. Its
    /// version must be the one just before the first row left, or the
    /// stored version when none is left; board rows have no gaps, since a
    /// store appends the stored version plus one. Against the rooms tests'
    /// Postgres. Fails if a stale projection is read as the base's.
    #[tokio::test]
    async fn a_stale_base_projection_is_read_for_a_replay() {
        let Some(pool) = it_pool() else { return };
        let block = serde_json::json!({
            "type": "canvas_board", "id": "board", "children": [{ "text": "" }],
            "version": 0, "images": [], "films": [],
        });
        let board = it_material(&pool, "canvas", block).await;
        let loaded = load(&pool, &board, 1, Doc::Content).await.unwrap();
        let doc = ydoc::scratch_doc();
        ydoc::replay(&doc, &loaded.base, &loaded.rows).unwrap();
        let writer = yrs::Doc::with_options(ydoc::doc_options(7));
        ydoc::replay(&writer, &state(&doc), &[] as &[&[u8]]).unwrap();
        let blocks = writer.get_or_insert_map("blocks");
        let none = sessions::Unsaved::default();
        let mut stored = Vec::new();
        for id in ["i1", "i2"] {
            let before = writer.transact().state_vector();
            {
                let mut txn = writer.transact_mut();
                let image = yrs::Map::insert(&blocks, &mut txn, id, yrs::MapPrelim::default());
                yrs::Map::insert(&image, &mut txn, "prop:sourceId", format!("asset_{id}"));
            }
            let row = writer.transact().encode_state_as_update_v1(&before);
            let version = append(&pool, &board, 1, Doc::Content, &row, &[], &none, &[])
                .await
                .unwrap();
            stored.push(version);
            if id == "i1" {
                fold(&pool, &board, 1, Doc::Content, None, None, None)
                    .await
                    .unwrap()
                    .unwrap();
            }
        }
        let stale = |version: i64| {
            let (pool, board) = (pool.clone(), board.clone());
            async move {
                pool.get()
                    .await
                    .unwrap()
                    .execute(
                        "UPDATE material_yjs_documents
                         SET base_projection=jsonb_set(base_projection, '{0,version}', to_jsonb($2::bigint))
                         WHERE material_id=$1",
                        &[&board, &version],
                    )
                    .await
                    .unwrap();
            }
        };
        // The fold took the first row: the second is left, right after it.
        let Some(Stored::Board(between)) = durable(&pool, &board, true).await.unwrap() else {
            panic!("a board with its own projection reads it");
        };
        assert_eq!(between.rows.len(), 1);
        stale(stored[0] - 1).await;
        let Some(Stored::Replay(replay)) = durable(&pool, &board, true).await.unwrap() else {
            panic!("a stale projection before the rows left is replayed");
        };
        assert_eq!(replay.base, stored_indexes_match(&pool, &board).await.0);
        assert_eq!(replay.rows.len(), 1);
        // No row is left: the projection is at the stored version.
        fold(&pool, &board, 1, Doc::Content, None, None, None)
            .await
            .unwrap()
            .unwrap();
        assert!(matches!(
            durable(&pool, &board, true).await.unwrap(),
            Some(Stored::Board(_))
        ));
        stale(stored[0]).await;
        let Some(Stored::Replay(replay)) = durable(&pool, &board, true).await.unwrap() else {
            panic!("a stale projection with no rows left is replayed");
        };
        assert!(replay.rows.is_empty());
        assert!(replay.held.is_some());
    }

    /// `text` typed at the start of `doc`'s first block by `client`: the
    /// row, applied to `doc` too.
    fn typed(doc: &yrs::Doc, client: u64, text: &str) -> Vec<u8> {
        let writer = yrs::Doc::with_options(ydoc::doc_options(client));
        ydoc::replay(&writer, &state(doc), &[] as &[&[u8]]).unwrap();
        let before = writer.transact().state_vector();
        first_block(&writer).insert(&mut writer.transact_mut(), 0, text);
        let row = writer.transact().encode_state_as_update_v1(&before);
        doc.transact_mut()
            .apply_update(yrs::Update::decode_v1(&row).unwrap())
            .unwrap();
        row
    }

    /// The pool's one idle connection, made if there is none.
    async fn idle(pool: &Pool) -> deadpool_postgres::ObjectId {
        let id = deadpool_postgres::Object::id(&pool.get().await.unwrap());
        assert_eq!(pool.status().size, 1);
        id
    }

    /// A pooled connection that carried a row over `LARGE_ROW_BYTES` (a
    /// load, a store, a fold) is closed instead of going back to the pool,
    /// while one that carried smaller rows goes back and serves the next
    /// call, however many it read (each connection kept buffers twice its
    /// largest message: `bench/collaboration/reports/2026-11-24-room-memory-prod-2.md`).
    /// Against the rooms tests' Postgres, with a pool of
    /// its own (one call at a time, so the pool holds the one connection or
    /// none). Fails without the guard (the large calls leave the pool at
    /// one), if every connection closes, or if the guard sums the rows.
    #[tokio::test]
    async fn a_connection_that_carried_a_large_row_leaves_the_pool() {
        let Some(pool) = it_pool() else { return };
        let small = it_note(&pool, "small").await;
        let kept = idle(&pool).await;
        let loaded = load(&pool, &small, 1, Doc::Content).await.unwrap();
        assert_eq!(idle(&pool).await, kept, "a small load's connection");
        // The stored document (Postgres reorders the content's keys, and the
        // first state follows their order).
        let doc = ydoc::scratch_doc();
        ydoc::replay(&doc, &loaded.base, &loaded.rows).unwrap();
        let row = typed(&doc, 7, "x");
        let none = sessions::Unsaved::default();
        append(&pool, &small, 1, Doc::Content, &row, &[], &none, &[])
            .await
            .unwrap();
        assert_eq!(idle(&pool).await, kept, "a small store's connection");
        fold(&pool, &small, 1, Doc::Content, None, None, None)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(idle(&pool).await, kept, "a small fold's connection");
        // Rows over the limit together, none alone: the buffers follow the
        // largest message, so the connection goes back.
        let part = "p".repeat(sources::pool::LARGE_ROW_BYTES * 3 / 5);
        for client in [9, 10] {
            let row = typed(&doc, client, &part);
            append(&pool, &small, 1, Doc::Content, &row, &[], &none, &[])
                .await
                .unwrap();
        }
        load(&pool, &small, 1, Doc::Content).await.unwrap();
        assert_eq!(idle(&pool).await, kept, "a load of rows large together");

        let large = "w".repeat(sources::pool::LARGE_ROW_BYTES + 1024);
        let row = typed(&doc, 8, &large);
        append(&pool, &small, 1, Doc::Content, &row, &[], &none, &[])
            .await
            .unwrap();
        assert_eq!(pool.status().size, 0, "a large store's connection");
        idle(&pool).await;
        fold(&pool, &small, 1, Doc::Content, None, None, None)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(pool.status().size, 0, "a large fold's connection");
        let big = it_note(&pool, &large).await;
        idle(&pool).await;
        let loaded = load(&pool, &big, 1, Doc::Content).await.unwrap();
        assert!(loaded.base.len() > sources::pool::LARGE_ROW_BYTES);
        assert_eq!(pool.status().size, 0, "a large load's connection");
    }
}
