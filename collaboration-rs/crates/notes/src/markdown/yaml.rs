//! A fence body as `YAML.parse` (eemeli/yaml 2, its defaults) reads it, then
//! as `JSON.stringify` writes it: YAML 1.2 parsed by saphyr-parser, plain
//! scalars resolved by the core schema, explicit tags as yaml resolves them,
//! one document, unique map keys, at most 100 alias expansions by yaml's
//! count (`getAliasCount`, taken at an anchor's first use). The error
//! messages are saphyr's, and yaml's own wording for the rules yaml adds;
//! neither names the snippet yaml prints under its message. Three bounds are
//! ours, not yaml's: nesting stops at [MAX_DEPTH] (yaml's stops at the JS
//! stack), so a value drops on a server thread's stack, and aliases expand
//! to at most [MAX_VALUES] values and [MAX_EXPANDED_BYTES] of JSON (yaml
//! shares an anchor's value between its aliases; the JSON written from it
//! does not).
//!
//! Known differences (todo-markdown-rust.md §4): saphyr refuses a
//! `"😀"` surrogate-pair escape, and reads a bare CR as a line
//! break, as YAML 1.2 says, where yaml refuses such a body ("Nested mappings
//! are not allowed in compact mappings").
//!
//! Each check is linear: keys are hashed, and an alias's count looks only at
//! the anchors its anchor holds aliases of.

use std::collections::{HashMap, HashSet};

use saphyr_parser::{Event, Marker, Parser, ScalarStyle, Tag};
use serde_json::{Map, Value};

use super::json;

/// yaml's `maxAliasCount`.
const MAX_ALIAS_COUNT: u64 = 100;
/// The values a body may expand to through aliases: a 1 MiB body holds at
/// most half a million without them.
const MAX_VALUES: usize = 1 << 20;
/// The JSON a body may expand to through aliases. A write's whole answer is
/// bounded by the child's memory cap, up to which Go reads it
/// (`markdownAnswerLimit`).
const MAX_EXPANDED_BYTES: usize = 12 << 20;
const EXCESSIVE: &str = "Excessive alias count indicates a resource exhaustion attack";
/// Collections nested in one another: past what a converted note's JSON
/// holds (127 levels), so a deep quiz is refused by that rule, as in JS.
const MAX_DEPTH: usize = 256;

fn at(message: &str, mark: &Marker) -> String {
    format!(
        "{message} at line {}, column {}",
        mark.line(),
        mark.col() + 1
    )
}

/// A map key as yaml compares keys for uniqueness, by `===` on scalar
/// values: numbers by value (`-0` is `0`), NaN equal to nothing. A
/// collection or an alias is a node of its own, equal to no other key.
#[derive(PartialEq, Eq, Hash)]
enum KeyValue {
    Null,
    Bool(bool),
    Number(u64),
    Text(String),
    Unique,
}

impl KeyValue {
    fn number(number: f64) -> Self {
        if number.is_nan() {
            KeyValue::Unique
        } else {
            KeyValue::Number((number + 0.0).to_bits())
        }
    }
}

/// What a collection's explicit tag makes of it: yaml's known `!!set` and
/// `!!omap` are a JS `Set` and `Map`, which `JSON.stringify` writes as `{}`.
#[derive(Clone, Copy, PartialEq)]
enum Shape {
    Plain,
    Empty,
}

/// A collection being read.
struct Frame {
    kind: FrameKind,
    shape: Shape,
    anchor: usize,
    /// Where this collection's aliases start in the reader's list.
    refs: usize,
    /// Whether it holds a scalar (yaml's `getAliasCount` of one is 1).
    scalar: bool,
    /// Its JSON's length so far (a lower bound: escapes uncounted) and its
    /// values.
    bytes: usize,
    values: usize,
}

enum FrameKind {
    Seq(Vec<Value>),
    Map {
        /// Keys in JS order (array indices first) on close.
        entries: Map<String, Value>,
        seen: HashSet<KeyValue>,
        key: Option<String>,
    },
}

struct Anchor {
    value: Value,
    bytes: usize,
    values: usize,
    /// The anchors it holds aliases of, and whether it holds a scalar.
    refs: Vec<usize>,
    scalar: bool,
    /// yaml's `aliasCount` (0 until a use finds it non-zero) and `count`.
    alias_count: u64,
    count: u64,
}

/// A finished node: its value, anchor, key and name as a map key, JSON
/// length and values, and for an anchor what yaml's alias count reads.
struct Node {
    value: Value,
    anchor: usize,
    key: KeyValue,
    /// A scalar's; a collection or alias is named from its value when used
    /// as a key.
    name: Option<String>,
    bytes: usize,
    values: usize,
    refs: Vec<usize>,
    scalar: bool,
    alias: bool,
}

/// `YAML.parse(source)` as JSON: `null` for an empty document.
pub(super) fn parse(source: &str) -> Result<Value, String> {
    let mut stack: Vec<Frame> = Vec::new();
    let mut anchors: HashMap<usize, Anchor> = HashMap::new();
    // The anchors aliased, in order; each open frame owns a suffix.
    let mut refs: Vec<usize> = Vec::new();
    let mut documents = 0;
    let mut result = Value::Null;
    let mut values = 0usize;
    for event in Parser::new_from_str(source) {
        let (event, span) = event.map_err(|error| at(error.info(), error.marker()))?;
        let node = match event {
            Event::DocumentStart(_) => {
                documents += 1;
                if documents > 1 {
                    return Err(at(
                        "Source contains multiple documents; please use YAML.parseAllDocuments()",
                        &span.start,
                    ));
                }
                continue;
            }
            Event::SequenceStart(anchor, ref tag) | Event::MappingStart(anchor, ref tag) => {
                if stack.len() >= MAX_DEPTH {
                    return Err(format!("it nests deeper than {MAX_DEPTH} levels"));
                }
                let mapping = matches!(event, Event::MappingStart(..));
                let kind = if mapping {
                    FrameKind::Map {
                        entries: Map::new(),
                        seen: HashSet::new(),
                        key: None,
                    }
                } else {
                    FrameKind::Seq(Vec::new())
                };
                stack.push(Frame {
                    kind,
                    shape: collection_shape(tag.as_deref(), mapping),
                    anchor,
                    refs: refs.len(),
                    scalar: false,
                    bytes: 2,
                    values: 1,
                });
                continue;
            }
            Event::SequenceEnd | Event::MappingEnd => {
                let Some(frame) = stack.pop() else {
                    continue;
                };
                let held = if frame.anchor == 0 {
                    Vec::new()
                } else {
                    let mut held = refs[frame.refs..].to_vec();
                    held.sort_unstable();
                    held.dedup();
                    held
                };
                let value = match (frame.kind, frame.shape) {
                    (_, Shape::Empty) => Value::Object(Map::new()),
                    (FrameKind::Seq(items), Shape::Plain) => Value::Array(items),
                    (FrameKind::Map { entries, .. }, Shape::Plain) => {
                        Value::Object(json::js_order(entries))
                    }
                };
                Node {
                    value,
                    anchor: frame.anchor,
                    key: KeyValue::Unique,
                    name: None,
                    bytes: frame.bytes,
                    values: frame.values,
                    refs: held,
                    scalar: frame.scalar,
                    alias: false,
                }
            }
            Event::Scalar(text, style, anchor, tag) => {
                let scalar = scalar(&text, style, tag.as_deref());
                let value = scalar.value();
                Node {
                    bytes: json_len(&value),
                    key: scalar.key(),
                    name: Some(scalar.name()),
                    value,
                    anchor,
                    values: 1,
                    refs: Vec::new(),
                    scalar: true,
                    alias: false,
                }
            }
            Event::Alias(id) => {
                if !anchors.contains_key(&id) {
                    return Err(at("Aliased anchor not found", &span.start));
                }
                let found = alias_count(&anchors, id);
                let source = anchors.get_mut(&id).expect("checked above");
                source.count += 1;
                if source.alias_count == 0 {
                    source.alias_count = found;
                }
                if source.count * source.alias_count > MAX_ALIAS_COUNT {
                    return Err(EXCESSIVE.into());
                }
                refs.push(id);
                let value = source.value.clone();
                Node {
                    name: None,
                    value,
                    anchor: 0,
                    key: KeyValue::Unique,
                    bytes: source.bytes,
                    values: source.values,
                    refs: Vec::new(),
                    scalar: false,
                    alias: true,
                }
            }
            _ => continue,
        };
        let node_values = node.values;
        // A node counts once; an alias counts all it expands to.
        values += if node.alias { node_values } else { 1 };
        if values > MAX_VALUES {
            return Err(format!(
                "it expands past {MAX_VALUES} values through aliases"
            ));
        }
        if node.bytes > MAX_EXPANDED_BYTES {
            return Err(expanded());
        }
        let Node {
            value,
            anchor,
            key: key_value,
            name,
            bytes,
            values: _,
            refs: held,
            scalar: holds_scalar,
            alias: _,
        } = node;
        if anchor != 0 {
            anchors.insert(
                anchor,
                Anchor {
                    value: value.clone(),
                    bytes,
                    values: node_values,
                    refs: held,
                    scalar: holds_scalar,
                    alias_count: 0,
                    // yaml's `toJS` counts the anchor itself.
                    count: 1,
                },
            );
        }
        let Some(frame) = stack.last_mut() else {
            result = value;
            continue;
        };
        frame.values += node_values;
        frame.scalar |= holds_scalar;
        match &mut frame.kind {
            FrameKind::Seq(items) => {
                // The value and a comma.
                frame.bytes += bytes + 1;
                items.push(value);
            }
            FrameKind::Map { entries, seen, key } => match key.take() {
                None => {
                    if key_value != KeyValue::Unique && !seen.insert(key_value) {
                        return Err(at("Map keys must be unique", &span.start));
                    }
                    let name = name.unwrap_or_else(|| alias_name(&value));
                    // The key quoted and a colon.
                    frame.bytes += name.len() + 3;
                    *key = Some(name);
                }
                Some(name) => {
                    frame.bytes += bytes + 1;
                    entries.insert(name, value);
                }
            },
        }
        if frame.bytes > MAX_EXPANDED_BYTES {
            return Err(expanded());
        }
    }
    Ok(result)
}

fn expanded() -> String {
    format!("it expands past {MAX_EXPANDED_BYTES} bytes of JSON through aliases")
}

/// yaml's `getAliasCount` of an anchored node, with the counts as they are
/// now: the most its aliases weigh (an anchor's uses times its own count),
/// 1 for a scalar, 0 for nothing.
fn alias_count(anchors: &HashMap<usize, Anchor>, id: usize) -> u64 {
    let anchor = &anchors[&id];
    if anchor.alias_count != 0 {
        return anchor.alias_count;
    }
    anchor
        .refs
        .iter()
        .filter_map(|held| anchors.get(held))
        .map(|held| held.count * held.alias_count)
        .max()
        .unwrap_or(0)
        .max(u64::from(anchor.scalar))
}

/// `JSON.stringify(value).length` without escapes: a lower bound.
fn json_len(value: &Value) -> usize {
    match value {
        Value::Null => 4,
        Value::Bool(flag) => 4 + usize::from(!flag),
        Value::Number(number) => number.to_string().len(),
        Value::String(text) => text.len() + 2,
        Value::Array(_) | Value::Object(_) => 2,
    }
}

/// A known collection tag: `!!set` on a mapping and `!!omap` on a sequence
/// are written as `{}`; any other tag leaves it as it is.
fn collection_shape(tag: Option<&Tag>, mapping: bool) -> Shape {
    match tag {
        Some(tag) if tag.is_yaml_core_schema() => match (tag.suffix.as_str(), mapping) {
            ("set", true) | ("omap", false) => Shape::Empty,
            _ => Shape::Plain,
        },
        _ => Shape::Plain,
    }
}

/// A resolved scalar, as a JS value.
enum Scalar {
    Null,
    Bool(bool),
    Number(f64),
    Text(String),
    /// `!!binary`: a Node `Buffer`.
    Buffer(Vec<u8>),
}

impl Scalar {
    /// As `JSON.stringify` writes it: NaN and the infinities as null.
    fn value(&self) -> Value {
        match self {
            Scalar::Null => Value::Null,
            Scalar::Bool(flag) => Value::Bool(*flag),
            Scalar::Number(number) => json::number(*number),
            Scalar::Text(text) => Value::String(text.clone()),
            Scalar::Buffer(bytes) => {
                let data = bytes.iter().map(|&byte| Value::from(byte)).collect();
                let mut buffer = Map::new();
                buffer.insert("type".into(), "Buffer".into());
                buffer.insert("data".into(), Value::Array(data));
                Value::Object(buffer)
            }
        }
    }

    fn key(&self) -> KeyValue {
        match self {
            Scalar::Null => KeyValue::Null,
            Scalar::Bool(flag) => KeyValue::Bool(*flag),
            Scalar::Number(number) => KeyValue::number(*number),
            Scalar::Text(text) => KeyValue::Text(text.clone()),
            Scalar::Buffer(_) => KeyValue::Unique,
        }
    }

    /// The key a JS object holds it under: null is `""`.
    fn name(&self) -> String {
        match self {
            Scalar::Null => String::new(),
            Scalar::Bool(flag) => flag.to_string(),
            Scalar::Number(number) => crate::json::js_number(*number),
            Scalar::Text(text) => text.clone(),
            Scalar::Buffer(bytes) => String::from_utf8_lossy(bytes).into_owned(),
        }
    }
}

/// The core schema's tests, in its order (`yaml/dist/schema/core`).
fn core(text: &str) -> Scalar {
    let digits = |s: &str, radix: u32| !s.is_empty() && s.chars().all(|c| c.is_digit(radix));
    let unsigned = text.strip_prefix(['-', '+']).unwrap_or(text);
    if matches!(text, "" | "~" | "null" | "Null" | "NULL") {
        return Scalar::Null;
    }
    if matches!(text, "true" | "True" | "TRUE" | "false" | "False" | "FALSE") {
        return Scalar::Bool(text.starts_with(['t', 'T']));
    }
    if let Some(octal) = text.strip_prefix("0o")
        && digits(octal, 8)
    {
        return Scalar::Number(radix(octal, 8));
    }
    if digits(unsigned, 10) {
        return Scalar::Number(text.parse::<f64>().unwrap_or(f64::NAN));
    }
    if let Some(hex) = text.strip_prefix("0x")
        && digits(hex, 16)
    {
        return Scalar::Number(radix(hex, 16));
    }
    if matches!(unsigned, ".inf" | ".Inf" | ".INF") {
        return Scalar::Number(if text.starts_with('-') {
            f64::NEG_INFINITY
        } else {
            f64::INFINITY
        });
    }
    if matches!(text, ".nan" | ".NaN" | ".NAN") {
        return Scalar::Number(f64::NAN);
    }
    if float(unsigned) {
        return Scalar::Number(text.parse::<f64>().unwrap_or(f64::NAN));
    }
    Scalar::Text(text.to_owned())
}

/// `[0-9]+` or `\.[0-9]+` or `[0-9]+\.[0-9]*`, then an exponent: `float`
/// needs the dot, `floatExp` the exponent.
fn float(text: &str) -> bool {
    let (mantissa, exponent) = match text.find(['e', 'E']) {
        Some(at) => (&text[..at], Some(&text[at + 1..])),
        None => (text, None),
    };
    let (whole, fraction) = match mantissa.split_once('.') {
        Some((whole, fraction)) => (whole, Some(fraction)),
        None => (mantissa, None),
    };
    let all_digits = |s: &str| s.bytes().all(|b| b.is_ascii_digit());
    let mantissa_ok = all_digits(whole)
        && match fraction {
            Some(fraction) => all_digits(fraction) && !(whole.is_empty() && fraction.is_empty()),
            None => !whole.is_empty(),
        };
    let exponent_ok = match exponent {
        Some(exponent) => {
            let exponent = exponent.strip_prefix(['-', '+']).unwrap_or(exponent);
            !exponent.is_empty() && all_digits(exponent)
        }
        None => fraction.is_some(),
    };
    mantissa_ok && exponent_ok
}

/// `parseInt(digits, radix)`.
fn radix(digits: &str, radix: u32) -> f64 {
    digits.chars().fold(0.0, |value, c| {
        value * f64::from(radix) + f64::from(c.to_digit(radix).unwrap_or(0))
    })
}

/// A scalar's value: quoted and block scalars are strings, a plain one is
/// resolved by the core schema. An explicit tag resolves as yaml's
/// `findScalarTagByName`: `!` and `!!str` keep the text; another core tag
/// takes the core schema's reading only when it is of that tag's kind (so
/// `!!float 3` stays text, yaml's "Unresolved tag" warning); `!!binary` is
/// one of yaml's known tags; any other is unresolved, kept as text.
fn scalar(text: &str, style: ScalarStyle, tag: Option<&Tag>) -> Scalar {
    let Some(tag) = tag else {
        return if style == ScalarStyle::Plain {
            core(text)
        } else {
            Scalar::Text(text.to_owned())
        };
    };
    if !tag.is_yaml_core_schema() {
        return Scalar::Text(text.to_owned());
    }
    let read = core(text);
    let of_kind = match tag.suffix.as_str() {
        "null" => matches!(read, Scalar::Null),
        "bool" => matches!(read, Scalar::Bool(_)),
        "int" => int(text),
        "float" => matches!(read, Scalar::Number(_)) && !int(text),
        "binary" => return Scalar::Buffer(base64(text)),
        _ => false,
    };
    if of_kind {
        read
    } else {
        Scalar::Text(text.to_owned())
    }
}

/// The core schema's `intOct`, `int` and `intHex` tests.
fn int(text: &str) -> bool {
    let digits = |s: &str, radix: u32| !s.is_empty() && s.chars().all(|c| c.is_digit(radix));
    text.strip_prefix("0o")
        .is_some_and(|octal| digits(octal, 8))
        || digits(text.strip_prefix(['-', '+']).unwrap_or(text), 10)
        || text.strip_prefix("0x").is_some_and(|hex| digits(hex, 16))
}

/// `Buffer.from(text, 'base64')`: both alphabets, other characters skipped,
/// stopping at padding.
fn base64(text: &str) -> Vec<u8> {
    let mut out = Vec::with_capacity(text.len() * 3 / 4);
    let (mut bits, mut held) = (0u32, 0u32);
    for byte in text.bytes() {
        let sextet = match byte {
            b'A'..=b'Z' => byte - b'A',
            b'a'..=b'z' => byte - b'a' + 26,
            b'0'..=b'9' => byte - b'0' + 52,
            b'+' | b'-' => 62,
            b'/' | b'_' => 63,
            b'=' => break,
            _ => continue,
        };
        bits = (bits << 6) | u32::from(sextet);
        held += 6;
        if held >= 8 {
            held -= 8;
            out.push((bits >> held) as u8);
            bits &= (1 << held) - 1;
        }
    }
    out
}

/// A collection or an alias as a key: named by its value, yaml's flow
/// style for a collection (and, a node of its own, equal to no other key).
fn alias_name(value: &Value) -> String {
    match value {
        Value::Null => String::new(),
        Value::String(text) => text.clone(),
        _ => flow(value),
    }
}

fn flow(value: &Value) -> String {
    match value {
        Value::Null => "null".into(),
        Value::Bool(flag) => flag.to_string(),
        Value::Number(number) => crate::json::js_number(number.as_f64().unwrap_or(f64::NAN)),
        Value::String(text) => text.clone(),
        Value::Array(items) if items.is_empty() => "[]".into(),
        Value::Array(items) => format!(
            "[ {} ]",
            items.iter().map(flow).collect::<Vec<_>>().join(", ")
        ),
        Value::Object(map) if map.is_empty() => "{}".into(),
        Value::Object(map) => format!(
            "{{ {} }}",
            map.iter()
                .map(|(key, value)| format!("{key}: {}", flow(value)))
                .collect::<Vec<_>>()
                .join(", ")
        ),
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::parse;

    fn read(source: &str) -> serde_json::Value {
        parse(source).unwrap_or_else(|message| panic!("{message}"))
    }

    #[test]
    fn the_core_schema_resolves_plain_scalars() {
        assert_eq!(
            read(
                "a: 0o17\nb: 0x1F\nc: 1e3\nd: .inf\ne: 1.0\nf: +12\ng: 007\nh: True\ni: NULL\nj: yes\nk: '1'\nl:\nm: 1.50"
            ),
            json!({"a": 15, "b": 31, "c": 1000, "d": null, "e": 1, "f": 12, "g": 7, "h": true, "i": null, "j": "yes", "k": "1", "l": null, "m": 1.5})
        );
        assert_eq!(read(""), json!(null));
        // Array-index keys first, as a JS object orders them.
        assert_eq!(
            serde_json::to_string(&read("b: 1\n2: x\n1: y\n~: z")).unwrap(),
            r#"{"1":"y","2":"x","b":1,"":"z"}"#
        );
    }

    #[test]
    fn yamls_own_rules_refuse() {
        for (source, says) in [
            ("a: 1\na: 2", "Map keys must be unique"),
            ("a\n---\nb", "multiple documents"),
            ("questions: [", ""),
        ] {
            match parse(source) {
                Err(message) => assert!(message.contains(says), "{message}"),
                other => panic!("{source}: {other:?}"),
            }
        }
        let laughs = "a: &a [x, x, x, x, x, x, x, x, x, x]\nb: &b [*a, *a, *a, *a, *a, *a, *a, *a, *a, *a]\nc: &c [*b, *b, *b, *b, *b, *b, *b, *b, *b, *b]\nd: [*c, *c, *c, *c, *c, *c, *c, *c, *c, *c]";
        assert!(matches!(parse(laughs), Err(m) if m.contains("Excessive alias count")));
        assert!(
            matches!(parse(&format!("{}x", "- ".repeat(300))), Err(m) if m.contains("deeper than 256"))
        );
        // One anchor of 20,000 values used 60 times: within yaml's count.
        let wide = format!(
            "a: &a [{}]\nb: [{}]",
            "1, ".repeat(20_000),
            "*a, ".repeat(60)
        );
        assert!(matches!(parse(&wide), Err(m) if m.contains("expands past 1048576 values")));
        // One 200 KB string used 70 times: 14 MB of JSON.
        let long = format!("a: &a {}\nb: [{}]", "x".repeat(200_000), "*a, ".repeat(70));
        assert!(matches!(parse(&long), Err(m) if m.contains("expands past 12582912 bytes")));
    }

    #[test]
    fn an_alias_weighs_what_its_anchor_holds_at_its_first_use() {
        // An anchor counts itself, then each alias (yaml 2.9.0's `toJS`):
        // 99 aliases of a scalar pass, 100 do not.
        let aliases = |n: usize| format!("a: &a x\nb: [{}]", vec!["*a"; n].join(", "));
        assert!(parse(&aliases(99)).is_ok());
        assert!(matches!(parse(&aliases(100)), Err(m) if m == super::EXCESSIVE));
        // `b1` holds an alias of `a`, counted 50 by `b1`'s first use: yaml
        // weighs each count of `b1` 50, so its second use passes 100.
        let mut source = String::from("a: &a x\n");
        for n in 1..=49 {
            source.push_str(&format!("b{n}: &b{n} [*a]\n"));
        }
        assert!(parse(&format!("{source}c: [*b1]")).is_ok());
        assert!(
            matches!(parse(&format!("{source}c: [*b1, *b1]")), Err(m) if m == super::EXCESSIVE)
        );
    }

    #[test]
    fn keys_and_tags_read_as_yaml_reads_them() {
        // An alias key is a node of its own: no duplicate, the later wins.
        assert_eq!(read("- &k key: 1\n  *k : 2"), json!([{"key": 2}]));
        assert_eq!(
            read(
                "a: !!float 3\nb: !!float 3.5\nc: !!int 0x1F\nd: !!int 1.5\ne: !!null x\nf: !!str 1"
            ),
            json!({"a": "3", "b": 3.5, "c": 31, "d": "1.5", "e": "x", "f": "1"})
        );
        assert_eq!(
            read("b: !!binary aGk=\ns: !!set {a, b}\no: !!omap [a: 1]"),
            json!({"b": {"type": "Buffer", "data": [104, 105]}, "s": {}, "o": {}})
        );
        // Keys compare as JS values: 1.0 is 1, NaN equals nothing.
        assert!(parse("1.0: a\n1: b").is_err());
        assert!(parse(".nan: a\n.NaN: b").is_ok());
    }

    #[test]
    fn many_keys_and_aliases_read_in_linear_time() {
        let started = std::time::Instant::now();
        let keys: String = (0..130_000).map(|n| format!("k{n}: 0\n")).collect();
        assert!(parse(&keys).is_ok());
        let aliases: String = (0..50_000)
            .map(|n| format!("k{n}: &a{n} x\nl{n}: *a{n}\n"))
            .collect();
        assert!(parse(&aliases).is_ok());
        assert!(started.elapsed() < std::time::Duration::from_secs(5));
    }
}
