//! Office rooms' capacity cases on real files, seeded by the native engine
//! (`office_service::seed`, the state a source room loads). Edits go through
//! yrs on the engine's own shapes: a story's text with its paragraph marks
//! (DOCX), a sheet's cell map (XLSX), the slide, shape and story maps (PPTX),
//! copied from what the file holds, so a paste carries the file's own runs,
//! attributes and nested maps.
use std::path::{Path, PathBuf};

use office_service::Format;
use yrs::types::text::YChange;
use yrs::{
    Any, Array, ArrayPrelim, ArrayRef, Doc, Map, MapPrelim, MapRef, Out, ReadTxn, Text, TextPrelim,
    TextRef, Transact, TransactionMut,
};

use crate::capacity::case;
use crate::load;

fn repo() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../..")
}

fn seeded(format: Format, path: &str) -> Doc {
    let base = std::fs::read(repo().join(path)).unwrap();
    load(&office_service::seed(format, &base).unwrap(), 1)
}

fn put_in_map(txn: &mut TransactionMut, map: &MapRef, key: &str, value: Out) {
    match value {
        Out::Any(any) => {
            map.insert(txn, key, any);
        }
        Out::YMap(source) => {
            let target = map.insert(txn, key, MapPrelim::default());
            fill_map(txn, &target, &source);
        }
        Out::YArray(source) => {
            let target = map.insert(txn, key, ArrayPrelim::default());
            fill_array(txn, &target, &source);
        }
        Out::YText(source) => {
            let target = map.insert(txn, key, TextPrelim::new(""));
            fill_text(txn, &target, &source, 0, None);
        }
        other => panic!("cannot copy {other:?}"),
    }
}

fn fill_map(txn: &mut TransactionMut, target: &MapRef, source: &MapRef) {
    let entries: Vec<(String, Out)> = source.iter(txn).map(|(k, v)| (k.to_owned(), v)).collect();
    for (key, value) in entries {
        put_in_map(txn, target, &key, value);
    }
}

fn fill_array(txn: &mut TransactionMut, target: &ArrayRef, source: &ArrayRef) {
    let values: Vec<Out> = source.iter(txn).collect();
    for (at, value) in values.into_iter().enumerate() {
        let at = at as u32;
        match value {
            Out::Any(any) => {
                target.insert(txn, at, any);
            }
            Out::YMap(source) => {
                let map = target.insert(txn, at, MapPrelim::default());
                fill_map(txn, &map, &source);
            }
            Out::YArray(source) => {
                let array = target.insert(txn, at, ArrayPrelim::default());
                fill_array(txn, &array, &source);
            }
            Out::YText(source) => {
                let text = target.insert(txn, at, TextPrelim::new(""));
                fill_text(txn, &text, &source, 0, None);
            }
            other => panic!("cannot copy {other:?}"),
        }
    }
}

/// Copies `source`'s chunks (its first `chunks` of them, or all) into
/// `target` at `at`, attributes and embedded maps included.
fn fill_text(
    txn: &mut TransactionMut,
    target: &TextRef,
    source: &TextRef,
    mut at: u32,
    chunks: Option<usize>,
) {
    let mut diff = source.diff(txn, YChange::identity);
    if let Some(chunks) = chunks {
        diff.truncate(chunks);
    }
    for chunk in diff {
        let attrs = chunk.attributes.map(|attrs| *attrs).unwrap_or_default();
        match chunk.insert {
            Out::Any(Any::String(text)) => {
                target.insert_with_attributes(txn, at, &text, attrs);
                at += text.encode_utf16().count() as u32;
            }
            Out::YMap(source) => {
                let embed: MapRef =
                    target.insert_embed_with_attributes(txn, at, MapPrelim::default(), attrs);
                fill_map(txn, &embed, &source);
                at += 1;
            }
            Out::Any(any) => {
                target.insert_embed_with_attributes(txn, at, any, attrs);
                at += 1;
            }
            other => panic!("cannot copy {other:?}"),
        }
    }
}

/// The longest text under the root map `root`.
fn longest_text<T: ReadTxn>(txn: &T, root: &str) -> TextRef {
    let map = txn.get_map(root).unwrap();
    map.iter(txn)
        .filter_map(|(_, value)| match value {
            Out::YText(text) => Some(text),
            _ => None,
        })
        .max_by_key(|text| text.len(txn))
        .unwrap()
}

fn summary(name: &str, doc: &Doc) {
    println!(
        "depth  {name}: deepest type {}",
        crate::capacity::deepest(doc)
    );
    let txn = doc.transact();
    // A loaded document's roots are untyped until read as one.
    let roots: Vec<String> = txn
        .root_refs()
        .map(|(name, _)| format!("{name} ({} keys)", txn.get_map(name).unwrap().len(&txn)))
        .collect();
    let state = whole_len(doc);
    println!("office {name}: {state} B state; {}", roots.join(", "));
}

fn whole_len(doc: &Doc) -> usize {
    crate::whole(doc).len()
}

fn docx(path: &str) {
    let room = seeded(Format::Docx, path);
    summary(path, &room);
    let body_len = longest_text(&room.transact(), "stories").len(&room.transact());
    for count in [100, 1_000, 5_000] {
        case(
            "docx",
            &format!("replace-all {count} places, body of {body_len} ({path})"),
            &room,
            |w| {
                let body = longest_text(&w.transact(), "stories");
                let mut txn = w.transact_mut();
                crate::capacity::replace_all(&mut txn, &body, 0, count);
            },
        );
    }
    case(
        "docx",
        &format!("delete half the body ({path})"),
        &room,
        |w| {
            let body = longest_text(&w.transact(), "stories");
            let len = body.len(&w.transact());
            body.remove_range(&mut w.transact_mut(), len / 4, len / 2);
        },
    );
    for chunks in [200, 2_000] {
        case(
            "docx",
            &format!("paste the body's first {chunks} runs and marks ({path})"),
            &room,
            |w| {
                let body = longest_text(&w.transact(), "stories");
                let mut txn = w.transact_mut();
                let at = body.len(&txn) / 2;
                fill_text(&mut txn, &body, &body.clone(), at, Some(chunks));
            },
        );
    }
}

/// The cell contents (`row:col` to a value) of the sheet with the lowest key,
/// the map the engine writes a cell edit to over the file's own cells. By
/// key, as each copy of a room lists its map in its own order.
fn contents<T: ReadTxn>(txn: &T) -> MapRef {
    let sheets = txn.get_map("xlsx:sheets").unwrap();
    let Some((_, Out::YMap(sheet))) = sheets.iter(txn).min_by(|a, b| a.0.cmp(b.0)) else {
        panic!("no sheet");
    };
    match sheet.get(txn, "contents") {
        Some(Out::YMap(contents)) => contents,
        other => panic!("no contents: {other:?}"),
    }
}

/// `count` cells ten columns wide from row `row`, numbers as the engine
/// writes a typed value (`[0, value]`), or a formula's (`[1, text, value]`).
fn put_cells(txn: &mut TransactionMut, map: &MapRef, row: u32, count: u32, formula: bool) {
    for k in 0..count {
        let key = format!("{}:{}", row + k / 10, k % 10);
        let value: Any = if formula {
            vec![
                Any::BigInt(1),
                Any::from(format!("=A{}*2", k / 10 + 1)),
                Any::from(k as f64),
            ]
            .into()
        } else {
            vec![Any::BigInt(0), Any::from(k as f64 * 1.5)].into()
        };
        map.insert(txn, key, value);
    }
}

fn xlsx(path: &str) {
    let room = seeded(Format::Xlsx, path);
    summary(path, &room);
    for count in [1_000, 10_000, 50_000, 200_000] {
        case(
            "xlsx",
            &format!("paste {count} cells ({path})"),
            &room,
            |w| {
                let map = contents(&w.transact());
                put_cells(&mut w.transact_mut(), &map, 0, count, false);
            },
        );
    }
    let filled = load(&crate::whole(&room), 1);
    let map = contents(&filled.transact());
    put_cells(&mut filled.transact_mut(), &map, 0, 50_000, false);
    for count in [10_000, 50_000] {
        case(
            "xlsx",
            &format!("overwrite {count} of 50,000 cells with formulas ({path})"),
            &filled,
            |w| {
                let map = contents(&w.transact());
                put_cells(&mut w.transact_mut(), &map, 0, count, true);
            },
        );
    }
    case(
        "xlsx",
        &format!("clear 50,000 cells ({path})"),
        &filled,
        |w| {
            let map = contents(&w.transact());
            let keys: Vec<String> = map.keys(&w.transact()).map(str::to_owned).collect();
            let mut txn = w.transact_mut();
            for key in keys {
                map.remove(&mut txn, &key);
            }
        },
    );
}

/// `share` of the entries of each PPTX map root copied under new keys, or
/// removed.
fn pptx_maps(w: &Doc, share: f64, copy: bool) {
    let roots: Vec<MapRef> = {
        let txn = w.transact();
        ["pptx:slides", "pptx:shapes", "pptx:stories"]
            .into_iter()
            .filter_map(|name| txn.get_map(name))
            .collect()
    };
    for map in roots {
        let entries: Vec<(String, Out)> = {
            let txn = w.transact();
            let len = map.len(&txn) as f64;
            map.iter(&txn)
                .take((len * share).ceil() as usize)
                .map(|(k, v)| (k.to_owned(), v))
                .collect()
        };
        let mut txn = w.transact_mut();
        for (key, value) in entries {
            if copy {
                put_in_map(&mut txn, &map, &format!("{key}~copy"), value);
            } else {
                map.remove(&mut txn, &key);
            }
        }
    }
}

fn pptx(path: &str) {
    let room = seeded(Format::Pptx, path);
    summary(path, &room);
    case(
        "pptx",
        &format!("paste 80% of the slides again ({path})"),
        &room,
        |w| pptx_maps(w, 0.8, true),
    );
    case(
        "pptx",
        &format!("delete 40% of the slides ({path})"),
        &room,
        |w| pptx_maps(w, 0.4, false),
    );
}

/// The deepest type each Office fixture seeds.
fn depths() {
    let fixtures = [
        "vendor/betteroffice/poc/fixtures",
        "vendor/betteroffice/crates/office-service/tests/fixtures",
        "vendor/betteroffice/crates/pptx-render/tests/fixtures",
        "vendor/betteroffice/crates/pptx-edit/tests/fixtures",
        "vendor/betteroffice/crates/docx-edit/tests/fixtures",
        "vendor/betteroffice/crates/betteroffice-xlsx/tests/fixtures/storage",
        "e2e/fixtures/files",
        "bench/editor/fixtures/office",
    ];
    let mut files = Vec::new();
    let mut dirs: Vec<PathBuf> = fixtures.iter().map(|dir| repo().join(dir)).collect();
    while let Some(dir) = dirs.pop() {
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_dir() {
                dirs.push(path);
            } else {
                files.push(path);
            }
        }
    }
    let mut deepest: Vec<(u32, String)> = Vec::new();
    for (format, extension) in [
        (Format::Docx, "docx"),
        (Format::Xlsx, "xlsx"),
        (Format::Pptx, "pptx"),
    ] {
        let (mut most, mut seeded, mut failed) = (0, 0, 0);
        for path in files
            .iter()
            .filter(|path| path.extension().is_some_and(|e| e == extension))
        {
            let base = std::fs::read(path).unwrap();
            match office_service::seed(format, &base) {
                Ok(state) => {
                    seeded += 1;
                    let depth = crate::capacity::deepest(&load(&state, 1));
                    most = most.max(depth);
                    deepest.push((depth, path.display().to_string()));
                }
                Err(_) => failed += 1,
            }
        }
        println!(
            "depth  {extension}: {seeded} files seeded ({failed} refused by the engine), deepest type {most}"
        );
    }
    deepest.sort();
    for (depth, path) in deepest.iter().rev().take(3) {
        println!("depth    {depth} {path}");
    }
}

pub fn run() {
    depths();
    for path in [
        "bench/editor/fixtures/office/long-handbook.docx",
        "vendor/betteroffice/poc/fixtures/book-30p.docx",
        "e2e/fixtures/files/rich-content/exchange-plan.docx",
    ] {
        docx(path);
    }
    for path in [
        "bench/editor/fixtures/office/rows-50k.xlsx",
        "bench/editor/fixtures/office/large-gradebook.xlsx",
    ] {
        xlsx(path);
    }
    for path in [
        "vendor/betteroffice/poc/fixtures/deck-50.pptx",
        "vendor/betteroffice/poc/fixtures/lecture.pptx",
    ] {
        pptx(path);
    }
}
