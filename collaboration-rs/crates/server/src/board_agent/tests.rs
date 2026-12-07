#![allow(clippy::unwrap_used)]

use base64::Engine;
use rand::SeedableRng;
use rand::rngs::StdRng;
use serde_json::{Value, json};
use yrs::updates::decoder::Decode;
use yrs::{Doc, Map, Out, ReadTxn, StateVector, Transact};

use super::write::{self, Edited, Refusal};
use super::{records, replayed};
use crate::board::{Board, Indexes, Read};
use crate::model::{BOARD_FIRST_STATE, BOARD_ROOT};

/// The client every test board's agent writes under.
const AGENT: u64 = 7;

fn first_state() -> Doc {
    replayed(&[BOARD_FIRST_STATE.to_vec()], AGENT).unwrap()
}

fn run(doc: &Doc, ops: Value) -> Result<Edited, Refusal> {
    let ops = write::parse_ops(ops.as_array().unwrap())?;
    write::apply(doc, &ops, &mut StdRng::seed_from_u64(1))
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
/// map over its shapes, a note with every block kind, an image, and quiz,
/// link and emoji cards.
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
            json!({"type": "picture", "id": "p1", "x": 1100, "y": 500, "w": 96, "h": 96, "kind": "emoji", "ref": crate::board_catalog::EMOJI[0]})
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
            "i1", "q1", "yt", "p1"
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
    assert_eq!(answer["count"], 18);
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
    for (kind, defaults) in crate::board_catalog::DEFAULTS {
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
/// unless the same call removes or changes what names it.
#[test]
fn a_named_record_is_removed_only_with_what_names_it() {
    let doc = every_kind_board();
    let refused = run(
        &doc,
        json!([{ "op": "remove", "id": "s1", "seen": seen(&doc, "s1") }]),
    )
    .err()
    .unwrap();
    assert_eq!(refused.code, "referenced");
    assert_eq!(refused.details.unwrap(), json!({ "id": "s1", "by": "c1" }));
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

/// A person's freehand stroke, as the editor stores one (two points).
fn add_stroke(doc: &Doc, kind: &str, id: &str) {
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
        ("lineWidth", yrs::Any::Number(4.0)),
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
        from,
        budget,
        id: id.map(str::to_owned),
    };
    let all = super::page(&built, &request(0, None, None)).unwrap();
    assert_eq!(
        (all["count"].clone(), all["next"].clone()),
        (json!(18), Value::Null)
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
    assert!(super::page(&built, &request(19, None, None)).is_err());
}

fn fixture_boards() -> Vec<(&'static str, Doc)> {
    let added = every_kind_board();
    let edited = every_kind_board();
    run(
        &edited,
        json!([
            { "op": "edit", "id": "s1", "seen": seen(&edited, "s1"), "set": { "text": "Height", "x": 60, "locked": true } },
            { "op": "edit", "id": "bars", "seen": seen(&edited, "bars"), "set": { "bars": [{ "id": "b2", "label": "Tue", "value": 6 }, { "id": "b3", "label": "Wed", "value": 1 }] } },
            { "op": "edit", "id": "n1", "seen": seen(&edited, "n1"), "set": { "blocks": [{ "type": "paragraph", "text": "replaced" }], "w": 300 } },
            { "op": "edit", "id": "mm", "seen": seen(&edited, "mm"), "set": { "nodes": [{ "id": "m1" }, { "id": "m2", "parent": "m1", "collapsed": true }], "style": 3 } },
            { "op": "replace", "id": "f1", "seen": seen(&edited, "f1"), "record": { "type": "formula", "x": 10, "y": 10, "w": 100, "h": 30, "latex": "a^2+b^2=c^2" } },
            { "op": "edit", "id": "yt", "seen": seen(&edited, "yt"), "set": { "url": "https://example.com/page" } },
            { "op": "remove", "id": "p1", "seen": seen(&edited, "p1") },
            { "op": "remove", "id": "i1", "seen": seen(&edited, "i1") },
        ]),
    )
    .unwrap();
    vec![("every-kind", added), ("edited", edited)]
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
