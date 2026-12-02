//! Honest edit capacity per room kind: which large edits a room admits today
//! (`ydoc::inspect`, every note, item and source room) and which the
//! canvas board's budget (`ydoc::inspect_bounded`: splits, walks and
//! unnamed deletions off `ydoc::MAX_WORK`, yrs's steps at 3 each) would
//! refuse, at growing sizes. Each line: the case, the update's bytes, then
//! each inspection's verdict and wall time.
use std::time::Instant;

use notes::{plate, slate_yjs};
use serde_json::Value;
use yrs::{Doc, Map, Out, ReadTxn, Text, Transact};

use crate::{add_cards, load, note_room, paragraph, set_value, since, text_room, whole};

fn verdict(result: Result<ydoc::Inspection, ydoc::UpdateError>) -> String {
    match result {
        Ok(inspection) if inspection.unheld => "unheld".into(),
        Ok(_) => "taken".into(),
        Err(ydoc::UpdateError::Costly) => "REFUSED (work)".into(),
        Err(error) => format!("REFUSED ({error})"),
    }
}

/// Both inspections of what `edit` writes on a copy of `room`.
pub fn case(room_kind: &str, name: &str, room: &Doc, edit: impl FnOnce(&Doc)) {
    let writer = load(&whole(room), 2);
    edit(&writer);
    let bytes = since(room, &writer);
    let update = ydoc::decode(&bytes).unwrap();
    let incoming = ydoc::Incoming::new(&update);
    let txn = room.transact();
    let started = Instant::now();
    let today = verdict(ydoc::inspect(&txn, &incoming));
    let today_ms = started.elapsed().as_secs_f64() * 1e3;
    let started = Instant::now();
    let bounded = verdict(ydoc::inspect_bounded(&txn, &incoming));
    let bounded_ms = started.elapsed().as_secs_f64() * 1e3;
    println!(
        "{room_kind:6} {name:58} {:>9} B  today {today} {today_ms:.0} ms  board budget {bounded} {bounded_ms:.0} ms",
        bytes.len()
    );
}

/// `count` replacements of three units by three others, spread evenly over
/// `text` from `from` on, made right to left as a replace-all does.
pub fn replace_all(txn: &mut yrs::TransactionMut, text: &impl Text, from: u32, count: u32) {
    let len = text.len(txn);
    let step = (len - from) / count;
    for k in (0..count).rev() {
        let at = from + k * step + step / 2;
        text.remove_range(txn, at, 3);
        text.insert(txn, at, "xyz");
    }
}

fn notes_capacity() {
    let long = note_room(1_800, 1_000);
    for count in [100, 1_000, 5_000, 10_000] {
        case(
            "note",
            &format!("replace-all {count} places, note of 1.8 MB"),
            &long,
            |w| {
                let blocks = crate::blocks(w);
                let mut txn = w.transact_mut();
                let per = count / blocks.len() as u32 + 1;
                let mut left = count;
                for block in &blocks {
                    if left == 0 {
                        break;
                    }
                    let here = per.min(left);
                    replace_all(&mut txn, block, 0, here);
                    left -= here;
                }
            },
        );
    }
    let half = note_room(600, 1_000);
    for paragraphs in [60, 600, 1_300] {
        case(
            "note",
            &format!("paste {paragraphs} paragraphs, note of 0.6 MB"),
            &half,
            |w| {
                let mut txn = w.transact_mut();
                let root = plate::content_root(&txn).unwrap();
                let nodes: Vec<Value> = (0..paragraphs)
                    .map(|i| paragraph(10_000 + i, 1_000))
                    .collect();
                slate_yjs::insert_nodes(&mut txn, root, 300, &nodes);
            },
        );
    }
    for paragraphs in [60, 600, 1_800] {
        case(
            "note",
            &format!("delete {paragraphs} paragraphs, note of 1.8 MB"),
            &long,
            |w| {
                crate::root_text(w).remove_range(&mut w.transact_mut(), 0, paragraphs);
            },
        );
    }
    // One paragraph holding a long pasted text.
    let one = load(&slate_yjs::state_from_value(&[paragraph(0, 200_000)], 0), 1);
    for count in [100, 1_000, 5_000] {
        case(
            "note",
            &format!("replace-all {count} places in one 200 KB paragraph"),
            &one,
            |w| {
                let block = crate::block(w, 0);
                replace_all(&mut w.transact_mut(), &block, 0, count);
            },
        );
    }
}

fn items_capacity() {
    let empty = load(&items::flashcards::state_from_value(&set_value(1), 0), 1);
    for cards in [40, 400, 1_800] {
        case(
            "item",
            &format!("add {cards} cards to a set"),
            &empty,
            |w| add_cards(w, cards),
        );
    }
    let full = load(
        &items::flashcards::state_from_value(&set_value(1_500), 0),
        1,
    );
    case("item", "delete 1,500 cards", &full, |w| {
        let set = w.get_or_insert_map(items::flashcards::ROOT);
        let keys: Vec<String> = set.keys(&w.transact()).map(str::to_owned).collect();
        let mut txn = w.transact_mut();
        for key in keys {
            set.remove(&mut txn, &key);
        }
    });
    case("item", "replace-all in 1,500 cards' backs", &full, |w| {
        let set = w.get_or_insert_map(items::flashcards::ROOT);
        let backs: Vec<yrs::TextRef> = {
            let txn = w.transact();
            set.iter(&txn)
                .filter_map(|(_, card)| match card {
                    Out::YMap(card) => match card.get(&txn, "back") {
                        Some(Out::YText(back)) => Some(back),
                        _ => None,
                    },
                    _ => None,
                })
                .collect()
        };
        let mut txn = w.transact_mut();
        for back in &backs {
            replace_all(&mut txn, back, 0, 5);
        }
    });
}

fn text_capacity() {
    for (chars, label) in [(1_000_000, "1 MB"), (4_000_000, "4 MB")] {
        let text = text_room(chars);
        for count in [100, 1_000, 5_000, 20_000] {
            case(
                "text",
                &format!("replace-all {count} places, text of {label}"),
                &text,
                |w| {
                    let content = w.get_or_insert_text("content");
                    replace_all(&mut w.transact_mut(), &content, 0, count);
                },
            );
        }
        case(
            "text",
            &format!("delete half of a text of {label}"),
            &text,
            |w| {
                let content = w.get_or_insert_text("content");
                let len = content.len(&w.transact());
                content.remove_range(&mut w.transact_mut(), len / 4, len / 2);
            },
        );
    }
    let text = text_room(1_000_000);
    case("text", "paste 1 MB into a text of 1 MB", &text, |w| {
        w.get_or_insert_text("content").insert(
            &mut w.transact_mut(),
            500_000,
            &"pasted words ".repeat(80_000),
        );
    });
}

fn hex(text: &str) -> Vec<u8> {
    (0..text.len())
        .step_by(2)
        .map(|at| u8::from_str_radix(&text[at..at + 2], 16).unwrap())
        .collect()
}

/// The deepest type editors write, per room kind, for `ydoc::MAX_DEPTH`.
fn depths() {
    // A note at Plate's own limit (a text 16 below the top): blockquotes
    // nested 15 deep, a Mermaid block (its source a text) at the bottom.
    let mut node = serde_json::json!({
        "type": "mermaid", "id": "m", "source": "graph TD; a-->b", "children": [{ "text": "" }],
    });
    for level in 0..15 {
        node = serde_json::json!({ "type": "blockquote", "id": format!("b{level}"), "children": [node] });
    }
    let value = vec![node];
    let note = load(&slate_yjs::state_from_value(&value, 0), 1);
    println!(
        "depth  note at Plate depth {}: deepest type {}",
        notes::limits::measure_value(&value).max_depth,
        deepest(&note)
    );
    // A chart at the top level (a figure goes nowhere else).
    let chart = vec![serde_json::json!({
        "type": "chart", "id": "c", "children": [{ "text": "" }],
        "block": { "kind": "bar", "labels": ["a", "b"], "series": [{ "name": "s", "values": [1, 2] }] },
    })];
    let note = load(&slate_yjs::state_from_value(&chart, 0), 1);
    println!("depth  note with a chart: deepest type {}", deepest(&note));
    // The quiz rooms the browser wrote (items/tests/parity/ts.json).
    let parity = std::fs::read_to_string(
        std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../../../collaboration-rs/crates/items/tests/parity/ts.json"),
    )
    .unwrap();
    let parity: Value = serde_json::from_str(&parity).unwrap();
    let mut quiz = 0;
    for question in parity["questions"].as_array().unwrap() {
        for key in ["content", "keys"] {
            if let Some(state) = question[key].as_str() {
                quiz = quiz.max(deepest(&load(&hex(state), 1)));
            }
        }
    }
    println!("depth  quiz rooms of the TS parity corpus: deepest type {quiz}");
    let set = load(&items::flashcards::state_from_value(&set_value(3), 0), 1);
    println!("depth  flashcard set: deepest type {}", deepest(&set));
}

pub fn run() {
    depths();
    notes_capacity();
    items_capacity();
    text_capacity();
    #[cfg(feature = "office")]
    crate::office::run();
}

/// The deepest type `doc` holds: a root's own content is 1 deep, as
/// `ydoc::MAX_DEPTH` counts.
pub fn deepest(doc: &Doc) -> u32 {
    let txn = doc.transact();
    let store = txn.store();
    let mut deepest = 0;
    for (client, clock) in txn.state_vector().iter() {
        for (_, item) in store.blocks_in(client, 0..*clock) {
            let Some(item) =
                item.filter(|item| matches!(item.content(), yrs::block::ItemContent::Type(_)))
            else {
                continue;
            };
            let mut depth = 1;
            let mut branch = item.parent_branch();
            while let Some(holder) = branch.and_then(|branch| branch.item()) {
                depth += 1;
                branch = holder.parent_branch();
            }
            deepest = deepest.max(depth);
        }
    }
    deepest
}
