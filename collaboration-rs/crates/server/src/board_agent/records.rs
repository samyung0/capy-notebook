//! A board's Yjs state read as the agent's records (todo-canvas-mcp.md
//! §6.2): each canvas element and each block standing on the canvas (a note,
//! an image, a quiz, set, film, link or picture card) as one JSON record, in
//! z-order, with its `seen` hash, and the board's `version` and bounds.
//!
//! BlockSuite stores a board in the `blocks` root: block id to a map of
//! `sys:flavour`, `sys:children` (ids) and `prop:*` keys. The canvas's
//! elements are the surface block's `prop:elements`, a boxed map
//! `{type: NATIVE, value: element id -> element map}`. Elements and canvas
//! blocks share one z-order: their `index` (a block's `prop:index`), a
//! `fractional-indexing` key compared as a string.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::Arc;

use serde_json::{Map as JsonMap, Value, json};
use sha2::{Digest, Sha256};
use yrs::block::ClientID;
use yrs::branch::BranchID;
use yrs::types::text::YChange;
use yrs::{Any, Array, Map, MapRef, Out, ReadTxn, Text};

use super::rules;
use crate::model::BOARD_ROOT;

/// The `type` of BlockSuite's boxed native map (`Boxed`).
pub const NATIVE: &str = "$blocksuite:internal:native$";
/// BlockSuite's z-order key of a model without one
/// (`LayerManager.INITIAL_INDEX`, a block's `index` default).
pub const FIRST_INDEX: &str = "a0";

/// A stored value as the board's rules read it (`boardRules.ts` `Stored`):
/// a plain value, a text, a map, an array, bytes, or another Yjs type.
#[derive(Clone, Debug, PartialEq)]
pub enum Held {
    Plain(Any),
    Text(Texts),
    Map(BTreeMap<String, Held>),
    Array(Vec<Held>),
    Bytes(Arc<[u8]>),
    Other,
}

/// A Yjs text's runs, each with its formats, and whether every run is a
/// string with plain formats (`boardRules.ts` `textFits`).
#[derive(Clone, Debug, PartialEq)]
pub struct Texts {
    pub runs: Vec<(String, BTreeMap<String, Any>)>,
    pub fits: bool,
}

impl Texts {
    /// A text of one plain run, as an agent writes one.
    pub fn of(text: &str) -> Texts {
        Texts {
            runs: vec![(text.to_owned(), BTreeMap::new())],
            fits: true,
        }
    }

    /// Its characters, formatting dropped.
    pub fn plain(&self) -> String {
        self.runs.iter().map(|(text, _)| text.as_str()).collect()
    }

    /// A note's text as an agent writes it (Epo 2026-12-11): `$...$` is an
    /// inline formula, paired as the notes' markdown pairs it (remark-math's
    /// text math, `micromark-extension-math`: a run of dollars closes at the
    /// next run of the same length, nothing escaped inside; a space or line
    /// break each side is padding when both are there and the formula is not
    /// only spaces), stored as BlockSuite's editor stores one (`markdown.ts`:
    /// a space carrying `latex`). Outside a formula `\$` is a dollar sign and
    /// `\\` a backslash, as markdown's escapes read them; any other backslash
    /// is itself. A run of dollars with no closing run is text.
    pub fn note(text: &str) -> Texts {
        let mut runs = Vec::new();
        let mut plain = String::new();
        let mut rest = text;
        while let Some(c) = rest.chars().next() {
            if c == '\\' && matches!(rest.as_bytes().get(1), Some(b'$' | b'\\')) {
                plain.push_str(&rest[1..2]);
                rest = &rest[2..];
                continue;
            }
            if c != '$' {
                plain.push(c);
                rest = &rest[c.len_utf8()..];
                continue;
            }
            let open = dollars(rest);
            match closing(&rest[open..], open) {
                Some(at) => {
                    if !plain.is_empty() {
                        runs.push((std::mem::take(&mut plain), BTreeMap::new()));
                    }
                    let latex = unpadded(&rest[open..open + at]);
                    runs.push((
                        " ".to_owned(),
                        BTreeMap::from([("latex".to_owned(), Any::from(latex))]),
                    ));
                    rest = &rest[open + at + open..];
                }
                None => {
                    plain.push_str(&rest[..open]);
                    rest = &rest[open..];
                }
            }
        }
        if !plain.is_empty() || runs.is_empty() {
            runs.push((plain, BTreeMap::new()));
        }
        Texts { runs, fits: true }
    }

    /// The LaTeX of its inline formulas.
    pub fn formulas(&self) -> impl Iterator<Item = &str> {
        self.runs
            .iter()
            .filter_map(|(_, formats)| match formats.get("latex") {
                Some(Any::String(latex)) => Some(&**latex),
                _ => None,
            })
    }

    /// A note's text as an agent reads it, which [Texts::note] reads back to
    /// the same runs: a formula as `$...$` (more dollars round one holding a
    /// run of one, a space of padding where its ends would merge with them or
    /// be taken as padding), a dollar sign as `\$`, a backslash before one or
    /// before another backslash as `\\`; other formatting dropped. Two
    /// formulas side by side get a space between them, which markdown has no
    /// other way to write, and an empty formula (drawn as nothing, its
    /// placeholder on the canvas only) is left out.
    pub fn marked(&self) -> String {
        enum Atom<'a> {
            Char(char),
            Formula(&'a str),
        }
        let mut atoms = Vec::new();
        for (text, formats) in &self.runs {
            match formats.get("latex") {
                Some(Any::String(latex)) if latex.is_empty() => {}
                Some(Any::String(latex)) => {
                    if matches!(atoms.last(), Some(Atom::Formula(_))) {
                        atoms.push(Atom::Char(' '));
                    }
                    atoms.push(Atom::Formula(latex));
                }
                _ => atoms.extend(text.chars().map(Atom::Char)),
            }
        }
        let mut out = String::new();
        for (n, atom) in atoms.iter().enumerate() {
            match atom {
                Atom::Formula(latex) => {
                    // The fewest dollars no run inside the formula matches.
                    let fence = "$".repeat(
                        (1..)
                            .find(|&n| !dollar_runs(latex).any(|run| run == n))
                            .unwrap_or(1),
                    );
                    let pad = latex.starts_with('$')
                        || latex.ends_with('$')
                        || (padding(latex.chars().next())
                            && padding(latex.chars().last())
                            && !latex.chars().all(|c| c == ' '));
                    let pad = if pad { " " } else { "" };
                    out.push_str(&format!("{fence}{pad}{latex}{pad}{fence}"));
                }
                Atom::Char('$') => out.push_str("\\$"),
                Atom::Char('\\') => {
                    let escapes = matches!(
                        atoms.get(n + 1),
                        Some(Atom::Formula(_) | Atom::Char('$' | '\\'))
                    );
                    out.push_str(if escapes { "\\\\" } else { "\\" });
                }
                Atom::Char(c) => out.push(*c),
            }
        }
        out
    }
}

/// How many dollars `text` starts with.
fn dollars(text: &str) -> usize {
    text.len() - text.trim_start_matches('$').len()
}

/// The lengths of the runs of dollars in `text`.
fn dollar_runs(text: &str) -> impl Iterator<Item = usize> + '_ {
    text.split(|c| c != '$').map(str::len).filter(|&n| n > 0)
}

/// Where in `text` (after an opening run of `size` dollars) the first run of
/// exactly `size` dollars starts, which closes the formula.
fn closing(text: &str, size: usize) -> Option<usize> {
    let mut at = 0;
    while let Some(found) = text[at..].find('$') {
        let start = at + found;
        let run = dollars(&text[start..]);
        if run == size {
            return Some(start);
        }
        at = start + run;
    }
    None
}

/// Whether a formula's end is padding: a space or a line break.
fn padding(c: Option<char>) -> bool {
    matches!(c, Some(' ' | '\n' | '\r'))
}

/// A formula's text less one space or line break each side when both are
/// there and it is not only those (`resolveMathText`).
fn unpadded(text: &str) -> &str {
    let ends = |text: &str| {
        let head = if text.starts_with("\r\n") {
            2
        } else {
            usize::from(padding(text.chars().next()))
        };
        let tail = if text.ends_with("\r\n") {
            2
        } else {
            usize::from(padding(text.chars().last()))
        };
        (head, tail)
    };
    let (head, tail) = ends(text);
    let only = text.chars().all(|c| padding(Some(c)));
    if head > 0 && tail > 0 && !only && head + tail <= text.len() {
        &text[head..text.len() - tail]
    } else {
        text
    }
}

/// A Yjs value as [Held].
pub fn held<T: ReadTxn>(txn: &T, out: Out) -> Held {
    match out {
        Out::Any(Any::Buffer(bytes)) => Held::Bytes(bytes),
        Out::Any(value) => Held::Plain(value),
        Out::YText(text) => {
            let mut fits = true;
            let runs = text
                .diff(txn, YChange::identity)
                .into_iter()
                .map(|diff| {
                    let run = match diff.insert {
                        Out::Any(Any::String(run)) => run.to_string(),
                        _ => {
                            fits = false;
                            String::new()
                        }
                    };
                    let formats = diff
                        .attributes
                        .map(|formats| {
                            formats
                                .iter()
                                .map(|(name, value)| (name.to_string(), value.clone()))
                                .collect()
                        })
                        .unwrap_or_default();
                    (run, formats)
                })
                .collect();
            Held::Text(Texts { runs, fits })
        }
        Out::YMap(map) => Held::Map(held_map(txn, &map)),
        Out::YArray(array) => Held::Array(array.iter(txn).map(|item| held(txn, item)).collect()),
        _ => Held::Other,
    }
}

/// A map's live entries as [Held], by key.
pub fn held_map<T: ReadTxn>(txn: &T, map: &MapRef) -> BTreeMap<String, Held> {
    map.iter(txn)
        .map(|(key, value)| (key.to_owned(), held(txn, value)))
        .collect()
}

/// Where a board's parts are: its blocks, its page and canvas (surface)
/// blocks, and the canvas's element map.
pub struct Layout {
    pub blocks: MapRef,
    pub page: String,
    pub surface: String,
    pub elements: MapRef,
}

fn flavour_of(stored: &BTreeMap<String, Held>) -> Option<&str> {
    match stored.get("sys:flavour") {
        Some(Held::Plain(Any::String(flavour))) => Some(flavour),
        _ => None,
    }
}

/// A block's child ids, in order.
pub fn children_of(stored: &BTreeMap<String, Held>) -> Vec<String> {
    match stored.get("sys:children") {
        Some(Held::Array(items)) => items
            .iter()
            .filter_map(|item| match item {
                Held::Plain(Any::String(id)) => Some(id.to_string()),
                _ => None,
            })
            .collect(),
        _ => Vec::new(),
    }
}

fn block_map<T: ReadTxn>(txn: &T, blocks: &MapRef, id: &str) -> Option<MapRef> {
    match blocks.get(txn, id) {
        Some(Out::YMap(block)) => Some(block),
        _ => None,
    }
}

fn flavour<T: ReadTxn>(txn: &T, block: &MapRef) -> Option<String> {
    match block.get(txn, "sys:flavour") {
        Some(Out::Any(Any::String(flavour))) => Some(flavour.to_string()),
        _ => None,
    }
}

/// A block map's child ids, in order.
pub fn child_ids<T: ReadTxn>(txn: &T, block: &MapRef) -> Vec<String> {
    match block.get(txn, "sys:children") {
        Some(Out::YArray(children)) => children
            .iter(txn)
            .filter_map(|child| match child {
                Out::Any(Any::String(id)) => Some(id.to_string()),
                _ => None,
            })
            .collect(),
        _ => Vec::new(),
    }
}

/// The board's page, its canvas and the canvas's elements, as the editor's
/// own first state lays them out.
pub fn layout<T: ReadTxn>(txn: &T) -> Result<Layout, String> {
    let blocks = txn.get_map(BOARD_ROOT).ok_or("the board has no blocks")?;
    let mut pages = blocks.iter(txn).filter_map(|(id, block)| match block {
        Out::YMap(block) if flavour(txn, &block).as_deref() == Some("affine:page") => {
            Some(id.to_owned())
        }
        _ => None,
    });
    let page = pages.next().ok_or("the board has no page")?;
    if pages.next().is_some() {
        return Err("the board has two pages".into());
    }
    let page_block = block_map(txn, &blocks, &page).ok_or("the board has no page")?;
    let surface = child_ids(txn, &page_block)
        .into_iter()
        .find(|id| {
            block_map(txn, &blocks, id)
                .is_some_and(|block| flavour(txn, &block).as_deref() == Some("affine:surface"))
        })
        .ok_or("the board has no canvas")?;
    let surface_block = block_map(txn, &blocks, &surface).ok_or("the board has no canvas")?;
    let elements = match surface_block.get(txn, "prop:elements") {
        Some(Out::YMap(boxed)) => match boxed.get(txn, "value") {
            Some(Out::YMap(elements)) => elements,
            _ => return Err("the canvas holds no element map".into()),
        },
        _ => return Err("the canvas holds no element map".into()),
    };
    Ok(Layout {
        blocks,
        page,
        surface,
        elements,
    })
}

/// Where a record is stored: an element of the canvas, or a block under its
/// parent (the page for a note, the canvas for an image or a card).
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Place {
    Element,
    Block { parent: String },
}

/// One record as read: where it lives, its z-order key, lock, seen and JSON.
#[derive(Clone, Debug)]
pub struct Found {
    pub id: String,
    /// The record's `type`.
    pub kind: String,
    pub place: Place,
    pub index: String,
    /// The record whose lock holds it, if one does: its own, or a group's
    /// or mind map's holding it (BlockSuite's `isLocked`, [lock_of]).
    pub locked: Option<String>,
    pub seen: String,
    pub record: Value,
}

/// A board read: its records in z-order and its version.
pub struct Read {
    pub records: Vec<Found>,
    pub version: String,
}

impl Read {
    pub fn get(&self, id: &str) -> Option<&Found> {
        self.records.iter().find(|found| found.id == id)
    }

    /// The board read as the read route answers it unpaged (§6.2).
    #[cfg(test)]
    pub fn answer(&self) -> Value {
        json!({
            "version": self.version,
            "bounds": self.bounds(),
            "count": self.records.len(),
            "records": self.records.iter().map(|found| found.record.clone()).collect::<Vec<_>>(),
        })
    }

    /// The box every record with a place fits in (null: none has one).
    pub fn bounds(&self) -> Value {
        let mut bounds: Option<[f64; 4]> = None;
        for found in &self.records {
            let Some([x, y, w, h]) = record_box(&found.record) else {
                continue;
            };
            bounds = Some(match bounds {
                None => [x, y, x + w, y + h],
                Some([l, t, r, b]) => [l.min(x), t.min(y), r.max(x + w), b.max(y + h)],
            });
        }
        json!(bounds.map(|[l, t, r, b]| json!({
            "x": number_json(l), "y": number_json(t), "w": number_json(r - l), "h": number_json(b - t),
        })))
    }
}

fn record_box(record: &Value) -> Option<[f64; 4]> {
    Some([
        record.get("x")?.as_f64()?,
        record.get("y")?.as_f64()?,
        record.get("w")?.as_f64()?,
        record.get("h")?.as_f64()?,
    ])
}

/// The board's version: a hash of its state vector and delete set (a remove
/// alone moves no state vector), clients in order and each one's deleted
/// ranges merged in order. The contributor markers' clients are left out:
/// a loaded room holds markers its stored copy does not yet, and they are
/// no content.
pub fn version<T: ReadTxn>(txn: &T) -> String {
    let snapshot = txn.snapshot();
    let markers = marker_clients(txn);
    let mut clients: Vec<(u64, u32)> = snapshot
        .state_map
        .iter()
        .filter(|(client, _)| !markers.contains(*client))
        .map(|(client, clock)| (client.get(), *clock))
        .collect();
    clients.sort_unstable();
    let mut hash = Sha256::new();
    hash.update((clients.len() as u64).to_le_bytes());
    for (client, clock) in clients {
        hash.update(client.to_le_bytes());
        hash.update(clock.to_le_bytes());
    }
    let mut deleted: Vec<(u64, Vec<(u32, u32)>)> = snapshot
        .delete_set
        .iter()
        .filter(|(client, _)| !markers.contains(*client))
        .map(|(client, ranges)| {
            let mut ranges: Vec<(u32, u32)> = ranges
                .iter()
                .map(|range| (range.start, range.end))
                .collect();
            ranges.sort_unstable();
            let mut merged: Vec<(u32, u32)> = Vec::with_capacity(ranges.len());
            for (start, end) in ranges {
                match merged.last_mut() {
                    Some(last) if start <= last.1 => last.1 = last.1.max(end),
                    _ => merged.push((start, end)),
                }
            }
            (client.get(), merged)
        })
        .filter(|(_, ranges)| !ranges.is_empty())
        .collect();
    deleted.sort_unstable();
    hash.update((deleted.len() as u64).to_le_bytes());
    for (client, ranges) in deleted {
        hash.update(client.to_le_bytes());
        hash.update((ranges.len() as u64).to_le_bytes());
        for (start, end) in ranges {
            hash.update(start.to_le_bytes());
            hash.update(end.to_le_bytes());
        }
    }
    short_hex(&hash.finalize())
}

/// The clients holding items in the contributor-marker root: each a room
/// life's own client, which writes nothing else (`board::Indexes::markers`).
fn marker_clients<T: ReadTxn>(txn: &T) -> HashSet<ClientID> {
    let store = txn.store();
    let mut markers = HashSet::new();
    for (client, end) in txn.state_vector().iter() {
        for (_, item) in store.blocks_in(client, 0..*end) {
            let Some(item) = item else {
                continue;
            };
            if matches!(item.parent_branch().map(|parent| parent.id()),
                Some(BranchID::Root(name)) if &*name == ydoc::CONTRIBUTORS_ROOT)
            {
                markers.insert(*client);
                break;
            }
        }
    }
    markers
}

fn short_hex(digest: &[u8]) -> String {
    digest[..8]
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

/// The first 16 hex characters of a SHA-256 of a record's whole stored
/// content (a block's whole subtree), formatting, order keys and points
/// included.
fn seen_of(content: &Value) -> String {
    short_hex(&Sha256::digest(content.to_string()))
}

/// A plain value as JSON, its maps' keys sorted (undefined: none).
pub fn any_json(value: &Any) -> Option<Value> {
    Some(match value {
        Any::Undefined => return None,
        Any::Null => Value::Null,
        Any::Bool(value) => json!(value),
        Any::Number(value) => {
            if value.fract() == 0.0 && value.abs() < 9_007_199_254_740_992.0 {
                json!(*value as i64)
            } else {
                json!(value)
            }
        }
        Any::BigInt(value) => json!(value),
        Any::String(value) => json!(value.as_ref()),
        Any::Buffer(bytes) => json!({ "bytes": bytes.len() }),
        Any::Array(items) => Value::Array(
            items
                .iter()
                .map(|item| any_json(item).unwrap_or(Value::Null))
                .collect(),
        ),
        Any::Map(map) => {
            let sorted: BTreeMap<&String, &Any> = map.iter().collect();
            Value::Object(
                sorted
                    .into_iter()
                    .filter_map(|(key, value)| Some((key.clone(), any_json(value)?)))
                    .collect(),
            )
        }
    })
}

/// [Held] as canonical JSON for a `seen` hash: every kind told apart.
fn canonical(held: &Held) -> Value {
    match held {
        Held::Plain(value) => json!({ "p": any_json(value) }),
        Held::Text(text) => json!({ "t": text.runs.iter().map(|(run, formats)| {
            json!([run, formats.iter().map(|(name, value)| (name.clone(), any_json(value).unwrap_or(Value::Null))).collect::<JsonMap<_, _>>()])
        }).collect::<Vec<_>>() }),
        Held::Map(entries) => {
            json!({ "m": entries.iter().map(|(key, value)| (key.clone(), canonical(value))).collect::<JsonMap<_, _>>() })
        }
        Held::Array(items) => json!({ "a": items.iter().map(canonical).collect::<Vec<_>>() }),
        Held::Bytes(bytes) => {
            json!({ "b": bytes.iter().map(|byte| format!("{byte:02x}")).collect::<String>() })
        }
        Held::Other => json!({ "o": null }),
    }
}

fn canonical_map(stored: &BTreeMap<String, Held>) -> Value {
    canonical(&Held::Map(stored.clone()))
}

/// A held value as a record's JSON: a text as its characters, a map as an
/// object, bytes left out.
fn record_value(held: &Held) -> Option<Value> {
    match held {
        Held::Plain(value) => any_json(value),
        Held::Text(text) => Some(json!(text.plain())),
        Held::Map(entries) => Some(Value::Object(
            entries
                .iter()
                .filter_map(|(key, value)| Some((key.clone(), record_value(value)?)))
                .collect(),
        )),
        Held::Array(items) => Some(Value::Array(
            items.iter().filter_map(record_value).collect(),
        )),
        Held::Bytes(_) | Held::Other => None,
    }
}

/// A keyed list's items in order: by order key, a tie by id (`keyed.ts`).
pub fn keyed_items(held: &Held) -> Vec<(String, String, Any)> {
    let Held::Map(entries) = held else {
        return Vec::new();
    };
    let mut items: Vec<(String, String, Any)> = entries
        .iter()
        .filter_map(|(id, entry)| {
            let Held::Plain(Any::Map(entry)) = entry else {
                return None;
            };
            let Some(Any::String(order)) = entry.get("order") else {
                return None;
            };
            Some((order.to_string(), id.clone(), entry.get("element")?.clone()))
        })
        .collect();
    items.sort_by(|a, b| (&a.0, &a.1).cmp(&(&b.0, &b.1)));
    items
}

/// A mind map's nodes in order: by their `index`, a tie by id.
pub fn mindmap_nodes(held: &Held) -> Vec<(String, String, Any)> {
    let Held::Map(entries) = held else {
        return Vec::new();
    };
    let mut nodes: Vec<(String, String, Any)> = entries
        .iter()
        .filter_map(|(id, node)| {
            let Held::Plain(node @ Any::Map(fields)) = node else {
                return None;
            };
            let index = match fields.get("index") {
                Some(Any::String(index)) => index.to_string(),
                _ => String::new(),
            };
            Some((index, id.clone(), node.clone()))
        })
        .collect();
    nodes.sort_by(|a, b| (&a.0, &a.1).cmp(&(&b.0, &b.1)));
    nodes
}

fn place_record(record: &mut JsonMap<String, Value>, held: Option<&Held>) {
    let Some(Held::Plain(Any::String(xywh))) = held else {
        return;
    };
    match rules::place(xywh) {
        Some([x, y, w, h]) => {
            for (name, value) in [("x", x), ("y", y), ("w", w), ("h", h)] {
                record.insert(name.into(), number_json(value));
            }
        }
        None => {
            record.insert("xywh".into(), json!(xywh.as_ref()));
        }
    }
}

pub fn number_json(value: f64) -> Value {
    any_json(&Any::Number(value)).unwrap_or(Value::Null)
}

/// An element's record (§6.2): `xywh` as x, y, w, h; texts as strings;
/// keyed lists as arrays in order; a group's children and a mind map's nodes
/// as arrays; `index`, `seed` and `comments` left out; a stroke's point
/// count for its points.
fn element_record(id: &str, kind: &str, stored: &BTreeMap<String, Held>, seen: &str) -> Value {
    let keys = rules::element_keys(kind);
    let value_of = |name: &str| {
        keys.and_then(|keys| rules::key(keys, name))
            .map(|key| key.value)
            .unwrap_or("")
    };
    let mut record = JsonMap::new();
    record.insert("id".into(), json!(id));
    record.insert("type".into(), json!(kind));
    record.insert("seen".into(), json!(seen));
    place_record(&mut record, stored.get("xywh"));
    for (name, held) in stored {
        let rule = value_of(name);
        let value = match name.as_str() {
            "id" | "type" | "index" | "seed" | "comments" | "xywh" => continue,
            "lockedBySelf" => {
                if matches!(held, Held::Plain(Any::Bool(true))) {
                    record.insert("locked".into(), json!(true));
                }
                continue;
            }
            "points" => {
                if let Held::Bytes(bytes) = held {
                    record.insert("pointCount".into(), json!(rules::point_count(bytes)));
                }
                continue;
            }
            _ if rule.starts_with("keyed:") => Some(Value::Array(
                keyed_items(held)
                    .iter()
                    .filter_map(|(_, _, element)| any_json(element))
                    .collect(),
            )),
            _ if rule == "groupChildren" => match held {
                Held::Map(entries) => Some(json!(entries.keys().collect::<Vec<_>>())),
                _ => None,
            },
            _ if rule == "mindmapChildren" => {
                let nodes: Vec<Value> = mindmap_nodes(held)
                    .into_iter()
                    .map(|(_, id, node)| {
                        let mut out = JsonMap::new();
                        out.insert("id".into(), json!(id));
                        for name in ["parent", "collapsed"] {
                            if let Some(value) = rules_field(&node, name).and_then(any_json) {
                                out.insert(name.into(), value);
                            }
                        }
                        Value::Object(out)
                    })
                    .collect();
                record.insert("nodes".into(), Value::Array(nodes));
                continue;
            }
            _ => record_value(held),
        };
        if let Some(value) = value {
            record.insert(name.clone(), value);
        }
    }
    Value::Object(record)
}

fn rules_field<'a>(value: &'a Any, name: &str) -> Option<&'a Any> {
    match value {
        Any::Map(map) => map.get(name),
        _ => None,
    }
}

/// A canvas block's record type by its flavour.
pub fn block_kind(flavour: &str) -> &'static str {
    match flavour {
        "affine:note" => "note",
        "affine:image" => "image",
        "affine:embed-capy-material" => "material",
        "affine:embed-capy-link" => "link",
        "affine:embed-capy-picture" => "picture",
        _ => "block",
    }
}

/// A block standing on the canvas as its record (§6.2): its props without
/// `prop:` (`xywh` as x, y, w, h, `lockedBySelf` as `locked`, an image's
/// `sourceId` as `asset`; `index`, `comments`, `meta:*` and a link's
/// derived `videoId` left out), a note's blocks below it.
fn block_record(
    id: &str,
    stored: &BTreeMap<String, Held>,
    seen: &str,
    blocks: &HashMap<String, BTreeMap<String, Held>>,
) -> Value {
    let flavour = flavour_of(stored).unwrap_or("");
    let kind = block_kind(flavour);
    let mut record = JsonMap::new();
    record.insert("id".into(), json!(id));
    record.insert("type".into(), json!(kind));
    record.insert("seen".into(), json!(seen));
    if kind == "block" {
        record.insert("flavour".into(), json!(flavour));
    }
    place_record(&mut record, stored.get("prop:xywh"));
    props_record(&mut record, kind, stored);
    if kind == "note" {
        let children = children_of(stored)
            .iter()
            .filter_map(|child| note_block(child, blocks))
            .collect();
        record.insert("blocks".into(), Value::Array(children));
    }
    Value::Object(record)
}

fn props_record(record: &mut JsonMap<String, Value>, kind: &str, stored: &BTreeMap<String, Held>) {
    for (name, held) in stored {
        let Some(prop) = name.strip_prefix("prop:") else {
            continue;
        };
        let key = match (kind, prop) {
            (_, "index" | "comments" | "xywh") => continue,
            (_, meta) if meta.starts_with("meta:") => continue,
            ("link", "videoId") => continue,
            (_, "lockedBySelf") => {
                if matches!(held, Held::Plain(Any::Bool(true))) {
                    record.insert("locked".into(), json!(true));
                }
                continue;
            }
            ("image", "sourceId") => "asset",
            ("image", "model3d") => continue,
            (_, prop) => prop,
        };
        if let Some(value) = record_value(held) {
            record.insert(key.into(), value);
        }
    }
}

/// One block of a note as its record: a paragraph (`paragraph`, `quote`,
/// `h1`..`h6`), a list item (`bulleted`, `numbered`, `todo`, `toggle`) or an
/// image, with its own blocks below it.
fn note_block(id: &str, blocks: &HashMap<String, BTreeMap<String, Held>>) -> Option<Value> {
    let stored = blocks.get(id)?;
    let flavour = flavour_of(stored).unwrap_or("");
    let prop = |name: &str| match stored.get(&format!("prop:{name}")) {
        Some(Held::Plain(Any::String(value))) => Some(value.to_string()),
        _ => None,
    };
    // Its inline formulas as `$...$`, as the agent writes them (Texts::note).
    let text = || match stored.get("prop:text") {
        Some(Held::Text(text)) => text.marked(),
        _ => String::new(),
    };
    let mut record = JsonMap::new();
    match flavour {
        "affine:paragraph" => {
            let kind = prop("type").unwrap_or_else(|| "text".into());
            let kind = if kind == "text" {
                "paragraph".into()
            } else {
                kind
            };
            record.insert("type".into(), json!(kind));
            record.insert("text".into(), json!(text()));
        }
        "affine:list" => {
            record.insert(
                "type".into(),
                json!(prop("type").unwrap_or_else(|| "bulleted".into())),
            );
            record.insert("text".into(), json!(text()));
            if let Some(Held::Plain(Any::Bool(checked))) = stored.get("prop:checked") {
                record.insert("checked".into(), json!(checked));
            }
        }
        "affine:image" => {
            record.insert("type".into(), json!("image"));
            if let Some(asset) = prop("sourceId") {
                record.insert("asset".into(), json!(asset));
            }
            if let Some(caption) = prop("caption") {
                record.insert("caption".into(), json!(caption));
            }
        }
        _ => {
            record.insert("type".into(), json!("block"));
            record.insert("flavour".into(), json!(flavour));
        }
    }
    let children: Vec<Value> = children_of(stored)
        .iter()
        .filter_map(|child| note_block(child, blocks))
        .collect();
    if !children.is_empty() {
        record.insert("children".into(), Value::Array(children));
    }
    Some(Value::Object(record))
}

/// A block's whole subtree as canonical JSON, for its `seen`.
fn subtree(id: &str, blocks: &HashMap<String, BTreeMap<String, Held>>, depth: u32) -> Value {
    let Some(stored) = blocks.get(id) else {
        return Value::Null;
    };
    // A child list naming an ancestor (a hand-made cycle) ends here.
    let children: Vec<Value> = if depth < ydoc::MAX_DEPTH {
        children_of(stored)
            .iter()
            .map(|child| subtree(child, blocks, depth + 1))
            .collect()
    } else {
        Vec::new()
    };
    json!({ "block": canonical_map(stored), "children": children })
}

fn index_of(stored: &BTreeMap<String, Held>, key: &str) -> String {
    match stored.get(key) {
        Some(Held::Plain(Any::String(index))) => index.to_string(),
        _ => FIRST_INDEX.to_owned(),
    }
}

fn locked(stored: &BTreeMap<String, Held>, key: &str) -> bool {
    matches!(stored.get(key), Some(Held::Plain(Any::Bool(true))))
}

/// An element's `type`.
pub fn kind_of(stored: &BTreeMap<String, Held>) -> &str {
    match stored.get("type") {
        Some(Held::Plain(Any::String(kind))) => kind,
        _ => "",
    }
}

/// The ids a group or mind map holds (its `children` keys); none for other
/// elements.
pub fn held_ids(stored: &BTreeMap<String, Held>) -> Vec<String> {
    match (kind_of(stored), stored.get("children")) {
        ("group" | "mindmap", Some(Held::Map(children))) => children.keys().cloned().collect(),
        _ => Vec::new(),
    }
}

/// Each id held by a group or mind map, to the ones holding it.
pub fn holders(elements: &HashMap<String, BTreeMap<String, Held>>) -> HashMap<String, Vec<String>> {
    let mut holders: HashMap<String, Vec<String>> = HashMap::new();
    for (id, stored) in elements {
        for child in held_ids(stored) {
            holders.entry(child).or_default().push(id.clone());
        }
    }
    for held in holders.values_mut() {
        held.sort();
    }
    holders
}

/// The record whose lock holds `id`: itself when `own`, else the first
/// group or mind map up its holders that is locked itself, as BlockSuite's
/// `isLocked` reads `isLockedBySelf` up every ancestor group.
fn lock_of(
    id: &str,
    own: bool,
    holders: &HashMap<String, Vec<String>>,
    elements: &HashMap<String, BTreeMap<String, Held>>,
) -> Option<String> {
    if own {
        return Some(id.to_owned());
    }
    let (mut seen, mut queue) = (HashSet::new(), vec![id.to_owned()]);
    while let Some(at) = queue.pop() {
        for holder in holders.get(&at).into_iter().flatten() {
            if !seen.insert(holder.clone()) {
                continue;
            }
            if elements
                .get(holder)
                .is_some_and(|stored| locked(stored, "lockedBySelf"))
            {
                return Some(holder.clone());
            }
            queue.push(holder.clone());
        }
    }
    None
}

/// The canvas's elements, id to stored keys.
pub fn element_maps<T: ReadTxn>(
    txn: &T,
    layout: &Layout,
) -> HashMap<String, BTreeMap<String, Held>> {
    layout
        .elements
        .iter(txn)
        .filter_map(|(id, element)| match element {
            Out::YMap(element) => Some((id.to_owned(), held_map(txn, &element))),
            _ => None,
        })
        .collect()
}

/// Every record of the board in z-order (index, a tie by id), and its
/// version.
pub fn read<T: ReadTxn>(txn: &T) -> Result<Read, String> {
    let layout = layout(txn)?;
    let blocks: HashMap<String, BTreeMap<String, Held>> = layout
        .blocks
        .iter(txn)
        .filter_map(|(id, block)| match block {
            Out::YMap(block) => Some((id.to_owned(), held_map(txn, &block))),
            _ => None,
        })
        .collect();
    let elements = element_maps(txn, &layout);
    let holders = holders(&elements);
    let mut records = Vec::new();
    for (id, stored) in &elements {
        let kind = kind_of(stored).to_owned();
        let seen = seen_of(&canonical_map(stored));
        records.push(Found {
            id: id.clone(),
            record: element_record(id, &kind, stored, &seen),
            kind,
            place: Place::Element,
            index: index_of(stored, "index"),
            locked: lock_of(id, locked(stored, "lockedBySelf"), &holders, &elements),
            seen,
        });
    }
    for parent in [&layout.page, &layout.surface] {
        let Some(holder) = blocks.get(parent) else {
            continue;
        };
        for id in children_of(holder) {
            if id == layout.surface {
                continue;
            }
            let Some(stored) = blocks.get(&id) else {
                continue;
            };
            let seen = seen_of(&subtree(&id, &blocks, 0));
            records.push(Found {
                kind: block_kind(flavour_of(stored).unwrap_or("")).to_owned(),
                record: block_record(&id, stored, &seen, &blocks),
                place: Place::Block {
                    parent: parent.clone(),
                },
                index: index_of(stored, "prop:index"),
                locked: lock_of(
                    &id,
                    locked(stored, "prop:lockedBySelf"),
                    &holders,
                    &elements,
                ),
                seen,
                id,
            });
        }
    }
    records.sort_by(|a, b| (&a.index, &a.id).cmp(&(&b.index, &b.id)));
    Ok(Read {
        records,
        version: version(txn),
    })
}

/// A record's kind and `seen` alone ([seen_of_ids]).
#[derive(Debug, PartialEq)]
pub struct Seen {
    pub id: String,
    pub kind: String,
    pub seen: String,
}

/// The named records' kinds and `seen`s as [read] gives them, building no
/// other record: an edit's answer on a canvas of thousands of records
/// (todo-collab-memory.md, Trimmed). A name that is no record is left
/// out.
pub fn seen_of_ids<T: ReadTxn>(txn: &T, ids: &[String]) -> Result<Vec<Seen>, String> {
    let layout = layout(txn)?;
    let held_block =
        |id: &str| block_map(txn, &layout.blocks, id).map(|block| held_map(txn, &block));
    let mut standing = HashSet::new();
    for parent in [&layout.page, &layout.surface] {
        if let Some(holder) = held_block(parent) {
            standing.extend(children_of(&holder));
        }
    }
    standing.remove(&layout.surface);
    let mut found = Vec::new();
    for id in ids {
        if let Some(Out::YMap(element)) = layout.elements.get(txn, id) {
            let stored = held_map(txn, &element);
            found.push(Seen {
                id: id.clone(),
                kind: kind_of(&stored).to_owned(),
                seen: seen_of(&canonical_map(&stored)),
            });
        } else if standing.contains(id)
            && let Some(stored) = held_block(id)
        {
            // The block's subtree, as far down as [subtree] reads it: a
            // block is read once, its children again from wherever it is
            // reached higher up.
            let mut blocks = HashMap::new();
            let mut highest = HashMap::new();
            let mut next = vec![(id.clone(), 0)];
            while let Some((at, depth)) = next.pop() {
                if highest.get(&at).is_some_and(|&seen| seen <= depth) {
                    continue;
                }
                if !blocks.contains_key(&at) {
                    let Some(held) = held_block(&at) else {
                        continue;
                    };
                    blocks.insert(at.clone(), held);
                }
                if depth < ydoc::MAX_DEPTH {
                    next.extend(
                        children_of(&blocks[&at])
                            .into_iter()
                            .map(|child| (child, depth + 1)),
                    );
                }
                highest.insert(at, depth);
            }
            found.push(Seen {
                id: id.clone(),
                kind: block_kind(flavour_of(&stored).unwrap_or("")).to_owned(),
                seen: seen_of(&subtree(id, &blocks, 0)),
            });
        }
    }
    Ok(found)
}

#[cfg(test)]
mod note_text_tests {
    #![allow(clippy::unwrap_used)]

    use super::*;

    fn plain(text: &str) -> (String, BTreeMap<String, Any>) {
        (text.to_owned(), BTreeMap::new())
    }

    fn formula(latex: &str) -> (String, BTreeMap<String, Any>) {
        (
            " ".to_owned(),
            BTreeMap::from([("latex".to_owned(), Any::from(latex))]),
        )
    }

    /// An agent's note text pairs dollars as the notes' markdown does
    /// (remark-math's text math): a run closes at the next run of its
    /// length, one space each side is padding, `\$` and `\\` are escapes
    /// outside a formula, and dollars with no closing run are text.
    #[test]
    fn a_notes_dollars_pair_as_markdown_pairs_them() {
        for (text, runs) in [
            (
                r"Area $\frac{1}{2}bh$ of it",
                vec![plain("Area "), formula(r"\frac{1}{2}bh"), plain(" of it")],
            ),
            ("$5 and $6", vec![formula("5 and "), plain("6")]),
            (r"\$5 and \$6", vec![plain("$5 and $6")]),
            ("$$x$", vec![plain("$$x$")]),
            ("$ x $", vec![formula("x")]),
            ("$ $", vec![formula(" ")]),
            ("$$a$b$$", vec![formula("a$b")]),
            ("$a\\$b", vec![formula("a\\"), plain("b")]),
            ("a\\\\$x$", vec![plain("a\\"), formula("x")]),
            ("C:\\path", vec![plain("C:\\path")]),
            ("", vec![plain("")]),
        ] {
            assert_eq!(Texts::note(text).runs, runs, "{text}");
        }
    }

    /// What an agent reads back is what it would write: formulas as
    /// `$...$`, dollar signs as `\$`, a backslash before either as `\\`.
    /// Two formulas side by side read with a space between them, and an
    /// empty one is left out.
    #[test]
    fn a_notes_text_reads_back_as_it_is_written() {
        for runs in [
            vec![
                plain("Area "),
                formula(r"\frac{1}{2}bh"),
                plain(" costs $5"),
            ],
            vec![formula("a$b"), plain("\\")],
            vec![formula("$x"), plain(" and "), formula("y$")],
            vec![formula(" x "), formula(" ")],
            vec![plain("a\\"), formula("x"), plain("\\$\\\\")],
        ] {
            let texts = Texts { runs, fits: true };
            let marked = texts.marked();
            let back = Texts::note(&marked);
            let expected: Vec<_> = texts
                .runs
                .iter()
                .enumerate()
                .flat_map(|(n, run)| {
                    let between = n > 0
                        && run.1.contains_key("latex")
                        && texts.runs[n - 1].1.contains_key("latex");
                    between.then(|| plain(" ")).into_iter().chain([run.clone()])
                })
                .collect();
            assert_eq!(back.runs, expected, "{marked}");
        }
        let texts = Texts {
            runs: vec![plain("Area "), formula(""), plain(" here")],
            fits: true,
        };
        assert_eq!(texts.marked(), "Area  here");
        assert_eq!(Texts::note("").marked(), "", "an empty text reads empty");
        assert_eq!(
            Texts {
                runs: vec![formula("x"), formula("y")],
                fits: true
            }
            .marked(),
            "$x$ $y$"
        );
    }
}
