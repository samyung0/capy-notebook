#![allow(clippy::unwrap_used)] // Tests panic on a broken case.
//! Per-thread Rust heap during a material room's document load. Keep the
//! stages in sync with `room.rs` (`loaded_doc`, `load` and `peer_state`).
//! The fixtures have a folded base and no update rows or live markers.
//!
//! Run `cargo test --release -p server --test item_memory -- --ignored
//! --nocapture --test-threads=1` from collaboration-rs.

use std::alloc::{GlobalAlloc, Layout, System};
use std::cell::Cell;

use items::Kind;
use serde_json::{Value, json};
use yrs::{Doc, ReadTxn, Transact};

struct Counting;

#[global_allocator]
static COUNTING: Counting = Counting;

thread_local! {
    // Current requested bytes and the high water mark since the last reading.
    static HEAP: Cell<(isize, isize)> = const { Cell::new((0, 0)) };
}

fn heap() -> isize {
    HEAP.with(|heap| heap.get().0)
}

fn take_peak() -> isize {
    HEAP.with(|heap| {
        let (current, peak) = heap.get();
        heap.set((current, current));
        peak
    })
}

fn count(grew: usize, shrank: usize) {
    let _ = HEAP.try_with(|heap| {
        let (current, peak) = heap.get();
        let next = current + grew as isize - shrank as isize;
        heap.set((next, peak.max(next)));
    });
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

// Server bootstraps use a random 53-bit Yrs client ID. Its varint occurs
// throughout the base. Fix the width so repeat runs pay the same charge.
const SEED_CLIENT: u64 = (1 << 52) + 7;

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

/// A quiz loads both documents. Keep the room's tree while replaying the
/// other one into a scratch document with its own input buffer.
fn quiz_peer(kind: Kind, state: &[u8]) {
    let base = state.to_vec();
    let scratch = ydoc::scratch_doc();
    ydoc::replay(&scratch, &base, &[] as &[Vec<u8>]).unwrap();
    let txn = scratch.transact();
    assert!(!items::quiz::holds_unknown_block(&txn));
    let metrics = notes::limits::measure_value(&kind.document_value(&txn));
    assert_eq!(notes::limits::limit_code(&metrics), None);
    if kind == Kind::QuizKeys {
        // All questions here are multiple choice, with no lists to shuffle.
        assert!(items::quiz::item_parts(&txn).is_empty());
    }
}

/// Report each stage's peak above a common baseline. The source fixtures
/// stand in for the database. Count the room's owned input copy, and drop
/// it before replay just as the server does.
#[allow(clippy::print_stdout)]
fn row(name: &str, state: &[u8], kind: Option<Kind>, peer: &[u8]) {
    let before = heap();
    take_peak();
    let base = state.to_vec();
    let stored = ydoc::Stored::decode(&base, &[] as &[Vec<u8>]).unwrap();
    drop(base);
    let decode = take_peak() - before;

    let doc = {
        let named = stored.clients();
        assert!(!named.contains(&11));
        let doc = Doc::with_options(ydoc::doc_options(11));
        stored.replay(&doc).unwrap();
        doc
    };
    let replay = take_peak() - before;
    let held = heap() - before;
    let txn = doc.transact();
    let metrics = match kind {
        Some(item) => {
            item.assert_roots(&txn).unwrap();
            notes::limits::measure_value(&item.document_value(&txn))
        }
        None => {
            notes::validate::assert_roots(&txn).unwrap();
            notes::limits::measure(&txn).unwrap()
        }
    };
    assert_eq!(notes::limits::limit_code(&metrics), None);
    let measure = take_peak() - before;
    match kind {
        None => {
            assert!(!notes::plate::holds_pending_reference(&txn));
            notes::material::assert_canonical(&notes::plate::value(&txn).unwrap(), "note").unwrap();
        }
        Some(Kind::Quiz | Kind::QuizKeys) => assert!(!items::quiz::holds_unknown_block(&txn)),
        Some(Kind::Flashcards) => {}
    }
    let durable = ydoc::Durable::of(&txn);
    drop(txn);
    let validate = take_peak() - before;
    match kind {
        Some(Kind::Quiz) => quiz_peer(Kind::QuizKeys, peer),
        Some(Kind::QuizKeys) => quiz_peer(Kind::Quiz, peer),
        _ => assert!(peer.is_empty()),
    };
    let peer_peak = if peer.is_empty() {
        0
    } else {
        take_peak() - before
    };
    let peak = decode.max(replay).max(measure).max(validate).max(peer_peak);
    let retained = heap() - before;
    drop((doc, durable));

    // Count the original state outside the measurement window.
    let blocks = ydoc::decode(state).unwrap().blocks().count();
    let bytes = state.len();
    let peer_bytes = peer.len();
    println!(
        "{name},{bytes},{peer_bytes},{blocks},{held},{decode},{replay},{measure},{validate},{peer_peak},{peak},{retained}"
    );
}

/// A set of `count` empty cards whose fronts and backs are then typed, a
/// character per transaction, by another client: the run's typed set.
fn typed_cards(count: usize, front: usize, back: usize) -> Vec<u8> {
    use yrs::updates::decoder::Decode;
    use yrs::{Map, Out, Text};
    let state = items::flashcards::state_from_value(&cards_value(count, 0, 0), SEED_CLIENT);
    let doc = Doc::with_options(ydoc::doc_options(0x8123_4567));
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
    use Kind::{Flashcards, Quiz, QuizKeys};

    println!(
        "\ncase,state_bytes,peer_bytes,blocks,tree_bytes,decode_peak,replay_peak,measure_peak,validate_peak,peer_peak,peak_bytes,retained_bytes"
    );
    for (paragraphs, chars) in [(30, 300), (1000, 1900), (1000, 1), (4000, 300), (4000, 1)] {
        let note = notes::slate_yjs::state_from_value(&note_value(paragraphs, chars), SEED_CLIENT);
        row(&format!("note-{paragraphs}x{chars}"), &note, None, &[]);
    }
    for (n, front, back) in [(50, 100, 850), (500, 200, 1000), (500, 1, 1)] {
        let cards = items::flashcards::state_from_value(&cards_value(n, front, back), SEED_CLIENT);
        row(
            &format!("set-{n}x{front}+{back}"),
            &cards,
            Some(Flashcards),
            &[],
        );
    }
    // Also retain the historical 600-card run from the December 11 report.
    for n in [500, 600] {
        row(
            &format!("typed-set-{n}x40+160"),
            &typed_cards(n, 40, 160),
            Some(Flashcards),
            &[],
        );
    }
    for (n, chars) in [(20, 300), (150, 4000), (150, 1)] {
        let (content, keys) = items::quiz::states_from_value(&quiz_value(n, chars), SEED_CLIENT);
        row(&format!("quiz-{n}x{chars}"), &content, Some(Quiz), &keys);
        row(
            &format!("keys-{n}x{chars}"),
            &keys,
            Some(QuizKeys),
            &content,
        );
    }
}
