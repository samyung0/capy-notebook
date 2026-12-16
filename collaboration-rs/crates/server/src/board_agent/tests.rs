#![allow(clippy::unwrap_used)]

use base64::Engine;
use rand::SeedableRng;
use rand::rngs::StdRng;
use serde_json::{Value, json};
use yrs::updates::decoder::Decode;
use yrs::{Doc, Map, Out, ReadTxn, StateVector, Text, Transact};

use super::write::{self, Edited, Refusal};
use super::{PICTURE_REFUSED, question_board, records, replayed, rules, with_picture};
use crate::board::{Board, Indexes, Read};
use crate::model::{BOARD_FIRST_STATE, BOARD_ROOT};

/// The client every test board's agent writes under.
const AGENT: u64 = 7;

fn first_state() -> Doc {
    replayed(&[BOARD_FIRST_STATE.to_vec()], AGENT).unwrap()
}

fn run(doc: &Doc, ops: Value) -> Result<Edited, Refusal> {
    let ops = write::parse_ops(ops.as_array().unwrap())?;
    write::apply(
        doc,
        &ops,
        rules::Board::Workspace,
        &mut StdRng::seed_from_u64(1),
    )
}

fn read(doc: &Doc) -> Value {
    records::read(&doc.transact()).unwrap().answer()
}

fn record(doc: &Doc, id: &str) -> Value {
    read(doc)["records"]
        .as_array()
        .unwrap()
        .iter()
        .find(|record| record["id"] == id)
        .cloned()
        .unwrap_or(Value::Null)
}

fn seen(doc: &Doc, id: &str) -> String {
    record(doc, id)["seen"].as_str().unwrap().to_owned()
}

fn add(record: Value) -> Value {
    json!({ "op": "add", "record": record })
}

/// Every kind an agent adds (§2.1, D4): shapes and text, connectors, a
/// formula, a plane with graph elements, bar and pie charts, a group, a mind
/// map over its shapes, a note with every block kind, an image, quiz, link
/// and emoji cards, a marked triangle (a point on a ruled cevian put where
/// its rule says), a regular hexagon of its own corners and a stacked solid
/// with marks.
fn every_kind() -> Value {
    json!([
        add(
            json!({"type": "shape", "id": "s1", "shapeType": "rect", "x": 40, "y": 40, "w": 120, "h": 60, "text": "Base", "fillColor": "#1e96eb"})
        ),
        add(
            json!({"type": "shape", "id": "s2", "x": 300, "y": 40, "w": 80, "h": 80, "shapeType": "ellipse"})
        ),
        add(
            json!({"type": "connector", "id": "c1", "source": {"id": "s1"}, "target": {"id": "s2"}, "mode": 0, "text": "joins", "rearEndpointStyle": "Arrow"})
        ),
        add(
            json!({"type": "connector", "id": "c2", "source": {"position": [0, 0]}, "target": {"position": [50, 50]}})
        ),
        add(
            json!({"type": "text", "id": "t1", "x": 40, "y": 140, "w": 200, "h": 30, "text": "Triangle area", "fontSize": 24})
        ),
        add(
            json!({"type": "formula", "id": "f1", "x": 200, "y": 40, "w": 160, "h": 40, "latex": "\\frac{1}{2}bh"})
        ),
        add(
            json!({"type": "plane", "id": "pl", "x": 0, "y": 200, "w": 320, "h": 240, "x0": 0, "y0": 0, "ppu": 20, "elements": [
                {"id": "A", "type": "point", "coords": [0, 0], "name": "A"},
                {"id": "B", "type": "point", "coords": [4, 0], "name": "B"},
                {"id": "C", "type": "point", "coords": [0, 3], "name": "C"},
                {"id": "AB", "type": "segment", "points": ["A", "B"]},
                {"id": "tri", "type": "polygon", "points": ["A", "B", "C"], "shade": true},
                {"id": "angle", "type": "angle", "points": ["B", "A", "C"]},
            ]})
        ),
        add(
            json!({"type": "chart", "id": "bars", "x": 400, "y": 200, "w": 240, "h": 160, "kind": "bar", "axisMax": 10, "axisStep": 2, "bars": [
                {"id": "b1", "label": "Mon", "value": 3},
                {"id": "b2", "label": "Tue", "value": 5, "fill": "#ff8800"},
            ]})
        ),
        add(
            json!({"type": "chart", "id": "pie", "x": 400, "y": 400, "w": 200, "h": 200, "kind": "pie", "spokes": [
            {"id": "first", "angle": 0, "fill": "#ff0000"},
            {"id": "s120", "angle": 120},
        ], "labels": [{"id": "la", "text": "A", "angle": 60, "reach": 0.5}]})
        ),
        add(json!({"type": "group", "id": "g1", "children": ["t1", "f1"], "title": "Givens"})),
        add(
            json!({"type": "shape", "id": "m1", "x": 700, "y": 40, "w": 100, "h": 40, "text": "Triangles"})
        ),
        add(
            json!({"type": "shape", "id": "m2", "x": 860, "y": 40, "w": 100, "h": 40, "text": "Area"})
        ),
        add(
            json!({"type": "mindmap", "id": "mm", "nodes": [{"id": "m1"}, {"id": "m2", "parent": "m1"}]})
        ),
        add(
            json!({"type": "note", "id": "n1", "x": 0, "y": 500, "w": 240, "h": 160, "background": "--affine-note-background-yellow", "blocks": [
                {"type": "h3", "text": "Given"},
                {"type": "bulleted", "text": "AB = 4 cm", "children": [{"type": "paragraph", "text": "the base"}]},
                {"type": "todo", "text": "find the area", "checked": false},
                {"type": "quote", "text": "half base times height"},
                {"type": "image", "asset": "asset_note", "caption": "the figure"},
            ]})
        ),
        add(
            json!({"type": "image", "id": "i1", "x": 300, "y": 500, "w": 320, "h": 200, "asset": "asset_board", "caption": "Photo"})
        ),
        add(
            json!({"type": "material", "id": "q1", "x": 640, "y": 500, "w": 200, "h": 120, "kind": "quiz", "materialId": "mat_quiz", "title": "Areas quiz"})
        ),
        add(
            json!({"type": "link", "id": "yt", "x": 860, "y": 500, "w": 240, "h": 140, "url": "https://www.youtube.com/watch?v=dQw4w9WgXcQ"})
        ),
        add(
            json!({"type": "picture", "id": "p1", "x": 1100, "y": 500, "w": 96, "h": 96, "kind": "emoji", "ref": board_catalog::EMOJI[0]})
        ),
        add(
            json!({"type": "shape", "id": "tri", "shapeType": "triangle", "x": 1000, "y": 100, "w": 104, "h": 84, "marks": [
                {"id": "triangle-0", "type": "point", "shape": "triangle", "at": 0, "name": "A"},
                {"id": "triangle-1", "type": "point", "shape": "triangle", "at": 1, "name": "B"},
                {"id": "triangle-2", "type": "point", "shape": "triangle", "at": 2, "name": "C"},
                {"id": "M", "type": "point", "shape": "triangle", "at": 0.5, "name": "M"},
                {"id": "AB", "type": "segment", "shape": "triangle", "points": ["triangle-0", "triangle-1"], "ticks": 1},
                {"id": "CM", "type": "segment", "shape": "triangle", "points": ["triangle-2", "M"], "dash": true},
                {"id": "A", "type": "angle", "shape": "triangle", "points": ["triangle-1", "triangle-0", "triangle-2"], "arcs": 1, "measure": true},
                {"id": "P", "type": "point", "shape": "triangle", "at": [0.3, 0.3], "name": "P", "rule": {"kind": "on", "of": "CM", "t": 0.5}},
                {"id": "label", "type": "text", "shape": "triangle", "coords": [0.6, 0.6], "text": "isosceles"},
            ]})
        ),
        add(
            json!({"type": "shape", "id": "hex", "shapeType": "polygon", "x": 1000, "y": 250, "w": 115, "h": 100,
                "corners": [[0.25, 1], [0.75, 1], [1, 0.5], [0.75, 0], [0.25, 0], [0, 0.5]]})
        ),
        add(
            json!({"type": "solid", "id": "so", "x": 700, "y": 200, "w": 200, "h": 180, "form": [
                {"id": "base1", "kind": "cuboid", "w": 6, "d": 4, "h": 3},
                {"id": "top1", "kind": "pyramid", "h": 3},
            ], "marks": [
                {"id": "name-base1-cuboid-0", "on": [{"id": "base1", "kind": "cuboid"}], "type": "name", "at": {"part": 0, "corner": 0}, "text": "A"},
                {"id": "name-top1-pyramid-4", "on": [{"id": "top1", "kind": "pyramid"}], "type": "name", "at": {"part": 0, "corner": 4}, "text": "V"},
                {"id": "AG", "on": [{"id": "base1", "kind": "cuboid"}], "type": "segment", "from": {"part": 0, "corner": 0}, "to": {"part": 0, "corner": 6}},
                {"id": "len", "on": [{"id": "base1", "kind": "cuboid"}], "type": "length", "at": {"part": 0, "edge": [0, 1]}, "text": "6 cm"},
            ]})
        ),
        add(
            json!({"type":"statistics","id":"stats","x":400,"y":100,"w":300,"h":180,
            "data":{"kind":"histogram","edges":[0,5,15,20],"frequencies":[15,30,5],"xLabel":"Time (min)","yLabel":"Frequency density"}})
        ),
    ])
}

fn every_kind_board() -> Doc {
    let doc = first_state();
    run(&doc, every_kind()).unwrap();
    doc
}

/// What an edit made, as BlockSuite's editor holds it, keyed lists and
/// texts included.
fn element_map(doc: &Doc, id: &str) -> yrs::MapRef {
    let txn = doc.transact();
    let layout = records::layout(&txn).unwrap();
    match layout.elements.get(&txn, id) {
        Some(Out::YMap(map)) => map,
        _ => panic!("no element {id}"),
    }
}

/// A canvas never opened reads as the first state: no records, no bounds.
#[test]
fn the_first_state_reads_empty() {
    let answer = read(&first_state());
    assert_eq!(answer["count"], 0);
    assert_eq!(answer["bounds"], Value::Null);
    assert_eq!(answer["records"], json!([]));
    assert_eq!(answer["version"].as_str().unwrap().len(), 16);
}

/// Every addable kind is written, checked against the key table, and read
/// back as its record: places as numbers, texts as strings, keyed lists in
/// order, a group's children, a mind map's nodes, a note's blocks, derived
/// card props, in z-order after one another.
#[test]
fn every_kind_is_added_and_read_back() {
    let doc = first_state();
    let edited = run(&doc, every_kind()).unwrap();
    let ids: Vec<&str> = edited.answer["records"]
        .as_array()
        .unwrap()
        .iter()
        .map(|record| record["id"].as_str().unwrap())
        .collect();
    assert_eq!(
        ids,
        [
            "s1", "s2", "c1", "c2", "t1", "f1", "pl", "bars", "pie", "g1", "m1", "m2", "mm", "n1",
            "i1", "q1", "yt", "p1", "tri", "hex", "so", "stats"
        ]
    );
    assert_eq!(edited.answer["removed"], json!([]));
    let answer = read(&doc);
    let order: Vec<&str> = answer["records"]
        .as_array()
        .unwrap()
        .iter()
        .map(|record| record["id"].as_str().unwrap())
        .collect();
    assert_eq!(order, ids, "records read in the order they were added");
    assert_eq!(answer["count"], 22);
    assert_eq!(answer["version"], edited.answer["version"]);
    assert_eq!(
        answer["bounds"],
        json!({ "x": 0, "y": 40, "w": 1196, "h": 660 })
    );

    let s1 = record(&doc, "s1");
    assert_eq!(
        (
            s1["x"].clone(),
            s1["y"].clone(),
            s1["w"].clone(),
            s1["h"].clone()
        ),
        (json!(40), json!(40), json!(120), json!(60))
    );
    assert_eq!(s1["text"], "Base");
    assert!(s1.get("index").is_none() && s1.get("seed").is_none() && s1.get("xywh").is_none());
    assert_eq!(record(&doc, "s2")["shapeType"], "ellipse");
    // A connector's mode left out takes BlockSuite's default (Curve).
    assert_eq!(record(&doc, "c2")["mode"], 2);
    assert_eq!(record(&doc, "c1")["text"], "joins");
    let plane = record(&doc, "pl");
    let elements: Vec<&str> = plane["elements"]
        .as_array()
        .unwrap()
        .iter()
        .map(|element| element["id"].as_str().unwrap())
        .collect();
    assert_eq!(elements, ["A", "B", "C", "AB", "tri", "angle"]);
    assert_eq!(record(&doc, "bars")["bars"][1]["fill"], "#ff8800");
    assert_eq!(record(&doc, "bars")["labels"], json!([]));
    assert_eq!(record(&doc, "pie")["spokes"][1]["id"], "s120");
    assert_eq!(record(&doc, "g1")["children"], json!(["f1", "t1"]));
    assert_eq!(record(&doc, "g1")["title"], "Givens");
    assert_eq!(
        record(&doc, "mm")["nodes"],
        json!([{ "id": "m1" }, { "id": "m2", "parent": "m1" }])
    );
    assert_eq!(
        (
            record(&doc, "mm")["style"].clone(),
            record(&doc, "mm")["layoutType"].clone()
        ),
        (json!(1), json!(0))
    );
    let note = record(&doc, "n1");
    assert_eq!(note["background"], "--affine-note-background-yellow");
    assert_eq!(
        note["blocks"],
        json!([
            { "type": "h3", "text": "Given" },
            { "type": "bulleted", "text": "AB = 4 cm", "children": [{ "type": "paragraph", "text": "the base" }] },
            { "type": "todo", "text": "find the area", "checked": false },
            { "type": "quote", "text": "half base times height" },
            { "type": "image", "asset": "asset_note", "caption": "the figure" },
        ])
    );
    let image = record(&doc, "i1");
    assert_eq!(
        (image["asset"].clone(), image["caption"].clone()),
        (json!("asset_board"), json!("Photo"))
    );
    let quiz = record(&doc, "q1");
    assert_eq!(
        (
            quiz["kind"].clone(),
            quiz["title"].clone(),
            quiz["rotate"].clone()
        ),
        (json!("quiz"), json!("Areas quiz"), json!(0))
    );
    // The video id is the card's own, derived, not a record key.
    assert!(record(&doc, "yt").get("videoId").is_none());
    let txn = doc.transact();
    let blocks = txn.get_map(BOARD_ROOT).unwrap();
    let Some(Out::YMap(link)) = blocks.get(&txn, "yt") else {
        panic!("no link card");
    };
    assert_eq!(
        link.get(&txn, "prop:videoId")
            .map(|out| out.to_string(&txn)),
        Some("dQw4w9WgXcQ".into())
    );
    drop(txn);
    assert_eq!(record(&doc, "p1")["label"], "\u{1f600}");

    // A shape's marks in order, a ruled point put where its rule says (the
    // middle of CM is the box's middle); a polygon with its corners; a
    // solid with its form, marks and BlockSuite's turn.
    let tri = record(&doc, "tri");
    let marks: Vec<&str> = tri["marks"]
        .as_array()
        .unwrap()
        .iter()
        .map(|mark| mark["id"].as_str().unwrap())
        .collect();
    assert_eq!(
        marks,
        [
            "triangle-0",
            "triangle-1",
            "triangle-2",
            "M",
            "AB",
            "CM",
            "A",
            "P",
            "label"
        ]
    );
    assert_eq!(tri["marks"][7]["at"], json!([0, 0]));
    assert_eq!(record(&doc, "hex")["corners"][2], json!([1, 0.5]));
    assert_eq!(record(&doc, "hex")["marks"], json!([]));
    let so = record(&doc, "so");
    assert_eq!(
        so["form"][1],
        json!({ "id": "top1", "kind": "pyramid", "h": 3 })
    );
    assert_eq!(so["marks"][2]["id"], "AG");
    assert_eq!(
        (
            so["hiddenEdges"].clone(),
            so["pitch"].clone(),
            so["yaw"].clone()
        ),
        (json!("dashed"), json!(24), json!(-34))
    );

    // Each z-order key is one BlockSuite can keep placing between.
    let txn = doc.transact();
    let layout = records::layout(&txn).unwrap();
    let mut indexes: Vec<String> = layout
        .elements
        .iter(&txn)
        .filter_map(|(_, element)| match element {
            Out::YMap(element) => element
                .get(&txn, "index")
                .map(|index| index.to_string(&txn)),
            _ => None,
        })
        .collect();
    indexes.sort();
    assert!(
        indexes.iter().all(|index| notes::order::valid(index)),
        "{indexes:?}"
    );
    assert_eq!(indexes.first().map(String::as_str), Some("a0"));
}

/// A new element holds what BlockSuite's `addElement` writes for its type
/// (`board_catalog::DEFAULTS`: its renderer reads these unchecked and
/// BlockSuite never fills them on load), the record's own keys over them;
/// an edit's null writes a default back and a replace leaving keys out
/// takes them again. Fails if an element is written without a default, or
/// a null deletes a defaulted key.
#[test]
fn new_elements_hold_blocksuites_defaults() {
    let doc = every_kind_board();
    let added = every_kind();
    for (kind, defaults) in board_catalog::DEFAULTS {
        let given = added
            .as_array()
            .unwrap()
            .iter()
            .map(|op| &op["record"])
            .find(|record| record["type"] == *kind)
            .unwrap_or_else(|| panic!("every_kind adds no {kind}"));
        let read = record(&doc, given["id"].as_str().unwrap());
        for (key, text) in *defaults {
            let expected: Value = serde_json::from_str(text).unwrap();
            let expected = given.get(*key).unwrap_or(&expected);
            assert_eq!(&read[*key], expected, "{kind} {key}");
            assert!(read.get(*key).is_some(), "{kind} holds {key}");
        }
    }
    assert_eq!(
        record(&doc, "s1")["fillColor"],
        "#1e96eb",
        "the record's key wins"
    );

    let edit = |set: Value| {
        let seen = seen(&doc, "s1");
        run(
            &doc,
            json!([{ "op": "edit", "id": "s1", "seen": seen, "set": set }]),
        )
        .unwrap();
    };
    edit(json!({ "radius": 0.1 }));
    assert_eq!(record(&doc, "s1")["radius"], 0.1);
    edit(json!({ "radius": null, "fillColor": null }));
    let s1 = record(&doc, "s1");
    assert_eq!(
        (s1["radius"].clone(), s1["fillColor"].clone()),
        (json!(0), json!("#fcd34d"))
    );
    assert!(element_map(&doc, "s1").contains_key(&doc.transact(), "radius"));

    let seen = seen(&doc, "s2");
    let replace = json!([{ "op": "replace", "id": "s2", "seen": seen,
        "record": { "type": "shape", "x": 300, "y": 40, "w": 80, "h": 80 } }]);
    run(&doc, replace).unwrap();
    let s2 = record(&doc, "s2");
    assert_eq!(
        (s2["shapeType"].clone(), s2["roughness"].clone()),
        (json!("rect"), json!(1.4))
    );
}

/// An agent edit's update is all a replica needs: applied to another copy
/// of the board as it was, it reads the same; and the board room's own read
/// of a writer's update (`Board::read`) takes it as something new.
#[test]
fn the_update_carries_the_edit_and_the_room_takes_it() {
    let doc = first_state();
    let edited = run(&doc, every_kind()).unwrap();
    let update = edited.update.unwrap();
    let replica = replayed(&[BOARD_FIRST_STATE.to_vec(), update.clone()], 0).unwrap();
    assert_eq!(read(&replica), read(&doc));
    let seed = replayed(&[BOARD_FIRST_STATE.to_vec()], 0).unwrap();
    let indexes = Indexes::of_doc(&seed.transact());
    let board = Board::new(
        BOARD_FIRST_STATE.to_vec(),
        indexes,
        yrs::block::ClientID::new(99),
    );
    let decoded = yrs::Update::decode_v1(&update).unwrap();
    assert!(matches!(board.read(&update, &decoded), Ok(Read::New(_))));
}

/// `edit` changes the keys it names in place: a partial box merges, a text
/// is rewritten in its own Yjs text, `null` drops an optional key, a keyed
/// list keeps its kept items' order keys; the record's `seen` changes and
/// the answer names it.
#[test]
fn edit_changes_named_keys_in_place() {
    let doc = every_kind_board();
    let text_before = match element_map(&doc, "s1").get(&doc.transact(), "text") {
        Some(Out::YText(text)) => text,
        _ => panic!("no text"),
    };
    let order_of = |doc: &Doc, id: &str| {
        let txn = doc.transact();
        match element_map(doc, "pl").get(&txn, "elements") {
            Some(Out::YMap(elements)) => elements.get(&txn, id).map(|entry| entry.to_string(&txn)),
            _ => None,
        }
    };
    let held_order = order_of(&doc, "B");
    let old_seen = seen(&doc, "s1");
    let edited = run(
        &doc,
        json!([
            { "op": "edit", "id": "s1", "seen": old_seen, "set": { "x": 50, "text": "Height", "fillColor": null } },
            { "op": "edit", "id": "pl", "seen": seen(&doc, "pl"), "set": { "elements": [
                { "id": "B", "type": "point", "coords": [4, 0], "name": "B" },
                { "id": "D", "type": "point", "coords": [2, 2] },
            ] } },
        ]),
    )
    .unwrap();
    let s1 = record(&doc, "s1");
    assert_eq!(
        (s1["x"].clone(), s1["y"].clone(), s1["text"].clone()),
        (json!(50), json!(40), json!("Height"))
    );
    assert_eq!(s1["fillColor"], "#fcd34d", "a null puts the default back");
    assert_ne!(s1["seen"], old_seen);
    assert_eq!(
        edited.answer["records"][0],
        json!({ "id": "s1", "type": "shape", "seen": s1["seen"] })
    );
    match element_map(&doc, "s1").get(&doc.transact(), "text") {
        Some(Out::YText(text)) => assert_eq!(text, text_before, "the same Yjs text"),
        _ => panic!("no text"),
    }
    let elements: Vec<Value> = record(&doc, "pl")["elements"].as_array().unwrap().clone();
    assert_eq!(elements.len(), 2);
    assert_eq!(
        order_of(&doc, "B"),
        held_order,
        "a kept item keeps its order key"
    );
    assert_eq!(order_of(&doc, "A"), None);
    // A required key with no default cannot be dropped.
    let refused = run(
        &doc,
        json!([{ "op": "edit", "id": "f1", "seen": seen(&doc, "f1"), "set": { "latex": null } }]),
    )
    .err()
    .unwrap();
    assert_eq!(refused.code, "invalid_input");
    assert!(refused.message.contains("latex"), "{}", refused.message);
}

/// `replace` writes a whole new record under the same id, in place and at
/// the same z-order key: keys the new record leaves out go. A different
/// type is refused.
#[test]
fn replace_keeps_id_type_and_place_in_z_order() {
    let doc = every_kind_board();
    let index_of = |doc: &Doc| {
        element_map(doc, "s1")
            .get(&doc.transact(), "index")
            .map(|index| index.to_string(&doc.transact()))
    };
    let before = index_of(&doc);
    let order_before: Vec<Value> = read(&doc)["records"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| r["id"].clone())
        .collect();
    run(
        &doc,
        json!([{ "op": "replace", "id": "s1", "seen": seen(&doc, "s1"), "record": { "type": "shape", "x": 0, "y": 0, "w": 10, "h": 10 } }]),
    )
    .unwrap();
    let s1 = record(&doc, "s1");
    assert_eq!(
        (s1["shapeType"].clone(), s1["fillColor"].clone()),
        (json!("rect"), json!("#fcd34d")),
        "keys left out take their defaults"
    );
    assert!(s1.get("text").is_none(), "a key with no default goes");
    assert_eq!(index_of(&doc), before);
    let order_after: Vec<Value> = read(&doc)["records"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| r["id"].clone())
        .collect();
    assert_eq!(order_after, order_before);
    let refused = run(
        &doc,
        json!([{ "op": "replace", "id": "s1", "seen": seen(&doc, "s1"), "record": { "type": "text", "x": 0, "y": 0, "w": 10, "h": 10, "text": "x" } }]),
    )
    .err()
    .unwrap();
    assert_eq!(refused.code, "invalid_input");
}

/// `remove` takes an element's map, or a block with every block below it
/// and its place in its parent's children.
#[test]
fn remove_takes_elements_and_whole_blocks() {
    let doc = every_kind_board();
    let blocks_before = doc
        .transact()
        .get_map(BOARD_ROOT)
        .unwrap()
        .len(&doc.transact());
    let edited = run(
        &doc,
        json!([
            { "op": "remove", "id": "n1", "seen": seen(&doc, "n1") },
            { "op": "remove", "id": "pie", "seen": seen(&doc, "pie") },
        ]),
    )
    .unwrap();
    assert_eq!(edited.answer["removed"], json!(["n1", "pie"]));
    assert_eq!(record(&doc, "n1"), Value::Null);
    assert_eq!(record(&doc, "pie"), Value::Null);
    let txn = doc.transact();
    let blocks = txn.get_map(BOARD_ROOT).unwrap();
    // The note and its six blocks (five, one nested).
    assert_eq!(blocks.len(&txn), blocks_before - 7);
    let layout = records::layout(&txn).unwrap();
    let Some(Out::YMap(page)) = blocks.get(&txn, &layout.page) else {
        panic!("no page");
    };
    assert!(!records::child_ids(&txn, &page).contains(&"n1".to_owned()));
}

/// A `seen` that no longer matches refuses the whole call, nothing written,
/// with the records as they are now.
#[test]
fn a_stale_seen_refuses_the_call_with_current_records() {
    let doc = every_kind_board();
    let version = read(&doc)["version"].clone();
    let refused = run(
        &doc,
        json!([
            add(json!({ "type": "shape", "x": 0, "y": 0, "w": 1, "h": 1 })),
            { "op": "edit", "id": "s1", "seen": "0000000000000000", "set": { "x": 1 } },
        ]),
    )
    .err()
    .unwrap();
    assert_eq!(refused.code, "stale");
    let details = refused.details.unwrap();
    assert_eq!(details["records"][0]["id"], "s1");
    assert_eq!(details["records"][0]["seen"], seen(&doc, "s1"));
    assert_eq!(read(&doc)["version"], version, "nothing written");
}

/// A locked record refuses edit, replace and remove; a missing id refuses
/// with not_found.
#[test]
fn locked_and_missing_records_are_refused() {
    let doc = first_state();
    run(
        &doc,
        json!([add(
            json!({ "type": "shape", "id": "held", "x": 0, "y": 0, "w": 1, "h": 1, "locked": true })
        )]),
    )
    .unwrap();
    assert_eq!(record(&doc, "held")["locked"], true);
    let held = seen(&doc, "held");
    for op in [
        json!({ "op": "edit", "id": "held", "seen": held, "set": { "x": 5 } }),
        json!({ "op": "replace", "id": "held", "seen": held, "record": { "type": "shape", "x": 0, "y": 0, "w": 1, "h": 1 } }),
        json!({ "op": "remove", "id": "held", "seen": held }),
    ] {
        assert_eq!(run(&doc, json!([op])).err().unwrap().code, "locked");
    }
    let missing = run(&doc, json!([{ "op": "remove", "id": "nope", "seen": "x" }]))
        .err()
        .unwrap();
    assert_eq!(
        (missing.code, missing.details),
        ("not_found", Some(json!({ "id": "nope" })))
    );
}

/// A record a connector, group or mind map still names is not removed,
/// unless the same call removes or changes what names it. The refusal names
/// everything that still names each one.
#[test]
fn a_named_record_is_removed_only_with_what_names_it() {
    let doc = every_kind_board();
    run(
        &doc,
        json!([add(
            json!({ "type": "connector", "id": "c3", "source": { "id": "s1" }, "target": { "id": "t1" } })
        )]),
    )
    .unwrap();
    let refused = run(
        &doc,
        json!([
            { "op": "remove", "id": "s1", "seen": seen(&doc, "s1") },
            { "op": "remove", "id": "t1", "seen": seen(&doc, "t1") },
        ]),
    )
    .err()
    .unwrap();
    assert_eq!(refused.code, "referenced");
    assert_eq!(
        refused.message,
        "s1 is still named by c1, c3; t1 is still named by c3, g1"
    );
    // A refused call's copy is dropped, as the route drops it.
    let doc = every_kind_board();
    run(
        &doc,
        json!([
            { "op": "remove", "id": "c1", "seen": seen(&doc, "c1") },
            { "op": "remove", "id": "s1", "seen": seen(&doc, "s1") },
            { "op": "edit", "id": "g1", "seen": seen(&doc, "g1"), "set": { "children": ["t1"] } },
            { "op": "remove", "id": "f1", "seen": seen(&doc, "f1") },
        ]),
    )
    .unwrap();
    assert_eq!(record(&doc, "s1"), Value::Null);
    assert_eq!(record(&doc, "g1")["children"], json!(["t1"]));
    // A written connector names only what the board holds.
    let dangling = run(
        &doc,
        json!([add(
            json!({ "type": "connector", "source": { "id": "gone" }, "target": { "id": "s2" } })
        )]),
    )
    .err()
    .unwrap();
    assert_eq!(dangling.code, "invalid_input");
}

/// Freehand strokes and KLIPY pictures are never added (D4, D8); a call
/// takes at most 50 ops; a key the table does not list is refused.
#[test]
fn what_agents_never_write_is_refused() {
    let doc = first_state();
    for record in [
        json!({ "type": "brush", "x": 0, "y": 0, "w": 1, "h": 1 }),
        json!({ "type": "highlighter", "x": 0, "y": 0, "w": 1, "h": 1 }),
        json!({ "type": "picture", "x": 0, "y": 0, "w": 96, "h": 96, "kind": "klipy", "ref": "https://static.klipy.com/a.gif" }),
        json!({ "type": "shape", "x": 0, "y": 0, "w": 1, "h": 1, "colour": "red" }),
        json!({ "type": "shape", "x": 0, "y": 0, "w": 1, "h": 1, "fontStyle": "bold" }),
        json!({ "type": "formula", "x": 0, "y": 0, "w": 1, "h": 1, "latex": "x".repeat(2001) }),
        json!({ "type": "shape", "x": 0, "y": 0 }),
    ] {
        let refused = run(&doc, json!([add(record.clone())])).err();
        assert_eq!(
            refused.map(|refused| refused.code),
            Some("invalid_input"),
            "{record}"
        );
    }
    let many: Vec<Value> = (0..51)
        .map(|_| add(json!({ "type": "shape", "x": 0, "y": 0, "w": 1, "h": 1 })))
        .collect();
    assert_eq!(
        run(&doc, Value::Array(many)).err().unwrap().code,
        "invalid_input"
    );
    assert_eq!(read(&doc)["count"], 0);
}

/// An edit that changes nothing has no update.
#[test]
fn an_edit_that_changes_nothing_has_no_update() {
    let doc = every_kind_board();
    let edited = run(
        &doc,
        json!([{ "op": "edit", "id": "s1", "seen": seen(&doc, "s1"), "set": { "x": 40 } }]),
    )
    .unwrap();
    assert!(edited.update.is_none());
}

/// The geometry keys are checked as the browser checks them (Epo
/// 2026-12-07, Q1 A): a polygon has its corners, a shape's mark stands
/// where its type can have one, at most 100 on each type; a solid's form
/// stacks, its tilt is short of a quarter turn, and a write brings no more
/// than 32 of its marks into view unless it keeps fewer than it found.
#[test]
fn geometry_is_checked_as_the_browser_checks_it() {
    let doc = first_state();
    let why = |record: Value| refused(&doc, json!([add(record)])).message;
    let shape = |fields: Value| {
        let mut record = json!({ "type": "shape", "x": 0, "y": 0, "w": 10, "h": 10 });
        record
            .as_object_mut()
            .unwrap()
            .extend(fields.as_object().unwrap().clone());
        record
    };
    assert!(
        why(shape(json!({ "shapeType": "polygon" }))).contains("a polygon shape needs its corners")
    );
    assert!(
        why(shape(
            json!({ "shapeType": "polygon", "corners": [[0, 0], [1, 1]] })
        ))
        .contains("corners does not fit")
    );
    assert!(
        why(shape(json!({ "shapeType": "triangle", "marks": [{ "id": "O", "type": "point", "shape": "triangle", "at": "centre" }] })))
            .contains("marks: O: its at is no place on the triangle: a number from 0 to below 3")
    );
    // A mark's graph check gives its reason, as a plane's element's does.
    assert!(
        why(shape(json!({ "shapeType": "triangle", "marks": [{ "id": "s", "type": "segment", "shape": "triangle", "points": ["triangle-0"] }] })))
            .contains("marks: s: graph element: too few items")
    );
    let points = |shape: &str, n: usize| -> Vec<Value> {
        (0..n)
            .map(|i| json!({ "id": format!("{shape}{i}"), "type": "point", "shape": shape, "at": [0, 0] }))
            .collect()
    };
    run(
        &doc,
        json!([add(shape(
            json!({ "id": "full", "marks": points("rect", 100) })
        ))]),
    )
    .unwrap();
    // 150 more on another type, kept from before a person changed the type:
    // each type counts on its own.
    {
        let marks = match element_map(&doc, "full").get(&doc.transact(), "marks") {
            Some(Out::YMap(marks)) => marks,
            _ => panic!("no marks map"),
        };
        let mut txn = doc.transact_mut();
        for (i, mark) in points("triangle", 150).into_iter().enumerate() {
            let entry = json!({ "order": format!("t{i:04}"), "element": mark });
            marks.insert(
                &mut txn,
                format!("triangle{i}"),
                notes::figure_map::json_any(&entry),
            );
        }
    }
    run(
        &doc,
        json!([{ "op": "edit", "id": "full", "seen": seen(&doc, "full"), "set": { "x": 5 } }]),
    )
    .unwrap();
    assert!(
        why(shape(json!({ "marks": points("triangle", 1) })))
            .contains("mark triangle0 is on triangle, but the shape's marks are on rect")
    );
    assert!(
        why(shape(json!({ "marks": points("rect", 101) })))
            .contains("101 items on rect, at most 100")
    );

    let cuboid = json!([{ "id": "base1", "kind": "cuboid", "w": 6, "d": 4, "h": 3 }]);
    let solid = |id: &str, form: &Value, marks: Vec<Value>| json!({ "type": "solid", "id": id, "x": 0, "y": 0, "w": 100, "h": 100, "form": form, "marks": marks });
    let on = |kind: &str, n: usize| -> Vec<Value> {
        (0..n)
            .map(|i| json!({ "id": format!("{kind}{i}"), "on": [{ "id": "base1", "kind": kind }], "type": "point",
                "at": { "part": 0, "edge": [0, 1], "t": i as f64 / 64.0 }, "text": "" }))
            .collect()
    };
    let mut name = json!({ "type": "name", "id": "name-base1-cuboid-3",
        "on": [{"id": "base1", "kind": "cuboid"}], "at": 3, "text": "X" });
    assert!(why(solid("s", &cuboid, vec![name.clone()])).contains(
        r#"name-base1-cuboid-3: a name needs an at object like {"part": 0, "corner": 3}"#
    ));
    name["at"] = json!({"part": 0, "corner": 3});
    let mut wrong = name.clone();
    wrong["id"] = json!("X");
    assert!(why(solid("s", &cuboid, vec![wrong])).contains("id must be name-base1-cuboid-3"));
    run(
        &doc,
        json!([add(solid("named", &cuboid, vec![name.clone()]))]),
    )
    .unwrap();
    assert_eq!(record(&doc, "named")["marks"][0], name);

    let cone_on_cube = json!([{ "id": "base1", "kind": "cube", "a": 4 }, { "id": "top1", "kind": "cone", "h": 2 }]);
    assert!(why(solid("s", &cone_on_cube, Vec::new())).contains("form does not fit"));
    let mut tilted = solid("s", &cuboid, Vec::new());
    tilted["depthScale"] = json!(1.5);
    assert!(why(tilted.clone()).contains("depthScale does not fit"));
    tilted["depthScale"] = json!(0.5);
    tilted["depthAngle"] = json!(181);
    assert!(why(tilted.clone()).contains("depthAngle does not fit"));
    tilted["depthAngle"] = json!(135);
    tilted["pitch"] = json!(95);
    assert!(why(tilted).contains("pitch does not fit"));
    assert!(
        why(json!({ "type": "solid", "x": 0, "y": 0, "w": 9, "h": 9 }))
            .contains("form is required")
    );
    assert!(why(solid("s", &cuboid, on("cuboid", 33))).contains("33 in view, at most 32"));
    // Marks made on another kind are kept out of view.
    run(
        &doc,
        json!([add(solid(
            "so",
            &cuboid,
            [on("cuboid", 32), on("cube", 32)].concat()
        ))]),
    )
    .unwrap();
    // People's merged marks past the cap stay; an agent's write adds none.
    {
        let marks = match element_map(&doc, "so").get(&doc.transact(), "marks") {
            Some(Out::YMap(marks)) => marks,
            _ => panic!("no marks map"),
        };
        let extra =
            notes::figure_map::json_any(&json!({ "order": "Zz", "element": on("cuboid", 33)[32] }));
        marks.insert(&mut doc.transact_mut(), "cuboid32", extra);
    }
    let edit =
        |set: Value| json!([{ "op": "edit", "id": "so", "seen": seen(&doc, "so"), "set": set }]);
    run(&doc, edit(json!({ "x": 10 }))).unwrap();
    assert!(
        refused(&doc, edit(json!({ "marks": on("cuboid", 34) })))
            .message
            .contains("34 in view, at most 32")
    );
}

/// What settling would lose from a write is refused instead: a rule naming
/// an element the figure doesn't hold, a rule on a ready-made corner, a ready
/// corner away from its place, and a rule beside a number `at`.
#[test]
fn rules_settling_would_drop_are_refused() {
    let doc = first_state();
    let why = |record: Value| refused(&doc, json!([add(record)])).message;
    let plane = json!({ "type": "plane", "x": 0, "y": 0, "w": 300, "h": 300, "elements": [
        { "id": "A", "type": "point", "coords": [0, 0] },
        { "id": "M", "type": "point", "coords": [1, 1], "rule": { "kind": "on", "of": "AB", "t": 0.5 } },
    ] });
    assert!(why(plane).contains("point M: its rule names AB, which is not in the figure"));
    let corner = json!({ "type": "shape", "shapeType": "triangle", "x": 0, "y": 0, "w": 100, "h": 100, "marks": [
        { "id": "c", "type": "circle", "center": "triangle-0", "radius": 0.5, "shape": "triangle" },
        { "id": "triangle-1", "type": "point", "at": 1, "shape": "triangle",
          "rule": { "kind": "on", "of": "c", "t": 0 } },
    ] });
    assert!(
        why(corner).contains("point triangle-1 stands where its shape puts it and takes no rule")
    );
    let triangle = |marks: Value| json!({ "type": "shape", "shapeType": "triangle", "x": 0, "y": 0, "w": 100, "h": 100, "marks": marks });
    assert!(
        why(triangle(
            json!([{ "id": "triangle-0", "type": "point", "at": 1.5, "shape": "triangle" }])
        ))
        .contains("point triangle-0 stands where its shape puts it: its at is 0")
    );
    let on_outline = triangle(json!([
        { "id": "s", "type": "segment", "points": ["triangle-0", "triangle-2"], "shape": "triangle" },
        { "id": "X", "type": "point", "at": 0.5, "shape": "triangle",
          "rule": { "kind": "cross", "of": ["s", "triangle-outline"] } },
    ]));
    assert!(why(on_outline).contains("point X is on the outline by its number at"));
}

/// What people's merges leave is kept as the editor keeps it: a rule whose
/// element went is dropped when the figure is written again, a list past its
/// cap is taken back while it grows no longer, and a solid's form may bring
/// more than 32 marks into view.
#[test]
fn people_s_merged_figures_are_kept_as_the_editor_keeps_them() {
    let doc = first_state();
    run(&doc, json!([add(json!({ "id": "pl", "type": "plane", "x": 0, "y": 0, "w": 300, "h": 300,
        "x0": -1, "y0": 5, "ppu": 40, "elements": [
        { "id": "A", "type": "point", "coords": [0, 0] },
        { "id": "B", "type": "point", "coords": [4, 0] },
        { "id": "AB", "type": "segment", "points": ["A", "B"] },
        { "id": "M", "type": "point", "coords": [1, 1], "rule": { "kind": "on", "of": "AB", "t": 0.5 } },
    ] }))]))
    .unwrap();
    let edit = |id: &str, set: Value| json!([{ "op": "edit", "id": id, "seen": seen(&doc, id), "set": set }]);
    // The agent's own removal of what M stands on is refused.
    let without_ab: Vec<Value> = record(&doc, "pl")["elements"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|element| element["id"] != "AB")
        .cloned()
        .collect();
    assert!(
        refused(&doc, edit("pl", json!({ "elements": without_ab })))
            .message
            .contains("point M: its rule names AB, which this write removes")
    );
    // A person deletes AB while another places M on it.
    {
        let elements = match element_map(&doc, "pl").get(&doc.transact(), "elements") {
            Some(Out::YMap(elements)) => elements,
            _ => panic!("no elements map"),
        };
        elements.remove(&mut doc.transact_mut(), "AB");
    }
    let mut elements = record(&doc, "pl")["elements"].as_array().unwrap().clone();
    elements.push(json!({ "id": "C", "type": "point", "coords": [0, 3] }));
    // Renaming M keeps its rule as it was: settling drops it.
    for element in &mut elements {
        if element["id"] == "M" {
            element["name"] = json!("M");
        }
    }
    run(&doc, edit("pl", json!({ "elements": elements }))).unwrap();
    let m = record(&doc, "pl")["elements"]
        .as_array()
        .unwrap()
        .iter()
        .find(|element| element["id"] == "M")
        .cloned()
        .unwrap();
    assert_eq!(
        m,
        json!({ "coords": [2, 0], "id": "M", "name": "M", "type": "point" })
    );

    // 150 marks on one type, as two people's adds merge them.
    run(
        &doc,
        json!([add(
            json!({ "id": "sq", "type": "shape", "x": 0, "y": 0, "w": 100, "h": 100 })
        )]),
    )
    .unwrap();
    {
        let marks = match element_map(&doc, "sq").get(&doc.transact(), "marks") {
            Some(Out::YMap(marks)) => marks,
            _ => panic!("no marks map"),
        };
        let mut txn = doc.transact_mut();
        for i in 0..150 {
            let mark = json!({ "order": format!("a{i:04}"), "element":
                { "id": format!("p{i}"), "type": "point", "at": [0, 0], "shape": "rect" } });
            marks.insert(
                &mut txn,
                format!("p{i}"),
                notes::figure_map::json_any(&mark),
            );
        }
    }
    run(&doc, edit("sq", json!({ "x": 10 }))).unwrap();
    let mut marks = record(&doc, "sq")["marks"].as_array().unwrap().clone();
    marks[0]["name"] = json!("P");
    run(&doc, edit("sq", json!({ "marks": marks }))).unwrap();
    marks.push(json!({ "id": "p150", "type": "point", "at": [0, 0], "shape": "rect" }));
    assert!(
        refused(&doc, edit("sq", json!({ "marks": marks })))
            .message
            .contains("151 items on rect, at most 100")
    );

    // 32 marks in view on the cube and 32 kept on the top part as a cuboid.
    let on = |part: &str, kind: &str| -> Vec<Value> {
        (0..32)
            .map(|i| json!({ "id": format!("{part}{i}"), "on": [{ "id": part, "kind": kind }], "type": "point",
                "at": { "part": 0, "edge": [0, 1], "t": i as f64 / 64.0 }, "text": "" }))
            .collect()
    };
    let marks: Vec<Value> = [on("base1", "cube"), on("top1", "cuboid")].concat();
    run(&doc, json!([add(json!({ "id": "so", "type": "solid", "x": 0, "y": 0, "w": 100, "h": 100,
        "form": [{ "id": "base1", "kind": "cube", "a": 4 }, { "id": "top1", "kind": "pyramid", "h": 2 }],
        "marks": marks }))]))
    .unwrap();
    run(&doc, edit("so", json!({ "form": [{ "id": "base1", "kind": "cube", "a": 4 }, { "id": "top1", "kind": "cuboid", "h": 2 }] })))
        .unwrap();
}

#[test]
fn resizing_a_marked_shape_reprojects_its_altitude() {
    let doc = first_state();
    run(&doc, json!([add(json!({"id":"q","type":"shape","shapeType":"rect","x":0,"y":0,"w":102,"h":102,"strokeWidth":2,
        "marks":[{"id":"H","type":"point","at":[0,0],"shape":"rect","rule":{"kind":"foot","of":["rect-0","rect-2"],"from":"rect-3"}}]
    }))])).unwrap();
    let resize = |set: Value| {
        run(
            &doc,
            json!([{"op":"edit","id":"q","seen":seen(&doc,"q"),"set":set}]),
        )
        .unwrap()
    };
    resize(json!({"w":202}));
    assert_eq!(record(&doc, "q")["marks"][0]["at"], json!([-0.3, -0.3]));
    resize(json!({"h":202}));
    assert_eq!(record(&doc, "q")["marks"][0]["at"], json!([0, 0]));
}

/// An edit of a polygon's corners settles its ruled marks again, as the
/// editor's corner drag does.
#[test]
fn a_corners_edit_settles_the_figure_again() {
    let doc = first_state();
    run(&doc, json!([add(json!({ "id": "q", "type": "shape", "shapeType": "polygon", "x": 0, "y": 0, "w": 100, "h": 100,
        "strokeWidth": 2, "corners": [[0, 1], [1, 1], [1, 0], [0, 0]], "marks": [
        { "id": "AC", "type": "segment", "points": ["polygon-0", "polygon-2"], "shape": "polygon" },
        { "id": "BD", "type": "segment", "points": ["polygon-1", "polygon-3"], "shape": "polygon" },
        { "id": "K", "type": "point", "at": [0.3, 0.3], "rule": { "kind": "cross", "of": ["AC", "BD"] }, "shape": "polygon" },
    ] }))]))
    .unwrap();
    let k = |doc: &Doc| {
        record(doc, "q")["marks"]
            .as_array()
            .unwrap()
            .iter()
            .find(|mark| mark["id"] == "K")
            .unwrap()["at"]
            .clone()
    };
    assert_eq!(k(&doc), json!([0, 0]));
    run(
        &doc,
        json!([{ "op": "edit", "id": "q", "seen": seen(&doc, "q"),
        "set": { "corners": [[0, 1], [1, 1], [1, 0], [0.5, 0]] } }]),
    )
    .unwrap();
    // AC is y = x and BD runs from (0.5, -0.5) to (0, 0.5): they cross at 1/6,
    // a hair inside it on the outline a 2 px stroke (the editor's least) sets.
    assert_eq!(k(&doc), json!([0.166666, 0.166666]));
}

/// Ruled points are stored where their rules put them, whatever coordinates
/// the agent sent (Epo 2026-12-07, Q2 A): on a plane in its units, on a
/// shape as places on it; an edit of the list settles it again.
#[test]
fn ruled_points_are_stored_where_their_rules_put_them() {
    let doc = first_state();
    let elements = |b: [i32; 2]| {
        json!([
            { "id": "A", "type": "point", "coords": [0, 0] },
            { "id": "B", "type": "point", "coords": b },
            { "id": "AB", "type": "segment", "points": ["A", "B"] },
            { "id": "M", "type": "point", "coords": [9, 9], "rule": { "kind": "on", "of": "AB", "t": 0.25 } },
        ])
    };
    run(
        &doc,
        json!([add(
            json!({ "type": "plane", "id": "pl", "x": 0, "y": 0, "w": 300, "h": 200,
            "x0": 0, "y0": 0, "ppu": 20, "elements": elements([4, 0]) })
        )]),
    )
    .unwrap();
    assert_eq!(record(&doc, "pl")["elements"][3]["coords"], json!([1, 0]));
    run(
        &doc,
        json!([{ "op": "edit", "id": "pl", "seen": seen(&doc, "pl"), "set": { "elements": elements([8, 0]) } }]),
    )
    .unwrap();
    assert_eq!(record(&doc, "pl")["elements"][3]["coords"], json!([2, 0]));

    // A circle 100 across inside its stroke: the tangent from E, a radius
    // right of the rim, touches it 60° round.
    run(
        &doc,
        json!([add(json!({ "type": "shape", "id": "c", "shapeType": "ellipse", "x": 0, "y": 0, "w": 104, "h": 104, "marks": [
            { "id": "ellipse-o", "type": "point", "shape": "ellipse", "at": "centre", "name": "O" },
            { "id": "E", "type": "point", "shape": "ellipse", "at": [1, 0], "name": "E" },
            { "id": "T", "type": "point", "shape": "ellipse", "at": [0, 0], "name": "T",
                "rule": { "kind": "touch", "of": "ellipse-outline", "from": "E", "pick": 0 } },
        ] }))]),
    )
    .unwrap();
    assert_eq!(record(&doc, "c")["marks"][2]["at"], json!([0.25, 0.433013]));
}

/// The boards `fixtures/agent-boards.json` pins: every kind an agent adds,
/// and the same board after edits, replaces and removes. The TS test runs
/// `boardRules`' saved-board check over them. Set CAPY_WRITE_AGENT_BOARDS=1
/// to write the file again after the writer changes.
fn refused(doc: &Doc, ops: Value) -> Refusal {
    run(doc, ops).err().expect("the call is refused")
}

/// An add's own id is one nothing on the board or earlier in the call
/// holds, and a valid one; otherwise the call is refused, naming its op
/// (from 1), never written under another id. An add refused so makes no
/// id new: a later op of the call on it is not let past the person's lock
/// or seen, nor a connector bound to the person's element.
#[test]
fn an_add_takes_only_a_free_valid_id() {
    let doc = first_state();
    run(
        &doc,
        json!([add(
            json!({ "type": "shape", "id": "e1", "x": 0, "y": 0, "w": 10, "h": 10, "locked": true })
        )]),
    )
    .unwrap();
    let taken = refused(
        &doc,
        json!([
            add(json!({ "type": "shape", "id": "e1", "x": 0, "y": 0, "w": 1, "h": 1 })),
            { "op": "edit", "id": "e1", "seen": "junk", "set": { "x": 5 } },
            add(json!({ "type": "connector", "source": { "id": "e1" }, "target": { "position": [0, 0] } })),
        ]),
    );
    assert_eq!(taken.code, "invalid_input");
    assert!(
        taken.message.starts_with("op 1: the id e1 is taken"),
        "{}",
        taken.message
    );
    let twice = refused(
        &doc,
        json!([
            add(json!({ "type": "shape", "id": "e2", "x": 0, "y": 0, "w": 1, "h": 1 })),
            add(json!({ "type": "shape", "id": "e2", "x": 0, "y": 0, "w": 1, "h": 1 })),
        ]),
    );
    assert!(
        twice.message.starts_with("op 2: the id e2 is taken"),
        "{}",
        twice.message
    );
    let bad = refused(
        &doc,
        json!([add(
            json!({ "type": "shape", "id": "not an id", "x": 0, "y": 0, "w": 1, "h": 1 })
        )]),
    );
    assert!(bad.message.starts_with("op 1: an id is"), "{}", bad.message);
    assert_eq!(read(&doc)["count"], 1);
}

/// A record is locked when it or any group or mind map holding it, however
/// far up, is locked itself (BlockSuite's `isLocked`): an edit, replace or
/// remove of it is refused, naming the lock's holder.
#[test]
fn a_locked_holder_locks_what_it_holds() {
    let doc = every_kind_board();
    let ops = |id: &str, doc: &Doc| {
        let seen = seen(doc, id);
        [
            json!({ "op": "edit", "id": id, "seen": seen, "set": { "x": 5 } }),
            json!({ "op": "remove", "id": id, "seen": seen }),
        ]
    };
    run(
        &doc,
        json!([add(
            json!({ "type": "group", "id": "outer", "children": ["g1"], "locked": true })
        )]),
    )
    .unwrap();
    for op in ops("t1", &doc) {
        let refusal = refused(&doc, json!([op]));
        assert_eq!(refusal.code, "locked");
        assert_eq!(
            refusal.details,
            Some(json!({ "id": "t1", "lockedBy": "outer" }))
        );
    }
    let seen = seen(&doc, "mm");
    run(
        &doc,
        json!([{ "op": "edit", "id": "mm", "seen": seen, "set": { "locked": true } }]),
    )
    .unwrap();
    for op in ops("m2", &doc) {
        assert_eq!(
            refused(&doc, json!([op])).details,
            Some(json!({ "id": "m2", "lockedBy": "mm" }))
        );
    }
}

/// A mind map is written only as `boardLoad.ts` `mindmapNodesFit` takes it:
/// its nodes shapes no group or other mind map holds, one root, no parent
/// cycle. Groups hold no id another group holds, and none holds itself
/// (BlockSuite's `getTopElements` never ends on it).
#[test]
fn groups_and_mind_maps_are_written_only_as_blocksuite_draws_them() {
    let shapes = || {
        ["A", "B", "C"]
            .map(|id| add(json!({ "type": "shape", "id": id, "x": 0, "y": 0, "w": 10, "h": 10 })))
    };
    let mut ops = shapes().to_vec();
    ops.push(add(json!({ "type": "mindmap", "id": "map", "nodes": [
        { "id": "A" }, { "id": "B", "parent": "C" }, { "id": "C", "parent": "B" },
    ] })));
    let cycle = refused(&first_state(), json!(ops));
    assert_eq!(cycle.code, "invalid_input");
    assert!(cycle.message.contains("form a cycle"), "{}", cycle.message);

    let mut ops = shapes().to_vec();
    ops.push(add(
        json!({ "type": "group", "id": "box", "children": ["B"] }),
    ));
    ops.push(add(json!({ "type": "mindmap", "id": "map", "nodes": [{ "id": "A" }, { "id": "B", "parent": "A" }] })));
    let owned = refused(&first_state(), json!(ops));
    // Held by the group and the mind map both: said first as such.
    assert!(
        owned.message.contains("B is held by box and map"),
        "{}",
        owned.message
    );

    let mut ops = shapes().to_vec();
    ops.push(add(
        json!({ "type": "mindmap", "id": "map", "nodes": [{ "id": "A" }, { "id": "B" }] }),
    ));
    let roots = refused(&first_state(), json!(ops));
    assert!(
        roots.message.contains("2 nodes have no parent"),
        "{}",
        roots.message
    );

    let mut ops = shapes().to_vec();
    ops.push(add(
        json!({ "type": "group", "id": "g1", "children": ["A", "g2"] }),
    ));
    ops.push(add(
        json!({ "type": "group", "id": "g2", "children": ["B", "g1"] }),
    ));
    let looped = refused(&first_state(), json!(ops));
    assert!(
        looped.message.contains("holds itself"),
        "{}",
        looped.message
    );

    let mut ops = shapes().to_vec();
    ops.push(add(
        json!({ "type": "group", "id": "g1", "children": ["A"] }),
    ));
    ops.push(add(
        json!({ "type": "group", "id": "g2", "children": ["A", "B"] }),
    ));
    let twice = refused(&first_state(), json!(ops));
    assert!(
        twice.message.contains("A is held by g1 and g2"),
        "{}",
        twice.message
    );
}

/// A mind map holds at least its root node (`boardLoad.ts`
/// `mindmapNodesFit` wants one): one added with no nodes, with an empty list,
/// or edited to none as its shapes go is refused, naming its op. Fails if the
/// writer lets a mind map with no nodes through, which the browser draws as
/// a placeholder.
#[test]
fn a_mind_map_needs_its_root() {
    for (n, ops) in [
        (1, json!([add(json!({ "type": "mindmap", "id": "map" }))])),
        (
            2,
            json!([
                add(json!({ "type": "shape", "id": "A", "x": 0, "y": 0, "w": 10, "h": 10 })),
                add(json!({ "type": "mindmap", "id": "map", "nodes": [] })),
            ]),
        ),
    ] {
        let refusal = refused(&first_state(), ops);
        assert_eq!(refusal.code, "invalid_input");
        assert_eq!(
            refusal.message,
            format!(
                "op {n}: mind map map: it has no nodes; a mind map needs at least its root node"
            )
        );
    }
    let doc = every_kind_board();
    let emptied = refused(
        &doc,
        json!([
            { "op": "remove", "id": "m2", "seen": seen(&doc, "m2") },
            { "op": "edit", "id": "mm", "seen": seen(&doc, "mm"), "set": { "nodes": [] } },
            { "op": "remove", "id": "m1", "seen": seen(&doc, "m1") },
        ]),
    );
    assert!(
        emptied
            .message
            .starts_with("op 2: mind map mm: it has no nodes"),
        "{}",
        emptied.message
    );
}

/// A person's freehand stroke, as the editor stores one (two points), at a
/// width the editor offers for its kind.
fn add_stroke(doc: &Doc, kind: &str, id: &str) {
    let width = if kind == "highlighter" { 10.0 } else { 4.0 };
    let mut txn = doc.transact_mut();
    let layout = records::layout(&txn).unwrap();
    let map = layout
        .elements
        .insert(&mut txn, id, yrs::MapPrelim::default());
    let mut points = vec![2u8, 0, 0, 0];
    points.extend([0u8; 16]);
    for (key, value) in [
        ("id", yrs::Any::from(id)),
        ("type", yrs::Any::from(kind)),
        ("index", yrs::Any::from("a0")),
        ("seed", yrs::Any::Number(1.0)),
        ("xywh", yrs::Any::from("[0,0,20,10]")),
        ("lineWidth", yrs::Any::Number(width)),
        ("rotate", yrs::Any::Number(0.0)),
        ("points", yrs::Any::Buffer(points.into())),
    ] {
        map.insert(&mut txn, key, value);
    }
}

/// A freehand stroke is moved and turned, never resized: BlockSuite fits
/// its points to a new box or line width only for a person's own change, so
/// an edit of w, h or lineWidth is refused, naming its op, and a replace or
/// a write of its points is too. Fails if an agent's edit leaves a stroke's
/// points drawn at its old size.
#[test]
fn a_stroke_is_moved_and_turned_never_resized() {
    for kind in ["brush", "highlighter"] {
        let doc = first_state();
        add_stroke(&doc, kind, "pen");
        run(
            &doc,
            json!([{ "op": "edit", "id": "pen", "seen": seen(&doc, "pen"),
                "set": { "x": 5, "y": 6, "w": 20, "rotate": 30 } }]),
        )
        .unwrap();
        let moved = record(&doc, "pen");
        assert_eq!(
            (
                &moved["x"],
                &moved["y"],
                &moved["w"],
                &moved["h"],
                &moved["rotate"]
            ),
            (&json!(5), &json!(6), &json!(20), &json!(10), &json!(30)),
            "{kind}"
        );
        assert_eq!(moved["pointCount"], 2, "{kind}");
        let seen = seen(&doc, "pen");
        for set in [
            json!({ "w": 40 }),
            json!({ "h": 5, "x": 0 }),
            json!({ "lineWidth": 8 }),
        ] {
            let refusal = refused(
                &doc,
                json!([{ "op": "edit", "id": "pen", "seen": seen, "set": set }]),
            );
            assert_eq!(refusal.code, "invalid_input", "{kind} {set}");
            assert!(
                refusal
                    .message
                    .starts_with("op 1: a freehand stroke keeps its size and line width"),
                "{}",
                refusal.message
            );
        }
        for op in [
            json!({ "op": "replace", "id": "pen", "seen": seen,
                "record": { "type": kind, "x": 0, "y": 0, "w": 20, "h": 10 } }),
            json!({ "op": "edit", "id": "pen", "seen": seen, "set": { "points": [[0, 0], [1, 1]] } }),
        ] {
            assert_eq!(refused(&doc, json!([op])).code, "invalid_input", "{kind}");
        }
        assert_eq!(record(&doc, "pen"), moved);
    }
}

/// A loaded board room that does not hand over its board or mark refuses
/// an agent's read or edit, closed channel or no answer in time, instead of
/// answering from the stored board, which lacks its unsaved updates; once
/// the room has unloaded the stored board answers. Fails if a silent loaded
/// room falls back to the stored board.
#[tokio::test(start_paused = true)]
async fn a_silent_loaded_room_refuses_instead_of_the_stored_board() {
    use crate::edits::DocumentError;
    let app = crate::http::tests::offline_app();
    let room = "material:m1:schema:1";
    let (tx, commands) = tokio::sync::mpsc::channel(4);
    let handle = app.rooms.get_or_spawn(room, |id| crate::app::RoomHandle {
        id,
        tx,
        view: Default::default(),
    });
    let silent = |answer: Result<bool, DocumentError>| {
        matches!(answer, Err(DocumentError::Edit { code, message, .. })
            if code == "unavailable_target" && message == super::ROOM_SILENT)
    };
    // It takes each command and never answers, then its channel closes.
    assert!(silent(
        super::live_board(&app, room).await.map(|b| b.is_some())
    ));
    assert!(silent(
        super::live_mark(&app, room).await.map(|m| m.is_some())
    ));
    drop(commands);
    assert!(silent(
        super::live_board(&app, room).await.map(|b| b.is_some())
    ));
    assert!(app.rooms.remove_if(room, handle.id, || true));
    assert!(super::live_board(&app, room).await.unwrap().is_none());
    assert!(super::live_mark(&app, room).await.unwrap().is_none());
    let _ = std::fs::remove_dir_all(&app.config.source_disk_dir);
}

/// `replace` keeps an element's comment threads (`comments`) and a block's
/// (`prop:comments`) on the same id, and builds the rest as an add would: a
/// note replaced without blocks holds none, its old blocks gone.
#[test]
fn replace_keeps_comments_and_builds_the_rest_as_an_add() {
    let doc = every_kind_board();
    let thread = yrs::Any::Map(std::sync::Arc::new(
        [("c1".to_owned(), yrs::Any::Bool(true))]
            .into_iter()
            .collect(),
    ));
    {
        let mut txn = doc.transact_mut();
        let layout = records::layout(&txn).unwrap();
        let Some(Out::YMap(shape)) = layout.elements.get(&txn, "s1") else {
            panic!("no s1");
        };
        shape.insert(&mut txn, "comments", thread.clone());
        let Some(Out::YMap(note)) = layout.blocks.get(&txn, "n1") else {
            panic!("no n1");
        };
        // A block's prop object is a nested map, as BlockSuite stores it.
        let comments = note.insert(&mut txn, "prop:comments", yrs::MapPrelim::default());
        comments.insert(&mut txn, "c1", true);
    }
    let old_blocks: Vec<String> = {
        let txn = doc.transact();
        let layout = records::layout(&txn).unwrap();
        let Some(Out::YMap(note)) = layout.blocks.get(&txn, "n1") else {
            panic!("no n1");
        };
        records::child_ids(&txn, &note)
    };
    assert!(!old_blocks.is_empty());
    run(
        &doc,
        json!([
            { "op": "replace", "id": "s1", "seen": seen(&doc, "s1"), "record": { "type": "shape", "x": 0, "y": 0, "w": 10, "h": 10 } },
            { "op": "replace", "id": "n1", "seen": seen(&doc, "n1"), "record": { "type": "note", "x": 0, "y": 500, "w": 240, "h": 160 } },
        ]),
    )
    .unwrap();
    let txn = doc.transact();
    let layout = records::layout(&txn).unwrap();
    let Some(Out::YMap(shape)) = layout.elements.get(&txn, "s1") else {
        panic!("no s1");
    };
    assert!(matches!(shape.get(&txn, "comments"), Some(Out::Any(held)) if held == thread));
    let Some(Out::YMap(note)) = layout.blocks.get(&txn, "n1") else {
        panic!("no n1");
    };
    assert!(
        matches!(note.get(&txn, "prop:comments"), Some(Out::YMap(comments)) if comments.contains_key(&txn, "c1"))
    );
    assert_eq!(records::child_ids(&txn, &note), Vec::<String>::new());
    assert!(
        old_blocks
            .iter()
            .all(|id| !layout.blocks.contains_key(&txn, id))
    );
    drop(txn);
    assert!(
        record(&doc, "n1")
            .get("blocks")
            .is_none_or(|blocks| blocks == &json!([]))
    );
}

/// The version is one hash of the board's content: the same updates read
/// the same whatever order they came in, and contributor markers (a room
/// life's own client, which its stored copy may not hold yet) move nothing.
#[test]
fn the_version_is_the_same_for_the_same_content() {
    let base = BOARD_FIRST_STATE.to_vec();
    let made = |client: u64, id: &str| {
        let doc = replayed(std::slice::from_ref(&base), client).unwrap();
        let before = doc.transact().state_vector();
        run(
            &doc,
            json!([add(
                json!({ "type": "shape", "id": id, "x": 0, "y": 0, "w": 1, "h": 1 })
            )]),
        )
        .unwrap();
        doc.transact().encode_state_as_update_v1(&before)
    };
    let (one, two) = (made(11, "one"), made(12, "two"));
    let forward = replayed(&[base.clone(), one.clone(), two.clone()], 21).unwrap();
    let backward = replayed(&[base.clone(), two, one], 22).unwrap();
    let version = records::version(&forward.transact());
    assert_eq!(version, records::version(&backward.transact()));
    {
        let markers = forward.get_or_insert_map(ydoc::CONTRIBUTORS_ROOT);
        markers.insert(&mut forward.transact_mut(), "user_1", true);
    }
    assert_eq!(records::version(&forward.transact()), version);
}

/// A canvas edit's answer reads its touched records alone
/// (`records::seen_of_ids`): each record's kind and seen are the whole
/// read's, notes with their blocks included, and a name that is no record is
/// left out.
#[test]
fn the_touched_records_read_as_the_whole_board_does() {
    for (name, doc) in fixture_boards() {
        let txn = doc.transact();
        let read = records::read(&txn).unwrap();
        let mut ids: Vec<String> = read.records.iter().map(|found| found.id.clone()).collect();
        ids.push("no-such-record".into());
        let alone = records::seen_of_ids(&txn, &ids).unwrap();
        let whole: Vec<records::Seen> = read
            .records
            .iter()
            .map(|found| records::Seen {
                id: found.id.clone(),
                kind: found.kind.clone(),
                seen: found.seen.clone(),
            })
            .collect();
        assert_eq!(alone, whole, "{name}");
    }
}

/// A read's pages: from `from`, records within `budget` bytes (a comma
/// each), one at least, a record over the budget alone cut to its id, type,
/// seen and box; `next` names the following page's first record, null after
/// the last, and `id` answers one record whole.
#[test]
fn reads_come_in_pages_within_their_budget() {
    let doc = every_kind_board();
    let built = super::cache::Built::of(&records::read(&doc.transact()).unwrap());
    let request = |from: usize, budget: Option<usize>, id: Option<&str>| super::ReadRequest {
        actor_user_id: "u".into(),
        material_id: "m".into(),
        state: false,
        preview: None,
        from,
        budget,
        id: id.map(str::to_owned),
    };
    let all = super::page(&built, &request(0, None, None)).unwrap();
    assert_eq!(
        (all["count"].clone(), all["next"].clone()),
        (json!(22), Value::Null)
    );
    let ids = |page: &Value| -> Vec<String> {
        page["records"]
            .as_array()
            .unwrap()
            .iter()
            .map(|record| record["id"].as_str().unwrap().to_owned())
            .collect()
    };
    let (mut paged, mut from, mut pages) = (Vec::new(), 0, 0);
    loop {
        let page = super::page(&built, &request(from, Some(1500), None)).unwrap();
        assert_eq!(page["version"], all["version"]);
        let size: usize = page["records"]
            .as_array()
            .unwrap()
            .iter()
            .map(|record| record.to_string().len() + 1)
            .sum();
        assert!(size <= 1500 || page["records"].as_array().unwrap().len() == 1);
        paged.extend(ids(&page));
        pages += 1;
        match page["next"].as_u64() {
            Some(next) => from = next as usize,
            None => break,
        }
    }
    assert!(pages > 1);
    assert_eq!(paged, ids(&all));
    // A record over the budget alone comes cut, and whole by its id.
    let tight = super::page(&built, &request(13, Some(60), None)).unwrap();
    assert_eq!(tight["records"][0]["id"], "n1");
    assert_eq!(tight["records"][0]["cut"], true);
    assert!(tight["records"][0].get("blocks").is_none());
    let whole = super::page(&built, &request(0, Some(60), Some("n1"))).unwrap();
    assert_eq!(
        (whole["records"][0].clone(), whole["next"].clone()),
        (record(&doc, "n1"), Value::Null)
    );
    assert!(super::page(&built, &request(0, None, Some("nope"))).is_err());
    assert!(super::page(&built, &request(23, None, None)).is_err());
}

fn fixture_boards() -> Vec<(&'static str, Doc)> {
    let added = every_kind_board();
    let edited = every_kind_board();
    run(
        &edited,
        json!([
            { "op": "edit", "id": "pl", "seen": seen(&edited, "pl"), "set": { "ppuY": 80, "hideGrid": true, "hideYAxis": true } },
            { "op": "edit", "id": "s1", "seen": seen(&edited, "s1"), "set": { "text": "Height", "x": 60, "locked": true } },
            { "op": "edit", "id": "bars", "seen": seen(&edited, "bars"), "set": { "bars": [{ "id": "b2", "label": "Tue", "value": 6 }, { "id": "b3", "label": "Wed", "value": 1 }] } },
            { "op": "edit", "id": "n1", "seen": seen(&edited, "n1"), "set": { "blocks": [{ "type": "paragraph", "text": "replaced" }], "w": 300 } },
            { "op": "edit", "id": "mm", "seen": seen(&edited, "mm"), "set": { "nodes": [{ "id": "m1" }, { "id": "m2", "parent": "m1", "collapsed": true }], "style": 3 } },
            { "op": "replace", "id": "f1", "seen": seen(&edited, "f1"), "record": { "type": "formula", "x": 10, "y": 10, "w": 100, "h": 30, "latex": "a^2+b^2=c^2" } },
            { "op": "edit", "id": "yt", "seen": seen(&edited, "yt"), "set": { "url": "https://example.com/page" } },
            { "op": "remove", "id": "p1", "seen": seen(&edited, "p1") },
            { "op": "remove", "id": "i1", "seen": seen(&edited, "i1") },
            { "op": "edit", "id": "tri", "seen": seen(&edited, "tri"), "set": { "x": 1010 } },
            { "op":"edit", "id":"stats","seen":seen(&edited,"stats"),"set":{"data":{"kind":"box","values":[1,2,2,5,8]}} },
            { "op": "edit", "id": "so", "seen": seen(&edited, "so"), "set": { "yaw": 20, "hiddenEdges": "hidden" } },
        ]),
    )
    .unwrap();
    vec![
        ("every-kind", added),
        ("edited", edited),
        ("question", drawn_question()),
    ]
}

/// Ops applied on a question's canvas (a quiz or bank question's drawing).
fn ask(doc: &Doc, ops: Value) -> Result<Edited, Refusal> {
    let ops = write::parse_ops(ops.as_array().unwrap())?;
    write::apply(
        doc,
        &ops,
        rules::Board::Question,
        &mut StdRng::seed_from_u64(1),
    )
}

/// Every kind a question's canvas takes from an agent (Epo 2026-12-08):
/// shapes and text, connectors, a formula, a plane, a chart, a group, a
/// note, a marked triangle and a solid, all inside the answer area.
fn question_kinds() -> Value {
    json!([
        add(
            json!({"type": "shape", "id": "s1", "shapeType": "rect", "x": 40, "y": 40, "w": 120, "h": 60, "text": "Base"})
        ),
        add(
            json!({"type": "shape", "id": "s2", "x": 300, "y": 40, "w": 80, "h": 80, "shapeType": "ellipse"})
        ),
        add(
            json!({"type": "connector", "id": "c1", "source": {"id": "s1"}, "target": {"id": "s2"}, "mode": 0})
        ),
        add(
            json!({"type": "connector", "id": "c2", "source": {"position": [10, 300]}, "target": {"position": [200, 300]}})
        ),
        add(
            json!({"type": "text", "id": "t1", "x": 40, "y": 140, "w": 200, "h": 30, "text": "Find x", "fontSize": 24})
        ),
        add(
            json!({"type": "formula", "id": "f1", "x": 200, "y": 160, "w": 160, "h": 40, "latex": "\\frac{1}{2}bh"})
        ),
        add(
            json!({"type": "plane", "id": "pl", "x": 0, "y": 400, "w": 320, "h": 240, "x0": 0, "y0": 0, "ppu": 20, "elements": [
                {"id": "A", "type": "point", "coords": [0, 0], "name": "A"},
                {"id": "B", "type": "point", "coords": [4, 0], "name": "B"},
                {"id": "AB", "type": "segment", "points": ["A", "B"]},
            ]})
        ),
        add(
            json!({"type": "chart", "id": "bars", "x": 400, "y": 400, "w": 240, "h": 160, "kind": "bar", "axisMax": 10, "axisStep": 2, "bars": [
                {"id": "b1", "label": "Mon", "value": 3},
            ]})
        ),
        add(json!({"type": "group", "id": "g1", "children": ["t1", "f1"]})),
        add(
            json!({"type": "note", "id": "n1", "x": 700, "y": 400, "w": 240, "h": 160, "blocks": [
                {"type": "paragraph", "text": "Given AB = 4 cm"},
            ]})
        ),
        add(
            json!({"type": "shape", "id": "tri", "shapeType": "triangle", "x": 1000, "y": 100, "w": 104, "h": 84, "marks": [
                {"id": "triangle-0", "type": "point", "shape": "triangle", "at": 0, "name": "A"},
                {"id": "AB", "type": "segment", "shape": "triangle", "points": ["triangle-0", "triangle-1"], "ticks": 1},
                {"id": "label", "type": "text", "shape": "triangle", "coords": [0.6, 0.6], "text": "isosceles"},
            ]})
        ),
        add(
            json!({"type": "solid", "id": "so", "x": 1300, "y": 400, "w": 200, "h": 180, "form": [
                {"id": "base1", "kind": "cuboid", "w": 6, "d": 4, "h": 3},
            ]})
        ),
    ])
}

fn drawn_question() -> Doc {
    let doc = first_state();
    ask(&doc, question_kinds()).unwrap();
    doc
}

/// A question's canvas holds only what its picture draws: Chinese, Greek
/// and emoji are written; Hebrew, anywhere in an op's text, is refused
/// naming it, as the browser's Done refuses it.
#[test]
fn a_question_canvas_refuses_what_its_picture_cannot_draw() {
    let doc = first_state();
    ask(
        &doc,
        json!([add(
            json!({"type": "text", "id": "t1", "x": 40, "y": 40, "w": 300, "h": 30, "text": "中文 αβγ 😀"})
        )]),
    )
    .unwrap();
    let refusal = ask(
        &doc,
        json!([
            add(json!({"type": "text", "x": 40, "y": 100, "w": 200, "h": 30, "text": "fine"})),
            add(
                json!({"type": "note", "x": 40, "y": 200, "w": 240, "h": 160, "blocks": [
                    {"type": "paragraph", "text": "שלום"},
                ]})
            ),
        ]),
    )
    .err()
    .unwrap();
    assert_eq!(refusal.code, "invalid_input");
    assert_eq!(
        refusal.message,
        "op 2: Capy can't draw \u{5E9} (U+05E9) on a canvas yet"
    );
}

#[test]
fn a_model_stays_with_its_original_picture() {
    let doc = first_state();
    run(
        &doc,
        json!([add(
            json!({"type":"image","id":"i1","x":1,"y":2,"w":320,"h":160,"asset":"photo"})
        )]),
    )
    .unwrap();
    let map = {
        let mut txn = doc.transact_mut();
        let layout = records::layout(&txn).unwrap();
        let Some(Out::YMap(image)) = layout.blocks.get(&txn, "i1") else {
            panic!("missing image")
        };
        image.insert(&mut txn, "prop:model3d", "coordinates");
        image
    };
    assert!(record(&doc, "i1").get("model3d").is_none());
    let edit = |set: Value| {
        run(
            &doc,
            json!([{"op":"edit","id":"i1","seen":seen(&doc,"i1"),"set":set}]),
        )
        .unwrap()
    };
    edit(json!({"x":22}));
    assert!(map.get(&doc.transact(), "prop:model3d").is_some());
    edit(json!({"asset":"new_photo"}));
    assert!(map.get(&doc.transact(), "prop:model3d").is_none());
}

#[test]
fn a_question_canvas_takes_its_kinds() {
    let doc = drawn_question();
    let types: Vec<Value> = read(&doc)["records"]
        .as_array()
        .unwrap()
        .iter()
        .map(|record| record["type"].clone())
        .collect();
    assert_eq!(
        types,
        [
            "shape",
            "shape",
            "connector",
            "connector",
            "text",
            "formula",
            "plane",
            "chart",
            "group",
            "note",
            "shape",
            "solid"
        ]
    );
}

#[test]
fn a_question_canvas_refuses_what_it_holds_none_of() {
    let doc = first_state();
    for (record, why) in [
        (
            json!({"type": "mindmap", "nodes": [{"id": "m1"}]}),
            "op 1: a question's canvas holds no mindmap",
        ),
        (
            json!({"type": "link", "x": 0, "y": 0, "w": 240, "h": 140, "url": "https://example.com"}),
            "op 1: a question's canvas holds no link",
        ),
        (
            json!({"type": "unicorn"}),
            "op 1: unicorn is not a record type",
        ),
    ] {
        assert_eq!(ask(&doc, json!([add(record)])).err().unwrap().message, why);
    }
}

/// A question's canvas takes pictures under the answer board's rule (Epo
/// 2026-12-10, P8): an image on the canvas and one in a note are admitted,
/// keeping their assets; a call leaving a seventeenth is refused at the op that
/// added it, a note's picture counted with the canvas's. Fails if images are
/// refused again, or the count misses notes.
#[test]
fn a_question_canvas_holds_up_to_sixteen_pictures() {
    let image = |n: usize| json!({"type": "image", "id": format!("i{n}"), "x": n * 10, "y": 0, "w": 100, "h": 80, "asset": format!("asset_{n}")});
    let doc = first_state();
    ask(
        &doc,
        json!([
            add(image(1)),
            add(json!({"type": "note", "id": "n1", "x": 0, "y": 400, "w": 240, "h": 160, "blocks": [{"type": "image", "asset": "asset_note"}]})),
        ]),
    )
    .unwrap();
    assert_eq!(record(&doc, "i1")["asset"], json!("asset_1"));
    assert_eq!(
        record(&doc, "n1")["blocks"][0],
        json!({"type": "image", "asset": "asset_note"})
    );
    // Fourteen more make sixteen, with the note's.
    ask(&doc, Value::Array((2..16).map(|n| add(image(n))).collect())).unwrap();
    let refused = ask(
        &doc,
        json!([
            add(json!({"type": "shape", "x": 0, "y": 600, "w": 40, "h": 40})),
            add(image(16))
        ]),
    )
    .err()
    .expect("refused");
    assert_eq!(
        refused.message,
        "op 2: a question's canvas holds at most 16 pictures"
    );
}

#[test]
fn what_an_agent_writes_on_a_question_canvas_stays_in_its_area() {
    let shape = |fields: Value| {
        let mut record = json!({ "type": "shape", "id": "s", "x": 40, "y": 40, "w": 80, "h": 40 });
        record
            .as_object_mut()
            .unwrap()
            .extend(fields.as_object().unwrap().clone());
        record
    };
    // A refused call leaves its board part-written (no rollback), as the
    // route drops it: each refusal here starts on a board of its own.
    let on = |ops: Value| {
        let doc = first_state();
        ask(&doc, json!([add(shape(json!({})))])).unwrap();
        let ops = ops.to_string().replace("SEEN", &seen(&doc, "s"));
        ask(&doc, serde_json::from_str(&ops).unwrap())
    };
    let why = |ops: Value| on(ops).err().expect("refused").message;
    let area = "and the answer area runs from (0, 0) to (1920, 1200); draw inside it, as students answer and the picture shows only what lies there";
    assert_eq!(
        why(json!([add(shape(json!({ "id": "b", "x": 1880, "y": 0 })))])),
        format!(
            "op 1: b lies outside the answer area: its box (1880, 0, 80 × 40) reaches (1960, 0), {area}"
        )
    );
    // Its box as turned: a long bar inside, turned a quarter, stands past
    // the top.
    assert!(
        why(json!([add(shape(
            json!({ "id": "b", "x": 0, "y": 20, "w": 400, "h": 20, "rotate": 90 })
        ))]))
        .contains("its box (0, 20, 400 × 20, turned 90°) reaches (210, -170)")
    );
    // A label of the shape's figure past the edge, its box inside.
    assert!(
        why(json!([add(shape(json!({
            "id": "b", "x": 1800, "y": 600, "w": 100, "h": 100, "shapeType": "triangle",
            "marks": [{ "id": "L", "type": "text", "shape": "triangle", "coords": [2, 0], "text": "A" }]
        })))]))
        .contains("b lies outside the answer area: a mark of its figure sits at")
    );
    // A connector's free end.
    assert!(
        why(json!([add(
            json!({ "type": "connector", "id": "c", "source": { "position": [10, 10] }, "target": { "position": [10, 1300] } })
        )]))
        .contains("c lies outside the answer area: an end reaches (10, 1300)")
    );
    // An edit that moves a record out is refused at its op; inside, it lands.
    assert!(
        why(json!([
            add(json!({ "type": "text", "x": 0, "y": 600, "w": 100, "h": 30, "text": "fine" })),
            { "op": "edit", "id": "s", "seen": "SEEN", "set": { "y": 1190 } },
        ]))
        .starts_with("op 2: s lies outside the answer area")
    );
    on(json!([{ "op": "edit", "id": "s", "seen": "SEEN", "set": { "y": 1160 } }])).unwrap();
}

/// The renderer's faces, this checkout's (`pnpm run fonts:picture`).
fn fonts() -> &'static std::sync::Mutex<picture::Fonts> {
    static FONTS: std::sync::OnceLock<std::sync::Mutex<picture::Fonts>> =
        std::sync::OnceLock::new();
    FONTS.get_or_init(|| std::sync::Mutex::new(picture::Fonts::load().unwrap()))
}

/// [question_board] with its picture drawn here, as the route's child draws
/// it (`pictures::serve`), and refused as the route refuses it.
pub(super) fn drawn_board(
    state: Vec<u8>,
    ops: Option<&[write::Op]>,
    images: &std::collections::HashMap<String, Vec<u8>>,
) -> Result<Value, crate::edits::DocumentError> {
    let (mut answer, board) = question_board(state, ops, true)?;
    let doc = Doc::new();
    doc.transact_mut()
        .apply_update(yrs::Update::decode_v1(&board.expect("a board to draw")).unwrap())
        .unwrap();
    let fonts = fonts().lock().unwrap();
    let picture = picture::draw(&doc, images, &fonts).map_err(|refusal| {
        crate::edits::DocumentError::edit(PICTURE_REFUSED, refusal.to_string())
    })?;
    with_picture(&mut answer, &picture);
    Ok(answer)
}

/// The picture an answer carries, decoded from base64: a WebP of Done's
/// size for the default area.
fn webp_of(answer: &Value) -> Vec<u8> {
    let picture = base64::engine::general_purpose::STANDARD
        .decode(answer["picture"].as_str().expect("a picture"))
        .unwrap();
    assert_eq!(&picture[..4], b"RIFF");
    assert_eq!(&picture[8..12], b"WEBP");
    assert_eq!(
        (answer["width"].clone(), answer["height"].clone()),
        (json!(1568), json!(980))
    );
    picture
}

/// Epo 2026-12-12: an agent's write on any canvas keeps to the numbers the
/// editor makes (the catalog's `RANGES`) and every other within the
/// overflow guard (`NUMBER_MAX`), refused at the op that wrote past them in
/// the table's words; the limits that hold because the server draws
/// a board (a formula defining a command, a note's 100 blocks) bound only a
/// question's canvas, so a workspace canvas takes them.
#[test]
fn every_canvas_keeps_to_the_editors_numbers() {
    let shape = |id: &str, extra: Value| {
        let mut record = json!({"type": "shape", "id": id, "shapeType": "rect", "x": 40, "y": 40, "w": 200, "h": 100});
        record
            .as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        add(record)
    };
    let ok = shape("ok", json!({"strokeWidth": 2}));
    for (op, said) in [
        (
            shape("thin", json!({"strokeWidth": 0.001})),
            "op 2: thin's strokeWidth is 0.001; a canvas takes 2 to 12, as the editor makes it",
        ),
        (
            shape("round", json!({"radius": 1e10})),
            "op 2: round's radius is 10000000000; a canvas takes 0 to 1000, as the editor makes it",
        ),
    ] {
        let ops = json!([ok, op]);
        assert_eq!(
            ask(&first_state(), ops.clone()).err().unwrap().message,
            said
        );
        assert_eq!(run(&first_state(), ops).err().unwrap().message, said);
    }
    let formula = add(
        json!({"type": "formula", "id": "f", "x": 300, "y": 40, "w": 200, "h": 60, "latex": "\\def\\a{x}\\a"}),
    );
    let blocks: Vec<Value> = (0..101)
        .map(|n| json!({"type": "paragraph", "text": format!("line {n}")}))
        .collect();
    let note = add(
        json!({"type": "note", "id": "n", "x": 40, "y": 200, "w": 400, "h": 100, "blocks": blocks}),
    );
    for (op, said) in [
        (formula, "op 2: a formula defines a command (\\def)"),
        (
            note,
            "the board can't be read: a note holds more than 100 blocks",
        ),
    ] {
        let ops = json!([ok, op]);
        assert_eq!(
            ask(&first_state(), ops.clone()).err().unwrap().message,
            said
        );
        run(&first_state(), ops).unwrap();
    }
    // The overflow guard, past which tiny-skia's maths panics (the review's
    // polar pan, plane ellipse and note border), on every canvas; a plane's
    // pan and a note's scale have no range.
    let plane = |id: &str, extra: Value| {
        let mut record = json!({"type": "plane", "id": id, "x": 0, "y": 200, "w": 320, "h": 240, "x0": 0, "y0": 0, "ppu": 20, "elements": []});
        record
            .as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        add(record)
    };
    let note = |id: &str, scale: f64, border: f64| {
        add(
            json!({"type": "note", "id": id, "x": 40, "y": 200, "w": 400, "h": 100,
            "blocks": [{"type": "paragraph", "text": "a line"}],
            "edgeless": {"scale": scale, "style": {"borderRadius": 8, "borderSize": border, "borderStyle": "solid", "shadowType": ""}}}),
        )
    };
    let guard = "a canvas takes -1000000000000 to 1000000000000, as the editor makes it";
    for (op, said) in [
        (
            plane("polar", json!({"polar": true, "x0": 1e15})),
            format!("op 2: polar's x0 is 1000000000000000; {guard}"),
        ),
        (
            plane(
                "oval",
                json!({"elements": [{"id": "e", "type": "ellipse", "center": [0, 0], "radii": [1e15, 1e15]}]}),
            ),
            format!("op 2: oval's elements.e.element.radii is 1000000000000000; {guard}"),
        ),
        (
            note("border", 1.0, 1e15),
            format!("op 2: border's edgeless.style.borderSize is 1000000000000000; {guard}"),
        ),
    ] {
        let ops = json!([ok, op]);
        assert_eq!(
            ask(&first_state(), ops.clone()).err().unwrap().message,
            said
        );
        assert_eq!(run(&first_state(), ops).err().unwrap().message, said);
    }
    for op in [
        plane("far", json!({"x0": 1e9, "y0": -1e9})),
        note("tiny", 0.001, 4.0),
    ] {
        let ops = json!([ok, op]);
        ask(&first_state(), ops.clone()).unwrap();
        run(&first_state(), ops).unwrap();
    }
}

/// The question route's answer carries its board as the browser writes it
/// (keys in their order, numbers as JavaScript writes them), the rest as is.
#[test]
fn a_question_answer_writes_its_board_as_the_browser_does() {
    let answer = json!({"count": 1, "board": {"blocks": {"b": {"k": 1e21, "j": 0.000001}}}});
    assert_eq!(
        super::question_text(answer),
        r#"{"count":1,"board":{"blocks":{"b":{"k":1e+21,"j":0.000001}}}}"#
    );
    assert_eq!(super::question_text(json!({"count": 1})), r#"{"count":1}"#);
}

/// The question route's work: a new board drawn, its picture with it (every
/// agent write redraws, Epo 2026-12-10), then read back from the board JSON
/// it answered (Epo 2026-12-12), with no picture unless asked.
#[test]
fn a_question_board_is_drawn_and_read_from_its_json() {
    let ops = write::parse_ops(question_kinds().as_array().unwrap()).unwrap();
    let images = std::collections::HashMap::new();
    let drawn = drawn_board(BOARD_FIRST_STATE.to_vec(), Some(&ops), &images).unwrap();
    assert_eq!(
        drawn["area"],
        json!({ "x": 0, "y": 0, "w": 1920.0, "h": 1200.0 })
    );
    assert_eq!(drawn["count"], 12);
    assert_eq!(drawn["edited"]["records"].as_array().unwrap().len(), 12);
    webp_of(&drawn);
    let state = super::board_json::update_of(&drawn["board"]).unwrap();
    let read = question_board(state.clone(), None, false)
        .map(|(answer, _)| answer)
        .unwrap();
    assert_eq!(read.get("board"), None);
    assert_eq!(read.get("picture"), None);
    for key in ["area", "bounds", "count", "records"] {
        assert_eq!(read[key], drawn[key], "{key}");
    }
    // One JSON is one board: read twice, the same version.
    let again = question_board(state, None, false)
        .map(|(answer, _)| answer)
        .unwrap();
    assert_eq!(read["version"], again["version"]);
}

/// A kept board is drawn as it is (publishing draws a picture whose file is
/// gone, plan §7): the pinned question board, with the file of the picture
/// on it sent by its id on the board, and without it, drawn as missing (Epo
/// 2026-12-10: a board never fails on a picture it cannot resolve), as is a
/// file the renderer's decoders can't read (Epo 2026-12-11: uploads are not
/// checked against them). Fails if the route stops answering the picture,
/// or a missing or unreadable file refuses it.
#[test]
fn a_kept_question_board_is_drawn_with_its_pictures() {
    let pinned: Value = serde_json::from_str(&std::fs::read_to_string(FIXTURE).unwrap()).unwrap();
    let state = pinned["boards"]
        .as_array()
        .unwrap()
        .iter()
        .find(|board| board["name"] == "question")
        .map(|board| {
            base64::engine::general_purpose::STANDARD
                .decode(board["state"].as_str().unwrap())
                .unwrap()
        })
        .unwrap();
    let doc = replayed(&[state], 0).unwrap();
    ask(
        &doc,
        json!([add(
            json!({"type": "image", "id": "i1", "x": 1500, "y": 900, "w": 200, "h": 120, "asset": "asset_dot"})
        )]),
    )
    .unwrap();
    let state = doc
        .transact()
        .encode_state_as_update_v1(&StateVector::default());
    let draw = |images: std::collections::HashMap<String, Vec<u8>>| {
        webp_of(&drawn_board(state.clone(), None, &images).unwrap())
    };
    let with = draw([("asset_dot".to_owned(), CHECKS_PNG.to_vec())].into());
    let without = draw(Default::default());
    assert_ne!(with, without);
    let unreadable = draw([("asset_dot".to_owned(), b"not a picture".to_vec())].into());
    assert_eq!(unreadable, without);
}

/// A drawn sample answer's board is its canvas copied with every part
/// locked (`questionCopy`), the teacher's answer over it. Publishing draws a
/// lost sample picture through this route as it draws a canvas's (Epo
/// 2026-12-11), and the renderer fades the locked parts under the answer as
/// Done draws an answer (`QUESTION_FADE`, 0.25): a black part comes out a
/// quarter grey. Fails if the route's picture is not the renderer's, or the
/// parts are drawn whole.
#[test]
fn a_drawn_sample_answer_is_drawn_with_its_question_faded() {
    let doc = first_state();
    ask(
        &doc,
        json!([
            add(
                json!({"type": "shape", "id": "part", "shapeType": "rect", "x": 40, "y": 40, "w": 400, "h": 300, "fillColor": "#000000", "filled": true, "locked": true})
            ),
            add(
                json!({"type": "text", "id": "answer", "x": 600, "y": 40, "w": 200, "h": 30, "text": "x = 4"})
            ),
        ]),
    )
    .unwrap();
    let state = doc
        .transact()
        .encode_state_as_update_v1(&StateVector::default());
    let images = std::collections::HashMap::new();
    let drawn = webp_of(&drawn_board(state, None, &images).unwrap());
    let fonts = fonts().lock().unwrap();
    assert_eq!(drawn, picture::draw(&doc, &images, &fonts).unwrap().webp);
    let pixels = picture::render(&doc, &images, &fonts).unwrap();
    // The part's middle, (240, 190) on the board, at the picture's scale.
    let scale = 1568.0 / 1920.0;
    let middle = pixels
        .pixel((240.0 * scale) as u32, (190.0 * scale) as u32)
        .unwrap()
        .demultiply();
    assert_eq!(
        (middle.red(), middle.green(), middle.blue()),
        (191, 191, 191)
    );
}

/// An inline formula in a note (written by a person: an agent writes a
/// note's text plain) is drawn with the board, so an agent's edit on a
/// question canvas holding one KaTeX or the character rule refuses is
/// refused, as Done refuses it; one it draws redraws.
#[test]
fn an_inline_formula_in_a_note_is_drawn_or_refused_with_the_board() {
    let edited = |latex: &str| {
        let doc = first_state();
        ask(
            &doc,
            json!([add(
                json!({"type": "note", "id": "n1", "x": 40, "y": 40, "w": 240, "h": 160, "blocks": [
                    {"type": "paragraph", "text": "Area "},
                ]})
            )]),
        )
        .unwrap();
        let blocks = doc.get_or_insert_map(BOARD_ROOT);
        let mut txn = doc.transact_mut();
        let text = blocks
            .iter(&txn)
            .find_map(|(_, block)| match block {
                Out::YMap(block)
                    if block.get(&txn, "sys:flavour")
                        == Some(Out::Any("affine:paragraph".into())) =>
                {
                    match block.get(&txn, "prop:text") {
                        Some(Out::YText(text)) => Some(text),
                        _ => None,
                    }
                }
                _ => None,
            })
            .unwrap();
        let attributes = yrs::types::Attrs::from([("latex".into(), latex.into())]);
        text.insert_with_attributes(&mut txn, 5, " ", attributes);
        drop(txn);
        let state = doc
            .transact()
            .encode_state_as_update_v1(&StateVector::default());
        let ops = write::parse_ops(&[add(
            json!({"type": "text", "x": 40, "y": 300, "w": 200, "h": 30, "text": "Find x"}),
        )])
        .unwrap();
        let images = std::collections::HashMap::new();
        drawn_board(state, Some(&ops), &images)
    };
    webp_of(&edited(r"\frac{1}{2}bh").unwrap());
    for (latex, said) in [
        ("\\text{\u{5E9}}", "Capy can't draw \u{5E9} on a canvas yet"),
        (
            r"\frac{1}{",
            "the board can't be read: a formula in a note: KaTeX parse error",
        ),
    ] {
        match edited(latex) {
            Err(crate::edits::DocumentError::Edit { code, message, .. }) => {
                assert_eq!(code, super::PICTURE_REFUSED);
                assert!(message.starts_with(said), "{message}");
            }
            other => panic!("{latex} not refused: {other:?}"),
        }
    }
}

/// The picture crate's checkerboard fixture, a small PNG.
const CHECKS_PNG: &[u8] = include_bytes!("../../../picture/fixtures/checks.png");

#[test]
fn the_answer_area_is_where_the_page_keeps_it() {
    let doc = first_state();
    {
        let mut txn = doc.transact_mut();
        let layout = records::layout(&txn).unwrap();
        let Some(Out::YMap(page)) = layout.blocks.get(&txn, &layout.page) else {
            panic!("no page");
        };
        page.insert(
            &mut txn,
            "prop:area",
            yrs::Any::Array(vec![yrs::Any::Number(2000.0), yrs::Any::Number(100.0)].into()),
        );
    }
    let at = |x: i64, y: i64| {
        json!([add(
            json!({ "type": "text", "x": x, "y": y, "w": 100, "h": 30, "text": "here" })
        )])
    };
    ask(&doc, at(2100, 200)).unwrap();
    assert!(
        ask(&doc, at(0, 200))
            .err()
            .unwrap()
            .message
            .contains("the answer area runs from (2000, 100) to (3920, 1300)")
    );
}

const FIXTURE: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/fixtures/agent-boards.json");

#[test]
fn the_agent_boards_fixture_is_current() {
    let boards = fixture_boards();
    if std::env::var_os("CAPY_WRITE_AGENT_BOARDS").is_some() {
        let pinned = json!({
            "about": "Boards the collaboration server's agent writer made (board_agent/tests.rs); CAPY_WRITE_AGENT_BOARDS=1 writes them again. Each state is a base64 Yjs v1 update of the whole board.",
            "boards": boards.iter().map(|(name, doc)| json!({
                "name": name,
                "state": base64::engine::general_purpose::STANDARD.encode(doc.transact().encode_state_as_update_v1(&StateVector::default())),
            })).collect::<Vec<_>>(),
        });
        std::fs::write(
            FIXTURE,
            serde_json::to_string_pretty(&pinned).unwrap() + "\n",
        )
        .unwrap();
    }
    // The pinned states read as the writer's boards read now (byte order of
    // a plain map is not fixed, so the records are compared).
    let pinned: Value = serde_json::from_str(&std::fs::read_to_string(FIXTURE).unwrap()).unwrap();
    let pinned = pinned["boards"].as_array().unwrap();
    assert_eq!(pinned.len(), boards.len());
    for ((name, doc), pinned) in boards.iter().zip(pinned) {
        assert_eq!(pinned["name"], *name);
        let state = base64::engine::general_purpose::STANDARD
            .decode(pinned["state"].as_str().unwrap())
            .unwrap();
        let held = replayed(&[state], 0).unwrap();
        // Versions hash clocks in order, which a map's byte order does not
        // move: the whole answer is compared.
        assert_eq!(
            read(&held),
            read(doc),
            "{name}: run with CAPY_WRITE_AGENT_BOARDS=1"
        );
    }
}

/// How long the question route takes to draw a picture (plan §7: the publish
/// wait is set from these). Each board is drawn as the route draws it
/// (`question_board` with its picture: replay, records, picture), once cold and
/// then `PICTURE_RUNS` times (5 by default), printing the median and the
/// slowest. The boards: every `.ydoc` in `PICTURE_BOARDS` (the picture
/// crate's fixtures, written by its compare test with `PICTURE_OUT=<dir>`),
/// the pinned question board, and that board with every file in
/// `PICTURE_FILES` (at most 10, each at most 1 MiB) placed on it. A
/// measurement, run by hand in a release build:
///
/// ```sh
/// PICTURE_BOARDS=<dir> PICTURE_FILES=<dir> cargo test --release -p server \
///   --bin capy-collaboration draw_times -- --ignored --nocapture
/// ```
#[test]
#[ignore = "a measurement, run by hand in a release build"]
fn draw_times() {
    use std::time::{Duration, Instant};
    let runs: usize = std::env::var("PICTURE_RUNS").map_or(5, |runs| runs.parse().unwrap());
    // A board's name, its state and its pictures' files.
    type Board = (String, Vec<u8>, std::collections::HashMap<String, Vec<u8>>);
    let mut boards: Vec<Board> = Vec::new();
    if let Ok(dir) = std::env::var("PICTURE_BOARDS") {
        let mut found: Vec<_> = std::fs::read_dir(dir)
            .unwrap()
            .map(|entry| entry.unwrap().path())
            .filter(|path| path.extension().is_some_and(|ext| ext == "ydoc"))
            .collect();
        found.sort();
        for path in found {
            let name = path.file_stem().unwrap().to_string_lossy().into_owned();
            boards.push((name, std::fs::read(&path).unwrap(), Default::default()));
        }
    }
    let question = drawn_question();
    let state = |doc: &Doc| {
        doc.transact()
            .encode_state_as_update_v1(&StateVector::default())
    };
    boards.push(("question".into(), state(&question), Default::default()));
    if let Ok(dir) = std::env::var("PICTURE_FILES") {
        let mut files: Vec<_> = std::fs::read_dir(dir)
            .unwrap()
            .map(|entry| entry.unwrap().path())
            .filter(|path| path.is_file())
            .collect();
        files.sort();
        let mut images = std::collections::HashMap::new();
        let mut ops = Vec::new();
        for (n, path) in files.iter().take(10).enumerate() {
            let bytes = std::fs::read(path).unwrap();
            assert!(bytes.len() <= 1 << 20, "{} is over 1 MiB", path.display());
            let id = format!("pic{n}");
            images.insert(id.clone(), bytes);
            // Two rows of five over the area, each 360 × 240.
            let (x, y) = (20 + (n % 5) * 380, 600 + (n / 5) * 280);
            ops.push(add(
                json!({"type": "image", "id": id, "x": x, "y": y, "w": 360, "h": 240, "asset": id}),
            ));
        }
        let pictured = replayed(&[state(&question)], 0).unwrap();
        ask(&pictured, Value::Array(ops)).unwrap();
        let bytes: usize = images.values().map(Vec::len).sum();
        boards.push((
            format!("question+{} pictures ({bytes} bytes)", images.len()),
            state(&pictured),
            images,
        ));
    }
    let draw = |state: &[u8], images: &std::collections::HashMap<String, Vec<u8>>| {
        let started = Instant::now();
        let answer = drawn_board(state.to_vec(), None, images).unwrap();
        (started.elapsed(), webp_of(&answer).len())
    };
    for (name, state, images) in &boards {
        let (cold, size) = draw(state, images);
        let mut times: Vec<Duration> = (0..runs).map(|_| draw(state, images).0).collect();
        times.sort();
        println!(
            "{name}: cold {cold:.1?}, median {:.1?}, slowest {:.1?} of {runs}; WebP {size} bytes",
            times[times.len() / 2],
            times[times.len() - 1],
        );
    }
}

/// The pinned question board with `count` pictures placed on it, each
/// 360 by 240 and each the file `file` (named pic0, pic1, …): its state and
/// its files.
fn pictured_question(
    file: &[u8],
    count: usize,
) -> (Vec<u8>, std::collections::HashMap<String, Vec<u8>>) {
    let doc = drawn_question();
    let mut images = std::collections::HashMap::new();
    let mut ops = Vec::new();
    for n in 0..count {
        let id = format!("pic{n}");
        images.insert(id.clone(), file.to_vec());
        let (x, y) = (20 + (n % 5) * 380, 600 + (n / 5) * 280);
        ops.push(add(
            json!({"type": "image", "id": id, "x": x, "y": y, "w": 360, "h": 240, "asset": id}),
        ));
    }
    ask(&doc, Value::Array(ops)).unwrap();
    let state = doc
        .transact()
        .encode_state_as_update_v1(&StateVector::default());
    (state, images)
}

/// A question picture's draw holds one picture's pixels at a time: the
/// files are decoded as each is painted and dropped once drawn, so six
/// pictures take no more at their peak than one does (they took six times
/// one picture's 2.4 MiB when each was decoded as the board was read).
/// Fails if a picture's pixels outlive its paint.
#[test]
fn a_draw_holds_one_picture_at_a_time() {
    use crate::board::tests::{heap, peak, reset_peak};
    let mut file = Vec::new();
    image::RgbaImage::from_pixel(800, 800, image::Rgba([40, 90, 200, 255]))
        .write_to(
            &mut std::io::Cursor::new(&mut file),
            image::ImageFormat::Png,
        )
        .unwrap();
    let pixels = 800 * 800 * 4;
    let drawn_peak = |count: usize| {
        let (state, images) = pictured_question(&file, count);
        let before = heap();
        reset_peak();
        drawn_board(state, None, &images).unwrap();
        peak() - before
    };
    let one = drawn_peak(1);
    let six = drawn_peak(6);
    assert!(
        six - one < pixels,
        "one picture {one} B at the peak, six {six} B"
    );
}

/// The heap a question picture's draw and a canvas agent edit take, from
/// this thread's allocations (`board.rs`'s counting allocator): the most
/// above what the thread held before ([crate::board::tests::peak]) and what
/// stays after (todo-collab-memory.md, Trimmed). The draw is the
/// question route's (`question_board` with its picture) of the pinned
/// question board with every file in `PICTURE_FILES` placed on it (at most
/// 10, each at most 1 MiB), the edit a shape added to a 4 MB board of
/// strokes as an MCP edit of a closed canvas makes it (`scratch`, then
/// `write::apply`), then what its room's admission does (a load from the
/// stored bytes, the read and the trial a flagged update takes). A
/// measurement, run by hand in a release build:
///
/// ```sh
/// PICTURE_FILES=<dir> cargo test --release -p server \
///   --bin capy-collaboration memory_of_draws_and_edits -- --ignored --nocapture
/// ```
#[test]
#[ignore = "a measurement, run by hand in a release build"]
fn memory_of_draws_and_edits() {
    use std::time::Instant;

    use crate::board::tests::{heap, peak, reset_peak};
    let mib = |bytes: isize| bytes as f64 / f64::from(1 << 20);
    let weigh = |name: &str, work: &mut dyn FnMut()| {
        let before = heap();
        reset_peak();
        let started = Instant::now();
        work();
        println!(
            "{name:<44} peak +{:>6.1} MiB, after +{:>6.1} MiB, {:>7.1?}",
            mib(peak() - before),
            mib(heap() - before),
            started.elapsed()
        );
    };
    let _ = fonts();
    let question = drawn_question();
    let state = |doc: &Doc| {
        doc.transact()
            .encode_state_as_update_v1(&StateVector::default())
    };
    // The faces load once per process: drawn first, outside the readings.
    let none = std::collections::HashMap::new();
    drawn_board(state(&question), None, &none).unwrap();
    weigh("question board, picture", &mut || {
        drawn_board(state(&question), None, &none).unwrap();
    });
    if let Ok(dir) = std::env::var("PICTURE_FILES") {
        for prefix in ["jpg", "png"] {
            let mut files: Vec<_> = std::fs::read_dir(&dir)
                .unwrap()
                .map(|entry| entry.unwrap().path())
                .filter(|path| {
                    path.file_name()
                        .is_some_and(|name| name.to_string_lossy().starts_with(prefix))
                })
                .collect();
            files.sort();
            let (board, mut images) = pictured_question(&[], files.len().min(10));
            for (n, path) in files.iter().take(10).enumerate() {
                images.insert(format!("pic{n}"), std::fs::read(path).unwrap());
            }
            weigh(
                &format!("question board + {} {prefix} files, picture", images.len()),
                &mut || {
                    let answer = drawn_board(board.clone(), None, &images);
                    assert!(answer.is_ok(), "{answer:?}");
                },
            );
        }
    }
    // A 4 MB board of strokes (64 points each), with a few shapes.
    let doc = first_state();
    let mut points = vec![2u8, 0, 0, 0];
    points.extend((0..128).flat_map(|n: u32| (n as f32).to_le_bytes()));
    let mut n = 0;
    while state(&doc).len() < 4_000_000 {
        let mut txn = doc.transact_mut();
        let layout = records::layout(&txn).unwrap();
        for _ in 0..200 {
            let id = format!("s{n}");
            let map = layout
                .elements
                .insert(&mut txn, id.as_str(), yrs::MapPrelim::default());
            for (key, value) in [
                ("id", yrs::Any::from(id.as_str())),
                ("type", yrs::Any::from("brush")),
                ("index", yrs::Any::from(format!("a{n}"))),
                ("seed", yrs::Any::Number(1.0)),
                ("xywh", yrs::Any::from("[0,0,20,10]")),
                ("lineWidth", yrs::Any::Number(4.0)),
                ("rotate", yrs::Any::Number(0.0)),
                ("color", yrs::Any::from("#000000")),
                ("points", yrs::Any::Buffer(points.clone().into())),
            ] {
                map.insert(&mut txn, key, value);
            }
            n += 1;
        }
    }
    let stored = state(&doc);
    drop(doc);
    println!("board: {n} strokes, {} bytes", stored.len());
    let ops = write::parse_ops(
        json!([add(
            json!({"type": "shape", "id": "agent1", "x": 100, "y": 100, "w": 120, "h": 80})
        )])
        .as_array()
        .unwrap(),
    )
    .unwrap();
    let mut update = Vec::new();
    weigh("edit: whole (scratch, then write::apply)", &mut || {
        let doc = super::scratch(std::slice::from_ref(&stored), &Default::default()).unwrap();
        let edited = write::apply(
            &doc,
            &ops,
            rules::Board::Workspace,
            &mut StdRng::seed_from_u64(1),
        )
        .unwrap();
        update = edited.update.unwrap();
    });
    println!("edit update: {} bytes", update.len());
    let mut doc = None;
    weigh("  of which the board replayed (scratch)", &mut || {
        doc = Some(super::scratch(std::slice::from_ref(&stored), &Default::default()).unwrap());
    });
    let doc = doc.unwrap();
    weigh("  of which the records read once", &mut || {
        records::read(&doc.transact()).unwrap();
    });
    weigh("  of which write::apply", &mut || {
        write::apply(
            &doc,
            &ops,
            rules::Board::Workspace,
            &mut StdRng::seed_from_u64(2),
        )
        .unwrap();
    });
    drop(doc);
    let seed = replayed(std::slice::from_ref(&stored), 0).unwrap();
    let indexes = Indexes::of_doc(&seed.transact());
    drop(seed);
    let mut board = None;
    weigh("admission: the room's board loaded", &mut || {
        board = Some(Board::new(
            stored.clone(),
            indexes.clone(),
            yrs::block::ClientID::new(99),
        ));
    });
    let board = board.unwrap();
    weigh("admission: read and trial replica", &mut || {
        let decoded = yrs::Update::decode_v1(&update).unwrap();
        let read = board.read(&update, &decoded).unwrap();
        let Read::New(fresh) = read else {
            panic!("the edit holds nothing new")
        };
        println!("  the update is {:?}", fresh.check);
        let replica = board.replica().unwrap();
        drop(replica);
    });
}

#[test]
fn preview_filters_cards_before_loading_files_and_keeps_the_live_version() {
    let doc = first_state();
    run(&doc, every_kind()).unwrap();
    let before = read(&doc);
    let result = super::preview::prepare(doc, [0, 0]).unwrap();
    assert_eq!(result["version"], before["version"]);
    assert_eq!(result["images"], json!(["asset_board", "asset_note"]));
    assert_eq!(
        result["omitted"],
        json!(["m1", "m2", "mm", "p1", "q1", "yt"])
    );
    let state = super::board_json::update_of(&result["board"]).unwrap();
    let drawn = drawn_board(state, None, &Default::default()).unwrap();
    webp_of(&drawn);
    let copy = super::board_json::doc_from_json(&result["board"]).unwrap();
    assert_eq!(record(&copy, "pl")["type"], "plane");
    assert_eq!(record(&copy, "q1"), Value::Null);
    assert_eq!(record(&copy, "m1"), Value::Null);
    let crop = super::preview::prepare(copy, [-100, -750]).unwrap();
    assert_eq!(crop["images"], json!([]));
    let doc = super::board_json::doc_from_json(&crop["board"]).unwrap();
    let txn = doc.transact();
    let layout = records::layout(&txn).unwrap();
    assert_eq!(super::area::Area::of(&txn, &layout).json(), crop["area"]);
}

/// `omitted` lists only what the crop leaves out of its area: a card far
/// away is dropped without being named.
#[test]
fn preview_lists_only_omissions_in_the_area() {
    let doc = first_state();
    run(
        &doc,
        json!([
            add(json!({"type": "shape", "id": "s1", "x": 40, "y": 40, "w": 120, "h": 60})),
            add(
                json!({"type": "material", "id": "near", "x": 400, "y": 40, "w": 200, "h": 120, "kind": "quiz", "materialId": "mat_quiz", "title": "Near"})
            ),
            add(
                json!({"type": "material", "id": "far", "x": 10000, "y": 10000, "w": 200, "h": 120, "kind": "quiz", "materialId": "mat_quiz", "title": "Far"})
            ),
        ]),
    )
    .unwrap();
    let crop = super::preview::prepare(doc, [0, 0]).unwrap();
    assert_eq!(crop["omitted"], json!(["near"]));
    let copy = super::board_json::doc_from_json(&crop["board"]).unwrap();
    assert_eq!(record(&copy, "far"), Value::Null);
}

/// A record whose text the renderer cannot draw is left out and named; the
/// rest of the area still draws.
#[test]
fn preview_leaves_out_text_the_renderer_cannot_draw() {
    let doc = first_state();
    run(
        &doc,
        json!([
            add(
                json!({"type": "text", "id": "ok", "x": 40, "y": 40, "w": 200, "h": 30, "text": "Base"})
            ),
            add(
                json!({"type": "text", "id": "he", "x": 40, "y": 140, "w": 200, "h": 30, "text": "שלום"})
            ),
        ]),
    )
    .unwrap();
    let crop = super::preview::prepare(doc, [0, 0]).unwrap();
    assert_eq!(crop["omitted"], json!(["he"]));
    let copy = super::board_json::doc_from_json(&crop["board"]).unwrap();
    assert_eq!(record(&copy, "ok")["text"], "Base");
    let state = super::board_json::update_of(&crop["board"]).unwrap();
    webp_of(&drawn_board(state, None, &Default::default()).unwrap());
}

#[test]
fn preview_keeps_oblique_projection_and_dependent_solid_points() {
    let doc = first_state();
    let on = json!([{"kind":"cube","id":"base"}]);
    let marks = json!([
        {"id":"M","type":"point","on":on,"at":{"part":0,"segment":"AG","other":"BH"},"text":"M"},
        {"id":"N","type":"point","on":on,"at":{"part":0,"segment":"AG","t":0.25},"text":"N"},
        {"id":"P","type":"point","on":on,"at":{"part":0,"segment":"AG","plane":1},"text":"P"},
        {"id":"AG","type":"segment","on":on,"from":{"part":0,"corner":0},"to":{"part":0,"corner":6}},
        {"id":"BH","type":"segment","on":on,"from":{"part":0,"corner":1},"to":{"part":0,"corner":7}}
    ]);
    let solid = json!({"type":"solid","id":"box","form":[{"id":"base","kind":"cube","a":4}],"marks":marks,
        "depthAngle":135,"depthScale":0.5,"yaw":0,"pitch":0,"x":140,"y":100,"w":620,"h":580});
    ask(&doc, json!([add(solid)])).unwrap();
    let crop = super::preview::prepare(doc, [0, 0]).unwrap();
    let copy = super::board_json::doc_from_json(&crop["board"]).unwrap();
    let rec = record(&copy, "box");
    assert_eq!(rec["depthAngle"].as_f64(), Some(135.0));
    assert_eq!(rec["depthScale"], 0.5);
    assert_eq!(rec["marks"], marks);
    let state = super::board_json::update_of(&crop["board"]).unwrap();
    webp_of(&drawn_board(state, None, &Default::default()).unwrap());
}

#[test]
fn preview_keeps_a_dense_exam_chart_and_draws_its_names() {
    let fixture: Value =
        serde_json::from_str(include_str!("../../../picture/fixtures/exam-regions.json")).unwrap();
    let data = &fixture["elements"]
        .as_array()
        .unwrap()
        .iter()
        .find(|e| e["id"] == "crowded")
        .unwrap()["data"];
    let doc = first_state();
    run(
        &doc,
        json!([add(
            json!({"type":"statistics","id":"bars","x":150,"y":110,"w":1600,"h":960,"data":data})
        )]),
    )
    .unwrap();
    let crop = super::preview::prepare(doc, [0, 0]).unwrap();
    assert_eq!(crop["omitted"], json!([]));
    let copy = super::board_json::doc_from_json(&crop["board"]).unwrap();
    assert_eq!(record(&copy, "bars")["data"], *data);
    let state = super::board_json::update_of(&crop["board"]).unwrap();
    let drawn = drawn_board(state, None, &Default::default()).unwrap();
    webp_of(&drawn);
}

#[test]
fn plane_axis_controls_survive_records_and_drawing_limits() {
    let doc = first_state();
    let plane = |id: &str, y: f64| {
        add(
            json!({"type":"plane","id":id,"x":0,"y":0,"w":400,"h":240,"x0":-1,"y0":2,"ppu":20,"ppuY":y,"hideGrid":true,"hideXAxis":true,"hideYAxis":false,"hideNumbers":true,"axisArrows":true,"yTicks":true,"outsideTicks":true,"denseHatch":true,"borderless":true,"elements":[]}),
        )
    };
    run(&doc, json!([plane("pl", 80.0)])).unwrap();
    let rec = record(&doc, "pl");
    assert_eq!(rec["ppuY"].as_f64(), Some(80.0));
    assert_eq!(rec["hideXAxis"], true);
    assert_eq!(rec["hideGrid"], true);
    assert_eq!(rec["hideNumbers"], true);
    for option in [
        "axisArrows",
        "yTicks",
        "outsideTicks",
        "denseHatch",
        "borderless",
    ] {
        assert_eq!(rec[option], true);
    }
    assert!(run(&doc, json!([plane("high", 1_000_001.0)])).is_err());
}

#[test]
fn exam_notation_survives_an_agent_edit_and_renders() {
    let fixture: Value = serde_json::from_str(include_str!(
        "../../../../../server/internal/questions/testdata/graph-exam-notation.json"
    ))
    .unwrap();
    let elements = &fixture["question"]["stem"][1]["elements"];
    let doc = first_state();
    run(&doc,json!([add(json!({"type":"plane","id":"pl","x":0,"y":0,"w":480,"h":480,"x0":-3.75,"y0":2,"ppu":64,"hideGrid":true,"hideXAxis":true,"hideYAxis":true,"elements":elements}))])).unwrap();
    let plane = record(&doc, "pl");
    assert!(
        plane["elements"]
            .as_array()
            .unwrap()
            .iter()
            .any(|e| e["fillTo"] == "inner" && e["hatch"] == true)
    );
    assert!(
        plane["elements"]
            .as_array()
            .unwrap()
            .iter()
            .any(|e| e["fillTo"] == json!(["BO", "OA"]))
    );
    let state = doc
        .transact()
        .encode_state_as_update_v1(&StateVector::default());
    let answer = drawn_board(state, None, &Default::default()).unwrap();
    webp_of(&answer);
}

#[test]
fn exam_diagrams_survive_a_question_board_round_trip() {
    let diagrams = json!([
        add(
            json!({"type":"statistics","id":"grid","x":1250,"y":480,"w":600,"h":360,"data":{
            "kind":"examGrid","x":{"min":120,"max":220,"step":20,"divisions":10,"label":"Time"},
            "y":{"min":0,"max":35,"step":10,"divisions":5,"label":"Frequency"}}})
        ),
        add(
            json!({"type":"statistics","id":"stems","x":50,"y":40,"w":600,"h":360,
            "data":{"kind":"stemLeaf","rows":[{"stem":"3","leaves":"2 3 3 6"},
                {"stem":"4","leaves":""},{"stem":"5","leaves":"1 p"}],"key":"3 | 2 means 32"}})
        ),
        add(
            json!({"type":"statistics","id":"race","x":660,"y":40,"w":600,"h":360,
          "data":{"kind":"frequencyPolygon","xLabel":"Time (minutes)","yLabel":"Frequency",
          "edges":[120,140,160,180,200,220],"frequencies":[12,28,30,22,8]}})
        ),
        add(
            json!({"type":"statistics","id":"puzzle","x":1270,"y":40,"w":600,"h":360,
          "data":{"kind":"cumulativeFrequency","xLabel":"Time (minutes)","yLabel":"Cumulative frequency",
          "edges":[0,10,20,30,40,50,60],"frequencies":[8,13,12,17,7,3]}})
        ),
        add(
            json!({"type":"solid","id":"tri","x":50,"y":480,"w":480,"h":400,
            "form":[{"id":"base","kind":"triangularPyramid","w":6,"d":5,"h":6}]})
        ),
        add(
            json!({"type":"solid","id":"rect","x":700,"y":480,"w":480,"h":400,
            "form":[{"id":"base","kind":"rectangularPyramid","w":6,"d":4,"h":6}]})
        )
    ]);
    let mut diagrams = diagrams;
    diagrams.as_array_mut().unwrap().extend([
        add(json!({"type":"solid","id":"folded","x":1220,"y":480,"w":300,"h":350,
            "form":[{"id":"s","kind":"surface","vertices":[[-4,0,2],[0,0,2],[0,0,-2],[-4,0,-2],[-2,3,2],[-2,3,-2]],"faces":[[0,1,2,3],[1,2,5,4]]}]})),
        add(json!({"type":"chart","id":"angles","kind":"pie","x":1550,"y":480,"w":320,"h":320,
            "spokes":[{"id":"a","angle":0,"arcs":1},{"id":"b","angle":90,"arcs":2},{"id":"c","angle":200}],"labels":[]})),
    ]);
    for (i, data) in [
        json!({"kind":"box","values":[7,15,23,37,49],"axis":{"min":0,"max":60,"step":10,"divisions":2,"label":"Time"}}),
        json!({"kind":"box","positions":[0,12,32,65,100],"labels":["a","4","9","b","23"]}),
        json!({"kind":"box","positions":[0,40,61,78,100]}),
        json!({"kind":"examBars","bars":[{"category":"B","height":86,"label":"k"}],"xLabel":"Group","yLabel":"Count"})
    ].into_iter().enumerate(){
      diagrams.as_array_mut().unwrap().push(add(json!({"type":"statistics","id":format!("chart{i}"),"x":20+i*465,"y":900,"w":400,"h":240,"data":data})));
    }
    let ops = write::parse_ops(diagrams.as_array().unwrap()).unwrap();
    let picture = drawn_board(BOARD_FIRST_STATE.to_vec(), Some(&ops), &Default::default()).unwrap();
    webp_of(&picture);
    let saved = super::board_json::update_of(&picture["board"]).unwrap();
    let reopened = question_board(saved, None, false).unwrap().0;
    assert_eq!(reopened["count"], 12);
    let pie = reopened["records"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["id"] == "angles")
        .unwrap();
    assert_eq!(pie["spokes"][1]["arcs"], 2);
    assert_eq!(reopened["records"], picture["records"]);
}

#[test]
fn initial_records_are_checked_as_workspace_edits() {
    let text = json!({"op":"add","record":{"id":"caption","type":"text","x":0,"y":0,"w":120,"h":36,"text":"Figure 2"}});
    assert!(super::check_new(std::slice::from_ref(&text)).is_ok());
    assert!(super::check_new(&[text.clone(), text]).is_err());
}

/// Angle mark sizes come from the catalog and only fit angle marks; a
/// connector may be dotted; a refusal names an enum's choices and a stem
/// key's rule.
#[test]
fn angle_sizes_dotted_connectors_and_refusals_that_name_the_rule() {
    let doc = first_state();
    let on = json!([{"id": "b", "kind": "cuboid"}]);
    let solid = |id: &str, mark: Value| {
        add(
            json!({"type": "solid", "id": id, "x": 0, "y": 0, "w": 200, "h": 180,
            "form": [{"id": "b", "kind": "cuboid", "w": 6, "d": 4, "h": 3}], "marks": [mark]}),
        )
    };
    let angle = |scale: f64| {
        json!({"id": "t", "on": on, "type": "angle", "text": "θ", "arcScale": scale, "labelDistance": 0.5,
            "at": [{"part": 0, "corner": 1}, {"part": 0, "corner": 0}, {"part": 0, "corner": 3}]})
    };
    run(&doc, json!([solid("sized", angle(2.0))])).unwrap();
    let mark = &record(&doc, "sized")["marks"][0];
    assert_eq!(mark["arcScale"].as_f64(), Some(2.0));
    assert_eq!(mark["labelDistance"].as_f64(), Some(0.5));
    let why = refused(&doc, json!([solid("odd", angle(2.5))])).message;
    assert!(
        why.contains("arcScale must be 0.5, 1, 1.5, 2 or 3 on an angle"),
        "{why}"
    );
    let name = json!({"id": "n", "on": on, "type": "name", "at": {"part": 0, "corner": 0}, "text": "A", "arcScale": 2});
    let why = refused(&doc, json!([solid("named", name)])).message;
    assert!(
        why.contains("arcScale must be 0.5, 1, 1.5, 2 or 3 on an angle"),
        "{why}"
    );

    let connector = |id: &str, style: &str| {
        add(
            json!({"type": "connector", "id": id, "source": {"position": [0, 0]},
            "target": {"position": [50, 50]}, "strokeStyle": style}),
        )
    };
    run(&doc, json!([connector("dots", "dot")])).unwrap();
    assert_eq!(record(&doc, "dots")["strokeStyle"], "dot");
    let why = refused(&doc, json!([connector("wavy", "wavy")])).message;
    assert!(
        why.contains("must be one of dash, dot, none, solid"),
        "{why}"
    );

    let stems = add(
        json!({"type": "statistics", "id": "stems", "x": 0, "y": 300, "w": 300, "h": 200,
        "data": {"kind": "stemLeaf", "key": " ", "rows": [{"stem": "1", "leaves": "2 3"}]}}),
    );
    let why = refused(&doc, json!([stems])).message;
    assert!(why.contains(".key must be a nonblank single line"), "{why}");
}

#[test]
fn picture_files_share_one_decoded_budget() {
    let encode = |len| base64::engine::general_purpose::STANDARD.encode(vec![0_u8; len]);
    let mut sent: std::collections::HashMap<_, _> = (0..16)
        .map(|i| (format!("picture_{i}"), encode(640 * 1024)))
        .collect();
    assert!(super::question_images(sent.clone(), true).is_ok());
    sent.insert("picture_0".into(), encode(640 * 1024 + 1));
    assert!(super::question_images(sent, true).is_err());
}
