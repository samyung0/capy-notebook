//! The agent's ops (todo-canvas-mcp.md §6.3) applied in order, all or
//! nothing, to a copy of a board: `add`, `edit`, `replace` and `remove`,
//! each written as BlockSuite's own code stores those keys (texts as Yjs
//! texts, a place as its `"[x,y,w,h]"` string, keyed lists as id to
//! `{order, element}`, blocks as maps of `sys:*` and `prop:*` keys under the
//! page or the canvas), every written element and block checked against the
//! catalog's key table first ([rules]). The update is one transaction's.
//!
//! BlockSuite's editor takes a canvas element or block map that appears or
//! goes, and a key changed in one, but not a map replaced under the same key
//! (its surface ignores an `update` of the elements map): `edit` and
//! `replace` change the stored map in place, so `replace` keeps the record's
//! type, and an id removed in a call is not taken again in it.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::Arc;

use serde_json::{Map as JsonMap, Value, json};
use yrs::{
    Any, Array, ArrayPrelim, Doc, Map, MapPrelim, MapRef, Out, ReadTxn, Text, TextPrelim, Transact,
    TransactionMut,
};

use super::records::{self, FIRST_INDEX, Found, Held, Place, Texts};
use super::{area, rules, server_drawn, settle, shape_marks, solid};
use board_catalog::{Block, Element, Key};

/// The most ops one call takes (Epo D9).
pub const OPS_MAX: usize = 50;

/// How many records a `referenced` refusal names for each removed one.
const NAMED_BY_SHOWN: usize = 5;

/// One op, as parsed.
#[derive(Clone, Debug)]
pub enum Op {
    Add {
        record: JsonMap<String, Value>,
    },
    Edit {
        id: String,
        seen: Option<String>,
        set: JsonMap<String, Value>,
    },
    Replace {
        id: String,
        seen: Option<String>,
        record: JsonMap<String, Value>,
    },
    Remove {
        id: String,
        seen: Option<String>,
    },
}

impl Op {
    fn target(&self) -> Option<(&str, Option<&str>)> {
        match self {
            Op::Add { .. } => None,
            Op::Edit { id, seen, .. } | Op::Replace { id, seen, .. } | Op::Remove { id, seen } => {
                Some((id, seen.as_deref()))
            }
        }
    }
}

/// Why a call was refused, whole: its code (`invalid_input`, `stale`,
/// `not_found`, `locked`, `referenced`; `broken` for a board this code
/// cannot read), message and details.
#[derive(Debug)]
pub struct Refusal {
    pub code: &'static str,
    pub message: String,
    pub details: Option<Value>,
}

impl Refusal {
    pub fn invalid(message: impl Into<String>) -> Refusal {
        Refusal {
            code: "invalid_input",
            message: message.into(),
            details: None,
        }
    }

    fn with(code: &'static str, message: impl Into<String>, details: Value) -> Refusal {
        Refusal {
            code,
            message: message.into(),
            details: Some(details),
        }
    }

    pub fn broken(message: impl Into<String>) -> Refusal {
        Refusal {
            code: "broken",
            message: message.into(),
            details: None,
        }
    }
}

fn text_of<'a>(map: &'a JsonMap<String, Value>, key: &str) -> Option<&'a str> {
    map.get(key).and_then(Value::as_str)
}

/// The ops of a call, read; at most [OPS_MAX].
pub fn parse_ops(ops: &[Value]) -> Result<Vec<Op>, Refusal> {
    if ops.is_empty() {
        return Err(Refusal::invalid("ops is empty"));
    }
    if ops.len() > OPS_MAX {
        return Err(Refusal::invalid(format!(
            "{} ops, at most {OPS_MAX} a call",
            ops.len()
        )));
    }
    ops.iter()
        .enumerate()
        .map(|(n, op)| {
            let invalid = |why: &str| Refusal::invalid(format!("op {}: {why}", n + 1));
            let Some(op) = op.as_object() else {
                return Err(invalid("an op is an object"));
            };
            let id = || {
                text_of(op, "id")
                    .map(str::to_owned)
                    .ok_or_else(|| invalid("id is required"))
            };
            let seen = text_of(op, "seen").map(str::to_owned);
            let record = || {
                op.get("record")
                    .and_then(Value::as_object)
                    .cloned()
                    .ok_or_else(|| invalid("record is required"))
            };
            let allowed: &[&str] = match text_of(op, "op") {
                Some("add") => &["op", "record"],
                Some("edit") => &["op", "id", "seen", "set"],
                Some("replace") => &["op", "id", "seen", "record"],
                Some("remove") => &["op", "id", "seen"],
                _ => return Err(invalid("op is one of add, edit, replace and remove")),
            };
            if let Some(key) = op.keys().find(|key| !allowed.contains(&key.as_str())) {
                return Err(invalid(&format!("{key} is not a key of this op")));
            }
            Ok(match text_of(op, "op") {
                Some("add") => Op::Add { record: record()? },
                Some("edit") => Op::Edit {
                    id: id()?,
                    seen,
                    set: op
                        .get("set")
                        .and_then(Value::as_object)
                        .cloned()
                        .ok_or_else(|| invalid("set is required"))?,
                },
                Some("replace") => Op::Replace {
                    id: id()?,
                    seen,
                    record: record()?,
                },
                _ => Op::Remove { id: id()?, seen },
            })
        })
        .collect()
}

/// An edit's outcome: its update (none: it changed nothing) and the answer
/// (§6.3).
pub struct Edited {
    pub update: Option<Vec<u8>>,
    pub answer: Value,
}

/// What a record's `type` is stored as.
#[derive(Clone, Copy)]
enum Target {
    Element(&'static Element),
    Block(&'static Block),
}

fn target(board: rules::Board, kind: &str) -> Option<Target> {
    let flavour = match kind {
        "note" => "affine:note",
        "image" => "affine:image",
        "material" => "affine:embed-capy-material",
        "link" => "affine:embed-capy-link",
        "picture" => "affine:embed-capy-picture",
        _ => return rules::element(board, kind).map(Target::Element),
    };
    rules::block(board, flavour).map(Target::Block)
}

/// How ops are applied: which records were read, which ids the call took,
/// the next z-order key, and the ids it touched and removed.
struct Apply<'r, R: rand::Rng + ?Sized> {
    board: rules::Board,
    before: &'r records::Read,
    /// What BlockSuite could not draw of the board's groups and mind maps
    /// before the call ([structure_problems]).
    problems: BTreeMap<String, Vec<String>>,
    taken: HashSet<String>,
    added: HashSet<String>,
    removed: Vec<String>,
    touched: Vec<String>,
    /// The op (from 1) that first wrote each touched id, which a refusal of
    /// the board after the call names.
    written_by: HashMap<String, usize>,
    /// The op being applied, from 1.
    at: usize,
    top: Option<String>,
    rng: &'r mut R,
}

/// Applies `ops` to `doc` (a copy of the `board`, writing under a client id
/// no one else holds) in one transaction, and answers with the update and
/// the touched records as they are after it. On a question's canvas every
/// record written lies inside the answer area ([area]). A Yjs transaction
/// has no rollback: refused, `doc` may hold part of the ops, and the caller
/// drops it (nothing reached the room).
pub fn apply<R: rand::Rng + ?Sized>(
    doc: &Doc,
    ops: &[Op],
    board: rules::Board,
    rng: &mut R,
) -> Result<Edited, Refusal> {
    let before = records::read(&doc.transact()).map_err(Refusal::broken)?;
    let (taken, problems) = {
        let txn = doc.transact();
        let layout = records::layout(&txn).map_err(Refusal::broken)?;
        let taken = layout
            .elements
            .keys(&txn)
            .chain(layout.blocks.keys(&txn))
            .map(str::to_owned)
            .collect();
        (
            taken,
            structure_problems(&records::element_maps(&txn, &layout)),
        )
    };
    let top = top_index(&before)?;
    // The pictures a question's canvas held before the call, so a refusal
    // for too many names the op that added one.
    let pictured: HashSet<String> = match board {
        rules::Board::Question => {
            let txn = doc.transact();
            let layout = records::layout(&txn).map_err(Refusal::broken)?;
            images(&txn, &layout).into_keys().collect()
        }
        rules::Board::Workspace => HashSet::new(),
    };
    let mut apply = Apply {
        board,
        before: &before,
        problems,
        taken,
        added: HashSet::new(),
        removed: Vec::new(),
        touched: Vec::new(),
        written_by: HashMap::new(),
        at: 0,
        top,
        rng,
    };
    apply.check(ops)?;
    // Every text an op writes on a board the server draws holds only
    // characters its picture draws, as the browser's Done checks the board.
    if server_drawn::drawn(board)
        && let Some((n, refused)) = server_drawn::characters(ops)
    {
        return Err(at_op(n, Refusal::invalid(refused.message())));
    }
    let update = {
        let mut txn = doc.transact_mut();
        let layout = records::layout(&txn).map_err(Refusal::broken)?;
        for (n, op) in ops.iter().enumerate() {
            apply.at = n + 1;
            apply
                .op(&mut txn, &layout, op)
                .map_err(|refusal| at_op(n, refusal))?;
        }
        apply.references(&txn, &layout)?;
        ydoc::committed_update(txn)
    };
    // On every canvas, the numbers stay within the editor's (Epo 2026-12-12).
    apply.in_range(doc)?;
    let answered =
        |id: &str, kind: &str, seen: &str| json!({ "id": id, "type": kind, "seen": seen });
    let (version, touched): (String, Vec<Value>) = match board {
        rules::Board::Question => {
            let after = records::read(&doc.transact()).map_err(Refusal::broken)?;
            apply.inside_area(doc, &after)?;
            apply.images_within(doc, &pictured)?;
            apply.bounded(doc)?;
            let touched = apply
                .touched
                .iter()
                .filter_map(|id| after.get(id))
                .map(|found| answered(&found.id, &found.kind, &found.seen))
                .collect();
            (after.version, touched)
        }
        // A canvas's answer reads the records the call touched alone, not
        // the whole board again (todo-collab-memory.md, Trimmed).
        rules::Board::Workspace => {
            let txn = doc.transact();
            let touched = records::seen_of_ids(&txn, &apply.touched)
                .map_err(Refusal::broken)?
                .iter()
                .map(|found| answered(&found.id, &found.kind, &found.seen))
                .collect();
            (records::version(&txn), touched)
        }
    };
    Ok(Edited {
        update: (!update.is_empty()).then_some(update),
        answer: json!({
            "version": version,
            "records": touched,
            "removed": apply.removed,
        }),
    })
}

/// `refusal` naming the op it came from, `n` counted from 0 (ops are
/// numbered from 1, as Go numbers them).
fn at_op(n: usize, mut refusal: Refusal) -> Refusal {
    if refusal.code == "invalid_input" {
        refusal.message = format!("op {}: {}", n + 1, refusal.message);
    }
    refusal
}

/// The highest z-order key on the board, as BlockSuite's next key follows
/// it (`LayerManager.generateIndex`: a group's suffix dropped).
fn top_index(read: &records::Read) -> Result<Option<String>, Refusal> {
    let Some(top) = read
        .records
        .iter()
        .map(|found| found.index.split('-').next().unwrap_or_default())
        .max()
    else {
        return Ok(None);
    };
    if !notes::order::valid(top) {
        return Err(Refusal::invalid(format!(
            "the board's top z-order key {top} cannot be followed"
        )));
    }
    Ok(Some(top.to_owned()))
}

/// A record's key that is never written from a record: ids, z-order, the
/// stored forms the record shows another way.
const NOT_WRITTEN: &[&str] = &[
    "index",
    "seed",
    "comments",
    "lockedBySelf",
    "xywh",
    "points",
    "pointCount",
    "sourceId",
];

impl<R: rand::Rng + ?Sized> Apply<'_, R> {
    /// The checks before anything is written: an add's own id is a valid
    /// one nothing on the board, and nothing added or removed earlier in the
    /// call, holds; each target exists (not removed earlier in the call), is
    /// not locked, and was read as the agent saw it (all stale ones refused
    /// together, with the records as they are now).
    fn check(&mut self, ops: &[Op]) -> Result<(), Refusal> {
        let (mut alive, mut stale) = (HashSet::new(), Vec::new());
        alive.extend(self.before.records.iter().map(|found| found.id.clone()));
        let mut claimed = self.taken.clone();
        for (n, op) in ops.iter().enumerate() {
            let n = n + 1;
            if let Op::Add { record } = op {
                if let Some(id) = record.get("id") {
                    let id = id.as_str().filter(|id| rules::is_id(id)).ok_or_else(|| {
                        Refusal::invalid(format!(
                            "op {n}: an id is 1 to 128 letters, digits, _ and -"
                        ))
                    })?;
                    if !claimed.insert(id.to_owned()) {
                        return Err(Refusal::invalid(format!(
                            "op {n}: the id {id} is taken; leave id out for a new one"
                        )));
                    }
                    alive.insert(id.to_owned());
                }
                continue;
            }
            let Some((id, seen)) = op.target() else {
                continue;
            };
            if !alive.contains(id) {
                return Err(Refusal::with(
                    "not_found",
                    format!("op {n}: no record {id} on the board"),
                    json!({ "id": id }),
                ));
            }
            // A record added in the call is not in `before`: an add never
            // takes a board's id.
            if let Some(found) = self.before.get(id) {
                if let Some(holder) = &found.locked {
                    let message = if holder == id {
                        format!("op {n}: {id} is locked")
                    } else {
                        format!("op {n}: {id} is in {holder}, which is locked")
                    };
                    return Err(Refusal::with(
                        "locked",
                        message,
                        json!({ "id": id, "lockedBy": holder }),
                    ));
                }
                match seen {
                    None => return Err(Refusal::invalid(format!("op {n}: seen is required"))),
                    Some(seen) if seen != found.seen => {
                        if !stale.iter().any(|held: &&Found| held.id == found.id) {
                            stale.push(found);
                        }
                    }
                    Some(_) => {}
                }
            }
            if matches!(op, Op::Remove { .. }) {
                alive.remove(id);
            }
        }
        if stale.is_empty() {
            return Ok(());
        }
        Err(Refusal::with(
            "stale",
            "records changed since they were read",
            json!({ "records": stale.iter().map(|found| found.record.clone()).collect::<Vec<_>>() }),
        ))
    }

    fn mint_id(&mut self) -> String {
        const ALPHABET: &[u8] = b"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz_-";
        loop {
            let id: String = (0..10)
                .map(|_| char::from(ALPHABET[self.rng.random_range(0..ALPHABET.len())]))
                .collect();
            if !self.taken.contains(&id) {
                self.taken.insert(id.clone());
                return id;
            }
        }
    }

    fn next_index(&mut self) -> String {
        let index = match &self.top {
            None => FIRST_INDEX.to_owned(),
            Some(top) => notes::order::after(Some(top)),
        };
        self.top = Some(index.clone());
        index
    }

    fn touch(&mut self, id: &str) {
        if !self.touched.iter().any(|touched| touched == id) {
            self.touched.push(id.to_owned());
        }
        self.written_by.entry(id.to_owned()).or_insert(self.at);
    }

    /// A record type the board does not hold, said for the board.
    fn not_held(&self, kind: &str) -> Refusal {
        match (self.board, kind) {
            (rules::Board::Question, _) if target(rules::Board::Workspace, kind).is_some() => {
                Refusal::invalid(server_drawn::Refused::Kind(kind.to_owned()).message())
            }
            _ => Refusal::invalid(format!("{kind} is not a record type")),
        }
    }

    /// Every record the call wrote lies inside a question canvas's answer
    /// area ([area]), or the call is refused at the op that first wrote the
    /// one that does not.
    fn inside_area(&self, doc: &Doc, after: &records::Read) -> Result<(), Refusal> {
        let txn = doc.transact();
        let layout = records::layout(&txn).map_err(Refusal::broken)?;
        let area = area::Area::of(&txn, &layout);
        let elements = records::element_maps(&txn, &layout);
        match area::outside(area, &self.touched, after, &elements) {
            None => Ok(()),
            Some((id, why)) => Err(self.by_op(
                std::slice::from_ref(&id),
                Refusal::with(
                    "invalid_input",
                    why,
                    json!({ "id": id, "area": area.json() }),
                ),
            )),
        }
    }

    /// A question's canvas holds at most its pictures
    /// ([notes::server_drawn::PICTURES_MAX]), on the canvas and in notes together
    /// (Epo 2026-12-10, P8, the answer board's rule), or the call is refused
    /// at the op that first wrote a picture it added (or the note holding
    /// it).
    fn images_within(&self, doc: &Doc, before: &HashSet<String>) -> Result<(), Refusal> {
        let txn = doc.transact();
        let layout = records::layout(&txn).map_err(Refusal::broken)?;
        let held = images(&txn, &layout);
        let Err(refused) = server_drawn::pictures(held.len()) else {
            return Ok(());
        };
        let added: Vec<String> = held
            .into_iter()
            .filter(|(id, _)| !before.contains(id))
            .flat_map(|(_, holders)| holders)
            .collect();
        Err(self.by_op(&added, Refusal::invalid(refused.message())))
    }

    /// Every record the call wrote within the editor's ranges (the board
    /// catalog's `RANGES`, `picture::bounds`) and its other numbers within
    /// the overflow guard (`NUMBER_MAX`; Epo 2026-12-12, every canvas), or
    /// the call is refused at the op that first wrote the one past them.
    fn in_range(&self, doc: &Doc) -> Result<(), Refusal> {
        let txn = doc.transact();
        let layout = records::layout(&txn).map_err(Refusal::broken)?;
        for id in &self.touched {
            let found = match (layout.elements.get(&txn, id), layout.blocks.get(&txn, id)) {
                (Some(Out::YMap(map)), _) => {
                    text_at(&txn, &map, "type").map(|kind| (map, kind, ""))
                }
                (_, Some(Out::YMap(map))) => {
                    text_at(&txn, &map, "sys:flavour").map(|kind| (map, kind, "prop:"))
                }
                _ => None,
            };
            let Some((map, kind, prefix)) = found else {
                continue;
            };
            if let Some(bound) = range_outside(&txn, &map, &kind, prefix) {
                let picture::bounds::Bound::Number {
                    what,
                    value,
                    min,
                    max,
                } = bound
                else {
                    continue;
                };
                let js = picture::bounds::js_number;
                let refused = server_drawn::Refused::Number {
                    id: id.clone(),
                    what: what.to_owned(),
                    value: js(value),
                    min: js(min),
                    max: js(max),
                };
                return Err(self.by_op(
                    std::slice::from_ref(id),
                    Refusal::invalid(refused.message()),
                ));
            }
        }
        Ok(())
    }

    /// Every record the call wrote on a question's canvas within the limits
    /// that hold because the server draws it ([server_drawn::bounds]), or the
    /// call is refused at the op that first wrote the one past them.
    fn bounded(&self, doc: &Doc) -> Result<(), Refusal> {
        let txn = doc.transact();
        match server_drawn::bounds(&txn, &self.touched) {
            Ok(None) => Ok(()),
            Ok(Some((id, refused))) => Err(self.by_op(
                std::slice::from_ref(&id),
                Refusal::invalid(refused.message()),
            )),
            Err(refusal) => Err(Refusal::invalid(refusal.to_string())),
        }
    }

    /// `refusal` of the board after the call, naming the first op that
    /// wrote any of `ids`, when one did.
    fn by_op(&self, ids: &[String], refusal: Refusal) -> Refusal {
        match ids.iter().filter_map(|id| self.written_by.get(id)).min() {
            Some(n) => at_op(n - 1, refusal),
            None => refusal,
        }
    }

    fn op(
        &mut self,
        txn: &mut TransactionMut,
        layout: &records::Layout,
        op: &Op,
    ) -> Result<(), Refusal> {
        match op {
            Op::Add { record } => self.add(txn, layout, record),
            Op::Edit { id, set, .. } => self.change(txn, layout, id, set, false),
            Op::Replace { id, record, .. } => self.change(txn, layout, id, record, true),
            Op::Remove { id, .. } => {
                remove(txn, layout, id);
                self.touched.retain(|touched| touched != id);
                self.removed.push(id.clone());
                Ok(())
            }
        }
    }

    fn add(
        &mut self,
        txn: &mut TransactionMut,
        layout: &records::Layout,
        record: &JsonMap<String, Value>,
    ) -> Result<(), Refusal> {
        let kind = text_of(record, "type").ok_or_else(|| Refusal::invalid("type is required"))?;
        if matches!(kind, "brush" | "highlighter") {
            return Err(Refusal::invalid("freehand strokes are not added by agents"));
        }
        let target = target(self.board, kind).ok_or_else(|| self.not_held(kind))?;
        // A given id was checked ([Apply::check]); one a nested block took
        // since is refused all the same.
        let id = match text_of(record, "id") {
            Some(id) if self.taken.insert(id.to_owned()) => id.to_owned(),
            Some(id) => return Err(Refusal::invalid(format!("the id {id} is taken"))),
            None => self.mint_id(),
        };
        let index = self.next_index();
        match target {
            Target::Element(element) => {
                let base = element_defaults(element)?;
                let mut stored = compose_element(element, record, &base, false)?;
                fill_element(kind, &mut stored);
                stored.insert("id".into(), Held::Plain(Any::from(id.as_str())));
                stored.insert("type".into(), Held::Plain(Any::from(kind)));
                stored.insert("index".into(), Held::Plain(Any::from(index.as_str())));
                let seed = f64::from(self.rng.random_range(0..(1u32 << 31)));
                stored.insert("seed".into(), Held::Plain(Any::Number(seed)));
                settle::settle_element(kind, &mut stored, None).map_err(Refusal::invalid)?;
                rules::element_fits(self.board, &id, &stored).map_err(Refusal::invalid)?;
                solid_marks_fit(kind, None, &stored)?;
                let map = layout
                    .elements
                    .insert(txn, id.as_str(), MapPrelim::default());
                for (key, value) in &stored {
                    put(txn, &map, key, value);
                }
            }
            Target::Block(block) => {
                let parent = parent_of(block, layout);
                let (mut stored, children) =
                    self.compose_block(block, kind, record, &BTreeMap::new(), false)?;
                fill_block(block, &mut stored);
                stored.insert("prop:index".into(), Held::Plain(Any::from(index.as_str())));
                let children = children.unwrap_or_default();
                check_tree(
                    self.board,
                    block.flavour,
                    &id,
                    &stored,
                    &children,
                    parent_flavour(txn, layout, &parent),
                )?;
                insert_block(txn, layout, &id, &stored, &children);
                push_child(txn, layout, &parent, &id);
            }
        }
        self.added.insert(id.clone());
        self.touch(&id);
        Ok(())
    }

    /// An `edit` (`set` changes the keys it names) or a `replace` (`set` is
    /// the whole new record, of the same type), in place.
    fn change(
        &mut self,
        txn: &mut TransactionMut,
        layout: &records::Layout,
        id: &str,
        set: &JsonMap<String, Value>,
        replace: bool,
    ) -> Result<(), Refusal> {
        if let Some(Out::YMap(map)) = layout.elements.get(txn, id) {
            let current = records::held_map(txn, &map);
            let kind = match current.get("type") {
                Some(Held::Plain(Any::String(kind))) => kind.to_string(),
                _ => return Err(Refusal::invalid(format!("{id} has no type"))),
            };
            let element = rules::element(self.board, &kind).ok_or_else(|| {
                Refusal::invalid(format!("the canvas holds no element of type {kind}"))
            })?;
            same_type(&kind, set, replace)?;
            if replace && matches!(kind.as_str(), "brush" | "highlighter") {
                return Err(Refusal::invalid(
                    "a freehand stroke is moved with edit, never replaced",
                ));
            }
            let base = if replace {
                let mut base = element_defaults(element)?;
                base.extend(kept(&current, &["id", "type", "index", "seed", "comments"]));
                base
            } else {
                current.clone()
            };
            let mut stored = compose_element(element, set, &base, !replace)?;
            if replace {
                fill_element(&kind, &mut stored);
            }
            // A figure written is settled as the editor settles its own.
            let resize = kind == "shape" && (set.contains_key("w") || set.contains_key("h"));
            if replace || resize || FIGURES.iter().any(|key| set.contains_key(*key)) {
                settle::settle_element(&kind, &mut stored, Some(&current))
                    .map_err(Refusal::invalid)?;
            }
            if matches!(kind.as_str(), "brush" | "highlighter") {
                stroke_keeps_size(&current, &stored)?;
            }
            rules::element_fits(self.board, id, &stored).map_err(Refusal::invalid)?;
            if replace || set.contains_key("marks") {
                solid_marks_fit(&kind, Some(&current), &stored)?;
            }
            sync(txn, &map, &current, &stored);
        } else if let Some(Out::YMap(map)) = layout.blocks.get(txn, id) {
            let current = records::held_map(txn, &map);
            let flavour = match current.get("sys:flavour") {
                Some(Held::Plain(Any::String(flavour))) => flavour.to_string(),
                _ => return Err(Refusal::invalid(format!("{id} has no flavour"))),
            };
            let kind = records::block_kind(&flavour);
            let Some(Target::Block(block)) = target(self.board, kind) else {
                return Err(Refusal::invalid(format!(
                    "{id} is a block agents do not write"
                )));
            };
            same_type(kind, set, replace)?;
            let base = if replace {
                kept(&current, &["sys:flavour", "prop:index", "prop:comments"])
            } else {
                current.clone()
            };
            let (mut stored, children) = self.compose_block(block, kind, set, &base, !replace)?;
            // The viewer's coordinates belong to the original picture. Agents
            // see and edit only the picture and cannot supply model data.
            stored.remove("prop:model3d");
            // A replace is built as an add is: the blocks below are the
            // record's, none when it names none.
            let children = if replace {
                fill_block(block, &mut stored);
                Some(children.unwrap_or_default())
            } else {
                children
            };
            let parent = self
                .parent_in_read(id)
                .unwrap_or_else(|| parent_of(block, layout));
            match &children {
                Some(children) => {
                    check_tree(
                        self.board,
                        block.flavour,
                        id,
                        &stored,
                        children,
                        parent_flavour(txn, layout, &parent),
                    )?;
                    // The old blocks below it go; the new ones come under it.
                    for child in records::children_of(&current) {
                        remove_tree(txn, layout, &child, 0);
                    }
                    for child in children {
                        insert_block(txn, layout, &child.id, &child.stored, &child.children);
                    }
                }
                None => rules::block_fits(self.board, id, &stored).map_err(Refusal::invalid)?,
            }
            if self.board == rules::Board::Workspace
                && kind == "image"
                && current.get("prop:sourceId") == stored.get("prop:sourceId")
                && let Some(model) = current.get("prop:model3d")
            {
                stored.insert("prop:model3d".into(), model.clone());
            }
            sync(txn, &map, &current, &stored);
        } else {
            return Err(Refusal::with(
                "not_found",
                format!("no record {id} on the board"),
                json!({ "id": id }),
            ));
        }
        self.touch(id);
        Ok(())
    }

    fn parent_in_read(&self, id: &str) -> Option<String> {
        match &self.before.get(id)?.place {
            Place::Block { parent } => Some(parent.clone()),
            Place::Element => None,
        }
    }

    /// A canvas block's stored keys from a record (a note's, an image's or
    /// a card's), on `base`; and a note's new blocks when the record names
    /// them.
    fn compose_block(
        &mut self,
        block: &'static Block,
        kind: &str,
        record: &JsonMap<String, Value>,
        base: &BTreeMap<String, Held>,
        partial: bool,
    ) -> Result<Composed, Refusal> {
        let mut stored = base.clone();
        let mut children = None;
        let mut place = Place4::default();
        for (name, value) in record {
            let prop = match (kind, name.as_str()) {
                (_, "id" | "type" | "seen") => continue,
                (_, "x" | "y" | "w" | "h") => {
                    place.set(name, value)?;
                    continue;
                }
                (_, "locked") => {
                    lock(&mut stored, "prop:lockedBySelf", value);
                    continue;
                }
                ("note", "blocks") => {
                    let blocks = value
                        .as_array()
                        .ok_or_else(|| Refusal::invalid("blocks is a list"))?;
                    let made = self.note_blocks(blocks, 0)?;
                    stored.insert(
                        "sys:children".into(),
                        Held::Array(
                            made.iter()
                                .map(|child| Held::Plain(Any::from(child.id.as_str())))
                                .collect(),
                        ),
                    );
                    children = Some(made);
                    continue;
                }
                ("image", "asset") => "prop:sourceId".to_owned(),
                // Derived from the url and the emoji: what a record shows is
                // taken back without a change.
                ("link", "videoId") | ("picture", "label") => continue,
                (_, name) if NOT_WRITTEN.contains(&name) || name.starts_with("meta:") => {
                    return Err(Refusal::invalid(format!("{name} is not written by agents")));
                }
                (_, name) => format!("prop:{name}"),
            };
            let key = rules::key(block.keys, &prop)
                .ok_or_else(|| Refusal::invalid(format!("{kind} has no key {name}")))?;
            set_key(&mut stored, key, value, None, None)?;
        }
        place.write(
            &mut stored,
            rules::key(block.keys, "prop:xywh"),
            kind,
            partial,
        )?;
        derive_card(kind, &mut stored, base, record)?;
        Ok((stored, children))
    }

    /// A note's blocks from their records, each under a new id.
    fn note_blocks(&mut self, blocks: &[Value], depth: u32) -> Result<Vec<NewBlock>, Refusal> {
        if depth >= 8 {
            return Err(Refusal::invalid("a note's blocks nest at most 8 deep"));
        }
        blocks
            .iter()
            .map(|block| {
                let block = block
                    .as_object()
                    .ok_or_else(|| Refusal::invalid("a note's block is an object"))?;
                let kind = text_of(block, "type")
                    .ok_or_else(|| Refusal::invalid("a note's block needs its type"))?;
                let (flavour, prop_type, keys): (&str, Option<&str>, &[&str]) = match kind {
                    "paragraph" => (
                        "affine:paragraph",
                        Some("text"),
                        &["type", "text", "children"],
                    ),
                    "quote" | "h1" | "h2" | "h3" | "h4" | "h5" | "h6" => (
                        "affine:paragraph",
                        Some(kind),
                        &["type", "text", "children"],
                    ),
                    "bulleted" | "numbered" | "todo" | "toggle" => (
                        "affine:list",
                        Some(kind),
                        &["type", "text", "checked", "children"],
                    ),
                    "image" => ("affine:image", None, &["type", "asset", "caption"]),
                    _ => return Err(Refusal::invalid(format!("{kind} is not a note block type"))),
                };
                if let Some(key) = block.keys().find(|key| !keys.contains(&key.as_str())) {
                    return Err(Refusal::invalid(format!("a {kind} block has no key {key}")));
                }
                let mut stored = BTreeMap::new();
                stored.insert("sys:flavour".to_owned(), Held::Plain(Any::from(flavour)));
                if let Some(prop_type) = prop_type {
                    stored.insert("prop:type".to_owned(), Held::Plain(Any::from(prop_type)));
                    let text = match block.get("text") {
                        None => "",
                        Some(Value::String(text)) => text,
                        Some(_) => return Err(Refusal::invalid("a block's text is a string")),
                    };
                    let text = Texts::note(text);
                    for latex in text.formulas() {
                        formula_fits(latex)?;
                    }
                    stored.insert("prop:text".to_owned(), Held::Text(text));
                }
                for (name, prop) in [
                    ("checked", "prop:checked"),
                    ("asset", "prop:sourceId"),
                    ("caption", "prop:caption"),
                ] {
                    if let Some(value) = block.get(name).filter(|value| !value.is_null()) {
                        stored.insert(
                            prop.to_owned(),
                            Held::Plain(notes::figure_map::json_any(value)),
                        );
                    }
                }
                if flavour == "affine:image" && !stored.contains_key("prop:sourceId") {
                    return Err(Refusal::invalid("an image block needs its asset"));
                }
                let children = match block.get("children") {
                    None | Some(Value::Null) => Vec::new(),
                    Some(Value::Array(children)) => self.note_blocks(children, depth + 1)?,
                    Some(_) => return Err(Refusal::invalid("a block's children are a list")),
                };
                stored.insert(
                    "sys:children".to_owned(),
                    Held::Array(
                        children
                            .iter()
                            .map(|child| Held::Plain(Any::from(child.id.as_str())))
                            .collect(),
                    ),
                );
                Ok(NewBlock {
                    id: self.mint_id(),
                    stored,
                    children,
                })
            })
            .collect()
    }

    /// After every op: a removed id no connector end, group or mind map
    /// still names, and every written connector, group and mind map naming
    /// what the board holds.
    /// The board after the ops, as a whole: nothing names a record the call
    /// removed, each record it wrote names records the board holds, and it
    /// leaves no group or mind map BlockSuite cannot draw that was not there
    /// before, or one it wrote ([structure_problems]).
    fn references(&self, txn: &TransactionMut, layout: &records::Layout) -> Result<(), Refusal> {
        let elements = records::element_maps(txn, layout);
        let exists = |id: &str| elements.contains_key(id) || layout.blocks.contains_key(txn, id);
        // Everything that still names each removed record, so one refusal
        // names them, in order (the elements are a HashMap): the first
        // NAMED_BY_SHOWN of each, then how many more.
        let mut named_by: BTreeMap<String, Vec<&str>> = BTreeMap::new();
        for (id, stored) in &elements {
            for named in names(records::kind_of(stored), stored) {
                if self.removed.contains(&named) && !exists(&named) {
                    named_by.entry(named).or_default().push(id);
                }
            }
        }
        if !named_by.is_empty() {
            let message = named_by
                .iter_mut()
                .map(|(named, by)| {
                    by.sort_unstable();
                    by.dedup();
                    let shown = by[..by.len().min(NAMED_BY_SHOWN)].join(", ");
                    match by.len().saturating_sub(NAMED_BY_SHOWN) {
                        0 => format!("{named} is still named by {shown}"),
                        more => format!("{named} is still named by {shown} and {more} more"),
                    }
                })
                .collect::<Vec<_>>()
                .join("; ");
            return Err(Refusal {
                code: "referenced",
                message,
                details: None,
            });
        }
        for id in &self.touched {
            let Some(stored) = elements.get(id) else {
                continue;
            };
            let by = std::slice::from_ref(id);
            for named in names(records::kind_of(stored), stored) {
                if !exists(&named) {
                    return Err(self.by_op(
                        by,
                        Refusal::invalid(format!(
                            "{id} names {named}, which the board does not hold"
                        )),
                    ));
                }
                if named == *id {
                    return Err(self.by_op(by, Refusal::invalid(format!("{id} names itself"))));
                }
            }
        }
        for (problem, ids) in structure_problems(&elements) {
            if !self.problems.contains_key(&problem)
                || ids.iter().any(|id| self.touched.contains(id))
            {
                return Err(self.by_op(&ids, Refusal::invalid(problem)));
            }
        }
        Ok(())
    }
}

/// The ids an element names: a connector's ends on elements, a group's
/// children, a mind map's nodes.
fn names(kind: &str, stored: &BTreeMap<String, Held>) -> Vec<String> {
    match kind {
        "connector" => ["source", "target"]
            .iter()
            .filter_map(|end| match stored.get(*end) {
                Some(Held::Plain(Any::Map(end))) => match end.get("id") {
                    Some(Any::String(id)) => Some(id.to_string()),
                    _ => None,
                },
                _ => None,
            })
            .collect(),
        _ => records::held_ids(stored),
    }
}

/// What BlockSuite cannot draw of a board's groups and mind maps, each with
/// the groups or mind maps it is about: an id two of them hold, one holding
/// itself through others (`getTopElements` never ends on it), and a mind
/// map whose nodes [mindmap_nodes_fit] refuses (the browser draws it as a
/// placeholder).
fn structure_problems(
    elements: &HashMap<String, BTreeMap<String, Held>>,
) -> BTreeMap<String, Vec<String>> {
    let mut problems = BTreeMap::new();
    for (child, holders) in records::holders(elements) {
        if holders.len() > 1 {
            problems.insert(
                format!("{child} is held by {}", holders.join(" and ")),
                holders,
            );
        }
    }
    for (id, stored) in elements {
        // Every mind map, one with no nodes included (`mindmapNodesFit`
        // wants its root).
        if records::kind_of(stored) == "mindmap"
            && let Err(why) = mindmap_nodes_fit(id, stored, elements)
        {
            problems.insert(format!("mind map {id}: {why}"), vec![id.clone()]);
        }
        if !records::held_ids(stored).is_empty() && holds_itself(id, elements) {
            problems.insert(
                format!("{id} holds itself through its children"),
                vec![id.clone()],
            );
        }
    }
    problems
}

/// Whether a group or mind map reaches itself down its children.
fn holds_itself(id: &str, elements: &HashMap<String, BTreeMap<String, Held>>) -> bool {
    let (mut seen, mut queue) = (HashSet::new(), vec![id.to_owned()]);
    while let Some(at) = queue.pop() {
        let Some(stored) = elements.get(&at) else {
            continue;
        };
        for child in records::held_ids(stored) {
            if child == id {
                return true;
            }
            if seen.insert(child.clone()) {
                queue.push(child);
            }
        }
    }
    false
}

/// A mind map's nodes against the canvas, as `boardLoad.ts`
/// `mindmapNodesFit` takes them: each a shape on the canvas no group or
/// other mind map holds, under a parent among them, one root and no cycle.
/// Why not, otherwise.
fn mindmap_nodes_fit(
    id: &str,
    mindmap: &BTreeMap<String, Held>,
    elements: &HashMap<String, BTreeMap<String, Held>>,
) -> Result<(), String> {
    let mut owned: HashSet<String> = elements
        .iter()
        .filter(|(other, _)| *other != id)
        .flat_map(|(_, element)| records::held_ids(element))
        .collect();
    let children = match mindmap.get("children") {
        Some(Held::Map(children)) if !children.is_empty() => children,
        _ => return Err("it has no nodes; a mind map needs at least its root node".into()),
    };
    // A node's parent: none for the root, and a value that is not a node
    // id (null among them) is one no node has.
    let mut parent_of: HashMap<&str, Option<Option<&str>>> = HashMap::new();
    for (node, entry) in children {
        let shape = elements
            .get(node)
            .is_some_and(|element| records::kind_of(element) == "shape");
        if !shape {
            return Err(format!("node {node} is not a shape on the canvas"));
        }
        if !owned.insert(node.clone()) {
            return Err(format!(
                "node {node} is held by a group or another mind map"
            ));
        }
        let parent = match entry {
            Held::Plain(Any::Map(fields)) => match fields.get("parent") {
                None | Some(Any::Undefined) => None,
                Some(Any::String(parent)) => Some(Some(&**parent)),
                Some(_) => Some(None),
            },
            _ => Some(None),
        };
        parent_of.insert(node, parent);
    }
    let mut roots = 0;
    for (node, parent) in &parent_of {
        match parent {
            None => roots += 1,
            Some(Some(parent)) if parent_of.contains_key(parent) => {}
            Some(_) => return Err(format!("node {node}'s parent is not one of its nodes")),
        }
    }
    if roots != 1 {
        return Err(format!("{roots} nodes have no parent; one is its root"));
    }
    // From any node, its parents reach the root within as many steps as
    // there are nodes.
    for node in parent_of.keys() {
        let (mut at, mut steps) = (Some(*node), 0);
        while let Some(node) = at {
            if steps > parent_of.len() {
                return Err(format!("node {node}'s parents form a cycle"));
            }
            at = parent_of.get(node).copied().flatten().flatten();
            steps += 1;
        }
    }
    Ok(())
}

/// `replace` keeps the record's type; neither op changes it with `set`.
fn same_type(kind: &str, record: &JsonMap<String, Value>, replace: bool) -> Result<(), Refusal> {
    match record.get("type") {
        None if !replace => Ok(()),
        Some(Value::String(given)) if given == kind && replace => Ok(()),
        _ if replace => Err(Refusal::invalid(format!(
            "replace keeps the record's type ({kind}); remove it and add another to change it"
        ))),
        _ => Err(Refusal::invalid("edit does not change a record's type")),
    }
}

/// The keys a plane's or shape's figure is written or drawn from: an edit of
/// any settles it again, as the editor's corner drag does.
const FIGURES: [&str; 7] = [
    "elements",
    "marks",
    "corners",
    "from",
    "marksFrame",
    "radius",
    "shapeType",
];

/// A solid's marks in view kept within the editor's cap, unless the write
/// shows no more than the solid did `before` it (`boardSolidEditor.ts`: the
/// editor adds no mark past it; people's merged marks may be past it).
fn solid_marks_fit(
    kind: &str,
    before: Option<&BTreeMap<String, Held>>,
    stored: &BTreeMap<String, Held>,
) -> Result<(), Refusal> {
    if kind != "solid" {
        return Ok(());
    }
    let in_view = |stored: &BTreeMap<String, Held>| {
        solid::marks_in_view(stored.get("form"), stored.get("marks"))
    };
    let (shown, before) = (in_view(stored), before.map_or(0, in_view));
    let max = board_catalog::limits::SOLID_MARKS_MAX as usize;
    if shown > max && shown > before {
        return Err(Refusal::invalid(format!(
            "marks: {shown} in view, at most {max}"
        )));
    }
    Ok(())
}

/// A freehand stroke's edit keeps its w, h and lineWidth: BlockSuite fits a
/// stroke's points to a new box or line width only for a change made in a
/// person's editor (`BrushElementModel`'s derives), never for one it
/// receives, so the stroke would stay drawn at its old size. x, y, rotate
/// and its colour change.
fn stroke_keeps_size(
    current: &BTreeMap<String, Held>,
    stored: &BTreeMap<String, Held>,
) -> Result<(), Refusal> {
    let size = |held: &BTreeMap<String, Held>| match held.get("xywh") {
        Some(Held::Plain(Any::String(xywh))) => rules::place(xywh).map(|[_, _, w, h]| [w, h]),
        _ => None,
    };
    if size(current) != size(stored) || current.get("lineWidth") != stored.get("lineWidth") {
        return Err(Refusal::invalid(
            "a freehand stroke keeps its size and line width (w, h, lineWidth): edit moves it with x and y or turns it with rotate",
        ));
    }
    Ok(())
}

fn kept(current: &BTreeMap<String, Held>, keys: &[&str]) -> BTreeMap<String, Held> {
    current
        .iter()
        .filter(|(key, _)| keys.contains(&key.as_str()))
        .map(|(key, value)| (key.clone(), value.clone()))
        .collect()
}

/// A record's x, y, w and h, written as its place.
#[derive(Default)]
struct Place4 {
    given: [Option<f64>; 4],
}

impl Place4 {
    fn set(&mut self, name: &str, value: &Value) -> Result<(), Refusal> {
        let at = ["x", "y", "w", "h"]
            .iter()
            .position(|axis| *axis == name)
            .unwrap_or_default();
        let number = value
            .as_f64()
            .filter(|number| number.is_finite())
            .ok_or_else(|| Refusal::invalid(format!("{name} is a number")))?;
        self.given[at] = Some(number);
        Ok(())
    }

    /// Written under `key` (an `xywh` or `prop:xywh` place): a partial box
    /// merges with the held one (`partial`: an edit), a new one is whole.
    fn write(
        &self,
        stored: &mut BTreeMap<String, Held>,
        key: Option<&Key>,
        kind: &str,
        partial: bool,
    ) -> Result<(), Refusal> {
        let Some(key) = key.filter(|key| key.value == "place") else {
            if self.given.iter().any(Option::is_some) {
                return Err(Refusal::invalid(format!("a {kind} has no box")));
            }
            return Ok(());
        };
        if self.given.iter().all(Option::is_none) {
            if !partial && key.required {
                return Err(Refusal::invalid(format!("a {kind} needs x, y, w and h")));
            }
            return Ok(());
        }
        let held = match stored.get(key.name) {
            Some(Held::Plain(Any::String(xywh))) if partial => rules::place(xywh),
            _ => None,
        };
        let mut place = [0.0; 4];
        for (at, given) in self.given.iter().enumerate() {
            place[at] = match (given, held) {
                (Some(given), _) => *given,
                (None, Some(held)) => held[at],
                (None, None) => {
                    return Err(Refusal::invalid(format!("a {kind} needs x, y, w and h")));
                }
            };
        }
        stored.insert(key.name.to_owned(), Held::Plain(Any::from(xywh(place))));
        Ok(())
    }
}

/// `[x,y,w,h]` as `JSON.stringify` writes it.
pub fn xywh(place: [f64; 4]) -> String {
    let numbers: Vec<String> = place
        .iter()
        .map(|n| records::number_json(*n).to_string())
        .collect();
    format!("[{}]", numbers.join(","))
}

fn lock(stored: &mut BTreeMap<String, Held>, key: &str, value: &Value) {
    if value.as_bool() == Some(true) {
        stored.insert(key.to_owned(), Held::Plain(Any::Bool(true)));
    } else {
        stored.remove(key);
    }
}

/// An element's stored keys from a record (an edit's `set`) on `base`.
fn compose_element(
    element: &'static Element,
    record: &JsonMap<String, Value>,
    base: &BTreeMap<String, Held>,
    partial: bool,
) -> Result<BTreeMap<String, Held>, Refusal> {
    let kind = element.kind;
    let mut stored = base.clone();
    let mut place = Place4::default();
    for (name, value) in record {
        let stored_name = match name.as_str() {
            "id" | "type" | "seen" => continue,
            "x" | "y" | "w" | "h" => {
                place.set(name, value)?;
                continue;
            }
            "locked" => {
                lock(&mut stored, "lockedBySelf", value);
                continue;
            }
            "nodes" if kind == "mindmap" => "children",
            "children" if kind == "mindmap" => {
                return Err(Refusal::invalid("a mind map's nodes are its `nodes`"));
            }
            name if NOT_WRITTEN.contains(&name) => {
                return Err(Refusal::invalid(format!("{name} is not written by agents")));
            }
            name => name,
        };
        let key = rules::key(element.keys, stored_name)
            .ok_or_else(|| Refusal::invalid(format!("{kind} has no key {name}")))?;
        let held = base.get(stored_name).cloned();
        set_key(&mut stored, key, value, held.as_ref(), Some(element))?;
    }
    place.write(&mut stored, rules::key(element.keys, "xywh"), kind, partial)?;
    Ok(stored)
}

/// One key's record value stored under `key`, as its value name stores it;
/// `held` is what the key holds now (a keyed list's order keys and a mind
/// map's node keys stay where they can). A null puts back the default of
/// `element`'s key ([element_defaults]: BlockSuite reads an element's keys
/// unchecked, so a missing one breaks its drawing), or drops a key that has
/// none.
fn set_key(
    stored: &mut BTreeMap<String, Held>,
    key: &Key,
    value: &Value,
    held: Option<&Held>,
    element: Option<&Element>,
) -> Result<(), Refusal> {
    let name = key.name;
    if value.is_null() {
        match element
            .map(|element| default_of(element, key))
            .transpose()?
            .flatten()
        {
            Some(default) => stored.insert(name.to_owned(), default),
            None => stored.remove(name),
        };
        return Ok(());
    }
    let refuse = |why: &str| Refusal::invalid(format!("{name}: {why}"));
    let rule = key.value;
    let held_value = if let Some(rest) = rule.strip_prefix("keyed:") {
        let (cap, item) = rest.split_once(':').unwrap_or_default();
        let cap = rules::limit(cap).unwrap_or_default();
        keyed_list(value, held, cap as usize, item).map_err(|why| refuse(&why))?
    } else {
        match rule {
            "text" => Held::Text(Texts::of(
                value.as_str().ok_or_else(|| refuse("a text is a string"))?,
            )),
            "groupChildren" => {
                let ids = value.as_array().ok_or_else(|| refuse("a list of ids"))?;
                let mut children = BTreeMap::new();
                for id in ids {
                    let id = id
                        .as_str()
                        .filter(|id| rules::is_id(id))
                        .ok_or_else(|| refuse("a list of ids"))?;
                    children.insert(id.to_owned(), Held::Plain(Any::Bool(true)));
                }
                Held::Map(children)
            }
            "mindmapChildren" => mindmap_children(value, held).map_err(|why| refuse(&why))?,
            "background" | "edgeless" if value.is_object() => nested_map(value),
            "id" | "strokePoints" | "surfaceElements" | "children" | "booleans" | "booleanMap"
            | "place" => {
                return Err(refuse("not written by agents"));
            }
            _ => Held::Plain(notes::figure_map::json_any(value)),
        }
    };
    stored.insert(name.to_owned(), held_value);
    Ok(())
}

/// An object as nested maps (BlockSuite writes a block prop's object so),
/// its leaves plain values.
fn nested_map(value: &Value) -> Held {
    match value {
        Value::Object(map) => Held::Map(
            map.iter()
                .map(|(key, value)| (key.clone(), nested_map(value)))
                .collect(),
        ),
        value => Held::Plain(notes::figure_map::json_any(value)),
    }
}

/// A keyed list from its items in order (each with its `id`), at most
/// `cap` in each group (a shape's marks on each shape type:
/// [rules::group_of]) unless the list held more and this one holds no more,
/// as the editor's caps take people's merged lists: each entry `{order,
/// element}`, a held entry's order key kept while it still rises
/// (`notes::order::rising`, as the browser's `risingOrders`).
fn keyed_list(value: &Value, held: Option<&Held>, cap: usize, item: &str) -> Result<Held, String> {
    let items = value.as_array().ok_or("a list of items")?;
    let elements: Vec<Any> = items.iter().map(notes::figure_map::json_any).collect();
    let held_elements: Vec<Any> = held
        .map(records::keyed_items)
        .unwrap_or_default()
        .into_iter()
        .map(|(_, _, element)| element)
        .collect();
    let counts = |elements: &[Any]| {
        let mut counts: HashMap<Option<String>, usize> = HashMap::new();
        for element in elements {
            *counts
                .entry(rules::group_of(item, element).map(str::to_owned))
                .or_default() += 1;
        }
        counts
    };
    let held_counts = counts(&held_elements);
    if let Some((group, count)) = counts(&elements).into_iter().find(|(group, count)| {
        *count > cap && *count > held_counts.get(group).copied().unwrap_or_default()
    }) {
        return Err(match group {
            Some(shape) => format!("{count} items on {shape}, at most {cap}"),
            None => format!("{count} items, at most {cap}"),
        });
    }
    let held_orders: HashMap<String, String> = held
        .map(records::keyed_items)
        .unwrap_or_default()
        .into_iter()
        .map(|(order, id, _)| (id, order))
        .collect();
    let mut ids = Vec::new();
    for item in items {
        let id = item
            .get("id")
            .and_then(Value::as_str)
            .filter(|id| rules::is_id(id))
            .ok_or("each item needs its id")?;
        if ids.contains(&id) {
            return Err(format!("two items are {id}"));
        }
        ids.push(id);
    }
    let pairs: Vec<(&str, &str)> = ids
        .iter()
        .map(|id| (*id, held_orders.get(*id).map_or("", String::as_str)))
        .collect();
    let orders = notes::order::rising(&pairs);
    let mut entries = BTreeMap::new();
    for ((element, id), order) in elements.into_iter().zip(&ids).zip(orders) {
        let entry: HashMap<String, Any> = [
            ("order".to_owned(), Any::from(order.as_str())),
            ("element".to_owned(), element),
        ]
        .into_iter()
        .collect();
        let entry = Any::Map(Arc::new(entry));
        // Named here, where the list's own rule would only say it doesn't fit.
        if item == "graphElement" {
            notes::figure_map::check_entry("elements", id, &entry)
                .map_err(|why| format!("{id}: {why}"))?;
        } else if !rules::item_fits(item, id, &entry) {
            // Name the failed mark and its rule, as for a plane's element.
            if let Any::Map(entry) = &entry
                && let Some(element) = entry.get("element")
            {
                match item {
                    "shapeMark" => shape_marks::shape_mark_issue(element),
                    "solidMark" => solid::check_solid_mark(element),
                    _ => Ok(()),
                }
                .map_err(|why| format!("{id}: {why}"))?;
            }
            return Err(format!("{id} does not fit"));
        }
        entries.insert((*id).to_owned(), Held::Plain(entry));
    }
    Ok(Held::Map(entries))
}

/// A mind map's children from its `nodes` in order: id to `{index,
/// parent?, collapsed?}`, a held node's index kept while it still rises.
fn mindmap_children(value: &Value, held: Option<&Held>) -> Result<Held, String> {
    let nodes = value.as_array().ok_or("a list of nodes")?;
    let held_index: HashMap<String, String> = held
        .map(records::mindmap_nodes)
        .unwrap_or_default()
        .into_iter()
        .map(|(index, id, _)| (id, index))
        .collect();
    let mut parsed = Vec::new();
    for node in nodes {
        let node = node.as_object().ok_or("each node is an object")?;
        if let Some(key) = node
            .keys()
            .find(|key| !matches!(key.as_str(), "id" | "parent" | "collapsed"))
        {
            return Err(format!("a node has no key {key}"));
        }
        let id = text_of(node, "id")
            .filter(|id| rules::is_id(id))
            .ok_or("each node needs its id")?;
        if parsed.iter().any(|(other, _)| *other == id) {
            return Err(format!("two nodes are {id}"));
        }
        parsed.push((id, node));
    }
    let pairs: Vec<(&str, &str)> = parsed
        .iter()
        .map(|(id, _)| (*id, held_index.get(*id).map_or("", String::as_str)))
        .collect();
    let orders = notes::order::rising(&pairs);
    let mut children = BTreeMap::new();
    for ((id, node), index) in parsed.into_iter().zip(orders) {
        let mut fields = HashMap::from([("index".to_owned(), Any::from(index.as_str()))]);
        match node.get("parent") {
            None | Some(Value::Null) => {}
            Some(Value::String(parent)) => {
                fields.insert("parent".into(), Any::from(parent.as_str()));
            }
            Some(_) => return Err("a node's parent is a node id".into()),
        }
        match node.get("collapsed") {
            None | Some(Value::Null) => {}
            Some(Value::Bool(collapsed)) => {
                fields.insert("collapsed".into(), Any::Bool(*collapsed));
            }
            Some(_) => return Err("a node's collapsed is a boolean".into()),
        }
        children.insert(id.to_owned(), Held::Plain(Any::Map(Arc::new(fields))));
    }
    Ok(Held::Map(children))
}

/// What BlockSuite's `addElement` writes for a new element of its type
/// (`board_catalog::DEFAULTS`), each stored as its key stores it: a new or
/// replaced element starts from these, the record's keys laid over them.
/// BlockSuite fills a missing block prop on load but never an element's
/// key, and its renderer reads them unchecked.
fn element_defaults(element: &Element) -> Result<BTreeMap<String, Held>, Refusal> {
    let mut stored = BTreeMap::new();
    for key in element.keys {
        if let Some(default) = default_of(element, key)? {
            stored.insert(key.name.to_owned(), default);
        }
    }
    Ok(stored)
}

/// `element`'s default for `key`, as stored, if `DEFAULTS` gives one.
fn default_of(element: &Element, key: &Key) -> Result<Option<Held>, Refusal> {
    let Some(text) = board_catalog::DEFAULTS
        .iter()
        .find(|(kind, _)| *kind == element.kind)
        .and_then(|(_, keys)| keys.iter().find(|(name, _)| *name == key.name))
        .map(|(_, text)| *text)
    else {
        return Ok(None);
    };
    let value: Value = serde_json::from_str(text).map_err(|_| {
        Refusal::broken(format!(
            "{}'s default {} is not JSON",
            element.kind, key.name
        ))
    })?;
    Ok(Some(match &value {
        Value::String(text) if key.value == "text" => Held::Text(Texts::of(text)),
        Value::Object(entries)
            if key.value.starts_with("keyed:")
                || matches!(key.value, "groupChildren" | "mindmapChildren") =>
        {
            Held::Map(
                entries
                    .iter()
                    .map(|(id, entry)| {
                        (id.clone(), Held::Plain(notes::figure_map::json_any(entry)))
                    })
                    .collect(),
            )
        }
        value => Held::Plain(notes::figure_map::json_any(value)),
    }))
}

/// The required keys a new element left out that `addElement` takes from
/// its inputs, not [element_defaults]: a text's, group's, plane's, chart's,
/// formula's and mind map's own, and a shape's and solid's marks map. A
/// place, a connector's ends and a solid's form have none: the record gives
/// them.
fn fill_element(kind: &str, stored: &mut BTreeMap<String, Held>) {
    let number = |n: f64| Held::Plain(Any::Number(n));
    let text = |s: &str| Held::Plain(Any::from(s));
    let empty = || Held::Map(BTreeMap::new());
    let defaults: Vec<(&str, Held)> = match kind {
        "text" => vec![("text", Held::Text(Texts::of("")))],
        "group" => vec![("children", empty()), ("title", Held::Text(Texts::of("")))],
        "plane" => vec![
            ("elements", empty()),
            ("ppu", number(41.0)),
            ("x0", number(0.0)),
            ("y0", number(0.0)),
        ],
        "chart" => {
            let pie = matches!(stored.get("kind"), Some(Held::Plain(Any::String(kind))) if &**kind == "pie");
            // A pie starts with its first line (`boardChart.ts` `firstSpokes`).
            let spokes = if pie {
                let entry: HashMap<String, Any> = [
                    ("order".to_owned(), Any::from(FIRST_INDEX)),
                    (
                        "element".to_owned(),
                        Any::Map(Arc::new(HashMap::from([
                            ("angle".to_owned(), Any::Number(0.0)),
                            ("id".to_owned(), Any::from("first")),
                        ]))),
                    ),
                ]
                .into_iter()
                .collect();
                Held::Map(BTreeMap::from([(
                    "first".to_owned(),
                    Held::Plain(Any::Map(Arc::new(entry))),
                )]))
            } else {
                empty()
            };
            vec![
                ("axisMax", number(10.0)),
                ("axisStep", number(2.0)),
                ("bars", empty()),
                ("kind", text("bar")),
                ("labels", empty()),
                ("spokes", spokes),
            ]
        }
        "formula" => vec![("latex", text(""))],
        "mindmap" => vec![("children", empty())],
        // BlockSuite makes a shape's and a solid's marks map with it, so two
        // people's first marks land in one map.
        "shape" | "solid" => vec![("marks", empty())],
        _ => Vec::new(),
    };
    for (key, value) in defaults {
        stored.entry(key.to_owned()).or_insert(value);
    }
}

/// The required props a new canvas block left out: a card's turn.
fn fill_block(block: &Block, stored: &mut BTreeMap<String, Held>) {
    stored
        .entry("sys:flavour".to_owned())
        .or_insert_with(|| Held::Plain(Any::from(block.flavour)));
    stored
        .entry("sys:children".to_owned())
        .or_insert_with(|| Held::Array(Vec::new()));
    if rules::key(block.keys, "prop:rotate").is_some_and(|key| key.required) {
        stored
            .entry("prop:rotate".to_owned())
            .or_insert(Held::Plain(Any::Number(0.0)));
    }
}

/// A card's derived props: a link's video id (the YouTube pattern of
/// `youtubeUrl.ts`), an emoji's label (its character). A KLIPY picture is
/// not placed by agents (D8): one a person placed moves, resizes or goes,
/// but keeps its GIF.
fn derive_card(
    kind: &str,
    stored: &mut BTreeMap<String, Held>,
    base: &BTreeMap<String, Held>,
    record: &JsonMap<String, Value>,
) -> Result<(), Refusal> {
    let text = |stored: &BTreeMap<String, Held>, name: &str| match stored.get(name) {
        Some(Held::Plain(Any::String(text))) => Some(text.to_string()),
        _ => None,
    };
    match kind {
        "link" => {
            if let Some(url) = text(stored, "prop:url") {
                let video = rules::youtube_video_id(&url).unwrap_or_default();
                stored.insert(
                    "prop:videoId".into(),
                    Held::Plain(Any::from(video.as_str())),
                );
            }
        }
        "picture" => {
            let changed = record.contains_key("kind") || record.contains_key("ref");
            match text(stored, "prop:kind").as_deref() {
                Some("klipy") if changed || text(base, "prop:kind").as_deref() != Some("klipy") => {
                    return Err(Refusal::invalid(
                        "KLIPY GIFs and stickers are not placed by agents",
                    ));
                }
                Some("emoji") => {
                    let label = text(stored, "prop:ref")
                        .and_then(|code| rules::emoji_text(&code))
                        .ok_or_else(|| Refusal::invalid("ref is an emoji code from the catalog"))?;
                    stored.insert("prop:label".into(), Held::Plain(Any::from(label.as_str())));
                }
                _ => {}
            }
        }
        _ => {}
    }
    Ok(())
}

/// A canvas block's stored keys, and a note's new blocks when named.
type Composed = (BTreeMap<String, Held>, Option<Vec<NewBlock>>);

/// A new block under a note (or under one of its blocks), with its own.
struct NewBlock {
    id: String,
    stored: BTreeMap<String, Held>,
    children: Vec<NewBlock>,
}

/// A canvas block and the blocks below it, each checked against the key
/// table and under a parent its flavour takes.
fn check_tree(
    board: rules::Board,
    flavour: &str,
    id: &str,
    stored: &BTreeMap<String, Held>,
    children: &[NewBlock],
    parent: Option<String>,
) -> Result<(), Refusal> {
    rules::block_fits(board, id, stored).map_err(Refusal::invalid)?;
    if let Some(parent) = parent
        && !rules::child_fits(board, &parent, flavour)
    {
        return Err(Refusal::invalid(format!(
            "{flavour} does not sit under {parent}"
        )));
    }
    for child in children {
        let child_flavour = match child.stored.get("sys:flavour") {
            Some(Held::Plain(Any::String(flavour))) => flavour.to_string(),
            _ => String::new(),
        };
        check_tree(
            board,
            &child_flavour,
            &child.id,
            &child.stored,
            &child.children,
            Some(flavour.to_owned()),
        )?;
    }
    Ok(())
}

/// The block a new canvas block goes under: the page for a note, the canvas
/// for an image or a card (BlockSuite's own parents for them).
fn parent_of(block: &Block, layout: &records::Layout) -> String {
    if block.parents.contains(&"affine:surface") {
        layout.surface.clone()
    } else {
        layout.page.clone()
    }
}

/// The board's pictures (blocks whose catalog row counts them,
/// [server_drawn::counts]: `affine:image`, on the canvas or in notes), each
/// by its id with the blocks holding it, itself first, then its parent and
/// theirs.
fn images<T: ReadTxn>(txn: &T, layout: &records::Layout) -> BTreeMap<String, Vec<String>> {
    let mut parents: HashMap<String, String> = HashMap::new();
    let mut found = Vec::new();
    for (id, block) in layout.blocks.iter(txn) {
        let Out::YMap(block) = block else {
            continue;
        };
        for child in records::child_ids(txn, &block) {
            parents.insert(child, id.to_owned());
        }
        if matches!(block.get(txn, "sys:flavour"), Some(Out::Any(Any::String(flavour))) if server_drawn::counts(&flavour))
        {
            found.push(id.to_owned());
        }
    }
    found
        .into_iter()
        .map(|id| {
            let mut holders = vec![id.clone()];
            while let Some(parent) = parents.get(holders.last().map_or("", String::as_str)) {
                if holders.contains(parent) {
                    break;
                }
                holders.push(parent.clone());
            }
            (id, holders)
        })
        .collect()
}

fn parent_flavour(txn: &TransactionMut, layout: &records::Layout, parent: &str) -> Option<String> {
    match layout.blocks.get(txn, parent) {
        Some(Out::YMap(block)) => match block.get(txn, "sys:flavour") {
            Some(Out::Any(Any::String(flavour))) => Some(flavour.to_string()),
            _ => None,
        },
        _ => None,
    }
}

fn insert_block(
    txn: &mut TransactionMut,
    layout: &records::Layout,
    id: &str,
    stored: &BTreeMap<String, Held>,
    children: &[NewBlock],
) {
    let map = layout.blocks.insert(txn, id, MapPrelim::default());
    for (key, value) in stored {
        put(txn, &map, key, value);
    }
    for child in children {
        insert_block(txn, layout, &child.id, &child.stored, &child.children);
    }
}

/// `child` at the end of `parent`'s children, as BlockSuite's `addBlock`
/// puts a new block.
fn push_child(txn: &mut TransactionMut, layout: &records::Layout, parent: &str, child: &str) {
    if let Some(Out::YMap(block)) = layout.blocks.get(txn, parent)
        && let Some(Out::YArray(children)) = block.get(txn, "sys:children")
    {
        children.push_back(txn, Any::from(child));
    }
}

/// A record gone: an element's map, or a block with every block below it
/// and its id in its parent's children.
fn remove(txn: &mut TransactionMut, layout: &records::Layout, id: &str) {
    if layout.elements.contains_key(txn, id) {
        layout.elements.remove(txn, id);
        return;
    }
    let parents: Vec<MapRef> = layout
        .blocks
        .iter(txn)
        .filter_map(|(_, block)| match block {
            Out::YMap(block)
                if records::child_ids(txn, &block)
                    .iter()
                    .any(|child| child == id) =>
            {
                Some(block)
            }
            _ => None,
        })
        .collect();
    for parent in parents {
        if let Some(Out::YArray(children)) = parent.get(txn, "sys:children") {
            let at: Vec<u32> = children
                .iter(txn)
                .enumerate()
                .filter(
                    |(_, child)| matches!(child, Out::Any(Any::String(child)) if &**child == id),
                )
                .map(|(at, _)| at as u32)
                .collect();
            for at in at.into_iter().rev() {
                children.remove(txn, at);
            }
        }
    }
    remove_tree(txn, layout, id, 0);
}

fn remove_tree(txn: &mut TransactionMut, layout: &records::Layout, id: &str, depth: u32) {
    let Some(Out::YMap(block)) = layout.blocks.get(txn, id) else {
        return;
    };
    if depth < ydoc::MAX_DEPTH {
        for child in records::child_ids(txn, &block) {
            remove_tree(txn, layout, &child, depth + 1);
        }
    }
    layout.blocks.remove(txn, id);
}

/// Whether a held value already is what `next` would write: a text by its
/// characters and formulas as an agent reads them (its formatting stays),
/// the rest exactly.
fn same(held: &Held, next: &Held) -> bool {
    match (held, next) {
        (Held::Text(held), Held::Text(next)) => held.fits && held.marked() == next.marked(),
        (held, next) => held == next,
    }
}

/// `map` (holding `current`) changed to hold `next`, in place: keys gone
/// removed, keys changed written, a text rewritten in its own Yjs text, a
/// map's entries and an array's items in their own.
fn sync(
    txn: &mut TransactionMut,
    map: &MapRef,
    current: &BTreeMap<String, Held>,
    next: &BTreeMap<String, Held>,
) {
    for key in current.keys() {
        if !next.contains_key(key) {
            map.remove(txn, key);
        }
    }
    for (key, value) in next {
        if current.get(key).is_some_and(|held| same(held, value)) {
            continue;
        }
        match (map.get(txn, key), value, current.get(key)) {
            (Some(Out::YText(text)), Held::Text(next), _) => {
                let length = text.len(txn);
                text.remove_range(txn, 0, length);
                write_runs(txn, &text, next);
            }
            (Some(Out::YMap(inner)), Held::Map(entries), Some(Held::Map(held))) => {
                sync(txn, &inner, held, entries);
            }
            (Some(Out::YArray(array)), Held::Array(items), _) => {
                let length = array.len(txn);
                array.remove_range(txn, 0, length);
                let values: Vec<Any> = items
                    .iter()
                    .filter_map(|item| match item {
                        Held::Plain(value) => Some(value.clone()),
                        _ => None,
                    })
                    .collect();
                array.insert_range(txn, 0, values);
            }
            _ => put(txn, map, key, value),
        }
    }
}

/// A text's runs appended to `text`, each with its formats (a note's inline
/// formula, its `latex`) and no other: a run takes none from the one before.
fn write_runs(txn: &mut TransactionMut, text: &yrs::TextRef, runs: &Texts) {
    for (run, formats) in &runs.runs {
        let attributes = formats
            .iter()
            .map(|(name, value)| (Arc::from(name.as_str()), value.clone()))
            .collect();
        let at = text.len(txn);
        text.insert_with_attributes(txn, at, run, attributes);
    }
}

/// A stored element's or block's (`prop:` its keys' `prefix`) first number
/// outside the editor's ranges (`picture::bounds::outside`), then past the
/// overflow guard.
fn range_outside<T: ReadTxn>(
    txn: &T,
    map: &MapRef,
    kind: &str,
    prefix: &str,
) -> Option<picture::bounds::Bound> {
    let at = |key: &str| map.get(txn, &format!("{prefix}{key}"));
    let number = |key: &str| match at(key) {
        Some(Out::Any(Any::Number(n))) => Some(n),
        Some(Out::Any(Any::BigInt(n))) => Some(n as f64),
        _ => None,
    };
    let xywh = match at("xywh") {
        Some(Out::Any(Any::String(text))) => serde_json::from_str::<[f64; 4]>(&text).ok(),
        _ => None,
    };
    let rows = match at("elements") {
        Some(Out::YMap(rows)) => Some(rows.len(txn) as usize),
        Some(Out::Any(Any::Map(rows))) => Some(rows.len()),
        _ => None,
    };
    picture::bounds::outside(&picture::bounds::Numbers {
        kind,
        number: &number,
        xywh,
        rows,
    })
    .or_else(|| past_guard(txn, map, ""))
}

/// The first number a stored map holds past the overflow guard
/// (`picture::bounds::NUMBER_MAX`, Epo 2026-12-12), at its dotted path (a
/// block's keys without `prop:`); BlockSuite's `sys:*` keys and a block's
/// bookkeeping (`meta:*`) are left out.
fn past_guard<T: ReadTxn>(txn: &T, map: &MapRef, path: &str) -> Option<picture::bounds::Bound> {
    use picture::bounds;
    map.iter(txn).find_map(|(key, value)| {
        let key = key.strip_prefix("prop:").unwrap_or(key);
        if key.starts_with("sys:") || bounds::bookkeeping(key) {
            return None;
        }
        let at = if path.is_empty() {
            key.to_owned()
        } else {
            format!("{path}.{key}")
        };
        match value {
            Out::Any(Any::String(text)) if key == "xywh" => bounds::past_guard_in_box(&at, &text),
            Out::Any(Any::Buffer(bytes)) if key == "points" => {
                bounds::past_guard_in_points(&at, &bytes)
            }
            Out::Any(value) => bounds::past_guard_in(&at, &value),
            Out::YMap(inner) => past_guard(txn, &inner, &at),
            Out::YArray(items) => items.iter(txn).find_map(|item| match item {
                Out::Any(value) => bounds::past_guard_in(&at, &value),
                Out::YMap(inner) => past_guard(txn, &inner, &at),
                _ => None,
            }),
            _ => None,
        }
    })
}

/// A plain string a map holds at `key`.
fn text_at<T: ReadTxn>(txn: &T, map: &MapRef, key: &str) -> Option<String> {
    match map.get(txn, key) {
        Some(Out::Any(Any::String(text))) => Some(text.to_string()),
        _ => None,
    }
}

/// An agent's inline formula in a note within the formula card's length
/// (`LATEX_MAX`, in UTF-16 units), refused with the renderer's words; its
/// characters are checked with the op's ([server_drawn::characters]) and KaTeX reads it
/// where its picture is drawn, as a formula card's.
fn formula_fits(latex: &str) -> Result<(), Refusal> {
    let max = board_catalog::limits::LATEX_MAX;
    if rules::js_length(latex) as i64 > max {
        return Err(Refusal::invalid(
            picture::Refusal::Board(format!("a formula in a note: LaTeX past {max} characters"))
                .to_string(),
        ));
    }
    Ok(())
}

/// A held value written under `key` as BlockSuite stores it: a plain value,
/// a Yjs text, a nested Yjs map, a Yjs array of plain values.
fn put(txn: &mut TransactionMut, map: &MapRef, key: &str, value: &Held) {
    match value {
        Held::Plain(value) => {
            map.insert(txn, key, value.clone());
        }
        Held::Text(text) => {
            let inner = map.insert(txn, key, TextPrelim::new(""));
            write_runs(txn, &inner, text);
        }
        Held::Map(entries) => {
            let inner = map.insert(txn, key, MapPrelim::default());
            for (key, value) in entries {
                put(txn, &inner, key, value);
            }
        }
        Held::Array(items) => {
            let values: Vec<Any> = items
                .iter()
                .filter_map(|item| match item {
                    Held::Plain(value) => Some(value.clone()),
                    _ => None,
                })
                .collect();
            map.insert(txn, key, ArrayPrelim::from(values));
        }
        Held::Bytes(bytes) => {
            map.insert(txn, key, Any::Buffer(bytes.clone()));
        }
        Held::Other => {}
    }
}

#[cfg(test)]
mod note_formula_tests {
    #![allow(clippy::unwrap_used)]

    use rand::SeedableRng;
    use rand::rngs::StdRng;

    use super::*;

    fn first_state() -> Doc {
        super::super::replayed(&[crate::model::BOARD_FIRST_STATE.to_vec()], 7).unwrap()
    }

    fn write(doc: &Doc, board: rules::Board, ops: Value) -> Result<Edited, Refusal> {
        let ops = parse_ops(ops.as_array().unwrap())?;
        apply(doc, &ops, board, &mut StdRng::seed_from_u64(1))
    }

    fn note(text: &str) -> Value {
        json!({"op": "add", "record": {"type": "note", "id": "n1", "x": 40, "y": 40, "w": 320, "h": 120,
            "blocks": [{"type": "paragraph", "text": text}]}})
    }

    /// The note's record as the agent reads it.
    fn read_note(doc: &Doc) -> Value {
        records::read(&doc.transact())
            .unwrap()
            .get("n1")
            .unwrap()
            .record
            .clone()
    }

    /// An agent's `$...$` in a note's text is an inline formula stored as
    /// the editor stores one (a space carrying `latex`), `\$` a dollar sign;
    /// the board reads back as it was written, and writing what was read
    /// changes nothing (Epo 2026-12-11).
    #[test]
    fn a_notes_formulas_are_written_and_read_back_as_dollars() {
        let doc = first_state();
        let text = r"Area $\frac{1}{2}bh$ costs \$5";
        write(&doc, rules::Board::Workspace, json!([note(text)])).unwrap();
        let record = read_note(&doc);
        assert_eq!(record["blocks"][0]["text"], text);
        let stored = || {
            let txn = doc.transact();
            let layout = records::layout(&txn).unwrap();
            let block = layout
                .blocks
                .iter(&txn)
                .find_map(|(_, block)| match block {
                    Out::YMap(block)
                        if block.get(&txn, "sys:flavour")
                            == Some(Out::Any("affine:paragraph".into())) =>
                    {
                        Some(block)
                    }
                    _ => None,
                })
                .unwrap();
            match records::held(&txn, block.get(&txn, "prop:text").unwrap()) {
                Held::Text(text) => text.runs,
                _ => panic!("no text"),
            }
        };
        assert_eq!(
            stored(),
            vec![
                ("Area ".to_owned(), BTreeMap::new()),
                (
                    " ".to_owned(),
                    BTreeMap::from([("latex".to_owned(), Any::from(r"\frac{1}{2}bh"))])
                ),
                (" costs $5".to_owned(), BTreeMap::new()),
            ]
        );
        // Read, edited with what was read, read again: the same text and runs.
        let runs = stored();
        write(
            &doc,
            rules::Board::Workspace,
            json!([{"op": "edit", "id": "n1", "seen": record["seen"], "set": {"blocks": record["blocks"]}}]),
        )
        .unwrap();
        assert_eq!(read_note(&doc)["blocks"], record["blocks"]);
        assert_eq!(stored(), runs);
    }

    /// A formula past the formula card's LATEX_MAX is refused with the
    /// renderer's words; one KaTeX can't read, on a question's canvas, is
    /// refused by its picture as a formula card's is.
    #[test]
    fn a_notes_formula_is_checked_as_a_formula_cards() {
        let long = format!("${}$", "x".repeat(2001));
        let refusal = write(
            &first_state(),
            rules::Board::Workspace,
            json!([note(&long)]),
        )
        .err()
        .unwrap();
        assert_eq!(
            refusal.message,
            "op 1: the board can't be read: a formula in a note: LaTeX past 2000 characters"
        );
        let ops = parse_ops(json!([note(r"Half $\frac{1}{$")]).as_array().unwrap()).unwrap();
        let state = crate::model::BOARD_FIRST_STATE.to_vec();
        match super::super::tests::drawn_board(state, Some(&ops), &HashMap::new()) {
            Err(crate::edits::DocumentError::Edit { code, message, .. }) => {
                assert_eq!(code, super::super::PICTURE_REFUSED);
                assert!(
                    message.starts_with(
                        "the board can't be read: a formula in a note: KaTeX parse error"
                    ),
                    "{message}"
                );
            }
            other => panic!("not refused: {other:?}"),
        }
    }
}
