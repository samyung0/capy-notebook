//! A room's load replays its stored base and every row after it in one
//! transaction (`ydoc::Stored::replay`). Each deleted or collected struct of
//! the base adds a range to the transaction's deleted ids, so whatever each
//! row's apply does with those ids is paid once per row. The base here is one
//! text of client 1 with every other unit deleted (`runs` deleted runs); the
//! rows are 1,000 updates of client 2, each typing one character, or each
//! deleting one unit of the base's (an id below the base's deleted runs). Each
//! line: the case, then the median over the repeats of the base's apply, the
//! rows' apply and the commit, in milliseconds.
use std::time::Instant;

use yrs::encoding::write::Write;
use yrs::updates::decoder::Decode;
use yrs::{ClientID, Doc, OffsetKind, Options, ReadTxn, StateVector, Text, Transact, Update};

const ROWS: usize = 1_000;
const REPEATS: usize = 7;

fn doc(client: u64) -> Doc {
    let mut options = Options::with_client_id(ClientID::new(client));
    options.offset_kind = OffsetKind::Utf16;
    options.cleanup_formatting = false;
    Doc::with_options(options)
}

fn apply(doc: &Doc, update: &[u8]) {
    doc.transact_mut()
        .apply_update(Update::decode_v1(update).unwrap())
        .unwrap();
}

/// A state with one text of `2 * runs + 2` units of client 1, every other
/// unit deleted.
fn base(runs: u32) -> Vec<u8> {
    let writer = doc(1);
    let text = writer.get_or_insert_text("content");
    text.insert(
        &mut writer.transact_mut(),
        0,
        &"ab".repeat(runs as usize + 1),
    );
    let room = doc(3);
    apply(
        &room,
        &writer
            .transact()
            .encode_state_as_update_v1(&StateVector::default()),
    );
    // An update of no structs deleting units 1, 3, 5 and on of client 1.
    let mut deletions = vec![0u8, 1];
    deletions.write_var(1u64);
    deletions.write_var(runs);
    for run in 0..runs {
        deletions.write_var(2 * run + 1);
        deletions.write_var(1u32);
    }
    apply(&room, &deletions);
    room.transact()
        .encode_state_as_update_v1(&StateVector::default())
}

/// What a peer of client 2 sends per transaction, each made by `edit`.
fn rows(
    base: &[u8],
    edit: impl Fn(&mut yrs::TransactionMut, &yrs::TextRef, usize),
) -> Vec<Vec<u8>> {
    let writer = doc(2);
    apply(&writer, base);
    let text = writer.get_or_insert_text("content");
    (0..ROWS)
        .map(|row| {
            let mut txn = writer.transact_mut();
            edit(&mut txn, &text, row);
            txn.encode_update_v1()
        })
        .collect()
}

fn median(mut samples: Vec<f64>) -> f64 {
    samples.sort_by(f64::total_cmp);
    samples[samples.len() / 2]
}

fn millis(started: Instant) -> f64 {
    started.elapsed().as_secs_f64() * 1e3
}

/// The load as a room runs it, or with one transaction per row.
fn load(name: &str, base: &[u8], rows: &[Vec<u8>], one_transaction: bool) {
    let (mut based, mut applied, mut committed) = (Vec::new(), Vec::new(), Vec::new());
    for _ in 0..REPEATS {
        let room = doc(9);
        let base = Update::decode_v1(base).unwrap();
        let rows: Vec<Update> = rows
            .iter()
            .map(|row| Update::decode_v1(row).unwrap())
            .collect();
        let mut txn = room.transact_mut();
        let started = Instant::now();
        txn.apply_update(base).unwrap();
        based.push(millis(started));
        let started = Instant::now();
        if one_transaction {
            for row in rows {
                txn.apply_update(row).unwrap();
            }
        } else {
            drop(txn);
            for row in rows {
                room.transact_mut().apply_update(row).unwrap();
            }
            txn = room.transact_mut();
        }
        applied.push(millis(started));
        assert!(txn.store().pending_update().is_none() && txn.store().pending_ds().is_none());
        let started = Instant::now();
        drop(txn);
        committed.push(millis(started));
    }
    println!(
        "{name:62} base {:8.1}  rows {:8.1}  commit {:8.1}",
        median(based),
        median(applied),
        median(committed)
    );
}

fn main() {
    for runs in [20_000u32, 100_000] {
        let state = base(runs);
        let typing = rows(&state, |txn, text, _| text.insert(txn, 0, "x"));
        load(
            &format!("{runs} deleted runs, 1,000 rows typing, one transaction"),
            &state,
            &typing,
            true,
        );
        load(
            &format!("{runs} deleted runs, 1,000 rows typing, a transaction each"),
            &state,
            &typing,
            false,
        );
        // Unit 2k of client 1 sits at index k while the base's units before it
        // stand; from the end down, so each row deletes below the last.
        let step = (runs as usize + 1) / ROWS;
        let deleting = rows(&state, |txn, text, row| {
            text.remove_range(txn, (runs as usize - row * step) as u32, 1)
        });
        load(
            &format!("{runs} deleted runs, 1,000 rows deleting base units, one transaction"),
            &state,
            &deleting,
            true,
        );
    }
}
