#![allow(clippy::unwrap_used)] // Tests panic on a broken case.
//! Per-thread Rust heap during a material room's document load. Keep the
//! stages in sync with `room.rs` (`loaded_doc`, `load` and `peer_state`).
//! Compare folded bases and pending update rows. Fixtures have no live markers.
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

fn row(name: &str, state: &[u8], kind: Option<Kind>, peer: &[u8]) {
    measure(name, state, kind, peer, &[]);
}

fn structure(bytes: &[u8]) -> (usize, usize) {
    if bytes.is_empty() {
        return (0, 0);
    }
    let update = ydoc::decode(bytes).unwrap();
    let ranges = update
        .delete_set()
        .iter()
        .map(|(_, ranges)| ranges.iter().count())
        .sum();
    (update.blocks().count(), ranges)
}

/// Count the room's input copies and drop them before replay as the server
/// does. Count encoded structs and delete ranges outside the measured window.
#[allow(clippy::print_stdout)]
fn measure(name: &str, state: &[u8], kind: Option<Kind>, peer: &[u8], log: &[Vec<u8>]) {
    let before = heap();
    take_peak();
    let base = state.to_vec();
    let rows = log.to_vec();
    let stored = ydoc::Stored::decode(&base, &rows).unwrap();
    drop((base, rows));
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
            notes::material::assert_stored(&txn, "note").unwrap();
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
    let (blocks, ranges) = structure(state);
    let (peer_blocks, peer_ranges) = structure(peer);
    let mut log_blocks = 0;
    let mut log_ranges = 0;
    let rows = log.len();
    let log_bytes: usize = log.iter().map(Vec::len).sum();
    for update in log {
        let (items, deletions) = structure(update);
        log_blocks += items;
        log_ranges += deletions;
    }
    let bytes = state.len();
    let peer_bytes = peer.len();
    println!(
        "{name},{bytes},{peer_bytes},{blocks},{held},{decode},{replay},{measure},{validate},{peer_peak},{peak},{retained},{ranges},{peer_blocks},{peer_ranges},{rows},{log_bytes},{log_blocks},{log_ranges}"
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
        "\ncase,state_bytes,peer_bytes,blocks,tree_bytes,decode_peak,replay_peak,measure_peak,validate_peak,peer_peak,peak_bytes,retained_bytes,ranges,peer_blocks,peer_ranges,rows,log_bytes,log_blocks,log_ranges"
    );
    for (paragraphs, chars) in [(30, 300), (1000, 1900), (1000, 1), (4000, 300), (4000, 1)] {
        let note = notes::slate_yjs::state_from_value(&note_value(paragraphs, chars), SEED_CLIENT);
        row(&format!("note-{paragraphs}x{chars}"), &note, None, &[]);
    }
    note_variants();
    for (n, front, back) in [(500, 0, 0), (50, 100, 850), (500, 200, 1000), (500, 1, 1)] {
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
    for (n, chars) in [(1, 1), (20, 300), (150, 4000), (150, 1)] {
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

/// The same text can load as many small nodes, one large projected subtree,
/// or a sequence of marked runs. Measure the three separately.
fn note_variants() {
    for (count, width) in [(4000, 1), (4000, 300)] {
        let nested = json!({"type":"blockquote","id":"q","children":note_value(count,width)});
        let state = notes::slate_yjs::state_from_value(&[nested], SEED_CLIENT);
        row(&format!("note-nested-{count}x{width}"), &state, None, &[]);
    }
    let marked: Vec<_> = (0..500)
        .map(|i| {
            let runs: Vec<_> = (0..16)
                .map(|n| {
                    if n % 2 == 0 {
                        json!({"bold":true,"text":"a"})
                    } else {
                        json!({"text":"b"})
                    }
                })
                .collect();
            json!({"type":"p","id":format!("p{i}"),"children":runs})
        })
        .collect();
    row(
        "note-marked-500x16",
        &notes::slate_yjs::state_from_value(&marked, SEED_CLIENT),
        None,
        &[],
    );
    for (rows, per_row) in [(1, 8000), (800, 10)] {
        edited_note(rows, per_row, true);
        edited_note(rows, per_row, false);
    }
}

/// Edit every second character, from right to left so offsets are stable.
/// A delete-only update can split many stored runs while adding no structs.
fn edited_note(rows: usize, per_row: usize, delete: bool) {
    use yrs::{Text, XmlTextRef};
    let base = notes::slate_yjs::state_from_value(&note_value(1, rows * per_row * 2), SEED_CLIENT);
    let doc = Doc::with_options(ydoc::doc_options(0x8123_4567));
    ydoc::replay(&doc, &base, &[] as &[Vec<u8>]).unwrap();
    let root = notes::plate::content_root(&doc.transact()).unwrap();
    let notes::plate::Insert::Element(block) = notes::plate::insert_delta(&root).unwrap()[0].insert
    else {
        panic!("expected a paragraph");
    };
    let field = XmlTextRef::from(block);
    let mut log = Vec::new();
    for batch in (0..rows).rev() {
        let mut txn = doc.transact_mut();
        for i in (0..per_row).rev() {
            let offset = (2 * (batch * per_row + i) + 1) as u32;
            if delete {
                field.remove_range(&mut txn, offset, 1);
            } else {
                field.insert(&mut txn, offset, "z");
            }
        }
        log.push(ydoc::committed_update(txn));
    }
    let op = if delete { "delete" } else { "insert" };
    measure(
        &format!("note-{op}-{rows}x{per_row}"),
        &base,
        None,
        &[],
        &log,
    );
    if rows == 1 {
        let folded = doc
            .transact()
            .encode_state_as_update_v1(&yrs::StateVector::default());
        row(&format!("note-{op}-folded"), &folded, None, &[]);
    }
}
