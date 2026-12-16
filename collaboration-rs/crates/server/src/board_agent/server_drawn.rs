//! The rules of a board the server may draw (Epo 2026-12-11,
//! todo-canvas-picture-renderer.md §12): a question's canvas, which agents
//! write through `/internal/boards/question` ([rules::Board::Question]), or a
//! drawn sample answer, which publishing redraws there; never a student's
//! answer or a workspace canvas. Every rule only such a board obeys, read
//! from the board catalog's rows as the browser's twin (`serverDrawn.ts`)
//! reads them; every refusal an agent's write meets for one is said by
//! collab's one table ([Refused::message], in `notes::server_drawn`, which
//! the question validators share): the kinds it takes, the characters its
//! picture draws, the pictures it holds, and its notes and formulas
//! ([bounds]); the editor's ranges bound every canvas (`write.rs`). What the renderer itself refuses when it draws
//! (`picture::Refusal`, a formula katex-rs cannot read among it) reaches the
//! agent as the route's `picture_refused`.

use serde_json::Value;

use super::rules;
use super::write::Op;
use board_catalog as catalog;

/// collab's one table of what such a board refuses and its words, with the
/// counts and sizes the question validators share (`notes::server_drawn`).
pub use notes::server_drawn::{Refused, picture_bytes, pictures, pictures_bytes};

/// Whether the server may draw `board`'s pictures, so its rules hold: a
/// question's canvas.
pub fn drawn(board: rules::Board) -> bool {
    board == rules::Board::Question
}

/// Whether a block of `flavour` is one of a board's [PICTURES_MAX] (its
/// catalog row's `assets`).
pub fn counts(flavour: &str) -> bool {
    catalog::BLOCKS
        .iter()
        .any(|block| block.flavour == flavour && block.assets.counts)
}

/// The first op writing a character the picture cannot draw, anywhere in
/// the text it writes that the picture draws (all but
/// [notes::server_drawn::UNDRAWN]'s keys, as the browser's Done checks),
/// counted from 0, with the character.
pub fn characters(ops: &[Op]) -> Option<(usize, Refused)> {
    ops.iter().enumerate().find_map(|(n, op)| {
        let written = match op {
            Op::Add { record } | Op::Replace { record, .. } => record,
            Op::Edit { set, .. } => set,
            Op::Remove { .. } => return None,
        };
        Some((n, Refused::Character(undrawable(written)?)))
    })
}

/// The first character the picture cannot draw in the text a record (or an
/// edit's `set`) holds that the picture draws.
pub fn undrawable(record: &serde_json::Map<String, Value>) -> Option<char> {
    fn first(value: &Value) -> Option<char> {
        match value {
            Value::String(text) => picture::refused(text),
            Value::Array(items) => items.iter().find_map(first),
            Value::Object(map) => map.values().find_map(first),
            _ => None,
        }
    }
    record
        .iter()
        .filter(|(key, _)| !notes::server_drawn::UNDRAWN.contains(&key.as_str()))
        .find_map(|(_, value)| first(value))
}

/// The first of `ids` on `board` past the limits that hold because the
/// server draws it (`picture::bounds`: formulas defining commands; the
/// editor's ranges, which every canvas keeps to, are checked before), with
/// its id; a board the renderer cannot read (a note past its 100 blocks or 64
/// levels, a list number past 9999) is the renderer's refusal.
pub fn bounds<T: yrs::ReadTxn>(
    board: &T,
    ids: &[String],
) -> Result<Option<(String, Refused)>, picture::Refusal> {
    use picture::bounds::Bound;
    // As JavaScript prints a number: 1e-6, 1000000, 0.001.
    let js = |n: f64| picture::bounds::js_number(n);
    Ok(picture::unbounded(board, ids)?.map(|(id, bound)| {
        let refused = match bound {
            Bound::Number {
                what,
                value,
                min,
                max,
            } => Refused::Number {
                id: id.clone(),
                what: what.to_owned(),
                value: js(value),
                min: js(min),
                max: js(max),
            },
            Bound::Defines(command) => Refused::Defines {
                id: id.clone(),
                command,
            },
        };
        (id, refused)
    }))
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    /// Only a question's canvas is drawn; a picture is the catalog's one
    /// counting kind; this catalog's limits are the table's.
    #[test]
    fn the_rules_read_the_catalog() {
        assert!(drawn(rules::Board::Question));
        assert!(!drawn(rules::Board::Workspace));
        let counted: Vec<&str> = catalog::BLOCKS
            .iter()
            .filter(|block| counts(block.flavour))
            .map(|block| block.flavour)
            .collect();
        assert_eq!(counted, ["affine:image"]);
        use notes::server_drawn::{PICTURE_BYTES_MAX, PICTURES_MAX};
        assert_eq!(
            (PICTURES_MAX as i64, PICTURE_BYTES_MAX as i64),
            (
                catalog::limits::BOARD_IMAGES_MAX,
                catalog::limits::BOARD_IMAGE_MAX
            )
        );
    }

    /// Agents' writes and the question route say these refusals through the
    /// table alone: neither holds their words.
    #[test]
    fn callers_say_them_through_the_table() {
        for (file, source) in [
            ("write.rs", include_str!("write.rs")),
            ("mod.rs", include_str!("mod.rs")),
        ] {
            for words in [
                "can't draw",
                "films together",
                "question's canvas holds no",
                "upload a smaller one",
                "pictures are sent",
            ] {
                assert!(!source.contains(words), "{file} says {words}");
            }
        }
    }

    /// The first op writing a refused character anywhere in its record is
    /// named; a remove writes nothing, and a group's title and a canvas
    /// picture's caption are never drawn, though a note's picture's is.
    #[test]
    fn characters_name_the_first_op_writing_one() {
        let ops = super::super::write::parse_ops(&[
            json!({"op": "add", "record": {"type": "text", "text": "中文 αβγ 😀"}}),
            json!({"op": "remove", "id": "x", "seen": "s"}),
            json!({"op": "add", "record": {"type": "group", "title": "سلام"}}),
            json!({"op": "edit", "id": "i", "seen": "s", "set": {"caption": "ไทย"}}),
            json!({"op": "add", "record": {"type": "note", "blocks": [{"type": "image", "asset": "a", "caption": "ok שלום"}]}}),
        ])
        .unwrap();
        assert_eq!(characters(&ops[..4]), None);
        assert_eq!(characters(&ops), Some((4, Refused::Character('\u{5E9}'))));
    }
}
