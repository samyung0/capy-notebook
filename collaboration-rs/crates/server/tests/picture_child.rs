//! `capy-collaboration picture`, the child each question board's picture is
//! drawn in (`src/pictures.rs`): the board and its pictures on stdin, the
//! picture or the renderer's refusal on stdout.

#![allow(clippy::unwrap_used)]

use std::io::Write;
use std::process::{Command, Output, Stdio};

use serde_json::{Value, json};
use yrs::block::{ItemContent, Prelim, Unused};
use yrs::branch::BranchPtr;
use yrs::updates::decoder::Decode;
use yrs::{
    Any, Array, ArrayPrelim, ArrayRef, Doc, Map, MapPrelim, MapRef, Out, ReadTxn, StateVector,
    Text, TextPrelim, Transact, TransactionMut,
};

const FIRST_STATE: &[u8] = include_bytes!("../fixtures/board-first-state.bin");

/// A board's pictures, each its id and file.
type Pictures = Vec<(String, Vec<u8>)>;

/// The draw's cap in production (`pictures::MEMORY_LIMIT_BYTES`).
const CAP: u64 = 100 << 20;

/// Bytes as the browser stores a stroke's points: Yjs binary content.
struct Binary(Vec<u8>);

impl Prelim for Binary {
    type Return = Unused;

    fn into_content(self, _: &mut TransactionMut) -> (ItemContent, Option<Self>) {
        (ItemContent::Binary(self.0), None)
    }

    fn integrate(self, _: &mut TransactionMut, _: BranchPtr) {}
}

/// Writes one value into a map: plain JSON, or a Yjs text
/// (`{"$text": "…"}`), map (`{"$map": {…}}`) or stroke points
/// (`{"$points": [[x, y], …]}`).
fn put(txn: &mut TransactionMut, map: &MapRef, key: &str, value: &Value) {
    if let Some(text) = value.get("$text").and_then(Value::as_str) {
        let target = map.insert(txn, key, TextPrelim::new(""));
        target.insert(txn, 0, text);
    } else if let Some(entries) = value.get("$map").and_then(Value::as_object) {
        let target = map.insert(txn, key, MapPrelim::default());
        for (name, entry) in entries {
            put(txn, &target, name, entry);
        }
    } else if let Some(points) = value.get("$points").and_then(Value::as_array) {
        let mut bytes = vec![2, 0, 0, 0];
        for point in points.iter().flat_map(|point| point.as_array().unwrap()) {
            bytes.extend((point.as_f64().unwrap() as f32).to_le_bytes());
        }
        map.insert(txn, key, Binary(bytes));
    } else {
        map.insert(txn, key, Any::from_json(&value.to_string()).unwrap());
    }
}

/// The id of the board's block of `flavour`.
fn flavour_of(txn: &TransactionMut, root: &MapRef, flavour: &str) -> String {
    root.iter(txn)
        .find_map(|(id, out)| match out {
            Out::YMap(block) => match block.get(txn, "sys:flavour") {
                Some(Out::Any(Any::String(found))) if &*found == flavour => Some(id.to_owned()),
                _ => None,
            },
            _ => None,
        })
        .unwrap()
}

fn block(txn: &TransactionMut, root: &MapRef, id: &str) -> MapRef {
    match root.get(txn, id) {
        Some(Out::YMap(block)) => block,
        _ => panic!("no block {id}"),
    }
}

/// The board's first state with `elements` (id and keys; a `text` string
/// a Yjs text, else as [put] writes them) on its canvas.
fn board(elements: &[Value]) -> Vec<u8> {
    board_of(elements, &[])
}

/// [board] with `blocks` too, each `{id, flavour, parent, props}` (parent
/// `surface`, another block's id, or the page).
fn board_of(elements: &[Value], blocks: &[Value]) -> Vec<u8> {
    let doc = Doc::new();
    {
        let mut txn = doc.transact_mut();
        txn.apply_update(yrs::Update::decode_v1(FIRST_STATE).unwrap())
            .unwrap();
        let root = txn.get_map("blocks").unwrap();
        let page = flavour_of(&txn, &root, "affine:page");
        let surface = flavour_of(&txn, &root, "affine:surface");
        let Some(Out::YMap(boxed)) = block(&txn, &root, &surface).get(&txn, "prop:elements") else {
            panic!("no elements");
        };
        let Some(Out::YMap(map)) = boxed.get(&txn, "value") else {
            panic!("no element map");
        };
        let map: MapRef = map;
        for element in elements {
            let fields = element.as_object().unwrap();
            let id = fields["id"].as_str().unwrap();
            let target = map.insert(&mut txn, id, MapPrelim::default());
            for (key, value) in fields {
                match value.as_str() {
                    Some(text) if key == "text" => {
                        let target = target.insert(&mut txn, key.as_str(), TextPrelim::new(""));
                        target.insert(&mut txn, 0, text);
                    }
                    _ => put(&mut txn, &target, key, value),
                }
            }
        }
        for added in blocks {
            let id = added["id"].as_str().unwrap();
            let target = root.insert(&mut txn, id, MapPrelim::default());
            target.insert(&mut txn, "sys:id", id);
            target.insert(&mut txn, "sys:flavour", added["flavour"].as_str().unwrap());
            target.insert(&mut txn, "sys:version", 1);
            target.insert(&mut txn, "sys:children", ArrayPrelim::default());
            for (key, value) in added["props"].as_object().into_iter().flatten() {
                put(&mut txn, &target, &format!("prop:{key}"), value);
            }
            let parent = match added["parent"].as_str() {
                Some("surface") => surface.clone(),
                Some(id) if root.contains_key(&txn, id) => id.to_owned(),
                _ => page.clone(),
            };
            let Some(Out::YArray(children)) = block(&txn, &root, &parent).get(&txn, "sys:children")
            else {
                panic!("no children");
            };
            let children: ArrayRef = children;
            children.push_back(&mut txn, id);
        }
    }
    doc.transact()
        .encode_state_as_update_v1(&StateVector::default())
}

/// The request as the server writes it: lengths as 4 little-endian bytes,
/// the board, then each picture's id and file.
fn request(board: &[u8], pictures: &Pictures) -> Vec<u8> {
    let mut out = (board.len() as u32).to_le_bytes().to_vec();
    out.extend(board);
    out.extend((pictures.len() as u32).to_le_bytes());
    for (id, file) in pictures {
        out.extend((id.len() as u32).to_le_bytes());
        out.extend(id.as_bytes());
        out.extend((file.len() as u32).to_le_bytes());
        out.extend(file);
    }
    out
}

/// One draw through the child, set as the server sets it.
fn draw(board: &[u8], memory_limit: u64) -> Output {
    draw_frame(board, &Vec::new(), memory_limit, false)
}

fn draw_frame(board: &[u8], pictures: &Pictures, memory_limit: u64, small: bool) -> Output {
    let fonts = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../picture/fonts/server")
        .canonicalize()
        .unwrap();
    let mut child = Command::new(env!("CARGO_BIN_EXE_capy-collaboration"))
        .arg("picture")
        .env_clear()
        .env("CAPY_PICTURE_MEMORY_LIMIT", memory_limit.to_string())
        .env("CAPY_PICTURE_FONTS", fonts)
        .env("CAPY_PICTURE_SMALL", if small { "1" } else { "0" })
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    // A child that aborts early stops reading; its exit is what is checked.
    let _ = child
        .stdin
        .take()
        .unwrap()
        .write_all(&request(board, pictures));
    child.wait_with_output().unwrap()
}

#[test]
fn a_small_preview_halves_both_dimensions() {
    let output = draw_frame(&board(&[shape("box", json!({}))]), &vec![], CAP, true);
    assert!(output.status.success());
    assert_eq!(output.stdout[0], b'P');
    assert_eq!(&output.stdout[1..5], &784_u32.to_le_bytes());
    assert_eq!(&output.stdout[5..9], &490_u32.to_le_bytes());
    assert_eq!(&output.stdout[9..13], b"RIFF");
}

fn shape(id: &str, extra: serde_json::Value) -> serde_json::Value {
    let mut shape = serde_json::json!({
        "id": id, "type": "shape", "shapeType": "rect", "index": "a1", "seed": 7,
        "xywh": "[100,100,400,200]", "rotate": 0, "strokeWidth": 4, "strokeStyle": "solid",
        "strokeColor": "#1c70a5", "fillColor": "#84cfff", "filled": true, "radius": 0,
        "roughness": 1.4, "shapeStyle": "General",
    });
    shape
        .as_object_mut()
        .unwrap()
        .extend(extra.as_object().unwrap().clone());
    shape
}

/// The child draws a board, reading the server's faces it needs from their
/// folder (inside the sandbox on Linux), and answers the picture: `P`, its
/// width and height, the WebP. A board the renderer refuses answers `B` and
/// the refusal.
#[test]
fn the_child_draws_a_board_or_says_why_not() {
    let output = draw(
        &board(&[shape("s", serde_json::json!({ "text": "中文 😀" }))]),
        CAP,
    );
    assert_eq!(
        output.status.code(),
        Some(0),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert_eq!(
        output.stdout[0],
        b'P',
        "{}",
        String::from_utf8_lossy(&output.stdout)
    );
    assert_eq!(&output.stdout[1..9], [32, 6, 0, 0, 212, 3, 0, 0]);
    assert_eq!(&output.stdout[9..13], b"RIFF");

    let output = draw(
        &board(&[serde_json::json!({
            "id": "m", "type": "mindmap", "index": "a1", "xywh": "[0,0,10,10]"
        })]),
        CAP,
    );
    assert_eq!(output.status.code(), Some(0));
    assert_eq!(
        String::from_utf8_lossy(&output.stdout),
        "BCapy can't draw mindmap elements on a canvas picture yet"
    );
}

/// A plane row is read on the child's main thread, a chain of calls per
/// bracket (`picture::kinds::plane::expression`): the most brackets a row
/// within its 1,000 characters nests read on that stack, which the cap does
/// not count.
#[test]
fn a_long_plane_row_draws_under_the_cap() {
    let latex = format!("y={}x{}", "(".repeat(498), ")".repeat(498));
    assert!(latex.len() <= 1000);
    let plane = serde_json::json!({
        "id": "p", "type": "plane", "index": "a1", "xywh": "[60,60,640,480]", "rotate": 0,
        "seed": 1, "fit": false, "polar": false, "ppu": 40, "x0": -8, "y0": 6,
        "elements": { "$map": { "r": {
            "element": { "id": "r", "type": "expression", "latex": latex }, "order": "a00",
        } } },
    });
    let output = draw(&board(&[plane]), CAP);
    assert_eq!(
        output.status.code(),
        Some(0),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert_eq!(
        output.stdout[0],
        b'P',
        "{}",
        String::from_utf8_lossy(&output.stdout)
    );
}

/// A 2400² PNG (the board's largest side). Give each format enough
/// noisy rows to keep ten compressed files over 8 MiB in the child; a deep
/// picture takes `noisy` such rows.
fn picture(deep: bool, noisy: u32) -> Vec<u8> {
    let mut file = std::io::Cursor::new(Vec::new());
    let mut seed = 1u32;
    if deep {
        image::ImageBuffer::from_fn(2400, 2400, |_, y| {
            if y >= noisy {
                return image::Rgba([1000u16, 20000, 40000, 65535]);
            }
            image::Rgba(std::array::from_fn(|_| {
                seed = seed.wrapping_mul(1_103_515_245).wrapping_add(12345);
                (seed >> 16) as u16
            }))
        })
        .write_to(&mut file, image::ImageFormat::Png)
        .unwrap();
    } else {
        image::RgbImage::from_fn(2400, 2400, |x, y| {
            seed = seed.wrapping_mul(1_103_515_245).wrapping_add(12345);
            let noise = (seed >> 16) as u8;
            match y < 150 {
                true => image::Rgb([noise, noise.rotate_left(3), noise.rotate_left(5)]),
                false => image::Rgb([(x / 10) as u8, (y / 10) as u8, 120]),
            }
        })
        .write_to(&mut file, image::ImageFormat::Png)
        .unwrap();
    }
    file.into_inner()
}

fn note(id: &str, xywh: &str, style: Value, locked: bool) -> Value {
    json!({ "id": id, "flavour": "affine:note", "parent": "page", "props": {
        "xywh": xywh, "index": "a5", "displayMode": "edgeless", "lockedBySelf": locked,
        "edgeless": { "$map": { "style": { "$map": style } } },
    } })
}

fn paragraph(id: &str, parent: &str, text: &str) -> Value {
    json!({ "id": id, "flavour": "affine:paragraph", "parent": parent,
            "props": { "type": "text", "text": { "$text": text } } })
}

fn plain() -> Value {
    json!({ "borderRadius": 8, "borderSize": 4, "borderStyle": "none", "shadowType": "" })
}

/// A note 1,900 wide at `scale` with three paragraphs.
fn scaled_note(scale: f64) -> Vec<Value> {
    let mut blocks = vec![
        json!({ "id": "n", "flavour": "affine:note", "parent": "page",
        "props": { "xywh": "[0,100,1900,100]", "index": "a5", "displayMode": "edgeless",
                   "edgeless": { "$map": { "scale": scale, "style": { "$map": plain() } } } } }),
    ];
    blocks.extend((0..3).map(|i| paragraph(&format!("p{i}"), "n", "hello")));
    blocks
}

fn plane(polar: bool, x0: f64, ppu: f64, elements: Value) -> Value {
    json!({ "id": "p", "type": "plane", "index": "a1", "xywh": "[60,60,900,700]", "rotate": 0,
            "seed": 1, "fit": false, "polar": polar, "ppu": ppu, "x0": x0, "y0": 0,
            "elements": { "$map": elements } })
}

/// Every board the 2026-12-12 memory work measured draws under production's
/// cap (`RLIMIT_DATA` on Linux): the heaviest fixture (every server face),
/// the review's realistic board, ten 16-bit pictures, notes at the smallest
/// scales and with 100 long paragraphs, a 5e6 Scribbled rectangle, numbers
/// at the overflow guard's edge (1e12 at the 1e6 zoom), and the worst found:
/// a drawn answer over a faded question note holding
/// one of ten 2400² RGBA16 pictures, and one just under the picture-note
/// band threshold in Chinese; and sixteen 2400² RGBA16 pictures filling
/// the shared 10 MiB budget (Epo 2026-12-16).
#[test]
fn the_heaviest_boards_draw_under_the_cap() {
    let photo = picture(false, 0);
    let deep = picture(true, 30);
    assert!(deep.len() <= 1 << 20 && deep.len() * 10 > 8 << 20);
    let shallow = picture(true, 16);
    assert!(shallow.len() * 16 <= 10 << 20 && shallow.len() * 16 > 9 << 20);
    let many = |count: usize, file: &Vec<u8>| -> Pictures {
        (0..count)
            .map(|i| (format!("p{i}"), file.clone()))
            .collect()
    };
    let ten = |file: &Vec<u8>| many(10, file);
    let images = |count: usize| -> Vec<Value> {
        (0..count)
            .map(|i| {
                json!({ "id": format!("i{i}"), "flavour": "affine:image", "parent": "surface",
                "props": { "xywh": format!("[{},{},360,240]", (i % 5) * 380, (i / 5) * 260),
                           "index": format!("b{i:03}"), "sourceId": format!("p{i}") } })
            })
            .collect()
    };

    let scripts = std::fs::read(
        std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../picture/fixtures/scripts.json"),
    )
    .unwrap();
    let scripts: Value = serde_json::from_slice(&scripts).unwrap();
    let array = |key: &str| scripts[key].as_array().unwrap().clone();

    let mut realistic = images(10);
    for n in 0..10 {
        let id = format!("n{n}");
        let place = format!("[{},{},360,100]", (n % 5) * 380, 560 + (n / 5) * 200);
        realistic.push(note(&id, &place, plain(), false));
        for k in 0..6 {
            let text = "A paragraph of note text that wraps over a couple of lines in the card.";
            realistic.push(paragraph(&format!("{id}p{k}"), &id, text));
        }
    }
    let shapes: Vec<Value> = (0..30)
        .map(|c| {
            let style = if c % 2 == 0 { "Scribbled" } else { "General" };
            let place = format!("[{},{},40,40]", (c * 61) % 1880, 1100 + (c % 2) * 50);
            let mut s = shape(
                &format!("s{c}"),
                json!({ "xywh": place, "shapeStyle": style }),
            );
            s["index"] = json!(format!("d{c:03}"));
            s
        })
        .collect();

    let mut long = vec![note("n", "[0,100,400,100]", plain(), false)];
    long.extend((0..100).map(|i| paragraph(&format!("p{i}"), "n", &"word ".repeat(800))));

    // The question's parts, locked: a plane, a shape and a note whose copy
    // needs bands when decoding its picture.
    let mut parts = vec![note("q", "[0,0,1300,100]", plain(), true)];
    parts.push(
        json!({ "id": "qi", "flavour": "affine:image", "parent": "q",
                       "props": { "sourceId": "p0" } }),
    );
    parts.extend((0..3).map(|i| {
        paragraph(
            &format!("q{i}"),
            "q",
            "A part of the question that wraps over a line or two.",
        )
    }));
    parts.push(note("a", "[1350,600,500,100]", plain(), false));
    parts.push(paragraph(
        "a0",
        "a",
        "The answer, written beside the drawing.",
    ));
    let mut part_plane = plane(false, -8.0, 40.0, json!({}));
    part_plane["lockedBySelf"] = json!(true);
    let mut part_shape = shape(
        "s",
        json!({ "xywh": "[1400,100,400,300]", "lockedBySelf": true }),
    );
    part_shape["index"] = json!("a0");
    let mut answer = vec![part_plane, part_shape];
    for (i, (x, y)) in [(200, 200), (700, 500), (1500, 900)]
        .into_iter()
        .enumerate()
    {
        let points: Vec<Value> = (0..400)
            .map(|k| json!([k as f64 * 0.8, 60.0 + 50.0 * (k as f64 / 20.0).sin()]))
            .collect();
        answer.push(
            json!({ "id": format!("b{i}"), "type": "brush", "index": format!("c{i}"),
            "seed": i, "xywh": format!("[{x},{y},320,120]"), "rotate": 0, "lineWidth": 6,
            "points": { "$points": points }, "color": "#d44f0b" }),
        );
    }
    let mut scribble = shape(
        "t",
        json!({ "xywh": "[300,700,500,300]", "shapeStyle": "Scribbled" }),
    );
    scribble["index"] = json!("c9");
    answer.push(scribble);

    let far = json!({
        "e": { "order": "a0", "element": {
            "id": "e", "type": "ellipse", "center": [0, 0], "radii": [1e12, 1e12] } },
        "d": { "order": "a1", "element": {
            "id": "d", "type": "ellipse", "center": [1e12, -1e12], "radii": [1e12, 1], "dash": true } },
        "P": { "order": "a2", "element": {
            "id": "P", "type": "point", "coords": [1e12, 0], "name": "P" } },
        "c": { "order": "a3", "element": {
            "id": "c", "type": "circle", "center": "P", "radius": 1e12, "dash": true } },
    });
    let border = |style: &str| {
        let style = json!({ "borderRadius": 1e12, "borderSize": 1e12, "borderStyle": style,
                            "shadowType": "" });
        vec![
            note("n", "[100,100,400,100]", style, false),
            paragraph("p", "n", "hello"),
        ]
    };
    let mut left = shape("a", json!({ "xywh": "[-1e12,100,200,100]" }));
    left["index"] = json!("a0");
    let connector = json!({ "id": "k", "type": "connector", "index": "a3", "seed": 3, "mode": 2,
        "source": { "id": "a" }, "target": { "id": "s" }, "stroke": "#929292",
        "strokeWidth": 4, "strokeStyle": "dash", "rough": true, "roughness": 1.4,
        "frontEndpointStyle": "None", "rearEndpointStyle": "Arrow", "labelDisplay": true });

    // p0 is inside the locked note. The remaining nine are on the surface.
    let mut mixed = parts.clone();
    mixed.extend(images(10).into_iter().skip(1));
    // A picture note still copied whole (940 wide: 1,410 by 1,670
    // pixels, just under 2,359,296), in Traditional Chinese at 400 and 600,
    // whose faces the child reads as it draws: the 16-bit decode next to
    // the whole copy, the faces and nine pictures on the surface.
    let mut chinese = vec![
        note("q", "[0,0,940,100]", plain(), true),
        json!({ "id": "qi", "flavour": "affine:image", "parent": "q",
                "props": { "sourceId": "p0" } }),
        json!({ "id": "qh", "flavour": "affine:paragraph", "parent": "q",
                "props": { "type": "h3", "text": { "$text": "第一題：請根據圖表回答下列問題。" } } }),
    ];
    chinese.extend((0..3).map(|i| {
        paragraph(
            &format!("q{i}"),
            "q",
            "這是題目的一部分，內容會換行到下一行或兩行。",
        )
    }));
    chinese.extend(images(10).into_iter().skip(1));
    let cases: Vec<(&str, Vec<u8>, Pictures)> = vec![
        (
            "answer with ten large files",
            board_of(&answer, &mixed),
            ten(&deep),
        ),
        (
            "Chinese note under the band threshold",
            board_of(&answer, &chinese),
            ten(&deep),
        ),
        (
            "scripts",
            board_of(&array("elements"), &array("blocks")),
            vec![],
        ),
        ("realistic", board_of(&shapes, &realistic), ten(&photo)),
        ("16-bit pictures", board_of(&[], &images(10)), ten(&deep)),
        (
            "sixteen pictures in 10 MiB",
            board_of(&[], &images(16)),
            many(16, &shallow),
        ),
        ("scale 0.01", board_of(&[], &scaled_note(0.01)), vec![]),
        ("scale 0.001", board_of(&[], &scaled_note(0.001)), vec![]),
        ("scale 1e-12", board_of(&[], &scaled_note(1e-12)), vec![]),
        ("long note", board_of(&[], &long), vec![]),
        (
            "5e6 Scribbled",
            board(&[shape(
                "s",
                json!({ "xywh": "[-2e6,-2e6,5e6,5e6]", "shapeStyle": "Scribbled",
                                       "strokeWidth": 2 }),
            )]),
            vec![],
        ),
        (
            "polar 1e12",
            board(&[plane(true, 1e12, 1e6, json!({}))]),
            vec![],
        ),
        (
            "ellipses 1e12",
            board(&[plane(false, 0.0, 1e6, far)]),
            vec![],
        ),
        ("border 1e12", board_of(&[], &border("solid")), vec![]),
        ("dashed border 1e12", board_of(&[], &border("dash")), vec![]),
        (
            "connector from -1e12",
            board(&[left, shape("s", json!({})), connector]),
            vec![],
        ),
        (
            "answer over parts",
            board_of(&answer, &parts),
            vec![("p0".into(), photo.clone())],
        ),
    ];
    for (name, board, pictures) in cases {
        for small in [false, true] {
            let output = draw_frame(&board, &pictures, CAP, small);
            assert_eq!(
                output.status.code(),
                Some(0),
                "{name}, small={small}: {}",
                String::from_utf8_lossy(&output.stderr)
            );
            assert_eq!(
                output.stdout.first(),
                Some(&b'P'),
                "{name}, small={small}: {}",
                String::from_utf8_lossy(&output.stdout)
            );
        }
    }
}

/// On Linux the child's data is capped: a draw past it aborts with Rust's
/// allocation failure, which the server answers as the board's refusal, the
/// memory limit (`pictures.rs`).
#[cfg(target_os = "linux")]
#[test]
fn the_memory_cap_stops_a_draw() {
    // A full frame on top of the faces is past 8 MiB.
    let output = draw(&board(&[shape("s", serde_json::json!({}))]), 8 << 20);
    assert_ne!(output.status.code(), Some(0));
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(stderr.contains("memory allocation of"), "{stderr}");
}

/// Without its cap the child draws nothing and says why, which the server
/// answers as its own failure.
#[test]
fn a_child_without_its_cap_draws_nothing() {
    let output = Command::new(env!("CARGO_BIN_EXE_capy-collaboration"))
        .arg("picture")
        .env_clear()
        .stdin(Stdio::null())
        .output()
        .unwrap();
    assert_eq!(output.status.code(), Some(3));
    assert!(output.stdout.is_empty());
    assert_eq!(
        String::from_utf8_lossy(&output.stderr).trim(),
        "picture limits not applied: CAPY_PICTURE_MEMORY_LIMIT is not a byte count"
    );
}
