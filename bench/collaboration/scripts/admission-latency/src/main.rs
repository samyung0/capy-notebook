//! What admission costs a room per update before the apply, by room kind and
//! update size: the note room's `heavy` decision and `Validator::admit`, an
//! item room's `applies_inline` and `Validator::admit`, and a source room's
//! `applies_inline` and `ydoc::inspect` (what `office_update_violation` and a
//! text room run). Each case repeats its checks on the same room and prints
//! the median wall time of each, in microseconds. The room and the update are
//! built through the editors' own document shapes (slate-yjs Plate for notes,
//! the flashcard map, a Y.Text and a map of slides for sources).
use std::sync::Arc;
use std::time::Instant;

mod capacity;
#[cfg(feature = "office")]
mod office;

use notes::limits::Validator;
use notes::{plate, slate_yjs};
use serde_json::{Value, json};
use yrs::{
    Any, Array, ArrayPrelim, Doc, Map, MapPrelim, MapRef, Out, ReadTxn, StateVector, Text,
    TextPrelim, TextRef, Transact, XmlTextRef,
};

fn doc(client: u64) -> Doc {
    Doc::with_options(ydoc::doc_options(client))
}

fn load(state: &[u8], client: u64) -> Doc {
    let doc = doc(client);
    doc.transact_mut()
        .apply_update(ydoc::decode(state).unwrap())
        .unwrap();
    doc
}

fn whole(doc: &Doc) -> Vec<u8> {
    doc.transact()
        .encode_state_as_update_v1(&StateVector::default())
}

fn since(room: &Doc, peer: &Doc) -> Vec<u8> {
    peer.transact()
        .encode_state_as_update_v1(&room.transact().state_vector())
}

fn median(mut samples: Vec<f64>) -> f64 {
    samples.sort_by(f64::total_cmp);
    samples[samples.len() / 2]
}

fn micros(started: Instant) -> f64 {
    started.elapsed().as_secs_f64() * 1e6
}

fn repeats(bytes: usize) -> usize {
    match bytes {
        0..=4_096 => 201,
        4_097..=200_000 => 31,
        _ => 7,
    }
}

fn report(room: &str, case: &str, bytes: usize, checks: &[(&str, Vec<f64>)]) {
    let parts: Vec<String> = checks
        .iter()
        .map(|(name, samples)| format!("{name} {:.1}", median(samples.clone())))
        .collect();
    println!("{room:7} {case:42} {bytes:>9} B  {}", parts.join("  "));
}

// ------------------------------------------------------------------ notes

fn paragraph(id: usize, chars: usize) -> Value {
    let text: String = (0..chars)
        .map(|i| (b'a' + ((i * 7 + id) % 26) as u8) as char)
        .collect();
    json!({ "type": "p", "id": format!("p{id}"), "children": [{ "text": text }] })
}

fn note_room(paragraphs: usize, chars: usize) -> Doc {
    let value: Vec<Value> = (0..paragraphs).map(|i| paragraph(i, chars)).collect();
    load(&slate_yjs::state_from_value(&value, 0), 1)
}

fn block(doc: &Doc, index: usize) -> XmlTextRef {
    let txn = doc.transact();
    let root = plate::content_root(&txn).unwrap();
    match &plate::insert_delta(&root).unwrap()[index].insert {
        plate::Insert::Element(branch) => XmlTextRef::from(*branch),
        plate::Insert::Text(_) => panic!("not a block"),
    }
}

fn blocks(doc: &Doc) -> Vec<XmlTextRef> {
    let txn = doc.transact();
    let root = plate::content_root(&txn).unwrap();
    plate::insert_delta(&root)
        .unwrap()
        .into_iter()
        .filter_map(|op| match op.insert {
            plate::Insert::Element(branch) => Some(XmlTextRef::from(branch)),
            plate::Insert::Text(_) => None,
        })
        .collect()
}

fn root_text(doc: &Doc) -> XmlTextRef {
    XmlTextRef::from(plate::content_root(&doc.transact()).unwrap())
}

fn note_case(case: &str, room: &Doc, edit: impl FnOnce(&Doc)) {
    let writer = load(&whole(room), 2);
    edit(&writer);
    let bytes = since(room, &writer);
    let update = ydoc::decode(&bytes).unwrap();
    let metrics = notes::limits::measure(&room.transact()).unwrap();
    let (mut heavy, mut admit) = (Vec::new(), Vec::new());
    for _ in 0..repeats(bytes.len()) {
        let started = Instant::now();
        let _ = notes::limits::heavy(&room.transact(), &update, bytes.len(), "note");
        heavy.push(micros(started));
        let mut validator = Validator {
            bound: Some(metrics),
            metrics: Some(metrics),
            ..Validator::new("note")
        };
        let started = Instant::now();
        let verdict = validator.admit(room, &update);
        admit.push(micros(started));
        assert!(verdict.is_ok(), "{case}: {verdict:?}");
    }
    report(
        "note",
        case,
        bytes.len(),
        &[("heavy", heavy), ("admit", admit)],
    );
}

fn notes_cases() {
    let long = note_room(1_800, 1_000);
    note_case("type 1 char, note of 1.8 MB", &long, |w| {
        block(w, 900).insert(&mut w.transact_mut(), 500, "x");
    });
    note_case("delete 20 chars, note of 1.8 MB", &long, |w| {
        block(w, 900).remove_range(&mut w.transact_mut(), 100, 20);
    });
    let small = note_room(40, 400);
    note_case("type 1 char, note of 16 KB", &small, |w| {
        block(w, 20).insert(&mut w.transact_mut(), 200, "x");
    });
    let half = note_room(600, 1_000);
    note_case("paste 60 paragraphs (60 KB), note 0.6 MB", &half, |w| {
        let mut txn = w.transact_mut();
        let root = plate::content_root(&txn).unwrap();
        let nodes: Vec<Value> = (0..60).map(|i| paragraph(10_000 + i, 1_000)).collect();
        slate_yjs::insert_nodes(&mut txn, root, 300, &nodes);
    });
    note_case("delete 60 paragraphs, note 0.6 MB", &half, |w| {
        root_text(w).remove_range(&mut w.transact_mut(), 200, 60);
    });
    let empty = note_room(1, 10);
    note_case("paste 1,900 paragraphs (1.9 MB) near cap", &empty, |w| {
        let mut txn = w.transact_mut();
        let root = plate::content_root(&txn).unwrap();
        let nodes: Vec<Value> = (0..1_900).map(|i| paragraph(20_000 + i, 1_000)).collect();
        slate_yjs::insert_nodes(&mut txn, root, 1, &nodes);
    });
}

// ------------------------------------------------------------------ items

fn set_value(cards: usize) -> Vec<Value> {
    vec![json!({
        "type": "flashcards",
        "id": "flashcards_1",
        "children": (0..cards).map(|i| json!({
            "type": "flashcard",
            "id": format!("c{i}"),
            "children": [
                { "type": "flashcard_front", "children": [{ "text": "front ".repeat(30) }] },
                { "type": "flashcard_back", "children": [{ "text": "back ".repeat(100) }] },
            ],
        })).collect::<Vec<_>>(),
    })]
}

fn card_face(doc: &Doc, id: &str, face: &str) -> TextRef {
    let set = doc.get_or_insert_map(items::flashcards::ROOT);
    let txn = doc.transact();
    let Some(Out::YMap(card)) = set.get(&txn, id) else {
        panic!("no card {id}")
    };
    match card.get(&txn, face) {
        Some(Out::YText(text)) => text,
        _ => panic!("no face {face}"),
    }
}

fn item_case(case: &str, room: &Doc, edit: impl FnOnce(&Doc)) {
    let writer = load(&whole(room), 2);
    edit(&writer);
    let bytes = since(room, &writer);
    let update = ydoc::decode(&bytes).unwrap();
    let kind = items::Kind::Flashcards;
    let value = kind.document_value(&room.transact());
    let metrics = notes::limits::measure_value(&value);
    let (mut inline, mut admit) = (Vec::new(), Vec::new());
    for _ in 0..repeats(bytes.len()) {
        let started = Instant::now();
        let incoming = ydoc::Incoming::new(&update);
        let _ = ydoc::applies_inline(&room.transact(), &incoming, bytes.len());
        inline.push(micros(started));
        let mut validator = items::Validator::new(kind, Some(metrics));
        let started = Instant::now();
        let verdict = validator.admit(room, &update);
        admit.push(micros(started));
        assert!(verdict.is_ok(), "{case}: {verdict:?}");
    }
    report(
        "item",
        case,
        bytes.len(),
        &[("inline", inline), ("admit", admit)],
    );
}

fn items_cases() {
    let room = load(&items::flashcards::state_from_value(&set_value(300), 0), 1);
    item_case("type 1 char, set of 300 cards", &room, |w| {
        card_face(w, "c150", "front").insert(&mut w.transact_mut(), 10, "x");
    });
    item_case("delete a card's back (500 chars)", &room, |w| {
        card_face(w, "c150", "back").remove_range(&mut w.transact_mut(), 0, 500);
    });
    item_case("add 40 cards (30 KB)", &room, |w| add_cards(w, 40));
    let empty = load(&items::flashcards::state_from_value(&set_value(1), 0), 1);
    item_case("add 1,800 cards (1.3 MB) near cap", &empty, |w| {
        add_cards(w, 1_800)
    });
}

fn add_cards(w: &Doc, count: usize) {
    let set = w.get_or_insert_map(items::flashcards::ROOT);
    let mut txn = w.transact_mut();
    let mut last = "a0".to_owned();
    for i in 0..count {
        last = items::order::after(Some(&last));
        set.insert(
            &mut txn,
            format!("n{i}"),
            MapPrelim::from([
                ("order", yrs::In::Any(Any::String(Arc::from(last.as_str())))),
                ("front", yrs::In::from(TextPrelim::new("front ".repeat(30)))),
                ("back", yrs::In::from(TextPrelim::new("back ".repeat(100)))),
            ]),
        );
    }
}

// ---------------------------------------------------------------- sources

fn source_case(case: &str, room: &Doc, edit: impl FnOnce(&Doc)) {
    let writer = load(&whole(room), 2);
    edit(&writer);
    let bytes = since(room, &writer);
    let update = ydoc::decode(&bytes).unwrap();
    let (mut inline, mut inspect) = (Vec::new(), Vec::new());
    for _ in 0..repeats(bytes.len()) {
        let incoming = ydoc::Incoming::new(&update);
        let started = Instant::now();
        let _ = ydoc::applies_inline(&room.transact(), &incoming, bytes.len());
        inline.push(micros(started));
        let started = Instant::now();
        let inspection = ydoc::inspect(&room.transact(), &incoming);
        inspect.push(micros(started));
        assert!(
            inspection.is_ok_and(|i| !i.unheld),
            "{case}: refused or unheld"
        );
    }
    report(
        "source",
        case,
        bytes.len(),
        &[("inline", inline), ("inspect", inspect)],
    );
}

/// A text source room: one Y.Text of `chars` typed in lines.
fn text_room(chars: usize) -> Doc {
    let room = doc(1);
    let text = room.get_or_insert_text("content");
    let line = "the quick brown fox jumps over the lazy dog\n";
    let body = line.repeat(chars / line.len());
    text.insert(&mut room.transact_mut(), 0, &body);
    room
}

/// An Office-shaped room: `slides` maps under one root array, each holding
/// a shapes array of maps with a text body (Y.Text).
fn slides_room(slides: usize) -> Doc {
    let room = doc(1);
    add_slides(&room, 0, slides);
    room
}

fn add_slides(room: &Doc, at: u32, slides: usize) {
    let root = room.get_or_insert_array("slides");
    let mut txn = room.transact_mut();
    for s in 0..slides {
        let slide = root.insert(&mut txn, at + s as u32, MapPrelim::default());
        slide.insert(&mut txn, "id", format!("s{s}"));
        let shapes = slide.insert(&mut txn, "shapes", ArrayPrelim::default());
        for k in 0..6 {
            let shape: MapRef = shapes.push_back(&mut txn, MapPrelim::default());
            shape.insert(&mut txn, "kind", "text");
            shape.insert(
                &mut txn,
                "body",
                TextPrelim::new(format!("shape {k} text ").repeat(8)),
            );
        }
    }
}

fn slide_shapes(doc: &Doc, slide: u32) -> yrs::ArrayRef {
    let root = doc.get_or_insert_array("slides");
    let txn = doc.transact();
    let Some(Out::YMap(slide)) = root.get(&txn, slide) else {
        panic!("no slide")
    };
    match slide.get(&txn, "shapes") {
        Some(Out::YArray(shapes)) => shapes,
        _ => panic!("no shapes"),
    }
}

fn sources_cases() {
    let text = text_room(1_000_000);
    source_case("type 1 char, text of 1 MB", &text, |w| {
        w.get_or_insert_text("content")
            .insert(&mut w.transact_mut(), 500_000, "x");
    });
    source_case("paste 50 KB, text of 1 MB", &text, |w| {
        w.get_or_insert_text("content").insert(
            &mut w.transact_mut(),
            400_000,
            &"pasted words ".repeat(4_000),
        );
    });
    source_case("delete 50 KB, text of 1 MB", &text, |w| {
        w.get_or_insert_text("content")
            .remove_range(&mut w.transact_mut(), 300_000, 50_000);
    });
    let empty = text_room(100);
    source_case("paste 6 MB near the update cap", &empty, |w| {
        w.get_or_insert_text("content").insert(
            &mut w.transact_mut(),
            0,
            &"pasted words ".repeat(480_000),
        );
    });
    let slides = slides_room(300);
    source_case("type 1 char in a shape, 300 slides", &slides, |w| {
        let shapes = slide_shapes(w, 150);
        let txn = w.transact();
        let Some(Out::YMap(shape)) = shapes.get(&txn, 2) else {
            panic!("no shape")
        };
        let Some(Out::YText(body)) = shape.get(&txn, "body") else {
            panic!("no body")
        };
        drop(txn);
        body.insert(&mut w.transact_mut(), 5, "x");
    });
    source_case("paste 40 slides (structured), 300 slides", &slides, |w| {
        add_slides(w, 120, 40);
    });
    source_case("delete 20 slides, 300 slides", &slides, |w| {
        w.get_or_insert_array("slides")
            .remove_range(&mut w.transact_mut(), 100, 20);
    });
}

fn main() {
    if std::env::args().nth(1).as_deref() == Some("capacity") {
        capacity::run();
        return;
    }
    notes_cases();
    items_cases();
    sources_cases();
}
