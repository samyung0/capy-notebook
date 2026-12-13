//! The numbers a board holds, each kept to what the editor makes (Epo
//! 2026-12-12; the board catalog's `RANGES`, from its limits) and every
//! other within the overflow guard ([NUMBER_MAX]), and, on a board the
//! server draws, formulas kept from defining commands: what lets
//! one small board make a draw allocate gigabytes or run for minutes (the
//! 2026-12-11 renderer review). The renderer refuses an item past them
//! before it draws anything ([check]); collab refuses an agent's write past a
//! range on any canvas ([outside], `board_agent::write`) and a definition on
//! a question's canvas, with its table's words; the browser's Done its own
//! (`serverDrawn.ts`), reading the same table.

use std::collections::BTreeMap;

use yrs::Any;

use crate::Refusal;
use crate::board::{Block, Item, Value};
use crate::catalog::{self, Range, limits};
use crate::kinds::Props;

/// A number of an item past its range, or a formula defining a command.
#[derive(Clone, Debug, PartialEq)]
pub enum Bound {
    /// `what` (a stored key or its path, or what two keys make) is
    /// `value`, outside `min` to `max`.
    Number {
        what: String,
        value: f64,
        min: f64,
        max: f64,
    },
    /// A formula's LaTeX defines a command (`\def`, `\newcommand`, …): KaTeX
    /// expands one up to 500 times, each as long as the formula.
    Defines(String),
}

/// The numbers of one element or block the ranges read, however it is
/// stored: its plain numbers by key (a block's without `prop:`), its box and
/// its rows (a plane's elements). Each is None when absent.
pub struct Numbers<'a> {
    pub kind: &'a str,
    pub number: &'a dyn Fn(&str) -> Option<f64>,
    pub xywh: Option<[f64; 4]>,
    pub rows: Option<usize>,
}

impl Numbers<'_> {
    /// What a range reads (`boardcatalog.Range`): a key's number or one
    /// worked out from them, with the editor's defaults.
    fn value(&self, what: &str) -> Option<f64> {
        let or = |key: &str, default: f64| (self.number)(key).unwrap_or(default);
        match what {
            "xywh width" => self.xywh.map(|[_, _, w, _]| w),
            "xywh height" => self.xywh.map(|[_, _, _, h]| h),
            "rows" => self.rows.map(|rows| rows as f64),
            "axisMax ÷ axisStep" => Some(or("axisMax", 10.0) / or("axisStep", 2.0)),
            key => (self.number)(key),
        }
    }
}

/// The first of the catalog's ranges `numbers` is outside, if any.
pub fn outside(numbers: &Numbers) -> Option<Bound> {
    catalog::RANGES
        .iter()
        .filter(|range: &&Range| range.kinds.is_empty() || range.kinds.contains(&numbers.kind))
        .find_map(|range| {
            let value = numbers.value(range.what)?;
            (!(range.min..=range.max).contains(&value)).then(|| Bound::Number {
                what: range.what.to_owned(),
                value,
                min: range.min,
                max: range.max,
            })
        })
}

/// The overflow guard (the catalog's `NUMBER_MAX`, Epo 2026-12-12): every
/// number an element or block holds, on every canvas, is within it either
/// way. Times the largest zoom it stays within 1e18, whose square f32 still
/// holds, so no product or square in the drawing maths turns infinite.
pub const NUMBER_MAX: f64 = limits::NUMBER_MAX as f64;

/// `value` at `what` past the guard (or not a number at all: NaN).
pub fn past_guard(what: String, value: f64) -> Option<Bound> {
    (value.is_nan() || value.abs() > NUMBER_MAX).then_some(Bound::Number {
        what,
        value,
        min: -NUMBER_MAX,
        max: NUMBER_MAX,
    })
}

/// Whether a key holds who wrote a block and when (`meta:createdAt`, a time
/// in milliseconds past the guard): never drawn, so never guarded.
pub fn bookkeeping(key: &str) -> bool {
    key.starts_with("meta:")
}

/// `key` under `path`, dotted.
fn under(path: &str, key: &str) -> String {
    if path.is_empty() {
        key.to_owned()
    } else {
        format!("{path}.{key}")
    }
}

/// The first number past the guard in a plain value at `path`: a number,
/// or one in its arrays and maps.
pub fn past_guard_in(path: &str, value: &Any) -> Option<Bound> {
    match value {
        Any::Number(n) => past_guard(path.to_owned(), *n),
        Any::BigInt(n) => past_guard(path.to_owned(), *n as f64),
        Any::Array(items) => items.iter().find_map(|item| past_guard_in(path, item)),
        Any::Map(map) => map
            .iter()
            .find_map(|(key, value)| past_guard_in(&under(path, key), value)),
        _ => None,
    }
}

/// The first number past the guard in a stored box (`"[x,y,w,h]"`).
pub fn past_guard_in_box(path: &str, text: &str) -> Option<Bound> {
    text.trim()
        .trim_start_matches('[')
        .trim_end_matches(']')
        .split(',')
        .filter_map(|part| part.trim().parse::<f64>().ok())
        .find_map(|n| past_guard(path.to_owned(), n))
}

/// The first number past the guard in a stroke's stored points (a 4-byte
/// header, then 32-bit floats).
pub fn past_guard_in_points(path: &str, bytes: &[u8]) -> Option<Bound> {
    bytes
        .get(4..)?
        .as_chunks::<4>()
        .0
        .iter()
        .find_map(|float| past_guard(path.to_owned(), f64::from(f32::from_le_bytes(*float))))
}

/// The same in one of an item's stored values at `path`: boxes and points
/// read as numbers, texts hold none, and a note's blocks by their ids.
fn past_guard_in_value(path: &str, value: &Value) -> Option<Bound> {
    let key = path.rsplit('.').next().unwrap_or(path);
    match value {
        Value::Plain(Any::String(text)) if key == "xywh" => past_guard_in_box(path, text),
        Value::Plain(Any::Buffer(bytes)) if key == "points" => past_guard_in_points(path, bytes),
        Value::Plain(value) => past_guard_in(path, value),
        Value::Map(map) => past_guard_in_props(path, map),
        Value::Array(items) => items
            .iter()
            .find_map(|item| past_guard_in_value(path, item)),
        Value::Blocks(blocks) => past_guard_in_blocks(blocks),
        Value::Text(_) | Value::Rich(_) | Value::Other => None,
    }
}

/// The same in a map of stored values, its bookkeeping left out.
fn past_guard_in_props(path: &str, props: &BTreeMap<String, Value>) -> Option<Bound> {
    props
        .iter()
        .filter(|(key, _)| !bookkeeping(key))
        .find_map(|(key, value)| past_guard_in_value(&under(path, key), value))
}

/// The same in a note's blocks and theirs, each read from its id.
fn past_guard_in_blocks(blocks: &[Block]) -> Option<Bound> {
    blocks.iter().find_map(|block| {
        past_guard_in_props(&block.id, &block.props)
            .or_else(|| past_guard_in_blocks(&block.children))
    })
}

/// The commands that define another (KaTeX's macro definitions).
const DEFINING: [&str; 10] = [
    "def",
    "gdef",
    "edef",
    "xdef",
    "global",
    "let",
    "futurelet",
    "newcommand",
    "renewcommand",
    "providecommand",
];

/// The first command `latex` defines another with, if any.
pub fn defines(latex: &str) -> Option<&'static str> {
    let mut rest = latex;
    while let Some(at) = rest.find('\\') {
        rest = &rest[at + 1..];
        let name_end = rest
            .find(|c: char| !c.is_ascii_alphabetic())
            .unwrap_or(rest.len());
        let name = &rest[..name_end];
        if let Some(found) = DEFINING.iter().find(|defining| **defining == name) {
            return Some(found);
        }
        // `\\` is one command: its second backslash starts nothing.
        rest = &rest[name_end.max(1).min(rest.len())..];
    }
    None
}

/// A formula refused when it defines a command.
fn formula(latex: &str) -> Result<(), Bound> {
    match defines(latex) {
        Some(command) => Err(Bound::Defines(format!("\\{command}"))),
        None => Ok(()),
    }
}

/// Every formula a plain value holds under a `latex` key: a plane's rows.
fn latex_in(value: &Any) -> Result<(), Bound> {
    match value {
        Any::Map(map) => map.iter().try_for_each(|(key, value)| match value {
            Any::String(latex) if key == "latex" => formula(latex),
            _ => latex_in(value),
        }),
        Any::Array(items) => items.iter().try_for_each(latex_in),
        _ => Ok(()),
    }
}

/// The same of a stored value, its maps Yjs maps or plain ones.
fn latex_of(value: &Value) -> Result<(), Bound> {
    match value {
        Value::Plain(value) => latex_in(value),
        Value::Map(map) => map.iter().try_for_each(|(key, value)| match value {
            Value::Plain(Any::String(latex)) if key == "latex" => formula(latex),
            _ => latex_of(value),
        }),
        Value::Array(items) => items.iter().try_for_each(latex_of),
        _ => Ok(()),
    }
}

/// Every inline formula of a note's blocks.
fn block_formulas(blocks: &[Block]) -> Result<(), Bound> {
    for block in blocks {
        if let Some(Value::Rich(runs)) = block.props.get("text") {
            for run in runs {
                if let Some(Any::String(latex)) = run.formats.get("latex") {
                    formula(latex)?;
                }
            }
        }
        block_formulas(&block.children)?;
    }
    Ok(())
}

/// `item` within the editor's ranges and, as the server draws it, defining
/// no command; the first it is past otherwise. A value of the wrong type is
/// the kind's own refusal ([Props]).
pub fn check(item: &Item) -> Result<Result<(), Bound>, Refusal> {
    let p = Props(item);
    let number = |key: &str| match p.raw(key) {
        Some(Value::Plain(Any::Number(n))) => Some(*n),
        Some(Value::Plain(Any::BigInt(n))) => Some(*n as f64),
        _ => None,
    };
    let xywh = match p.raw("xywh") {
        Some(_) => Some(p.xywh()?),
        None => None,
    };
    let rows = match p.raw("elements") {
        Some(Value::Map(rows)) => Some(rows.len()),
        Some(Value::Plain(Any::Map(rows))) => Some(rows.len()),
        _ => None,
    };
    let numbers = Numbers {
        kind: &item.kind,
        number: &number,
        xywh,
        rows,
    };
    if let Some(bound) = outside(&numbers) {
        return Ok(Err(bound));
    }
    if let Some(bound) = past_guard_in_props("", &item.props) {
        return Ok(Err(bound));
    }
    Ok(match item.kind.as_str() {
        "formula" => formula(p.string("latex", "")?),
        "plane" => p.raw("elements").map_or(Ok(()), latex_of),
        "affine:note" => match p.raw("sys:children") {
            Some(Value::Blocks(blocks)) => block_formulas(blocks),
            _ => Ok(()),
        },
        _ => Ok(()),
    })
}

impl Bound {
    /// The renderer's refusal of `item` past it.
    pub fn refusal(&self, item: &Item) -> Refusal {
        Refusal::Board(format!("{} {}: {}", item.kind, item.id, self))
    }
}

/// `n` as JavaScript prints it (`String(n)`): 1e-6, 1000000, 0.001.
pub fn js_number(n: f64) -> String {
    crate::kinds::js_string(n)
}

impl std::fmt::Display for Bound {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Bound::Number {
                what,
                value,
                min,
                max,
            } => write!(
                f,
                "{what} is {}, outside {} to {}",
                js_number(*value),
                js_number(*min),
                js_number(*max)
            ),
            Bound::Defines(command) => write!(f, "a formula defines a command ({command})"),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn definitions_are_found_by_their_command() {
        assert_eq!(defines(r"\def\a{x}\a"), Some("def"));
        assert_eq!(defines(r"x \newcommand{\b}{y}"), Some("newcommand"));
        assert_eq!(defines(r"\\ \global\let\c=x"), Some("global"));
        assert_eq!(defines(r"\deg + \default + \lets \\def"), None);
    }
}
