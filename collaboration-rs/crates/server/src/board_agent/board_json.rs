//! Board JSON (todo-canvas-picture-renderer.md §13.1, Epo 2026-12-12): a
//! board stored in Postgres is its Yjs document's `blocks` root written out
//! as JSON, nothing dropped, so every board has one stored format. Its twin
//! is the browser's `src/features/blocksuite/boardJson.ts`; both read and
//! write the corpus in `fixtures/board-json/`, and both write a board as the
//! same text ([text], `JSON.stringify`).
//!
//! `{"blocks": {<block id>: {<key>: <value>}}}`: each value of `blocks` is a
//! block's map, and a value inside a Yjs map or array is
//! `{"$map": {…}}` a Y.Map, `{"$array": […]}` a Y.Array, `{"$text": delta}` a
//! Y.Text (Yjs's delta: `{"insert", "attributes"?}` runs, an embed's insert a
//! plain value), `{"$bytes": "<base64>"}` binary content (a stroke's points),
//! or else a plain value (a colour, a connector's ends, a padding). A plain
//! object whose only key is one of these tags, `$plain` included, is written
//! inside `{"$plain": …}`, so it reads back as itself. Keys come in
//! JavaScript's order ([key_order]), numbers as JavaScript writes them, and
//! an undefined value is left out.
//!
//! A document is built under client id 1, the board's first state's, in key
//! order, so one JSON is one document: the same records and `version` at
//! every read. Building is linear in the board's size: an array is built
//! from its end, each item at its front ([push]).

use std::cmp::Ordering;
use std::collections::HashMap;
use std::sync::Arc;

use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64;
use serde_json::{Map as JsonMap, Number, Value};
use yrs::block::{ItemContent, Prelim, Unused};
use yrs::branch::BranchPtr;
use yrs::types::text::YChange;
use yrs::types::{Attrs, Delta};
use yrs::{
    Any, Array, ArrayPrelim, ArrayRef, Doc, Map, MapPrelim, MapRef, Out, ReadTxn, StateVector,
    Text, TextPrelim, Transact, TransactionMut,
};

use crate::board_catalog::limits::BOARD_JSON_DEPTH_MAX;
use crate::model::BOARD_ROOT;

const MAP: &str = "$map";
const ARRAY: &str = "$array";
const TEXT: &str = "$text";
const BYTES: &str = "$bytes";
const PLAIN: &str = "$plain";
const TAGS: [&str; 5] = [MAP, ARRAY, TEXT, BYTES, PLAIN];

/// The client id a board is built under: the first state's, which no user
/// is assigned.
const BUILDER: u64 = 1;

/// The board JSON of a board document.
pub fn json_of<T: ReadTxn>(txn: &T) -> Result<Value, String> {
    let blocks = txn
        .get_map(BOARD_ROOT)
        .ok_or("the board has no blocks root")?;
    let mut out = Vec::new();
    for (id, block) in blocks.iter(txn) {
        let Out::YMap(block) = block else {
            return Err(format!("block {id} is not a map"));
        };
        out.push((id.to_owned(), entries(txn, &block)?));
    }
    Ok(Value::Object(JsonMap::from_iter([(
        BOARD_ROOT.to_owned(),
        object(out),
    )])))
}

/// A board document built from its board JSON (see the module), at most
/// `BOARD_JSON_DEPTH_MAX` levels deep as Go stores it.
pub fn doc_from_json(board: &Value) -> Result<Doc, String> {
    if depth(board) > BOARD_JSON_DEPTH_MAX as usize {
        return Err(format!(
            "the board nests past {BOARD_JSON_DEPTH_MAX} levels"
        ));
    }
    let top = board.as_object().ok_or("the board is not an object")?;
    if top.len() != 1 {
        return Err("the board holds only blocks".into());
    }
    let blocks = top
        .get(BOARD_ROOT)
        .and_then(Value::as_object)
        .ok_or("the board's blocks are not an object")?;
    let doc = Doc::with_options(ydoc::doc_options(BUILDER));
    let root = doc.get_or_insert_map(BOARD_ROOT);
    {
        let mut txn = doc.transact_mut();
        for (id, block) in sorted(blocks) {
            let block = block
                .as_object()
                .ok_or_else(|| format!("block {id} is not an object"))?;
            let map = root.insert(&mut txn, id.as_str(), MapPrelim::default());
            fill(&mut txn, &map, block)?;
        }
    }
    Ok(doc)
}

/// A board JSON as a Yjs v1 update, what the board's other work takes.
pub fn update_of(board: &Value) -> Result<Vec<u8>, String> {
    let doc = doc_from_json(board)?;
    let update = doc
        .transact()
        .encode_state_as_update_v1(&StateVector::default());
    Ok(update)
}

/// A board JSON as text, as the browser's `JSON.stringify` writes it: keys in
/// their map's order ([json_of] puts them in [key_order]) and numbers as
/// JavaScript writes them ([js_number]).
pub fn text(value: &Value) -> String {
    let mut out = String::new();
    write_text(&mut out, value);
    out
}

fn write_text(out: &mut String, value: &Value) {
    match value {
        Value::Number(number) => match (number.as_u64(), number.as_i64(), number.as_f64()) {
            (Some(whole), _, _) => out.push_str(&whole.to_string()),
            (None, Some(whole), _) => out.push_str(&whole.to_string()),
            (None, None, Some(float)) => out.push_str(&js_number(float)),
            _ => out.push_str("null"),
        },
        Value::Array(items) => {
            out.push('[');
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                write_text(out, item);
            }
            out.push(']');
        }
        Value::Object(entries) => {
            out.push('{');
            for (i, (key, item)) in entries.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                out.push_str(&Value::from(key.as_str()).to_string());
                out.push(':');
                write_text(out, item);
            }
            out.push('}');
        }
        // serde_json escapes a string as `JSON.stringify` does.
        other => out.push_str(&other.to_string()),
    }
}

/// A finite number as JavaScript writes it (ECMAScript's Number::toString):
/// the shortest digits that read back as it, whole up to 21 digits, as a
/// decimal down to 0.000001, else with an exponent (`1e+21`, `1.5e-7`).
pub fn js_number(value: f64) -> String {
    if value == 0.0 {
        return "0".into();
    }
    // Rust's `{:e}` writes the shortest digits that read back as the number.
    let shortest = format!("{:e}", value.abs());
    let (mantissa, exponent) = shortest.split_once('e').unwrap_or((&shortest, "0"));
    let digits: String = mantissa.chars().filter(char::is_ascii_digit).collect();
    let digits = digits.trim_end_matches('0');
    let digits = if digits.is_empty() { "0" } else { digits };
    let (k, n) = (
        digits.len() as i32,
        exponent.parse::<i32>().unwrap_or(0) + 1,
    );
    let mut out = String::from(if value < 0.0 { "-" } else { "" });
    if k <= n && n <= 21 {
        out.push_str(digits);
        out.push_str(&"0".repeat((n - k) as usize));
    } else if 0 < n && n <= 21 {
        out.push_str(&digits[..n as usize]);
        out.push('.');
        out.push_str(&digits[n as usize..]);
    } else if -6 < n && n <= 0 {
        out.push_str("0.");
        out.push_str(&"0".repeat((-n) as usize));
        out.push_str(digits);
    } else {
        out.push_str(&digits[..1]);
        if k > 1 {
            out.push('.');
            out.push_str(&digits[1..]);
        }
        out.push_str(&format!(
            "e{}{}",
            if n > 0 { '+' } else { '-' },
            (n - 1).abs()
        ));
    }
    out
}

/// JavaScript's order of an object's keys, the order `JSON.stringify`
/// writes them in: array indices (`"0"` to `"4294967294"`) first by their
/// number, then the rest by their UTF-8 bytes (their code points).
pub fn key_order(a: &str, b: &str) -> Ordering {
    match (array_index(a), array_index(b)) {
        (Some(a), Some(b)) => a.cmp(&b),
        (Some(_), None) => Ordering::Less,
        (None, Some(_)) => Ordering::Greater,
        (None, None) => a.as_bytes().cmp(b.as_bytes()),
    }
}

fn array_index(key: &str) -> Option<u32> {
    let canonical =
        key == "0" || (!key.starts_with('0') && key.bytes().all(|b| b.is_ascii_digit()));
    key.parse::<u32>()
        .ok()
        .filter(|&index| canonical && index < u32::MAX)
}

/// An object of entries, its keys put in [key_order].
fn object(mut entries: Vec<(String, Value)>) -> Value {
    entries.sort_unstable_by(|a, b| key_order(&a.0, &b.0));
    Value::Object(entries.into_iter().collect())
}

/// The levels a JSON value nests, its objects and lists.
fn depth(value: &Value) -> usize {
    match value {
        Value::Array(items) => 1 + items.iter().map(depth).max().unwrap_or(0),
        Value::Object(entries) => 1 + entries.values().map(depth).max().unwrap_or(0),
        _ => 0,
    }
}

/// A map's live entries, undefined ones left out.
fn entries<T: ReadTxn>(txn: &T, map: &MapRef) -> Result<Value, String> {
    let mut out = Vec::new();
    for (key, value) in map.iter(txn) {
        if let Some(value) = value_json(txn, value)? {
            out.push((key.to_owned(), value));
        }
    }
    Ok(object(out))
}

fn tagged(tag: &str, value: Value) -> Value {
    Value::Object(JsonMap::from_iter([(tag.to_owned(), value)]))
}

/// A value inside a Yjs map or array; none for undefined.
fn value_json<T: ReadTxn>(txn: &T, value: Out) -> Result<Option<Value>, String> {
    Ok(Some(match value {
        Out::Any(Any::Buffer(bytes)) => tagged(BYTES, Value::from(BASE64.encode(bytes))),
        Out::Any(Any::Undefined) => return Ok(None),
        Out::Any(value) => plain_json(&value)?,
        Out::YMap(map) => tagged(MAP, entries(txn, &map)?),
        Out::YArray(array) => tagged(
            ARRAY,
            Value::Array(
                array
                    .iter(txn)
                    .map(|item| Ok(value_json(txn, item)?.unwrap_or(Value::Null)))
                    .collect::<Result<_, String>>()?,
            ),
        ),
        Out::YText(text) => tagged(
            TEXT,
            Value::Array(
                text.diff(txn, YChange::identity)
                    .into_iter()
                    .map(|run| {
                        let insert = match run.insert {
                            Out::Any(value) => plain_json(&value)?,
                            _ => return Err("a text embeds a Yjs type".to_owned()),
                        };
                        let mut out = JsonMap::new();
                        if let Some(attributes) = run.attributes.filter(|found| !found.is_empty()) {
                            let attributes = attributes
                                .iter()
                                .map(|(name, value)| Ok((name.to_string(), plain_json(value)?)))
                                .collect::<Result<_, String>>()?;
                            out.insert("attributes".into(), object(attributes));
                        }
                        out.insert("insert".into(), insert);
                        Ok(Value::Object(out))
                    })
                    .collect::<Result<_, String>>()?,
            ),
        ),
        _ => return Err("the board holds a Yjs type a board has none of".into()),
    }))
}

/// A plain value as JSON: its maps' keys in [key_order], one whose only key
/// is a tag's name inside `$plain`, and a number as JavaScript writes it.
fn plain_json(value: &Any) -> Result<Value, String> {
    Ok(match value {
        Any::Undefined | Any::Null => Value::Null,
        Any::Bool(value) => Value::Bool(*value),
        Any::Number(value) => number(*value),
        Any::BigInt(value) => Value::from(*value),
        Any::String(value) => Value::from(value.as_ref()),
        Any::Buffer(_) => return Err("a plain value holds bytes".into()),
        Any::Array(items) => Value::Array(items.iter().map(plain_json).collect::<Result<_, _>>()?),
        Any::Map(map) => {
            let mut entries = Vec::new();
            for (key, value) in map.iter() {
                if !matches!(value, Any::Undefined) {
                    entries.push((key.clone(), plain_json(value)?));
                }
            }
            let escaped = entries.len() == 1 && TAGS.contains(&entries[0].0.as_str());
            let out = object(entries);
            if escaped { tagged(PLAIN, out) } else { out }
        }
    })
}

/// A number as JSON that serde_json writes and reads back as JavaScript
/// writes it: whole as an integer, else a float ([text] writes floats as
/// [js_number]); `null` past a float, as `JSON.stringify` writes it.
fn number(value: f64) -> Value {
    if value.fract() == 0.0 && value.abs() < 9_007_199_254_740_992.0 {
        return Value::from(value as i64);
    }
    if !value.is_finite() {
        return Value::Null;
    }
    let written = js_number(value);
    written
        .parse::<u64>()
        .map(Value::from)
        .or_else(|_| written.parse::<i64>().map(Value::from))
        .unwrap_or_else(|_| Number::from_f64(value).map_or(Value::Null, Value::Number))
}

/// An object's entries in [key_order].
fn sorted(object: &JsonMap<String, Value>) -> Vec<(&String, &Value)> {
    let mut entries: Vec<_> = object.iter().collect();
    entries.sort_unstable_by(|a, b| key_order(a.0, b.0));
    entries
}

/// The tag a value carries, with what it wraps: an object of one key that is
/// a tag.
fn tag_of(value: &Value) -> Option<(&str, &Value)> {
    let object = value.as_object()?;
    if object.len() != 1 {
        return None;
    }
    let (key, inner) = object.iter().next()?;
    TAGS.contains(&key.as_str())
        .then_some((key.as_str(), inner))
}

/// Writes an object's entries into a new map.
fn fill(
    txn: &mut TransactionMut,
    map: &MapRef,
    object: &JsonMap<String, Value>,
) -> Result<(), String> {
    for (key, value) in sorted(object) {
        match tag_of(value) {
            Some((MAP, inner)) => {
                let inner = inner.as_object().ok_or("$map is not an object")?;
                let target = map.insert(txn, key.as_str(), MapPrelim::default());
                fill(txn, &target, inner)?;
            }
            Some((ARRAY, inner)) => {
                let inner = inner.as_array().ok_or("$array is not a list")?;
                let target = map.insert(txn, key.as_str(), ArrayPrelim::default());
                push(txn, &target, inner)?;
            }
            Some((TEXT, inner)) => {
                let delta = delta_of(inner)?;
                let target = map.insert(txn, key.as_str(), TextPrelim::new(""));
                target.apply_delta(txn, delta);
            }
            Some((BYTES, inner)) => {
                map.insert(txn, key.as_str(), Binary(bytes_of(inner)?));
            }
            _ => {
                map.insert(txn, key.as_str(), plain(value)?);
            }
        }
    }
    Ok(())
}

/// Writes a list's items into a new array, from its end, each at its front:
/// yrs walks an array from its start to insert anywhere else, which over a
/// long list is quadratic. Plain items in a row go in as one.
fn push(txn: &mut TransactionMut, array: &ArrayRef, items: &[Value]) -> Result<(), String> {
    // The plain items after the one in hand, last first.
    let mut run = Vec::new();
    for item in items.iter().rev() {
        let Some((tag, inner)) = tag_of(item).filter(|(tag, _)| *tag != PLAIN) else {
            run.push(plain(item)?);
            continue;
        };
        array.insert_range(txn, 0, run.drain(..).rev());
        match tag {
            MAP => {
                let inner = inner.as_object().ok_or("$map is not an object")?;
                let target = array.insert(txn, 0, MapPrelim::default());
                fill(txn, &target, inner)?;
            }
            ARRAY => {
                let inner = inner.as_array().ok_or("$array is not a list")?;
                let target = array.insert(txn, 0, ArrayPrelim::default());
                push(txn, &target, inner)?;
            }
            TEXT => {
                let delta = delta_of(inner)?;
                let target = array.insert(txn, 0, TextPrelim::new(""));
                target.apply_delta(txn, delta);
            }
            _ => {
                array.insert(txn, 0, Binary(bytes_of(inner)?));
            }
        }
    }
    array.insert_range(txn, 0, run.drain(..).rev());
    Ok(())
}

/// A text's runs as Yjs inserts them: a string, or an embed's plain value.
fn delta_of(value: &Value) -> Result<Vec<Delta<Any>>, String> {
    value
        .as_array()
        .ok_or("$text is not a list of runs")?
        .iter()
        .map(|run| {
            let run = run.as_object().ok_or("a text run is not an object")?;
            if run.keys().any(|key| key != "insert" && key != "attributes") {
                return Err("a text run holds only insert and attributes".to_owned());
            }
            let insert = plain(run.get("insert").ok_or("a text run has no insert")?)?;
            let attributes = match run.get("attributes") {
                None => None,
                Some(Value::Object(attributes)) => Some(Box::new(
                    sorted(attributes)
                        .into_iter()
                        .map(|(name, value)| Ok((Arc::from(name.as_str()), plain(value)?)))
                        .collect::<Result<Attrs, String>>()?,
                )),
                Some(_) => return Err("a text run's attributes are not an object".to_owned()),
            };
            Ok(Delta::Inserted(insert, attributes))
        })
        .collect()
}

fn bytes_of(value: &Value) -> Result<Vec<u8>, String> {
    BASE64
        .decode(value.as_str().ok_or("$bytes is not a string")?)
        .map_err(|_| "$bytes is not base64".to_owned())
}

/// A plain value: JSON as Yjs's `Any`, a number always a number (never a
/// big integer, which JavaScript reads as a BigInt), and an object inside
/// `$plain` as it is. Any other tag inside it is refused: no Yjs type or
/// binary content sits inside a plain value.
fn plain(value: &Value) -> Result<Any, String> {
    let entries = match tag_of(value) {
        Some((PLAIN, inner)) => inner.as_object().ok_or("$plain is not an object")?,
        Some(_) => return Err("a plain value holds a tagged value".into()),
        None => match value {
            Value::Object(entries) => entries,
            Value::Null => return Ok(Any::Null),
            Value::Bool(value) => return Ok(Any::Bool(*value)),
            Value::Number(number) => {
                return Ok(Any::Number(number.as_f64().ok_or("a number out of range")?));
            }
            Value::String(value) => return Ok(Any::String(Arc::from(value.as_str()))),
            Value::Array(items) => {
                return Ok(Any::Array(
                    items
                        .iter()
                        .map(plain)
                        .collect::<Result<Vec<_>, _>>()?
                        .into(),
                ));
            }
        },
    };
    Ok(Any::Map(Arc::new(
        entries
            .iter()
            .map(|(key, value)| Ok((key.clone(), plain(value)?)))
            .collect::<Result<HashMap<_, _>, String>>()?,
    )))
}

/// Binary content as the browser writes it (`Y.Map.set` of a `Uint8Array`):
/// Yjs's own binary item, not a buffer inside a plain value.
struct Binary(Vec<u8>);

impl Prelim for Binary {
    type Return = Unused;

    fn into_content(self, _: &mut TransactionMut) -> (ItemContent, Option<Self>) {
        (ItemContent::Binary(self.0), None)
    }

    fn integrate(self, _: &mut TransactionMut, _: BranchPtr) {}
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]

    use std::path::PathBuf;

    use serde_json::json;
    use yrs::updates::decoder::Decode;

    use super::*;

    /// The corpus both converters read (`boardJson.test.ts`).
    fn corpus() -> PathBuf {
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("fixtures/board-json")
    }

    fn read(name: &str) -> Value {
        serde_json::from_str(&std::fs::read_to_string(corpus().join(name)).unwrap()).unwrap()
    }

    /// A JSON text with the whitespace between its tokens taken out, as it is
    /// otherwise.
    fn compact(text: &str) -> String {
        let (mut out, mut quoted, mut escaped) = (String::new(), false, false);
        for c in text.chars() {
            if quoted {
                out.push(c);
                (quoted, escaped) = (escaped || c != '"', !escaped && c == '\\');
            } else if !c.is_whitespace() {
                out.push(c);
                quoted = c == '"';
            }
        }
        out
    }

    fn of_update(update: &[u8]) -> Value {
        let doc = Doc::new();
        doc.transact_mut()
            .apply_update(yrs::Update::decode_v1(update).unwrap())
            .unwrap();
        json_of(&doc.transact()).unwrap()
    }

    /// Every board in the corpus comes back as it went in, and its document
    /// holds only the blocks root, written under client 1.
    #[test]
    fn every_corpus_board_round_trips() {
        let mut read_any = false;
        for entry in std::fs::read_dir(corpus()).unwrap() {
            let path = entry.unwrap().path();
            if path.extension().is_none_or(|ext| ext != "json") {
                continue;
            }
            read_any = true;
            let board: Value =
                serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
            let doc = doc_from_json(&board).unwrap();
            let txn = doc.transact();
            assert_eq!(json_of(&txn).unwrap(), board, "{}", path.display());
            let clients: Vec<u64> = txn.state_vector().iter().map(|(c, _)| c.get()).collect();
            assert_eq!(clients, vec![BUILDER], "{}", path.display());
        }
        assert!(read_any);
    }

    /// Each corpus board is written back as its file's text, compact, which
    /// `boardJson.test.ts` holds the browser's `JSON.stringify` to: keys in
    /// JavaScript's order and numbers as it writes them
    /// (`keys-and-numbers.json`, written by the browser's converter).
    #[test]
    fn every_corpus_board_is_written_as_the_browser_writes_it() {
        for entry in std::fs::read_dir(corpus()).unwrap() {
            let path = entry.unwrap().path();
            if path.extension().is_none_or(|ext| ext != "json") {
                continue;
            }
            let file = std::fs::read_to_string(&path).unwrap();
            let doc = doc_from_json(&serde_json::from_str(&file).unwrap()).unwrap();
            let written = text(&json_of(&doc.transact()).unwrap());
            assert_eq!(written, compact(&file), "{}", path.display());
        }
    }

    /// A plain object whose only key is a tag's name is held as that object,
    /// and written inside `$plain` again.
    #[test]
    fn a_plain_object_named_as_a_tag_reads_back() {
        let doc = doc_from_json(&read("keys-and-numbers.json")).unwrap();
        let txn = doc.transact();
        let block = txn.get_map(BOARD_ROOT).unwrap().get(&txn, "b").unwrap();
        let Out::YMap(block) = block else {
            panic!("block b is not a map");
        };
        let Some(Out::Any(Any::Map(tagged))) = block.get(&txn, "prop:tagged") else {
            panic!("prop:tagged is not a plain object");
        };
        assert_eq!(tagged.get("$text"), Some(&Any::String("x".into())));
        assert_eq!(
            json_of(&txn).unwrap()["blocks"]["b"]["prop:tagged"],
            json!({"$plain": {"$text": "x"}})
        );
    }

    /// Building is linear in a list's length: a board at the cap holding one
    /// long list, of plain items or of maps, converts in well under a second.
    #[test]
    fn a_long_list_at_the_cap_converts_quickly() {
        let cap = notes::catalog::DRAWING_BOARD_MAX;
        let (head, tail) = (r#"{"blocks":{"b":{"k":{"$array":["#, "]}}}}");
        for item in ["0", r#"{"$map":{}}"#] {
            let count = (cap - head.len() - tail.len()) / (item.len() + 1);
            let board = format!("{head}{}{tail}", vec![item; count].join(","));
            assert!(board.len() <= cap);
            let board: Value = serde_json::from_str(&board).unwrap();
            let started = std::time::Instant::now();
            let update = update_of(&board).unwrap();
            let took = started.elapsed();
            eprintln!("{count} × {item}: {took:?}, {} update bytes", update.len());
            assert!(
                took < std::time::Duration::from_millis(500),
                "{count} × {item}: {took:?}"
            );
        }
    }

    /// Read from the browser's bytes, the board is the corpus's: the editor's
    /// own first state (`boardFirstState.ts`) and every kind of value as
    /// `boardJson.ts` built it (`every-kind.ydoc`, written by its test).
    #[test]
    fn the_browsers_boards_read_as_the_corpus() {
        assert_eq!(
            of_update(crate::model::BOARD_FIRST_STATE),
            read("first-state.json")
        );
        let built = std::fs::read(corpus().join("every-kind.ydoc")).unwrap();
        assert_eq!(of_update(&built), read("every-kind.json"));
    }

    /// One JSON is one document: built twice, the same version and records
    /// (a plain object's entries may be encoded in another order).
    #[test]
    fn a_board_is_built_the_same_every_time() {
        let board = read("every-kind.json");
        let [one, two] = [
            doc_from_json(&board).unwrap(),
            doc_from_json(&board).unwrap(),
        ];
        let (one, two) = (one.transact(), two.transact());
        assert_eq!(
            super::super::records::version(&one),
            super::super::records::version(&two)
        );
        let seen = |txn: &yrs::Transaction| {
            super::super::records::read(txn)
                .unwrap()
                .records
                .iter()
                .map(|found| found.record.clone())
                .collect::<Vec<_>>()
        };
        assert_eq!(seen(&one), seen(&two));
    }

    /// A board as deep as Go stores (`BOARD_JSON_DEPTH_MAX` JSON levels, its
    /// maps nested as deep as they fit) is one the question route reads: its
    /// request parses within serde_json's 127 levels and the board converts
    /// within 64 Yjs levels.
    #[test]
    fn a_board_as_deep_as_go_stores_is_read() {
        let depth = BOARD_JSON_DEPTH_MAX as usize;
        // The root, blocks and the block are levels 1 to 3, each `$map` adds
        // two, and plain lists fill what is left.
        let maps = (depth - 4) / 2;
        let lists = depth - 3 - 2 * maps;
        let mut block = format!("{{\"v\":{}{}}}", "[".repeat(lists), "]".repeat(lists));
        for _ in 0..maps {
            block = format!("{{\"k\":{{\"$map\":{block}}}}}");
        }
        let request = format!("{{\"board\":{{\"blocks\":{{\"b\":{block}}}}}}}");
        let deepest = request
            .chars()
            .scan(0_i32, |level, c| {
                *level += match c {
                    '{' | '[' => 1,
                    '}' | ']' => -1,
                    _ => 0,
                };
                Some(*level)
            })
            .max();
        assert_eq!(deepest, Some(depth as i32 + 1));
        let request: super::super::QuestionRequest = serde_json::from_str(&request).unwrap();
        let board = request.board.unwrap();
        update_of(&board).unwrap();
        // One level more is past it.
        let deeper = json!({"blocks": {"b": {"v": [board["blocks"]["b"].clone()]}}});
        assert_eq!(
            doc_from_json(&deeper).unwrap_err(),
            format!("the board nests past {BOARD_JSON_DEPTH_MAX} levels")
        );
    }

    #[test]
    fn what_is_no_board_is_refused() {
        let refused = |board: Value| doc_from_json(&board).unwrap_err();
        assert_eq!(refused(json!([])), "the board is not an object");
        assert_eq!(
            refused(json!({"blocks": {}, "other": 1})),
            "the board holds only blocks"
        );
        assert_eq!(
            refused(json!({"blocks": {"b": 1}})),
            "block b is not an object"
        );
        assert_eq!(
            refused(json!({"blocks": {"b": {"k": {"$bytes": "%%"}}}})),
            "$bytes is not base64"
        );
        assert_eq!(
            refused(json!({"blocks": {"b": {"k": [{"$map": {}}]}}})),
            "a plain value holds a tagged value"
        );
        assert_eq!(
            refused(json!({"blocks": {"b": {"k": {"$plain": 1}}}})),
            "$plain is not an object"
        );
    }
}
