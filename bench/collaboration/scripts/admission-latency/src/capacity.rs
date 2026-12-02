//! Honest edit capacity per room kind, and what a step of the work count
//! costs. Each line: the case and the update's bytes; then what the rooms
//! did before the cap (`ydoc::inspect_within` with no cap: yrs's own steps
//! at `ydoc::MAX_WORK`, splits uncounted), with its wall time, the room's
//! apply on a copy when it took the update, the steps counted and the
//! nanoseconds a step of both; then the canvas board's budget
//! (`ydoc::inspect_bounded`) and the cap of every other room
//! (`ydoc::inspect`, `ydoc::ROOM_WORK`), each with its wall time.
use std::time::Instant;

use yrs::updates::decoder::Decode;

use notes::{plate, slate_yjs};
use serde_json::Value;
use yrs::{Array, Doc, Map, Out, ReadTxn, Text, Transact};

use crate::{add_cards, doc, load, note_room, paragraph, set_value, since, text_room, whole};

fn verdict(result: Result<ydoc::Inspection, ydoc::UpdateError>) -> String {
    match result {
        Ok(inspection) if inspection.unheld => "unheld".into(),
        Ok(_) => "taken".into(),
        Err(ydoc::UpdateError::Costly) => "REFUSED (work)".into(),
        Err(error) => format!("REFUSED ({error})"),
    }
}

fn millis(started: Instant) -> f64 {
    started.elapsed().as_secs_f64() * 1e3
}

/// Every inspection of what `edit` writes on a copy of `room`.
pub fn case(room_kind: &str, name: &str, room: &Doc, edit: impl FnOnce(&Doc)) {
    let writer = load(&whole(room), 2);
    edit(&writer);
    measure(room_kind, name, room, &since(room, &writer));
}

/// Every inspection of `bytes` against `room`.
fn measure(room_kind: &str, name: &str, room: &Doc, bytes: &[u8]) {
    let update = ydoc::decode(bytes).unwrap();
    let incoming = ydoc::Incoming::new(&update);
    let txn = room.transact();
    let started = Instant::now();
    let before = ydoc::inspect_within(&txn, &incoming, u64::MAX);
    let before_ms = millis(started);
    let steps = before.as_ref().ok().map(|inspection| inspection.work);
    let before = verdict(before);
    let apply_ms = match steps {
        Some(_) => {
            let copy = load(&whole(room), 3);
            let update = yrs::Update::decode_v1(bytes).unwrap();
            let started = Instant::now();
            copy.transact_mut().apply_update(update).unwrap();
            millis(started)
        }
        None => 0.0,
    };
    let cost = match steps {
        Some(steps) if steps > 0 => format!(
            "{steps:>10} steps {:>6.1} ns/step",
            (before_ms + apply_ms) * 1e6 / steps as f64
        ),
        _ => format!("{:>10} steps {:>14}", "-", ""),
    };
    let started = Instant::now();
    let board = verdict(ydoc::inspect_bounded(&txn, &incoming));
    let board_ms = millis(started);
    let started = Instant::now();
    let capped = verdict(ydoc::inspect(&txn, &incoming));
    let capped_ms = millis(started);
    println!(
        "{room_kind:6} {name:58} {:>9} B | before {before} {before_ms:.0} + apply {apply_ms:.0} ms {cost} | board {board} {board_ms:.0} ms | cap {capped} {capped_ms:.0} ms",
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

/// Shapes no capacity case writes, for what a step of the count costs:
/// splits in text that is not ASCII, splits of a list's values, and yrs's
/// own steps (concurrent typing at one spot, each struct scanning the
/// others).
fn shapes() {
    let wide = doc(1);
    wide.get_or_insert_text("content").insert(
        &mut wide.transact_mut(),
        0,
        &"漢字かな".repeat(250_000),
    );
    for count in [100, 1_000] {
        case(
            "shape",
            &format!("replace-all {count} places, CJK text of 1M units"),
            &wide,
            |w| {
                let content = w.get_or_insert_text("content");
                replace_all(&mut w.transact_mut(), &content, 0, count);
            },
        );
    }
    let values = doc(1);
    values.get_or_insert_array("list").insert_range(
        &mut values.transact_mut(),
        0,
        (0..400_000).map(|n| n as f64),
    );
    for count in [100, 1_000] {
        case(
            "shape",
            &format!("replace {count} of a list of 400,000 numbers"),
            &values,
            |w| {
                let list = w.get_or_insert_array("list");
                let mut txn = w.transact_mut();
                let step = 400_000 / count;
                for k in (0..count).rev() {
                    list.remove(&mut txn, k * step + step / 2);
                    list.insert(&mut txn, k * step + step / 2, -1.0);
                }
            },
        );
    }
    let spot = doc(1);
    spot.get_or_insert_text("content")
        .insert(&mut spot.transact_mut(), 0, "ab");
    let base = whole(&spot);
    for writers in [500u64, 1_000, 1_400] {
        let updates: Vec<Vec<u8>> = (0..writers)
            .map(|writer| {
                let peer = load(&base, 10 + writer);
                peer.get_or_insert_text("content")
                    .insert(&mut peer.transact_mut(), 1, "x");
                since(&spot, &peer)
            })
            .collect();
        let merged = yrs::merge_updates_v1(updates).unwrap();
        measure(
            "shape",
            &format!("{writers} writers typing at one spot"),
            &spot,
            &merged,
        );
    }
}

pub fn run() {
    depths();
    shapes();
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
