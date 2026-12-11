//! The compare harness (plan §9): every board under `fixtures/` is drawn,
//! and where Done's picture of it lies beside it (`<name>.done.png`, made in
//! the browser by `pnpm run gen:picture-references`, scripts/references.ts),
//! the two are compared pixel by pixel after a one-pixel tolerance for
//! anti-aliasing ([differing]); more differing pixels than the fixture's
//! `budget` fail the test, with our picture and a diff (differing pixels red
//! over the faded reference) written to a temporary folder. Every compared
//! fixture's count is printed (`--nocapture`).
//!
//! A fixture is JSON: the board built on the editor's own first state
//! (collab's `board-first-state.bin`):
//!
//! ```json
//! { "budget": 0, "area": [0, 0],
//!   "elements": [{ "id": "s", "type": "shape", "index": "a1", "xywh": "[0,0,100,100]",
//!                  "text": { "$text": "Hi" } }],
//!   "blocks": [{ "id": "p", "flavour": "affine:image", "parent": "surface",
//!                "props": { "xywh": "[0,0,40,40]", "index": "a2", "sourceId": "dot" } }],
//!   "images": { "dot": "dot.png" } }
//! ```
//!
//! Element values are JSON, but `{"$text": "…"}` (or `[[run, {formats}], …]`)
//! is a Y.Text, `{"$points": [[x, y, pressure?], …]}` stored stroke points
//! and `{"$map": {…}}` a Y.Map. A block's `parent` is `surface`, another
//! block's id (a note's blocks, listed after it) or else the page.
//! `PICTURE_OUT=<dir>` writes every picture
//! there, and each board as a Yjs update (`<name>.ydoc`) for the browser's
//! reference script.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use picture::{Fonts, Pixmap};
use serde_json::Value;
use yrs::block::{ItemContent, Prelim, Unused};
use yrs::branch::BranchPtr;
use yrs::types::Attrs;
use yrs::updates::decoder::Decode;
use yrs::{
    Any, Array, ArrayRef, Doc, Map, MapPrelim, MapRef, Out, ReadTxn, Text, TextPrelim, Transact,
    TransactionMut, Update,
};

/// The channel difference rounding alone makes.
const CHANNEL: i32 = 2;
/// The share of an edge's contrast its anti-aliasing may differ by: Skia in
/// Chrome and tiny-skia cover a thin line's or a glyph's edge pixels up to an
/// eighth apart.
const COVERAGE: i32 = 8;
/// The squares the worst places are counted in, in pixels.
const TILE: usize = 32;

const FIRST_STATE: &[u8] = include_bytes!("../../server/fixtures/board-first-state.bin");

fn fixtures() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("fixtures")
}

fn json_any(value: &Value) -> Any {
    Any::from_json(&value.to_string()).expect("JSON is a Yjs value")
}

fn block(txn: &TransactionMut, root: &MapRef, id: &str) -> MapRef {
    match root.get(txn, id) {
        Some(Out::YMap(map)) => map,
        _ => panic!("no block {id}"),
    }
}

fn flavour_of(txn: &TransactionMut, root: &MapRef, flavour: &str) -> String {
    root.iter(txn)
        .find_map(|(id, out)| match out {
            Out::YMap(map) => match map.get(txn, "sys:flavour") {
                Some(Out::Any(Any::String(found))) if &*found == flavour => Some(id.to_owned()),
                _ => None,
            },
            _ => None,
        })
        .unwrap_or_else(|| panic!("no {flavour}"))
}

/// Bytes as the browser stores a stroke's points: Yjs binary content, not a
/// buffer inside a plain value (which the board's rules refuse).
struct Binary(Vec<u8>);

impl Prelim for Binary {
    type Return = Unused;

    fn into_content(self, _: &mut TransactionMut) -> (ItemContent, Option<Self>) {
        (ItemContent::Binary(self.0), None)
    }

    fn integrate(self, _: &mut TransactionMut, _: BranchPtr) {}
}

/// Writes one value into a map: plain JSON, or a Yjs type when marked.
fn put(txn: &mut TransactionMut, map: &MapRef, key: &str, value: &Value) {
    if let Some(text) = value.get("$text") {
        let target = map.insert(txn, key, TextPrelim::new(""));
        let runs: Vec<(String, Attrs)> = match text {
            Value::String(text) => vec![(text.clone(), Attrs::new())],
            Value::Array(runs) => runs
                .iter()
                .map(|run| {
                    let formats = run[1]
                        .as_object()
                        .expect("a run's formats")
                        .iter()
                        .map(|(name, value)| (Arc::from(name.as_str()), json_any(value)))
                        .collect();
                    (run[0].as_str().expect("a run's text").to_owned(), formats)
                })
                .collect(),
            _ => panic!("$text is a string or runs"),
        };
        let mut at = 0;
        for (run, formats) in runs {
            target.insert_with_attributes(txn, at, &run, formats);
            at += run.encode_utf16().count() as u32;
        }
    } else if let Some(points) = value.get("$points") {
        let points = points.as_array().expect("$points is a list");
        let stride = points.first().and_then(Value::as_array).map_or(2, Vec::len);
        let mut bytes = vec![stride as u8, 0, 0, 0];
        for point in points {
            for n in point.as_array().expect("a point") {
                bytes.extend((n.as_f64().expect("a number") as f32).to_le_bytes());
            }
        }
        map.insert(txn, key, Binary(bytes));
    } else if let Some(entries) = value.get("$map").and_then(Value::as_object) {
        let target = map.insert(txn, key, MapPrelim::default());
        for (name, entry) in entries {
            put(txn, &target, name, entry);
        }
    } else {
        map.insert(txn, key, json_any(value));
    }
}

/// The fixture's board on the editor's first state.
fn board(fixture: &Value) -> Doc {
    let doc = Doc::new();
    {
        let mut txn = doc.transact_mut();
        txn.apply_update(Update::decode_v1(FIRST_STATE).expect("the first state"))
            .expect("the first state applies");
        let root = txn.get_map("blocks").expect("blocks");
        let page = flavour_of(&txn, &root, "affine:page");
        let surface = flavour_of(&txn, &root, "affine:surface");
        if let Some(area) = fixture.get("area") {
            block(&txn, &root, &page).insert(&mut txn, "prop:area", json_any(area));
        }
        let surface_block = block(&txn, &root, &surface);
        let elements = match surface_block.get(&txn, "prop:elements") {
            Some(Out::YMap(boxed)) => match boxed.get(&txn, "value") {
                Some(Out::YMap(elements)) => elements,
                _ => panic!("no element map"),
            },
            _ => panic!("no element map"),
        };
        for element in fixture["elements"].as_array().into_iter().flatten() {
            let id = element["id"].as_str().expect("an element id");
            let map = elements.insert(&mut txn, id, MapPrelim::default());
            for (key, value) in element.as_object().expect("an element") {
                put(&mut txn, &map, key, value);
            }
        }
        for added in fixture["blocks"].as_array().into_iter().flatten() {
            let id = added["id"].as_str().expect("a block id");
            let map = root.insert(&mut txn, id, MapPrelim::default());
            map.insert(&mut txn, "sys:id", id);
            map.insert(
                &mut txn,
                "sys:flavour",
                added["flavour"].as_str().expect("a flavour"),
            );
            map.insert(&mut txn, "sys:version", 1);
            map.insert(&mut txn, "sys:children", yrs::ArrayPrelim::default());
            for (key, value) in added["props"].as_object().into_iter().flatten() {
                put(&mut txn, &map, &format!("prop:{key}"), value);
            }
            let parent = match added["parent"].as_str() {
                Some("surface") => surface.as_str(),
                Some(id) if root.contains_key(&txn, id) => id,
                _ => page.as_str(),
            };
            let children: ArrayRef = match block(&txn, &root, parent).get(&txn, "sys:children") {
                Some(Out::YArray(children)) => children,
                _ => panic!("no children"),
            };
            children.push_back(&mut txn, id);
        }
    }
    doc
}

fn rgba(pixmap: &Pixmap) -> Vec<[u8; 4]> {
    pixmap
        .pixels()
        .iter()
        .map(|pixel| {
            let c = pixel.demultiply();
            [c.red(), c.green(), c.blue(), c.alpha()]
        })
        .collect()
}

/// Pixels one picture can't explain from the other within one pixel, looked
/// at from both sides: a channel outside the range the other picture's 3×3
/// neighbourhood spans, widened by `CHANNEL` and by `1/COVERAGE` of that range.
/// An edge a pixel over, or drawn a few coverage steps apart, passes; a line
/// or glyph that is missing, moved further or another colour does not.
fn differing(ours: &[[u8; 4]], theirs: &[[u8; 4]], width: usize, height: usize) -> Vec<bool> {
    let outside = |from: &[[u8; 4]], to: &[[u8; 4]], x: usize, y: usize| {
        let pixel = from[y * width + x];
        (0..4).any(|c| {
            let (mut lo, mut hi) = (i32::from(u8::MAX), 0);
            for ny in y.saturating_sub(1)..=(y + 1).min(height - 1) {
                for nx in x.saturating_sub(1)..=(x + 1).min(width - 1) {
                    let v = i32::from(to[ny * width + nx][c]);
                    (lo, hi) = (lo.min(v), hi.max(v));
                }
            }
            let slack = CHANNEL + (hi - lo) / COVERAGE;
            let v = i32::from(pixel[c]);
            v < lo - slack || v > hi + slack
        })
    };
    (0..width * height)
        .map(|i| {
            let (x, y) = (i % width, i / width);
            let same = ours[i]
                .iter()
                .zip(theirs[i])
                .all(|(a, b)| i32::from(a.abs_diff(b)) <= CHANNEL);
            !same && (outside(ours, theirs, x, y) || outside(theirs, ours, x, y))
        })
        .collect()
}

/// The three `TILE` squares with the most differing pixels, for the report.
fn worst_places(diff: &[bool], width: usize) -> String {
    let mut tiles: HashMap<(usize, usize), usize> = HashMap::new();
    for (i, _) in diff.iter().enumerate().filter(|(_, d)| **d) {
        *tiles
            .entry((i % width / TILE, i / width / TILE))
            .or_default() += 1;
    }
    let mut tiles: Vec<_> = tiles.into_iter().collect();
    tiles.sort_by(|a, b| b.1.cmp(&a.1).then(a.0.cmp(&b.0)));
    tiles
        .iter()
        .take(3)
        .map(|((x, y), n)| format!("{n} at x {}, y {}", x * TILE, y * TILE))
        .collect::<Vec<_>>()
        .join("; ")
}

fn write_png(path: &Path, pixels: &[[u8; 4]], width: u32, height: u32) {
    image::RgbaImage::from_raw(width, height, pixels.concat())
        .expect("whole pixels")
        .save(path)
        .expect("written");
}

#[test]
fn fixtures_draw_as_done() {
    let fonts = Fonts::load().expect("fonts");
    let out = std::env::var_os("PICTURE_OUT").map(PathBuf::from);
    let mut failures = Vec::new();
    let mut names: Vec<PathBuf> = std::fs::read_dir(fixtures())
        .expect("fixtures")
        .map(|entry| entry.expect("an entry").path())
        .filter(|path| path.extension().is_some_and(|ext| ext == "json"))
        .collect();
    names.sort();
    assert!(!names.is_empty(), "no fixtures");
    for path in names {
        let name = path
            .file_stem()
            .expect("a name")
            .to_string_lossy()
            .into_owned();
        let fixture: Value =
            serde_json::from_slice(&std::fs::read(&path).expect("read")).expect("JSON");
        let doc = board(&fixture);
        let images: HashMap<String, Vec<u8>> = fixture["images"]
            .as_object()
            .into_iter()
            .flatten()
            .map(|(id, file)| {
                let file = fixtures().join(file.as_str().expect("an image file"));
                (id.clone(), std::fs::read(file).expect("the image"))
            })
            .collect();
        // The board first, so the browser's reference can be taken of one
        // the renderer refuses.
        if let Some(out) = &out {
            std::fs::create_dir_all(out).expect("the output folder");
            let update = doc
                .transact()
                .encode_state_as_update_v1(&yrs::StateVector::default());
            std::fs::write(out.join(format!("{name}.ydoc")), update).expect("written");
        }
        let pixmap = picture::render(&doc, &images, &fonts)
            .unwrap_or_else(|refusal| panic!("{name}: {refusal}"));
        let picture = picture::draw(&doc, &images, &fonts)
            .unwrap_or_else(|refusal| panic!("{name}: {refusal}"));
        assert_eq!(
            (picture.width, picture.height),
            (pixmap.width(), pixmap.height())
        );
        let ours = rgba(&pixmap);
        if let Some(out) = &out {
            write_png(
                &out.join(format!("{name}.png")),
                &ours,
                pixmap.width(),
                pixmap.height(),
            );
        }
        let reference = path.with_file_name(format!("{name}.done.png"));
        if !reference.exists() {
            continue;
        }
        let theirs = image::open(&reference).expect("the reference").into_rgba8();
        let (width, height) = (pixmap.width() as usize, pixmap.height() as usize);
        if theirs.dimensions() != (pixmap.width(), pixmap.height()) {
            failures.push(format!(
                "{name}: {:?} against {width}×{height}",
                theirs.dimensions()
            ));
            continue;
        }
        let theirs: Vec<[u8; 4]> = theirs.pixels().map(|pixel| pixel.0).collect();
        let diff = differing(&ours, &theirs, width, height);
        let count = diff.iter().filter(|d| **d).count();
        let budget = fixture["budget"].as_u64().unwrap_or(0) as usize;
        let report = format!(
            "{name}: {count} pixels differ ({:.3}%, budget {budget}), most {}",
            100.0 * count as f64 / diff.len() as f64,
            worst_places(&diff, width),
        );
        eprintln!("{report}");
        if count > budget {
            let dir = std::env::temp_dir().join("picture-compare");
            std::fs::create_dir_all(&dir).expect("the diff folder");
            let marked: Vec<[u8; 4]> = diff
                .iter()
                .zip(&theirs)
                .map(|(d, t)| {
                    if *d {
                        [255, 0, 0, 255]
                    } else {
                        [t[0] / 3 + 170, t[1] / 3 + 170, t[2] / 3 + 170, 255]
                    }
                })
                .collect();
            write_png(
                &dir.join(format!("{name}.ours.png")),
                &ours,
                pixmap.width(),
                pixmap.height(),
            );
            write_png(
                &dir.join(format!("{name}.diff.png")),
                &marked,
                pixmap.width(),
                pixmap.height(),
            );
            failures.push(format!("{report}; see {}", dir.display()));
        }
    }
    assert!(failures.is_empty(), "{}", failures.join("\n"));
}

#[test]
fn the_tolerance_forgives_anti_aliasing_only() {
    let grey = |v: u8| [v, v, v, 255];
    let count =
        |a: &[[u8; 4]], b: &[[u8; 4]]| differing(a, b, a.len(), 1).iter().filter(|d| **d).count();
    let ours = [grey(255), grey(0), grey(0), grey(255), grey(255)];
    // The same edge a pixel over.
    let shifted = [grey(255), grey(255), grey(0), grey(0), grey(255)];
    assert_eq!(count(&ours, &shifted), 0);
    // A plane's axis as Chrome and tiny-skia cover it.
    let chrome = [grey(255), grey(210), grey(117), grey(255)];
    let tiny = [grey(255), grey(215), grey(111), grey(255)];
    assert_eq!(count(&chrome, &tiny), 0);
    // A line that isn't there.
    assert_eq!(count(&ours, &[grey(255); 5]), 2);
}

#[test]
fn kinds_not_drawn_yet_are_refused_by_name() {
    let fonts = Fonts::load().expect("fonts");
    let fixture = serde_json::json!({ "elements": [
        { "id": "m", "type": "mindmap", "index": "a1", "xywh": "[0,0,10,10]" }
    ] });
    let refusal = picture::draw(&board(&fixture), &HashMap::new(), &fonts).unwrap_err();
    assert_eq!(
        refusal,
        picture::Refusal::Unsupported("mindmap elements".into())
    );
}

/// A picture whose file the decoders can't read draws as one whose file is
/// gone, Done's placeholder, on the board and in a note, never a refusal
/// (Epo 2026-12-11: uploads are not checked against the renderer's
/// decoders). Fails if an unreadable file refuses the board or draws
/// anything but the placeholder.
#[test]
fn an_unreadable_picture_draws_as_a_missing_one() {
    let fonts = Fonts::load().expect("fonts");
    let style = serde_json::json!({ "$map": { "style": { "$map": {
        "borderRadius": 8, "borderSize": 4, "borderStyle": "none", "shadowType": ""
    } } } });
    let fixture = serde_json::json!({ "blocks": [
        { "id": "pic", "flavour": "affine:image", "parent": "surface",
          "props": { "xywh": "[100,100,480,360]", "index": "a1", "sourceId": "photo" } },
        { "id": "card", "flavour": "affine:note", "parent": "page",
          "props": { "xywh": "[700,100,400,100]", "index": "a2", "displayMode": "edgeless",
                     "edgeless": style } },
        { "id": "inner", "flavour": "affine:image", "parent": "card",
          "props": { "sourceId": "photo", "width": 120, "height": 90 } },
    ] });
    let doc = board(&fixture);
    let files = |file: &[u8]| HashMap::from([("photo".to_owned(), file.to_vec())]);
    let missing = picture::render(&doc, &HashMap::new(), &fonts).expect("drawn as missing");
    let unreadable = files(b"not a picture");
    let drawn = picture::render(&doc, &unreadable, &fonts).expect("drawn, not refused");
    assert!(
        drawn.data() == missing.data(),
        "an unreadable picture draws the placeholder"
    );
    picture::draw(&doc, &unreadable, &fonts).expect("encoded");
    let checks = std::fs::read(fixtures().join("checks.png")).expect("the checks");
    let shown = picture::render(&doc, &files(&checks), &fonts).expect("drawn");
    assert!(
        shown.data() != missing.data(),
        "a readable picture is drawn"
    );
}
