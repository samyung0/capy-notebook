//! The compare harness (plan §9): every board under `fixtures/` is drawn,
//! and where Done's picture of it lies beside it (`<name>.done.png`, made in
//! the browser), the two are compared pixel by pixel. A pixel counts as the
//! same when every channel is within `CHANNEL` of the reference's, or of a
//! neighbour's within one pixel (anti-aliasing lands either side of an
//! edge); more differing pixels than the fixture's `budget` fail the test,
//! with our picture and a diff written to a temporary folder.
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
use yrs::types::Attrs;
use yrs::updates::decoder::Decode;
use yrs::{
    Any, Array, ArrayRef, Doc, Map, MapPrelim, MapRef, Out, ReadTxn, Text, TextPrelim, Transact,
    TransactionMut, Update,
};

/// The channel difference rounding alone makes.
const CHANNEL: u8 = 2;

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
        map.insert(txn, key, Any::Buffer(bytes.into()));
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

fn close(a: [u8; 4], b: [u8; 4]) -> bool {
    a.iter().zip(b).all(|(x, y)| x.abs_diff(y) <= CHANNEL)
}

/// Pixels that match neither the other picture's pixel nor any of its
/// neighbours within one pixel, looked at from both sides.
fn differing(ours: &[[u8; 4]], theirs: &[[u8; 4]], width: usize, height: usize) -> Vec<bool> {
    let near = |from: &[[u8; 4]], to: &[[u8; 4]], x: usize, y: usize| {
        let pixel = from[y * width + x];
        (y.saturating_sub(1)..=(y + 1).min(height - 1)).any(|ny| {
            (x.saturating_sub(1)..=(x + 1).min(width - 1))
                .any(|nx| close(pixel, to[ny * width + nx]))
        })
    };
    (0..width * height)
        .map(|i| {
            let (x, y) = (i % width, i / width);
            !close(ours[i], theirs[i]) && !(near(ours, theirs, x, y) && near(theirs, ours, x, y))
        })
        .collect()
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
            std::fs::create_dir_all(out).expect("the output folder");
            write_png(
                &out.join(format!("{name}.png")),
                &ours,
                pixmap.width(),
                pixmap.height(),
            );
            let update = doc
                .transact()
                .encode_state_as_update_v1(&yrs::StateVector::default());
            std::fs::write(out.join(format!("{name}.ydoc")), update).expect("written");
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
            failures.push(format!(
                "{name}: {count} pixels differ (budget {budget}); see {}",
                dir.display()
            ));
        }
    }
    assert!(failures.is_empty(), "{}", failures.join("\n"));
}

#[test]
fn the_neighbour_tolerance_forgives_a_shifted_edge() {
    let (white, black) = ([255, 255, 255, 255], [0, 0, 0, 255]);
    let ours = vec![white, black, black, white, white];
    let shifted = vec![white, white, black, black, white];
    assert_eq!(
        differing(&ours, &shifted, 5, 1)
            .iter()
            .filter(|d| **d)
            .count(),
        0
    );
    let missing = vec![white; 5];
    assert_eq!(
        differing(&ours, &missing, 5, 1)
            .iter()
            .filter(|d| **d)
            .count(),
        2
    );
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
