//! The compare harness (plan §9): every board under `fixtures/` is drawn and
//! checked two ways.
//!
//! * Against Done's picture of it, where one lies beside it
//!   (`<name>.done.png`, made in the browser by `pnpm run
//!   gen:picture-references`, scripts/references.ts): the two are compared
//!   pixel by pixel after a one-pixel tolerance for anti-aliasing
//!   ([differing]), and more differing pixels than the fixture's `budget`
//!   fail. The tolerance forgives Chrome's and tiny-skia's edges, and with
//!   them a line a fraction of a pixel wider or further over.
//! * Against the picture kept for it (`<name>.drawn.png`, our own, written
//!   by `PICTURE_KEEP=1`): a pixel whose channel moved more than rounding
//!   does counts, with no tolerance for place ([against_kept]), so a stroke
//!   a unit thinner, a shape a unit over, a corner rounded or one glyph
//!   changed fails (review 2026-12-11, I6). A change meant to move pixels
//!   keeps its new pictures and their counts as budgets.
//!
//! A failure writes our picture and a diff (differing pixels red over the
//! faded reference) to a temporary folder. Every compared fixture's count is
//! printed (`--nocapture`).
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
/// The pixels our picture may move from the one kept for its fixture: none
/// by our own hand, a few where another machine's maths library rounds a
/// sine or a root the other way at a pixel's edge. A fixture's Done budget
/// is its count plus this, as a picture that stays within its kept one moves
/// that count by this at most.
const KEPT_BUDGET: usize = 16;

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

/// Our picture against the one kept for the fixture (`<name>.drawn.png`):
/// the pixels where a channel moved more than rounding does ([CHANNEL]),
/// past [KEPT_BUDGET], fail, with a diff written as a Done failure's is.
fn against_kept(name: &str, kept: &Path, ours: &[[u8; 4]], width: u32) -> Result<(), String> {
    let Ok(kept) = image::open(kept) else {
        return Err(format!(
            "{name}: no kept picture; PICTURE_KEEP=1 writes {}",
            kept.display()
        ));
    };
    let kept = kept.into_rgba8();
    let height = ours.len() as u32 / width;
    if kept.dimensions() != (width, height) {
        return Err(format!(
            "{name}: kept {:?} against {width}×{height}",
            kept.dimensions()
        ));
    }
    let diff: Vec<bool> = kept
        .pixels()
        .zip(ours)
        .map(|(k, o)| {
            k.0.iter()
                .zip(o)
                .any(|(a, b)| i32::from(a.abs_diff(*b)) > CHANNEL)
        })
        .collect();
    let count = diff.iter().filter(|d| **d).count();
    if count <= KEPT_BUDGET {
        return Ok(());
    }
    let dir = std::env::temp_dir().join("picture-compare");
    std::fs::create_dir_all(&dir).expect("the diff folder");
    let marked: Vec<[u8; 4]> = diff
        .iter()
        .zip(kept.pixels())
        .map(|(d, k)| {
            if *d {
                [255, 0, 0, 255]
            } else {
                [k[0] / 3 + 170, k[1] / 3 + 170, k[2] / 3 + 170, 255]
            }
        })
        .collect();
    write_png(
        &dir.join(format!("{name}.kept-diff.png")),
        &marked,
        width,
        height,
    );
    write_png(&dir.join(format!("{name}.ours.png")), ours, width, height);
    Err(format!(
        "{name}: {count} pixels moved from its kept picture (budget {KEPT_BUDGET}), most {}; \
         see {}; PICTURE_KEEP=1 keeps the new one when the change is meant",
        worst_places(&diff, width as usize),
        dir.display()
    ))
}

/// A fixture's picture files, by id.
fn images_of(fixture: &Value) -> HashMap<String, Vec<u8>> {
    fixture["images"]
        .as_object()
        .into_iter()
        .flatten()
        .map(|(id, file)| {
            let file = fixtures().join(file.as_str().expect("an image file"));
            (id.clone(), std::fs::read(file).expect("the image"))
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
    let keep = std::env::var_os("PICTURE_KEEP").is_some();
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
        let images = images_of(&fixture);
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
        let kept = path.with_file_name(format!("{name}.drawn.png"));
        if keep {
            write_png(&kept, &ours, pixmap.width(), pixmap.height());
        } else if let Err(failure) = against_kept(&name, &kept, &ours, pixmap.width()) {
            failures.push(failure);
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

/// A compact note on a blue rectangle covers the pixels drawImage covers,
/// its edges rounded, and fills them: at 49/120 density, edges at 10.82 and
/// 91.26 cover pixels 11 to 90, and edges at 10.29 and 90.73 cover 10 to 90,
/// whose first pixel is only part inside the box. Neither neighbour is
/// painted over, and the edge pixels take the note's own fill, never a
/// lighter rim of the copy's white.
#[test]
fn compact_note_covers_only_its_rounded_pixels() {
    let fonts = Fonts::load().unwrap();
    for (x, first, last) in [("26.5", 11, 90), ("25.2", 10, 90)] {
        let fixture = serde_json::json!({
            "elements": [{
                "id": "blue", "type": "shape", "shapeType": "rect", "index": "a1",
                "seed": 7, "xywh": "[0,0,300,200]", "shapeStyle": "General",
                "rotate": 0, "strokeWidth": 2, "strokeStyle": "solid", "strokeColor": "#0000ff",
                "fillColor": "#0000ff", "filled": true, "radius": 0, "roughness": 1.4
            }],
            "blocks": [
                { "id": "n", "flavour": "affine:note", "parent": "page",
                  "props": {"xywh": format!("[{x},26,197,100]"), "index": "a2",
                            "displayMode": "edgeless", "background": "--affine-note-background-yellow",
                            "edgeless": {"$map":{"style":{"$map":{"borderRadius":0,
                            "borderSize":0,"borderStyle":"none","shadowType":""}}}}} },
                { "id": "p", "flavour": "affine:paragraph", "parent": "n",
                  "props": {"type":"text", "text":{"$text":"Thin strokes"}} }
            ]
        });
        let pic = picture::small_preview(&board(&fixture), &HashMap::new(), &fonts).unwrap();
        let rgb = image::load_from_memory(&pic.webp).unwrap().into_rgb8();
        let at = |x: u32| rgb.get_pixel(x, 20).0;
        assert_eq!(at(first - 1), [0, 0, 255], "left of {x}");
        assert_eq!(at(last + 1), [0, 0, 255], "right of {x}");
        let fill = at(first + 1);
        assert_ne!(fill, [255; 3]);
        assert_eq!((at(first), at(last)), (fill, fill), "edges of {x}");
    }
}

/// A note of `blocks` (each `[id, parent, props]`) on a card.
fn note_board(blocks: &[(String, String, Value)]) -> Doc {
    let style = serde_json::json!({ "$map": { "style": { "$map": {
        "borderRadius": 8, "borderSize": 4, "borderStyle": "none", "shadowType": ""
    } } } });
    let mut listed = vec![serde_json::json!({
        "id": "n", "flavour": "affine:note", "parent": "page",
        "props": { "xywh": "[100,100,800,100]", "index": "a1", "displayMode": "edgeless",
                   "edgeless": style }
    })];
    for (id, parent, props) in blocks {
        listed.push(serde_json::json!({
            "id": id, "flavour": "affine:list", "parent": parent, "props": props
        }));
    }
    board(&serde_json::json!({ "blocks": listed }))
}

/// List items `l0`… each inside the one before, the first in the note.
fn nested_items(count: usize) -> Vec<(String, String, Value)> {
    (0..count)
        .map(|i| {
            let parent = if i == 0 {
                "n".to_owned()
            } else {
                format!("l{}", i - 1)
            };
            let props = serde_json::json!({ "type": "bulleted", "text": { "$text": "x" } });
            (format!("l{i}"), parent, props)
        })
        .collect()
}

/// Draws on a thread with tokio's blocking-pool stack (2 MiB), as collab's
/// draws ran.
fn on_small_stack<T: Send + 'static>(draw: impl FnOnce() -> T + Send + 'static) -> T {
    std::thread::Builder::new()
        .stack_size(2 << 20)
        .spawn(draw)
        .expect("a thread")
        .join()
        .expect("no overflow")
}

/// A stored board's note blocks are walked safely whatever their children
/// name (review 2026-12-11, I4): nested as deep as a room nests
/// (`ydoc::MAX_DEPTH`) they draw on a small stack, and deeper they are
/// refused before the walk recurses; a block two child lists name is drawn
/// once, so a chain of doubled children draws as the plain chain does.
#[test]
fn note_blocks_are_walked_once_and_shallow() {
    on_small_stack(|| {
        let fonts = Fonts::load().expect("fonts");
        let none = HashMap::new();
        picture::draw(&note_board(&nested_items(64)), &none, &fonts).expect("64 deep draws");
        assert_eq!(
            picture::draw(&note_board(&nested_items(2000)), &none, &fonts),
            Err(picture::Refusal::Board(
                "a note's blocks nest more than 64 deep".into()
            ))
        );

        let chain = note_board(&nested_items(40));
        let doubled = note_board(&nested_items(40));
        {
            let mut txn = doubled.transact_mut();
            let root = txn.get_map("blocks").expect("blocks");
            for i in 0..39 {
                let children: ArrayRef =
                    match block(&txn, &root, &format!("l{i}")).get(&txn, "sys:children") {
                        Some(Out::YArray(children)) => children,
                        _ => panic!("no children"),
                    };
                children.push_back(&mut txn, format!("l{}", i + 1));
            }
        }
        let plain = picture::render(&chain, &none, &fonts).expect("the chain");
        let once = picture::render(&doubled, &none, &fonts).expect("drawn once each");
        assert!(plain.data() == once.data(), "each block is drawn once");
    });
}

/// A note holds at most `NOTE_BLOCKS_MAX` blocks and numbers its items from
/// 0 to `LIST_ORDER_MAX` (Epo 2026-12-12), so a roman number stays short and
/// the numbers after a stored one stay whole: a stored board past either is
/// refused rather than drawn for minutes (review 2026-12-11, I4).
#[test]
fn notes_are_bounded_in_blocks_and_numbers() {
    let fonts = Fonts::load().expect("fonts");
    let none = HashMap::new();
    let paragraphs = |count: usize| -> Vec<(String, String, Value)> {
        (0..count)
            .map(|i| {
                let props = serde_json::json!({ "type": "bulleted", "text": { "$text": "x" } });
                (format!("p{i}"), "n".to_owned(), props)
            })
            .collect()
    };
    picture::draw(&note_board(&paragraphs(100)), &none, &fonts).expect("100 blocks draw");
    assert_eq!(
        picture::draw(&note_board(&paragraphs(101)), &none, &fonts),
        Err(picture::Refusal::Board(
            "a note holds more than 100 blocks".into()
        ))
    );

    let numbered = |order: f64| -> Doc {
        let item = |id: &str, parent: &str, order: Option<f64>| {
            let mut props = serde_json::json!({ "type": "numbered", "text": { "$text": id } });
            if let Some(order) = order {
                props["order"] = serde_json::json!(order);
            }
            (id.to_owned(), parent.to_owned(), props)
        };
        // The third item is two lists deep: a roman number.
        note_board(&[
            item("l1", "n", None),
            item("l2", "l1", None),
            item("l3", "l2", Some(order)),
            item("l4", "l2", None),
        ])
    };
    picture::draw(&numbered(9999.0), &none, &fonts).expect("a long roman number draws");
    for order in [1e5, -1.0] {
        assert_eq!(
            picture::draw(&numbered(order), &none, &fonts),
            Err(picture::Refusal::Board("affine:list l3: order".into())),
            "{order}"
        );
    }
    // Past the overflow guard, before the note is read.
    assert_eq!(
        picture::draw(&numbered(1e18), &none, &fonts),
        Err(picture::Refusal::Board(
            "affine:note n: l3.order is 1000000000000000000, outside -1000000000000 to 1000000000000"
                .into()
        ))
    );
}

/// Epo 2026-12-12: the numbers a board holds are kept to what the editor
/// makes, every other within the overflow guard, and its formulas define no
/// command (`picture::bounds`): each of the 2026-12-11 review's boards that
/// made a draw allocate gigabytes, run for seconds, panic tiny-skia or hang
/// is refused before anything is laid out, and the same board at the
/// editor's edge draws.
#[test]
fn numbers_past_the_editors_are_refused() {
    let fonts = Fonts::load().expect("fonts");
    let none = HashMap::new();
    let shape = |extra: Value| {
        let mut shape = serde_json::json!({
            "id": "s", "type": "shape", "shapeType": "ellipse", "index": "a1", "seed": 1,
            "xywh": "[100,100,300,200]", "shapeStyle": "Scribbled", "rotate": 0,
            "strokeWidth": 4, "strokeStyle": "solid", "strokeColor": "#1c70a5",
            "fillColor": "#84cfff", "filled": true, "radius": 0, "roughness": 1.4,
        });
        shape
            .as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        serde_json::json!({ "elements": [shape] })
    };
    let plane = |extra: Value| {
        let mut plane = serde_json::json!({
            "id": "p", "type": "plane", "index": "a1", "xywh": "[60,60,640,480]", "rotate": 0,
            "seed": 1, "fit": false, "polar": false, "elements": { "$map": {} },
            "ppu": 30, "x0": 0, "y0": 0,
        });
        plane
            .as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        serde_json::json!({ "elements": [plane] })
    };
    let chart = |step: f64| {
        serde_json::json!({ "elements": [{
            "id": "c", "type": "chart", "index": "a1", "xywh": "[60,60,640,400]", "rotate": 0,
            "seed": 1, "kind": "bar", "axisMax": 1e9, "axisStep": step,
            "bars": { "$map": {} }, "labels": { "$map": {} }, "spokes": { "$map": {} },
        }] })
    };
    let formula = |latex: &str| {
        serde_json::json!({ "elements": [{
            "id": "f", "type": "formula", "index": "a1", "xywh": "[60,60,400,80]", "rotate": 0,
            "latex": latex,
        }] })
    };
    let ellipse = |radius: f64| {
        serde_json::json!({ "elements": { "$map": { "e": { "order": "a0", "element": {
            "id": "e", "type": "ellipse", "center": [0, 0], "radii": [radius, radius],
        } } } } })
    };
    let note = |scale: f64, border: f64| {
        serde_json::json!({ "blocks": [{
            "id": "n", "flavour": "affine:note", "parent": "page",
            "props": { "xywh": "[100,100,800,100]", "index": "a1", "displayMode": "edgeless",
                       "edgeless": { "$map": { "scale": scale, "style": { "$map": {
                           "borderRadius": 8, "borderSize": border, "borderStyle": "solid",
                           "shadowType": "" } } } } }
        }] })
    };
    let bomb = format!(r"\def\a{{{}}}{}", "x".repeat(1800), r"\a".repeat(40));
    let refused = |fixture: &Value| match picture::draw(&board(fixture), &none, &fonts) {
        Err(picture::Refusal::Board(message)) => message,
        other => panic!("{fixture}: {other:?}"),
    };
    for (fixture, said) in [
        (
            shape(serde_json::json!({ "strokeWidth": 0.001 })),
            "shape s: strokeWidth is 0.001, outside 2 to 12",
        ),
        (
            shape(serde_json::json!({ "radius": 1e10 })),
            "shape s: radius is 10000000000, outside 0 to 1000",
        ),
        (
            shape(serde_json::json!({ "roughness": 1e6 })),
            "shape s: roughness is 1000000, outside 0 to 1.4",
        ),
        (
            shape(serde_json::json!({ "xywh": "[0,0,1e300,1e300]" })),
            "shape s: xywh width is 1e+300, outside 0 to 5000000",
        ),
        (
            plane(serde_json::json!({ "ppu": 1e-300 })),
            "plane p: ppu is 1e-300, outside 0.000001 to 1000000",
        ),
        // The guard, past which tiny-skia's maths panics (the review's
        // polar pan, ellipse and border).
        (
            plane(serde_json::json!({ "polar": true, "x0": 1e15 })),
            "plane p: x0 is 1000000000000000, outside -1000000000000 to 1000000000000",
        ),
        (
            plane(ellipse(1e15)),
            "plane p: elements.e.element.radii is 1000000000000000, outside -1000000000000 to 1000000000000",
        ),
        (
            note(1.0, 1e15),
            "affine:note n: edgeless.style.borderSize is 1000000000000000, outside -1000000000000 to 1000000000000",
        ),
        (
            chart(1e-9),
            "chart c: axisMax ÷ axisStep is 1000000000000000000, outside 0 to 100",
        ),
        (
            formula(&bomb),
            "formula f: a formula defines a command (\\def)",
        ),
    ] {
        assert_eq!(refused(&fixture), said);
    }
    let brush = serde_json::json!({ "elements": [{
        "id": "b", "type": "brush", "index": "a1", "xywh": "[0,0,100,100]", "rotate": 0,
        "points": [[0, 0], [100, 100]], "color": "#000000", "lineWidth": 1e15,
    }] });
    assert_eq!(
        refused(&brush),
        "brush b: lineWidth is 1000000000000000, outside 2 to 12"
    );
    for fixture in [
        shape(serde_json::json!({ "strokeWidth": 12, "radius": 1000 })),
        plane(serde_json::json!({ "ppu": 1e-6 })),
        // Panned far and an ellipse a reviewer's tiny-skia once panicked at:
        // no range holds them now.
        plane(serde_json::json!({ "x0": 1e9, "y0": -1e9 })),
        plane(ellipse(1e8)),
        chart(1e7),
        note(4.0, 4.0),
    ] {
        picture::draw(&board(&fixture), &none, &fonts).expect("at the editor's edge");
    }
    // A note's scale has no range: how big its capture is, is the renderer's.
    let tiny = board(&note(0.001, 4.0));
    let ids = ["n".to_owned()];
    assert_eq!(picture::unbounded(&tiny.transact(), &ids).unwrap(), None);
}

/// Boards at the overflow guard's edge, each number 1e12 and the zoom 1e6,
/// draw (the 2026-12-12 recheck: tiny-skia panicked from about 1e9 pixels)
/// and so do notes at a tiny scale, whose copy is hundreds of thousands of
/// pixels wide: the renderer cuts far paths to the picture and paints a
/// large copy a part at a time (`paint`).
#[test]
fn boards_at_the_guard_draw() {
    let fonts = Fonts::load().expect("fonts");
    let none = HashMap::new();
    let plane = |polar: bool, x0: f64, elements: Value| {
        serde_json::json!({ "elements": [{
            "id": "p", "type": "plane", "index": "a1", "xywh": "[60,60,640,480]", "rotate": 0,
            "seed": 1, "fit": false, "polar": polar, "elements": { "$map": elements },
            "ppu": 1e6, "x0": x0, "y0": 0,
        }] })
    };
    let element =
        |order: &str, element: Value| serde_json::json!({ "order": order, "element": element });
    let far = serde_json::json!({
        "e": element("a0", serde_json::json!({
            "id": "e", "type": "ellipse", "center": [0, 0], "radii": [1e12, 1e12] })),
        "d": element("a1", serde_json::json!({
            "id": "d", "type": "ellipse", "center": [1e12, -1e12], "radii": [1e12, 1], "dash": true })),
        "P": element("a2", serde_json::json!({
            "id": "P", "type": "point", "coords": [1e12, 0], "name": "P" })),
        "c": element("a3", serde_json::json!({
            "id": "c", "type": "circle", "center": "P", "radius": 1e12, "dash": true })),
    });
    let note = |scale: f64, border: f64, style: &str, paragraphs: usize| {
        let mut blocks = vec![serde_json::json!({
            "id": "n", "flavour": "affine:note", "parent": "page",
            "props": { "xywh": "[100,100,1900,100]", "index": "a1", "displayMode": "edgeless",
                       "edgeless": { "$map": { "scale": scale, "style": { "$map": {
                           "borderRadius": border, "borderSize": border, "borderStyle": style,
                           "shadowType": "" } } } } }
        })];
        blocks.extend((0..paragraphs).map(|i| {
            serde_json::json!({
                "id": format!("p{i}"), "flavour": "affine:paragraph", "parent": "n",
                "props": { "type": "text", "text": { "$text": "a paragraph" } }
            })
        }));
        serde_json::json!({ "blocks": blocks })
    };
    let shape = |id: &str, xywh: &str| {
        serde_json::json!({
            "id": id, "type": "shape", "shapeType": "rect", "index": "a1", "seed": 7, "xywh": xywh,
            "shapeStyle": "General", "rotate": 0, "strokeWidth": 4, "strokeStyle": "solid",
            "strokeColor": "#1c70a5", "fillColor": "#84cfff", "filled": true, "radius": 0,
            "roughness": 1.4,
        })
    };
    let connector = serde_json::json!({ "elements": [
        shape("a", "[-1e12,100,200,100]"),
        shape("b", "[400,400,200,100]"),
        { "id": "k", "type": "connector", "index": "a3", "seed": 3, "mode": 2,
          "source": { "id": "a" }, "target": { "id": "b" }, "stroke": "#929292",
          "strokeWidth": 4, "strokeStyle": "dash", "rough": true, "roughness": 1.4,
          "frontEndpointStyle": "None", "rearEndpointStyle": "Arrow", "labelDisplay": true },
    ] });
    for fixture in [
        plane(true, 1e12, serde_json::json!({})),
        plane(false, 0.0, far),
        note(1.0, 1e12, "solid", 1),
        note(1.0, 1e12, "dash", 1),
        note(0.01, 4.0, "none", 3),
        note(0.001, 4.0, "none", 3),
        note(1e-12, 4.0, "none", 3),
        note(1e6, 4.0, "none", 3),
        connector,
    ] {
        let doc = board(&fixture);
        picture::draw(&doc, &none, &fonts).expect("drawn");
        picture::small_preview(&doc, &none, &fonts).expect("compact preview");
    }
}

/// Force both production and narrow bands on text, lists, LaTeX, scripts
/// and pictures. Compare with one whole copy, even when the sampler only
/// reads one row in several.
#[test]
fn notes_in_bands_draw_as_whole_copies() {
    let fonts = Fonts::load().expect("fonts");
    let whole = picture::Copies {
        whole_max: u64::MAX,
        with_image_max: u64::MAX,
        band_bytes: 0,
    };
    let bands = picture::Copies {
        whole_max: 0,
        with_image_max: 0,
        band_bytes: 2 << 20,
    };
    for (name, scales) in [
        ("notes", &[None, Some(0.3)][..]),
        ("note-text", &[None, Some(0.3), Some(4.0)]),
        ("note-latex", &[None, Some(0.3)]),
        ("scripts", &[None]),
    ] {
        let path = fixtures().join(format!("{name}.json"));
        let fixture: Value =
            serde_json::from_slice(&std::fs::read(&path).expect("read")).expect("JSON");
        let images = images_of(&fixture);
        for &scale in scales {
            let mut fixture = fixture.clone();
            for block in fixture["blocks"].as_array_mut().expect("blocks") {
                if let (Some(scale), "affine:note") = (scale, block["flavour"].as_str().unwrap()) {
                    block["props"]["edgeless"]["$map"]["scale"] = scale.into();
                }
            }
            let doc = board(&fixture);
            let drawn =
                |copies| picture::render_with(&doc, &images, &fonts, copies).expect("drawn");
            let reference = drawn(whole);
            for band_bytes in [picture::Copies::DRAW.band_bytes, bands.band_bytes] {
                let actual = drawn(picture::Copies {
                    band_bytes,
                    ..bands
                });
                let mut differences = actual
                    .data()
                    .as_chunks::<4>()
                    .0
                    .iter()
                    .zip(reference.data().as_chunks::<4>().0)
                    .filter(|(a, b)| a != b);
                // At 30%, translating rotated edges into a 2 MiB band can
                // change one antialiased pixel. Production stays exact.
                if band_bytes == 2 << 20
                    && scale == Some(0.3)
                    && matches!(name, "notes" | "note-text")
                    && let Some((a, b)) = differences.next()
                {
                    assert!(
                        a.iter().zip(b).all(|(x, y)| x.abs_diff(*y) <= 5),
                        "{name}: {a:?} vs {b:?}"
                    );
                }
                assert_eq!(
                    differences.next(),
                    None,
                    "{name} at scale {scale:?}, {band_bytes} bytes"
                );
            }
        }
    }
}
