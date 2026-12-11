#![allow(clippy::unwrap_used)] // Tests panic on a broken case.
//! What a loaded note, flashcard set or quiz document holds in memory against
//! its stored bytes (todo-collab-memory.md, the quiz and set rooms'
//! follow-up). The binary's allocator counts each thread's heap, so each
//! reading is what the document a room loads keeps once its decode is
//! dropped: the same `ydoc::Stored` decode and replay as `room.rs`'s
//! `loaded_doc`.
//!
//! `measure_documents` prints the table the report quotes; it is ignored in
//! the suite (`cargo test -p server --test item_memory -- --ignored
//! --nocapture`).

use std::alloc::{GlobalAlloc, Layout, System};
use std::cell::Cell;

use serde_json::{Value, json};
use yrs::{Doc, ReadTxn, Transact};

struct Counting;

#[global_allocator]
static COUNTING: Counting = Counting;

thread_local! {
    static HEAP: Cell<isize> = const { Cell::new(0) };
}

fn heap() -> isize {
    HEAP.with(Cell::get)
}

fn count(grew: usize, shrank: usize) {
    let _ = HEAP.try_with(|heap| heap.set(heap.get() + grew as isize - shrank as isize));
}

// Test-only, each call passed to the system allocator.
#[allow(unsafe_code)]
unsafe impl GlobalAlloc for Counting {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        count(layout.size(), 0);
        // SAFETY: the caller's contract, passed on.
        unsafe { System.alloc(layout) }
    }

    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        count(0, layout.size());
        // SAFETY: the caller's contract, passed on.
        unsafe { System.dealloc(ptr, layout) }
    }

    unsafe fn realloc(&self, ptr: *mut u8, layout: Layout, size: usize) -> *mut u8 {
        count(size, layout.size());
        // SAFETY: the caller's contract, passed on.
        unsafe { System.realloc(ptr, layout, size) }
    }
}

const WORDS: &str = "Light reactions in the thylakoid make ATP and NADPH; the Calvin cycle \
                     needs carbon fixation by the enzyme rubisco.";

/// `chars` characters of words, as the material-memory run writes them.
fn text(chars: usize, salt: usize) -> String {
    let words: Vec<&str> = WORDS.split_whitespace().collect();
    let mut out = String::new();
    let mut n = salt;
    while out.len() < chars {
        if !out.is_empty() {
            out.push(' ');
        }
        out.push_str(words[n % words.len()]);
        n += 7;
    }
    out.truncate(chars);
    out
}

fn note_value(paragraphs: usize, chars: usize) -> Vec<Value> {
    (0..paragraphs)
        .map(
            |i| json!({"type": "p", "id": format!("p{i}"), "children": [{"text": text(chars, i)}]}),
        )
        .collect()
}

fn cards_value(count: usize, front: usize, back: usize) -> Vec<Value> {
    let cards: Vec<Value> = (0..count)
        .map(|i| {
            json!({"type": "flashcard", "id": format!("c{i}"), "children": [
                {"type": "flashcard_front", "children": [{"text": text(front, i)}]},
                {"type": "flashcard_back", "children": [{"text": text(back, i + 3)}]},
            ]})
        })
        .collect();
    vec![json!({"type": "flashcards", "id": "flashcards", "children": cards})]
}

fn quiz_value(count: usize, chars: usize) -> Vec<Value> {
    let questions: Vec<Value> = (0..count)
        .map(|i| {
            let id = format!("q{i}");
            json!({"type": "quiz_question", "id": id, "children": [{"text": ""}], "question": {
                "id": id, "layout": "paper", "labels": "letters", "stem": [],
                "parts": [{"id": format!("{id}-p"), "blocks": [{"type": "text", "text": text(chars, i)}],
                           "answer": {"type": "mcq", "options": ["Nucleus", "Ribosome", "Golgi body", "Vacuole"],
                                      "correct": [i % 4]},
                           "marks": 1, "solution": []}]}})
        })
        .collect();
    vec![json!({"type": "quiz", "id": "quiz", "children": questions})]
}

/// The heap a room's load of `state` keeps: decoded, replayed into a fresh
/// document, the decode dropped. Returns the document and its bytes.
fn loaded(state: &[u8]) -> (Doc, isize) {
    let before = heap();
    let stored = ydoc::Stored::decode(state, &[] as &[Vec<u8>]).unwrap();
    let doc = Doc::with_options(ydoc::doc_options(7));
    stored.replay(&doc).unwrap();
    let held = heap() - before;
    (doc, held)
}

/// The document's blocks (items and GC runs).
fn blocks(doc: &Doc) -> usize {
    let txn = doc.transact();
    let update = txn.encode_state_as_update_v1(&yrs::StateVector::default());
    let decoded = ydoc::decode(&update).unwrap();
    decoded.blocks().count()
}

/// One printed row of the measurement's table.
#[allow(clippy::print_stdout)]
fn row(name: &str, state: &[u8]) {
    let (doc, held) = loaded(state);
    let n = blocks(&doc);
    println!(
        "{name:<44} stored {:>9}  held {:>10}  {:>5.2}x  blocks {:>7}  {:>5} B/block",
        state.len(),
        held,
        held as f64 / state.len() as f64,
        n,
        (held as usize).saturating_sub(state.len()) / n.max(1),
    );
}

/// A set of `count` empty cards whose fronts and backs are then typed, a
/// character per transaction, by another client: the run's typed set.
fn typed_cards(count: usize, front: usize, back: usize) -> Vec<u8> {
    use yrs::updates::decoder::Decode;
    use yrs::{Map, Out, Text};
    let state = items::flashcards::state_from_value(&cards_value(count, 0, 0), 7);
    let doc = Doc::with_options(ydoc::doc_options(9));
    doc.transact_mut()
        .apply_update(yrs::Update::decode_v1(&state).unwrap())
        .unwrap();
    let cards = doc.get_or_insert_map(items::flashcards::ROOT);
    for i in 0..count {
        for (field, chars, salt) in [("front", front, i), ("back", back, i + 3)] {
            let field = {
                let txn = doc.transact();
                let Some(Out::YMap(card)) = cards.get(&txn, &format!("c{i}")) else {
                    panic!("card c{i}");
                };
                let Some(Out::YText(field)) = card.get(&txn, field) else {
                    panic!("c{i}'s {field}");
                };
                field
            };
            for c in text(chars, salt).chars() {
                let mut txn = doc.transact_mut();
                let end = field.len(&txn);
                field.insert(&mut txn, end, &c.to_string());
            }
        }
    }
    doc.transact()
        .encode_state_as_update_v1(&yrs::StateVector::default())
}

#[test]
#[ignore = "a measurement; run by name with --nocapture"]
fn measure_documents() {
    let note = |p, c| notes::slate_yjs::state_from_value(&note_value(p, c), 7);
    let cards = |n, f, b| items::flashcards::state_from_value(&cards_value(n, f, b), 7);
    let quiz = |n, c| items::quiz::states_from_value(&quiz_value(n, c), 7);
    row("note 1,000 x 1,900 chars (cap)", &note(1000, 1900));
    row("note 1,000 x 1 char", &note(1000, 1));
    row("note 30 x 300 chars (typical)", &note(30, 300));
    row(
        "set 1,800 cards 100 + 850 chars (cap)",
        &cards(1800, 100, 850),
    );
    row("set 1,800 cards 1 + 1 char", &cards(1800, 1, 1));
    row(
        "set 600 cards 40 + 160 chars typed",
        &typed_cards(600, 40, 160),
    );
    row(
        "set 50 cards 100 + 850 chars (typical)",
        &cards(50, 100, 850),
    );
    let (content, keys) = quiz(150, 12_000);
    row("quiz 150 x 12,000 chars (cap): content", &content);
    row("quiz 150 x 12,000 chars (cap): keys", &keys);
    let (content, keys) = quiz(150, 1);
    row("quiz 150 x 1 char: content", &content);
    row("quiz 150 x 1 char: keys", &keys);
    let (content, keys) = quiz(20, 300);
    row("quiz 20 x 300 chars (typical): content", &content);
    row("quiz 20 x 300 chars (typical): keys", &keys);
}
