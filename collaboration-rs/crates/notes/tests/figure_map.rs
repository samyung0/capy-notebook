#![allow(clippy::unwrap_used)] // Tests panic on a broken fixture.
//! A chart's, plot's or graph's `block` as the figure map a quiz room's
//! block entry is (Epo 2026-10-17, 2026-11-16 D15; `notes::figure_map`): the
//! bootstrap and an agent's insert write its fields, a graph's board and
//! elements keyed by id, a chart's series, labels, names and values as maps,
//! with no list anywhere; it reads as its value repaired on read (the shared
//! fixtures in server/internal/questions/testdata/repairs), two writers'
//! changes to different entries merge, the projection stores the repaired
//! merge, and admission refuses a crafted update that puts an unknown key, a
//! wrong type, an oversize value or another shape into it. Each refusal
//! fails if its check is reverted.

mod common;

use common::AdmitBytes;
use notes::limits::{self, Admission, Refusal, Validator};
use notes::slate::{Operation, Root};
use notes::{figure_map, material, order, plate, questions, slate_yjs};
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use yrs::updates::decoder::Decode;
use yrs::{
    Any, Array, ArrayPrelim, ArrayRef, Doc, Map, MapPrelim, MapRef, Observable, Out, ReadTxn, Text,
    Transact, Update, Xml, XmlTextRef,
};

/// A figure map's own map under `key` (a graph's board or elements, a
/// chart's series, labels, names or values).
fn inner(doc: &Doc, map: &MapRef, key: &str) -> MapRef {
    match map.get(&doc.transact(), key) {
        Some(Out::YMap(inner)) => inner,
        other => panic!("{key} is not a map: {other:?}"),
    }
}

/// Whether a map holds a list anywhere below it.
fn holds_list(doc: &Doc, map: &MapRef) -> bool {
    let txn = doc.transact();
    let values: Vec<Out> = map.iter(&txn).map(|(_, value)| value).collect();
    drop(txn);
    values.into_iter().any(|value| match value {
        Out::YArray(_) => true,
        Out::YMap(inner) => holds_list(doc, &inner),
        _ => false,
    })
}

/// A graph element's entry as the room holds it.
fn element_entry(element: Value, order: &str) -> Any {
    json_any(&json!({ "element": element, "order": order }))
}

fn read_json(path: &str) -> Value {
    let path = format!("{}/../../../{path}", env!("CARGO_MANIFEST_DIR"));
    serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap()
}

fn chart() -> Value {
    json!({
        "type": "chart", "kind": "bar", "title": "Sales", "labels": ["Jan", "Feb"],
        "series": [{ "name": "A", "values": [1, 2] }, { "name": "B", "values": [3, 4] }],
    })
}

fn graph() -> Value {
    json!({
        "type": "graph", "board": { "bbox": [-5, 5, 5, -5], "axis": true, "grid": true },
        "elements": [
            { "type": "point", "id": "p1", "coords": [0, 0] },
            { "type": "point", "id": "p2", "coords": [1, 1] },
            { "type": "segment", "id": "s1", "points": ["p1", "p2"] },
        ],
        "width": 320, "height": 190,
    })
}

fn figure(block: Value) -> Value {
    let kind = block["type"].clone();
    let id = format!("f_{}", kind.as_str().unwrap_or_default());
    json!({ "type": kind, "id": id, "block": block, "children": [{ "text": "" }] })
}

fn paragraph(text: &str) -> Value {
    json!({ "type": "p", "id": "p1", "children": [{ "text": text }] })
}

fn room(value: &[Value]) -> Doc {
    common::doc(&slate_yjs::state_from_value(value, 1), 2)
}

/// What a peer's edit sends: its changes since the room's state.
fn edit(room: &Doc, client: u64, change: impl FnOnce(&Doc)) -> Vec<u8> {
    let peer = common::doc(&common::state(room), client);
    change(&peer);
    let vector = room.transact().state_vector();
    peer.transact().encode_state_as_update_v1(&vector)
}

fn block_element(doc: &Doc, index: usize) -> XmlTextRef {
    let txn = doc.transact();
    match &plate::insert_delta(&plate::content_root(&txn).unwrap()).unwrap()[index].insert {
        plate::Insert::Element(branch) => XmlTextRef::from(*branch),
        plate::Insert::Text(_) => panic!("not a block"),
    }
}

fn block_map(doc: &Doc, index: usize) -> MapRef {
    let element = block_element(doc, index);
    match element.get_attribute(&doc.transact(), "block") {
        Some(Out::YMap(map)) => map,
        other => panic!("not a block map: {other:?}"),
    }
}

fn projected(doc: &Doc) -> Vec<Value> {
    plate::value(&doc.transact()).unwrap()
}

/// A validator with its bound in place: an empty update takes the baseline.
fn validator(room: &Doc) -> Validator {
    let mut validator = Validator::new("note");
    validator.admit_bytes(room, &edit(room, 9, |_| {})).unwrap();
    validator
}

fn admit(room: &Doc, update: &[u8]) -> Result<Admission, Refusal> {
    let result = validator(room).admit_bytes(room, update);
    if matches!(result, Ok(Admission::Accepted)) {
        common::apply(room, update);
    }
    result
}

fn refused(result: Result<Admission, Refusal>, reason: &str) {
    match result {
        Err(Refusal::Content(what)) => assert_eq!(what, reason),
        other => panic!("{reason}: {other:?}"),
    }
}

#[test]
fn a_bootstrapped_figure_holds_its_block_as_maps_read_as_its_value() {
    let value = [figure(chart()), figure(graph()), paragraph("after")];
    let doc = room(&value);
    let chart = block_map(&doc, 0);
    assert_eq!(inner(&doc, &chart, "series").len(&doc.transact()), 2);
    assert_eq!(inner(&doc, &chart, "values").len(&doc.transact()), 4);
    assert!(!holds_list(&doc, &chart));
    let graph = block_map(&doc, 1);
    assert!(!holds_list(&doc, &graph));
    match inner(&doc, &graph, "elements").get(&doc.transact(), "s1") {
        Some(Out::Any(Any::Map(entry))) => {
            assert_eq!(
                notes::figure_map::any_json(&entry["element"]),
                self::graph()["elements"][2]
            );
        }
        other => panic!("s1 is not an element entry: {other:?}"),
    }
    assert_eq!(projected(&doc), value);
    material::assert_canonical(&projected(&doc), "note").unwrap();
}

#[test]
fn repairs_follow_the_shared_fixtures() {
    let cases = read_json("server/internal/questions/testdata/repairs/figures.json");
    for case in cases.as_array().unwrap() {
        let mut block = case["block"].clone();
        questions::repair_figure(&mut block);
        assert_eq!(block, case["repaired"], "{}", case["name"]);
    }
}

/// Two writers' set_node of the whole block, each from the same state, as
/// the dialogs save: each writes only its changed entries, so both stay.
#[test]
fn two_writers_changes_to_different_entries_merge() {
    let value = [figure(chart())];
    let room = room(&value);
    let save = |client: u64, block: Value| {
        edit(&room, client, |peer| {
            let mut root = Root::new(projected(peer));
            let op = Operation::SetNode {
                path: vec![0],
                properties: serde_json::Map::from_iter([("block".into(), chart())]),
                new_properties: serde_json::Map::from_iter([("block".into(), block)]),
            };
            let mut txn = peer.transact_mut();
            let y_root = plate::content_root(&txn).unwrap();
            slate_yjs::apply_ops(&mut txn, y_root, &mut root, &[op]).unwrap();
        })
    };
    let mut title = chart();
    title["title"] = json!("Revenue");
    let mut series = chart();
    series["series"][1]["values"] = json!([30, 40]);
    let (a, b) = (save(3, title), save(4, series));
    assert_eq!(admit(&room, &a).unwrap(), Admission::Accepted);
    assert_eq!(admit(&room, &b).unwrap(), Admission::Accepted);
    let mut merged = chart();
    merged["title"] = json!("Revenue");
    merged["series"][1]["values"] = json!([30, 40]);
    assert_eq!(projected(&room), [figure(merged)]);
}

fn three_series() -> Value {
    json!({
        "type": "chart", "kind": "bar", "title": "Sales", "labels": ["Jan", "Feb", "Mar"],
        "series": [
            { "name": "A", "values": [1, 2, 3] },
            { "name": "B", "values": [4, 5, 6] },
            { "name": "C", "values": [7, 8, 9] },
        ],
    })
}

fn with_series_at_one(mut block: Value) -> Value {
    let x = json!({ "name": "X", "values": [10, 11, 12] });
    block["series"].as_array_mut().unwrap().insert(1, x);
    block
}

/// A chart axis's ids (a figure map's series or labels), in order.
fn axis(doc: &Doc, key: &str) -> Vec<String> {
    let map = inner(doc, &block_map(doc, 0), key);
    let txn = doc.transact();
    let mut held: Vec<(String, String)> = map
        .iter(&txn)
        .map(|(id, order)| (order.to_string(&txn), id.to_owned()))
        .collect();
    held.sort();
    held.into_iter().map(|(_, id)| id).collect()
}

/// The server's write of a chart with a series inserted mid-list (the save
/// API, an agent's command) aligns the series as the browser's `alignAxis`:
/// the held series keep their ids and only the new one's entries are written.
#[test]
fn a_server_write_inserting_a_series_keeps_the_held_ids() {
    let room = room(&[figure(three_series())]);
    let held = axis(&room, "series");
    let next = with_series_at_one(three_series());
    let before = room.transact().state_vector();
    let map = block_map(&room, 0);
    figure_map::sync(&mut room.transact_mut(), &map, "chart", &next);
    let written = room.transact().encode_state_as_update_v1(&before);
    let now = axis(&room, "series");
    assert_eq!([&now[0], &now[2], &now[3]], [&held[0], &held[1], &held[2]]);
    // Its order key, its name and its three values.
    assert_eq!(Update::decode_v1(&written).unwrap().blocks().count(), 5);
    assert_eq!(projected(&room), [figure(next)]);
}

/// A client sets a cell of the last series while the server inserts a series
/// before it: after both exchange updates the value sits on the series it
/// was written to (the review's T3).
#[test]
fn a_cell_set_during_a_server_insert_stays_on_its_series() {
    let server = room(&[figure(three_series())]);
    let client = common::doc(&common::state(&server), 5);
    let (series, labels) = (axis(&client, "series"), axis(&client, "labels"));
    let values = inner(&client, &block_map(&client, 0), "values");
    let cell = format!("{}/{}", series[2], labels[0]);
    values.insert(&mut client.transact_mut(), cell, 99.0);
    let next = with_series_at_one(three_series());
    let map = block_map(&server, 0);
    figure_map::sync(&mut server.transact_mut(), &map, "chart", &next);
    let to_server = edit_since(&client, &server);
    let to_client = edit_since(&server, &client);
    common::apply(&server, &to_server);
    common::apply(&client, &to_client);
    let mut merged = next;
    merged["series"][3]["values"][0] = json!(99);
    assert_eq!(projected(&server), [figure(merged.clone())]);
    assert_eq!(projected(&client), [figure(merged)]);
}

/// What `from` holds that `to` lacks.
fn edit_since(from: &Doc, to: &Doc) -> Vec<u8> {
    from.transact()
        .encode_state_as_update_v1(&to.transact().state_vector())
}

/// Removing a middle label keeps the other labels' ids.
#[test]
fn a_server_write_removing_a_middle_label_keeps_the_others() {
    let room = room(&[figure(three_series())]);
    let held = axis(&room, "labels");
    let mut next = three_series();
    next["labels"] = json!(["Jan", "Mar"]);
    for series in next["series"].as_array_mut().unwrap() {
        series["values"].as_array_mut().unwrap().remove(1);
    }
    let map = block_map(&room, 0);
    figure_map::sync(&mut room.transact_mut(), &map, "chart", &next);
    assert_eq!(axis(&room, "labels"), [held[0].clone(), held[2].clone()]);
    assert_eq!(projected(&room), [figure(next)]);
}

/// A server write that moves one element re-keys that element alone, as the
/// browser's writer does.
#[test]
fn a_server_write_moving_an_element_keeps_the_other_keys() {
    let room = room(&[figure(graph())]);
    let order_of = |doc: &Doc, id: &str| {
        let elements = inner(doc, &block_map(doc, 0), "elements");
        match elements.get(&doc.transact(), id) {
            Some(Out::Any(Any::Map(entry))) => entry.get("order").cloned(),
            _ => None,
        }
    };
    let mut next = graph();
    let elements = next["elements"].as_array_mut().unwrap();
    let ids: Vec<String> = elements
        .iter()
        .map(|element| element["id"].as_str().unwrap().to_owned())
        .collect();
    let held: Vec<_> = ids.iter().map(|id| order_of(&room, id)).collect();
    let first = elements.remove(0);
    elements.push(first);
    let map = block_map(&room, 0);
    figure_map::sync(&mut room.transact_mut(), &map, "graph", &next);
    for (id, was) in ids.iter().zip(&held).skip(1) {
        assert_eq!(order_of(&room, id), *was);
    }
    assert_ne!(order_of(&room, &ids[0]), held[0]);
    assert_eq!(projected(&room), [figure(next)]);
}

fn point(id: &str, x: i64) -> Value {
    json!({ "type": "point", "id": id, "coords": [x, 0] })
}

fn three_points() -> Value {
    json!({
        "type": "graph", "board": { "bbox": [-5, 5, 5, -5], "axis": true, "grid": true },
        "elements": [point("b1", 1), point("b2", 2), point("b3", 3)],
        "width": 320, "height": 190,
    })
}

/// Writes `doc`'s graph as its own block read back with `change` made to the
/// elements, as an editor's save does; the element ids the write touched.
fn write_graph(doc: &Doc, change: impl FnOnce(&mut Vec<Value>)) -> Vec<String> {
    let map = block_map(doc, 0);
    let mut block = {
        let _txn = doc.transact();
        figure_map::block(map.as_ref(), "graph").unwrap()
    };
    change(block["elements"].as_array_mut().unwrap());
    let touched = Arc::new(Mutex::new(Vec::new()));
    let record = Arc::clone(&touched);
    let elements = inner(doc, &map, "elements");
    let subscription = elements.observe(move |txn, event| {
        let keys = event.keys(txn).keys().map(|key| key.to_string());
        record.lock().unwrap().extend(keys);
    });
    figure_map::sync(&mut doc.transact_mut(), &map, "graph", &block);
    drop(subscription);
    let mut touched = touched.lock().unwrap().clone();
    touched.sort();
    touched
}

fn element<'v>(elements: &'v mut [Value], id: &str) -> &'v mut Value {
    elements
        .iter_mut()
        .find(|element| element["id"] == id)
        .unwrap()
}

/// Two writers add an element each at once, so both take one order key (a
/// tie, read by id); then one changes `b1` while the other renames `b4`. The
/// tie already reads in order, so the first write touches `b1` alone and
/// both edits survive whichever client id wins a concurrent entry write
/// (re-keying `b4` rewrote its whole entry over the rename).
#[test]
fn a_tie_two_adds_left_keeps_a_peer_edit() {
    let state = slate_yjs::state_from_value(&[figure(three_points())], 9);
    for (first, second) in [(1, 2), (2, 1)] {
        let (a, b) = (common::doc(&state, first), common::doc(&state, second));
        let exchange = || {
            let (to_b, to_a) = (edit_since(&a, &b), edit_since(&b, &a));
            common::apply(&b, &to_b);
            common::apply(&a, &to_a);
        };
        write_graph(&a, |elements| elements.push(point("b4", 4)));
        write_graph(&b, |elements| elements.push(point("b5", 5)));
        exchange();
        let touched = write_graph(&a, |elements| {
            element(elements, "b1")["coords"] = json!([10, 0]);
        });
        write_graph(&b, |elements| {
            element(elements, "b4")["name"] = json!("Four");
        });
        exchange();
        let mut merged = three_points();
        let elements = merged["elements"].as_array_mut().unwrap();
        elements[0]["coords"] = json!([10, 0]);
        elements.push(json!({ "type": "point", "id": "b4", "coords": [4, 0], "name": "Four" }));
        elements.push(point("b5", 5));
        let ids = format!("client ids {first}, {second}");
        assert_eq!(projected(&a), [figure(merged.clone())], "{ids}");
        assert_eq!(projected(&b), [figure(merged)], "{ids}");
        assert_eq!(touched, ["b1"], "{ids}");
    }
}

/// A merge the validators would refuse (one writer removes a point while
/// another draws a segment to it) is admitted, and the projection stores it
/// repaired: the segment naming the gone point is skipped.
#[test]
fn the_projection_stores_a_merge_repaired() {
    let room = room(&[figure(graph())]);
    let removed = edit(&room, 3, |peer| {
        let elements = inner(peer, &block_map(peer, 0), "elements");
        let mut txn = peer.transact_mut();
        elements.remove(&mut txn, "p2");
        elements.remove(&mut txn, "s1");
    });
    let drawn = edit(&room, 4, |peer| {
        let elements = inner(peer, &block_map(peer, 0), "elements");
        let segment = json!({ "type": "segment", "id": "s2", "points": ["p1", "p2"] });
        let order = order::after(Some("a5"));
        elements.insert(
            &mut peer.transact_mut(),
            "s2",
            element_entry(segment, &order),
        );
    });
    assert_eq!(admit(&room, &removed).unwrap(), Admission::Accepted);
    assert_eq!(admit(&room, &drawn).unwrap(), Admission::Accepted);
    let value = projected(&room);
    assert_eq!(
        value[0]["block"]["elements"],
        json!([graph()["elements"][0]])
    );
    material::assert_canonical(&value, "note").unwrap();
}

/// What a crafted update may not put into a live block, each refused as it
/// arrives so the store never sees it.
#[test]
fn admission_refuses_what_the_store_would_inside_a_block_map() {
    let value = [figure(chart()), paragraph("text")];
    let room = room(&value);
    let set = |client: u64, key: &'static str, value: Any| {
        edit(&room, client, |peer| {
            block_map(peer, 0).insert(&mut peer.transact_mut(), key, value);
        })
    };
    // An unknown key, a wrong type, an oversize title.
    refused(
        admit(&room, &set(3, "colour", Any::from("red"))),
        limits::BAD_VALUE,
    );
    refused(
        admit(&room, &set(4, "title", Any::from(5.0))),
        limits::BAD_VALUE,
    );
    let long = "x".repeat(catalog_title_max() + 1);
    refused(
        admit(&room, &set(5, "title", Any::from(long))),
        limits::BAD_VALUE,
    );
    // A value that is no number, a series keyed by no id; the series map
    // removed.
    let text_value = edit(&room, 6, |peer| {
        let values = inner(peer, &block_map(peer, 0), "values");
        values.insert(&mut peer.transact_mut(), "ser0/lab0", "one");
    });
    refused(admit(&room, &text_value), limits::BAD_VALUE);
    let bad_id = edit(&room, 18, |peer| {
        let series = inner(peer, &block_map(peer, 0), "series");
        series.insert(&mut peer.transact_mut(), "a b", order::after(None).as_str());
    });
    refused(admit(&room, &bad_id), limits::BAD_VALUE);
    let no_series = edit(&room, 7, |peer| {
        block_map(peer, 0).remove(&mut peer.transact_mut(), "series");
    });
    refused(admit(&room, &no_series), limits::BAD_VALUE);
    // Other shapes: a map in an inner map's entry, a list where a map is
    // held, a map under a key no figure holds as one.
    let nested = edit(&room, 8, |peer| {
        let names = inner(peer, &block_map(peer, 0), "names");
        names.insert(&mut peer.transact_mut(), "ser0", MapPrelim::default());
    });
    refused(admit(&room, &nested), limits::FIGURE_SHAPE);
    let list = edit(&room, 10, |peer| {
        block_map(peer, 0).insert(&mut peer.transact_mut(), "series", ArrayPrelim::default());
    });
    refused(admit(&room, &list), limits::FIGURE_SHAPE);
    let stray_inner = edit(&room, 11, |peer| {
        block_map(peer, 0).insert(&mut peer.transact_mut(), "colour", MapPrelim::default());
    });
    refused(admit(&room, &stray_inner), limits::FIGURE_SHAPE);
    // A block map on a paragraph, a chart retyped to a paragraph keeping its
    // map, and a map under a key the catalog does not share.
    let stray = edit(&room, 12, |peer| {
        let element = block_element(peer, 1);
        element.insert_attribute(&mut peer.transact_mut(), "block", MapPrelim::default());
    });
    refused(admit(&room, &stray), limits::STRAY_MAP);
    let retyped = edit(&room, 13, |peer| {
        block_element(peer, 0).insert_attribute(&mut peer.transact_mut(), "type", "p");
    });
    refused(admit(&room, &retyped), limits::STRAY_MAP);
    let other_key = edit(&room, 14, |peer| {
        block_element(peer, 0).insert_attribute(
            &mut peer.transact_mut(),
            "width",
            MapPrelim::default(),
        );
    });
    refused(admit(&room, &other_key), "a non-plain attribute value");
    // A block as one plain value, even a valid one: rooms hold the map only
    // (Epo 2026-10-18).
    let plain = edit(&room, 15, |peer| {
        let element = block_element(peer, 0);
        element.insert_attribute(&mut peer.transact_mut(), "block", json_any(&chart()));
    });
    refused(admit(&room, &plain), limits::PLAIN_BLOCK);
    let new_plain = edit(&room, 17, |peer| {
        let mut txn = peer.transact_mut();
        let root = plate::content_root(&txn).unwrap();
        let element = XmlTextRef::from(root).insert_embed(&mut txn, 0, yrs::XmlTextPrelim::new(""));
        element.insert_attribute(&mut txn, "type", "chart");
        element.insert_attribute(&mut txn, "id", "f_new");
        element.insert_attribute(&mut txn, "block", json_any(&chart()));
    });
    refused(admit(&room, &new_plain), limits::PLAIN_BLOCK);
    // An honest edit goes in, and the room still reads.
    let honest = set(16, "title", Any::from("Revenue"));
    assert_eq!(admit(&room, &honest).unwrap(), Admission::Accepted);
    assert_eq!(projected(&room)[0]["block"]["title"], "Revenue");
}

/// The four states a merge may leave that the repair keeps or reads around
/// (Epo 2026-10-18), each admitted as one update writes it (a merge is never
/// refused) and stored: a pie given a second series reads its first, a line
/// plot's one-point series is skipped, a pie without a positive total and a
/// chart without series stay and draw empty. Anything else a crafted update
/// puts in is still refused: the relaxed check takes these and no more.
#[test]
fn the_merge_states_the_repair_keeps_are_admitted_and_nothing_more() {
    let mut pie = chart();
    pie["kind"] = json!("pie");
    pie["series"] = json!([{ "name": "A", "values": [1, 2] }]);
    let plot = json!({
        "type": "plot", "title": "P", "xTitle": "x", "yTitle": "y",
        "series": [
            { "name": "A", "points": [[0, 0], [1, 1]] },
            { "name": "B", "points": [[0, 1], [1, 2]] },
        ],
    });
    let mut bar = figure(chart());
    bar["id"] = json!("f_bar");
    let room = room(&[figure(pie.clone()), figure(plot), bar]);
    // The bootstrap's ids: labels lab0, lab1 and series ser0, ser1.
    let second = edit(&room, 3, |peer| {
        let pie = block_map(peer, 0);
        let (series, names, values) = (
            inner(peer, &pie, "series"),
            inner(peer, &pie, "names"),
            inner(peer, &pie, "values"),
        );
        let mut txn = peer.transact_mut();
        series.insert(&mut txn, "s9", order::after(Some("a5")).as_str());
        names.insert(&mut txn, "s9", "B");
        values.insert(&mut txn, "s9/lab0", 3.0);
        values.insert(&mut txn, "s9/lab1", 4.0);
    });
    assert_eq!(admit(&room, &second).unwrap(), Admission::Accepted);
    assert_eq!(projected(&room)[0]["block"]["series"], pie["series"]);
    let one_point = edit(&room, 4, |peer| {
        let series = json!([
            { "name": "A", "points": [[0, 0]] },
            { "name": "B", "points": [[0, 1], [1, 2]] },
        ]);
        block_map(peer, 1).insert(&mut peer.transact_mut(), "series", json_any(&series));
    });
    assert_eq!(admit(&room, &one_point).unwrap(), Admission::Accepted);
    assert_eq!(
        projected(&room)[1]["block"]["series"],
        json!([{ "name": "B", "points": [[0, 1], [1, 2]] }])
    );
    let no_total = edit(&room, 5, |peer| {
        let values = inner(peer, &block_map(peer, 0), "values");
        let mut txn = peer.transact_mut();
        values.insert(&mut txn, "ser0/lab0", 0.0);
        values.remove(&mut txn, "ser0/lab1");
    });
    assert_eq!(admit(&room, &no_total).unwrap(), Admission::Accepted);
    let no_series = edit(&room, 6, |peer| {
        let bar = block_map(peer, 2);
        let (series, values) = (inner(peer, &bar, "series"), inner(peer, &bar, "values"));
        let mut txn = peer.transact_mut();
        for id in ["ser0", "ser1"] {
            series.remove(&mut txn, id);
            for label in ["lab0", "lab1"] {
                values.remove(&mut txn, &format!("{id}/{label}"));
            }
        }
    });
    assert_eq!(admit(&room, &no_series).unwrap(), Admission::Accepted);
    let value = projected(&room);
    assert_eq!(
        value[0]["block"]["series"],
        json!([{ "name": "A", "values": [0, null] }])
    );
    assert_eq!(value[2]["block"]["series"], json!([]));
    material::assert_canonical(&value, "note").unwrap();
    // Outside a room the same blocks are refused.
    for node in [&value[0], &value[2]] {
        let kind = node["type"].as_str().unwrap();
        assert!(
            material::figure_block(kind, &node["block"]).is_err(),
            "{kind}"
        );
    }
    // Beyond them, a crafted update is refused as before.
    let no_labels = edit(&room, 7, |peer| {
        block_map(peer, 2).insert(
            &mut peer.transact_mut(),
            "labels",
            Any::from(Vec::<Any>::new()),
        );
    });
    refused(admit(&room, &no_labels), limits::BAD_VALUE);
    let bad_kind = edit(&room, 8, |peer| {
        block_map(peer, 0).insert(&mut peer.transact_mut(), "kind", "radar");
    });
    refused(admit(&room, &bad_kind), limits::BAD_VALUE);
    let long_name = edit(&room, 9, |peer| {
        let names = inner(peer, &block_map(peer, 0), "names");
        names.insert(&mut peer.transact_mut(), "s9", "x".repeat(1_000));
    });
    refused(admit(&room, &long_name), limits::BAD_VALUE);
}

/// A live chart's series and a graph's elements hold up to twice their cap
/// (Epo 2026-10-18): a merge to one past the cap goes in and reads whole
/// (Epo 2026-11-22), one past twice the cap is refused; the room's size
/// measure counts what the map holds. A plot's series is one plain value, held
/// to its cap as a writer writes it. Fails with either reverted.
#[test]
fn a_figure_map_holds_up_to_twice_its_cap_and_counts_as_held() {
    use notes::catalog::{QUESTION_CHART_SERIES_MAX, QUESTION_GRAPH_ELEMENTS_MAX};
    let entry_of = |kind: &str, n: u32| -> Value {
        match kind {
            "chart" => json!({ "name": format!("S{n}"), "values": [1, 2] }),
            _ => json!({ "type": "point", "id": format!("q{n}"), "coords": [0, 0] }),
        }
    };
    let figures = [
        ("chart", "series", QUESTION_CHART_SERIES_MAX, chart()),
        ("graph", "elements", QUESTION_GRAPH_ELEMENTS_MAX, graph()),
    ];
    for (kind, key, cap, block) in figures {
        // Grows the figure to `to` series or elements in one writer's update.
        let grow = |room: &Doc, to: usize| {
            edit(room, 7, |peer| {
                let map = block_map(peer, 0);
                let held = inner(peer, &map, key).len(&peer.transact());
                let mut last = order::after(Some("a9"));
                for n in held..to as u32 {
                    last = order::after(Some(&last));
                    let entry = entry_of(kind, n);
                    if kind == "graph" {
                        let id = format!("q{n}");
                        inner(peer, &map, key).insert(
                            &mut peer.transact_mut(),
                            id.as_str(),
                            element_entry(entry, &last),
                        );
                        continue;
                    }
                    let id = format!("n{n}");
                    let (series, names, values) = (
                        inner(peer, &map, "series"),
                        inner(peer, &map, "names"),
                        inner(peer, &map, "values"),
                    );
                    let mut txn = peer.transact_mut();
                    series.insert(&mut txn, id.as_str(), last.as_str());
                    names.insert(&mut txn, id.as_str(), format!("S{n}"));
                    values.insert(&mut txn, format!("{id}/lab0"), 1.0);
                    values.insert(&mut txn, format!("{id}/lab1"), 2.0);
                }
            })
        };
        let room = room(&[figure(block.clone()), paragraph("text")]);
        assert_eq!(
            admit(&room, &grow(&room, cap + 1)).unwrap(),
            Admission::Accepted,
            "{kind} at its cap and one"
        );
        let stored = projected(&room);
        assert_eq!(
            stored[0]["block"][key].as_array().unwrap().len(),
            cap + 1,
            "{kind} read whole"
        );
        assert_eq!(
            limits::measure(&room.transact()).unwrap(),
            limits::measure_value(&stored),
            "{kind} measured as held"
        );
        let room = self::room(&[figure(block), paragraph("text")]);
        refused(admit(&room, &grow(&room, 2 * cap + 1)), limits::BAD_VALUE);
    }
}

/// A whole-figure write is a copy of what a read shows, so it removes only
/// entries the read showed (Epo 2026-11-22): an element naming a gone point
/// and a pie's second series, which reads leave out, stay through a write of
/// the read with another change.
#[test]
fn a_whole_figure_write_removes_only_entries_its_read_showed() {
    let doc = room(&[figure(three_points()), paragraph("text")]);
    let map = block_map(&doc, 0);
    let hidden = json!({ "type": "segment", "id": "s9", "points": ["b1", "gone"] });
    inner(&doc, &map, "elements").insert(
        &mut doc.transact_mut(),
        "s9",
        element_entry(hidden, &order::after(Some("a9"))),
    );
    write_graph(&doc, |elements| {
        elements.retain(|element| element["id"] != "b2")
    });
    let elements = inner(&doc, &map, "elements");
    let txn = doc.transact();
    assert!(
        elements.contains_key(&txn, "s9"),
        "the hidden element stays"
    );
    assert!(
        !elements.contains_key(&txn, "b2"),
        "the shown one removed goes"
    );
    drop(txn);

    let pie = json!({
        "type": "chart", "kind": "pie", "title": "Share", "labels": ["Jan", "Feb"],
        "series": [{ "name": "A", "values": [1, 2] }],
    });
    let doc = room(&[figure(pie), paragraph("text")]);
    let map = block_map(&doc, 0);
    {
        let (series, names, values) = (
            inner(&doc, &map, "series"),
            inner(&doc, &map, "names"),
            inner(&doc, &map, "values"),
        );
        let labels: Vec<String> = axis(&doc, "labels");
        let mut txn = doc.transact_mut();
        series.insert(&mut txn, "extra", order::after(Some("z")).as_str());
        names.insert(&mut txn, "extra", "B");
        for label in &labels {
            values.insert(&mut txn, format!("extra/{label}"), 5.0);
        }
    }
    let mut block = {
        let _txn = doc.transact();
        figure_map::block(map.as_ref(), "chart").unwrap()
    };
    assert_eq!(
        block["series"].as_array().unwrap().len(),
        1,
        "a pie reads one"
    );
    block["title"] = json!("Shares");
    figure_map::sync(&mut doc.transact_mut(), &map, "chart", &block);
    let txn = doc.transact();
    assert!(inner(&doc, &map, "series").contains_key(&txn, "extra"));
    assert!(inner(&doc, &map, "names").contains_key(&txn, "extra"));
    assert_eq!(
        inner(&doc, &map, "values")
            .keys(&txn)
            .filter(|key| key.starts_with("extra/"))
            .count(),
        2
    );
}

/// Typing next to a figure stays on the bound with no copy of the room; a
/// change inside its block is measured exactly on one copy.
#[test]
fn typing_stays_on_the_bound_and_a_block_change_is_measured_exactly() {
    let room = room(&[figure(chart()), paragraph("text")]);
    let mut validator = validator(&room);
    let (exact, copies) = (validator.exact_checks, validator.media_copies);
    let typed = edit(&room, 3, |peer| {
        block_element(peer, 1).insert(&mut peer.transact_mut(), 4, "!");
    });
    assert_eq!(
        validator.admit_bytes(&room, &typed).unwrap(),
        Admission::Accepted
    );
    common::apply(&room, &typed);
    assert_eq!(
        (validator.exact_checks, validator.media_copies),
        (exact, copies),
        "typing copied the room"
    );
    let titled = edit(&room, 4, |peer| {
        block_map(peer, 0).insert(&mut peer.transact_mut(), "title", "Revenue");
    });
    assert_eq!(
        validator.admit_bytes(&room, &titled).unwrap(),
        Admission::Accepted
    );
    assert_eq!(validator.exact_checks, exact + 1);
}

fn catalog_title_max() -> usize {
    notes::catalog::QUESTION_CHART_TITLE_MAX
}

fn json_any(value: &Value) -> Any {
    notes::json::value_to_any(value)
}

/// An agent's edit stays strict while the content API's whole-document
/// note write takes the room's live policy (Epo 2026-10-18): an agent cannot
/// insert a block the room's store takes only from a merge (no series, a pie
/// without a positive total), and the content API's replacement of a figure
/// with one goes in and passes the room's store check. Fails if
/// `assert_node_shape` drops its figure check, since the whole-document
/// check after it is the room's, relaxed, or if `commands::replace_block`
/// checks figures strictly again.
#[test]
fn agent_edits_write_figures_strictly_and_the_content_api_takes_the_live_policy() {
    use notes::commands::{self, ReplaceBlock};
    use notes::edit::{self, DocumentCommand};
    let mut empty = chart();
    empty["series"] = json!([]);
    let mut flat = chart();
    flat["kind"] = json!("pie");
    flat["series"] = json!([{ "name": "A", "values": [0, 0] }]);
    let doc = |value: &[Value]| common::doc(&slate_yjs::state_from_value(value, 3), 4);
    for block in [empty, flat] {
        let node = figure(block.clone());
        let room = doc(&[paragraph("intro")]);
        let root = room.get_or_insert_text(plate::CONTENT_ROOT);
        let inserted = edit::apply_material_commands(
            &mut room.transact_mut(),
            &root,
            &[DocumentCommand::InsertBlock {
                after_block_id: Some("p1".into()),
                blocks: vec![node.clone()],
            }],
        );
        assert!(inserted.is_err(), "an agent inserts {block}");
        let room = doc(&[figure(chart())]);
        let root = room.get_or_insert_text(plate::CONTENT_ROOT);
        commands::replace_block(
            &mut room.transact_mut(),
            &root,
            &ReplaceBlock {
                actor_user_id: "u1".into(),
                expected_block: figure(chart()),
                expected_revision: None,
                material_id: "m1".into(),
                replacement_block: node,
                room: "material:m1:schema:1".into(),
            },
        )
        .unwrap_or_else(|error| panic!("the content API writes {block}: {error}"));
        material::assert_canonical(&projected(&room), "note")
            .unwrap_or_else(|error| panic!("the store takes {block}: {}", error.0));
    }
    // A valid figure still goes in as an agent's edit.
    let room = doc(&[paragraph("intro")]);
    let root = room.get_or_insert_text(plate::CONTENT_ROOT);
    edit::apply_material_commands(
        &mut room.transact_mut(),
        &root,
        &[DocumentCommand::InsertBlock {
            after_block_id: Some("p1".into()),
            blocks: vec![figure(chart())],
        }],
    )
    .unwrap();
}

/// Undo puts back a figure as the room held it, a kept state included: a pie
/// without a positive total that an agent's edit removed or replaced comes
/// back whole, since the room reverts the edit's own items (`ydoc::undo`).
#[test]
fn undo_puts_back_a_figure_in_a_kept_state() {
    use notes::edit::{self, DocumentCommand};
    use yrs::updates::decoder::Decode;
    let mut flat = chart();
    flat["kind"] = json!("pie");
    flat["series"] = json!([{ "name": "A", "values": [0, 0] }]);
    let held = [paragraph("intro"), figure(flat)];
    let mut chart_two = figure(chart());
    chart_two["id"] = json!("f_new");
    for command in [
        DocumentCommand::RemoveBlock {
            block_id: "f_chart".into(),
            expected_text: String::new(),
        },
        DocumentCommand::ReplaceBlock {
            block_id: "f_chart".into(),
            expected_text: String::new(),
            blocks: vec![chart_two.clone()],
        },
    ] {
        let room = common::doc(&slate_yjs::state_from_value(&held, 3), 4);
        // The edit runs on a scratch copy; the room applies it keeping what
        // it deleted, then reverts it.
        let scratch = common::doc(&common::state(&room), 9);
        let root = scratch.get_or_insert_text(plate::CONTENT_ROOT);
        let captured = {
            let mut txn = scratch.transact_mut();
            edit::apply_material_commands(&mut txn, &root, &[command]).unwrap();
            ydoc::undo::Captured::of(&mut txn)
        };
        let update = scratch
            .transact()
            .encode_state_as_update_v1(&room.transact().state_vector());
        ydoc::undo::apply_kept(&room, yrs::Update::decode_v1(&update).unwrap()).unwrap();
        assert_ne!(projected(&room), held);
        ydoc::undo::revert(&room, captured.change(&room)).unwrap();
        assert_eq!(projected(&room), held);
    }
}

/// Runs `check` on a thread with the 2 MiB stack a server task has.
fn on_task_stack<T: Send + 'static>(check: impl FnOnce() -> T + Send + 'static) -> T {
    std::thread::Builder::new()
        .stack_size(2 << 20)
        .spawn(check)
        .unwrap()
        .join()
        .unwrap()
}

/// A chain of maps and lists `depth` levels deep under a paragraph's
/// attribute, in its own peer's update, and the deepest map.
fn deep_chain(room: &Doc, client: u64, depth: usize) -> (Doc, Vec<u8>) {
    let peer = common::doc(&common::state(room), client);
    {
        let paragraph = block_element(&peer, 0);
        let mut txn = peer.transact_mut();
        let mut map: MapRef = paragraph.insert_attribute(&mut txn, "x", MapPrelim::default());
        for _ in 0..depth {
            let list: ArrayRef = map.insert(&mut txn, "y", ArrayPrelim::default());
            map = list.push_back(&mut txn, MapPrelim::default());
        }
    }
    let update = peer
        .transact()
        .encode_state_as_update_v1(&room.transact().state_vector());
    (peer, update)
}

fn deepest(doc: &Doc) -> MapRef {
    let txn = doc.transact();
    let mut map = match block_element(doc, 0).get_attribute(&txn, "x") {
        Some(Out::YMap(map)) => map,
        other => panic!("no chain: {other:?}"),
    };
    while let Some(Out::YArray(list)) = map.get(&txn, "y") {
        map = match list.get(&txn, 0) {
            Some(Out::YMap(next)) => next,
            other => panic!("broken chain: {other:?}"),
        };
    }
    map
}

/// Security regression: placing an item written into a nested map looks up
/// a bounded number of holders, so admission returns on a server task's
/// stack at any depth. Two shapes: the chain already held, with one entry
/// written into its deepest map; and one update from two clients, a chain
/// and an entry into its deepest map, refused whichever client's items come
/// first. Fails with the lookup recursive again.
#[test]
fn a_deep_map_chain_is_placed_within_a_bounded_walk() {
    const DEPTH: usize = 20_000;
    let room = room(&[paragraph("text")]);
    let (chained, chain) = deep_chain(&room, 3, DEPTH);
    let held = common::doc(&common::state(&room), 2);
    common::apply(&held, &chain);
    let entry = edit(&held, 4, |peer| {
        deepest(peer).insert(&mut peer.transact_mut(), "z", "deep");
    });
    let held_state = common::state(&held);
    // Returning at all is the point: the chain is no figure, so its outcome
    // is the ordinary path's.
    on_task_stack(move || {
        let held = common::doc(&held_state, 2);
        drop(Validator::new("note").admit_bytes(&held, &entry));
    });
    let tail = {
        let writer = common::doc(&common::state(&chained), 5);
        deepest(&writer).insert(&mut writer.transact_mut(), "z", "deep");
        writer
            .transact()
            .encode_state_as_update_v1(&chained.transact().state_vector())
    };
    let both = yrs::merge_updates_v1([chain.as_slice(), tail.as_slice()]).unwrap();
    let room_state = common::state(&room);
    let refused = on_task_stack(move || {
        let room = common::doc(&room_state, 2);
        // Each try walks the update's items in a fresh hash order.
        (0..8).all(|_| Validator::new("note").admit_bytes(&room, &both).is_err())
    });
    assert!(refused, "a deep chain went in");
}

/// MCP's update_block on `doc`'s block `id` (`apply_material_commands`).
fn update_block(
    doc: &Doc,
    id: &str,
    block: Value,
    remove: Value,
) -> Result<(), notes::edit::EditError> {
    let command = notes::edit::DocumentCommand::UpdateBlock {
        block_id: id.into(),
        block: block.as_object().cloned(),
        remove: serde_json::from_value(remove).unwrap(),
    };
    let root = doc.get_or_insert_text(plate::CONTENT_ROOT);
    notes::edit::apply_material_commands(&mut doc.transact_mut(), &root, &[command]).map(|_| ())
}

/// MCP's update_block (Epo 2026-12-05) changes a graph under its id, sending
/// only what changes: an element sent by id changes the keys sent, a new one
/// goes at the end, a removed one goes. Made on a copy of the room while a
/// person moves another point there, both land, since only what differs is
/// written. A chart takes its whole block, still under its id.
#[test]
fn update_block_changes_a_figure_in_place_beside_a_peer_edit() {
    let room = room(&[figure(graph()), figure(chart())]);
    let agent = common::doc(&common::state(&room), 5);
    write_graph(&room, |elements| {
        element(elements, "p1")["coords"] = json!([-1, -1])
    });
    update_block(
        &agent,
        "f_graph",
        json!({ "elements": [
            { "id": "p2", "coords": [2, 2] },
            { "id": "t1", "type": "text", "coords": [0, 3], "text": "Peak" },
        ] }),
        json!({ "elements": ["s1"] }),
    )
    .unwrap();
    common::apply(&room, &edit_since(&agent, &room));
    let mut graph = graph();
    graph["elements"] = json!([
        { "type": "point", "id": "p1", "coords": [-1, -1] },
        { "type": "point", "id": "p2", "coords": [2, 2] },
        { "type": "text", "id": "t1", "coords": [0, 3], "text": "Peak" },
    ]);
    let mut chart = chart();
    chart["title"] = json!("Revenue");
    update_block(&room, "f_chart", chart.clone(), json!({})).unwrap();
    assert_eq!(projected(&room), [figure(graph), figure(chart)]);
    material::assert_canonical(&projected(&room), "note").unwrap();
}

/// update_block refuses a change the block's rules refuse (a segment to a
/// point it removed), an id that is gone or named twice, remove on a chart,
/// and a block it does not change, saying which it changes; the room keeps
/// its block.
#[test]
fn update_block_refuses_what_a_writer_may_not_store() {
    let room = room(&[figure(graph()), figure(chart()), paragraph("intro")]);
    let message = |result: Result<(), notes::edit::EditError>| result.unwrap_err().to_string();
    assert_eq!(
        message(update_block(
            &room,
            "f_graph",
            json!({}),
            json!({ "elements": ["p1"] })
        )),
        "update_block: segment s1 names p1, which is not a point of the graph"
    );
    assert_eq!(
        message(update_block(
            &room,
            "f_graph",
            json!({}),
            json!({ "elements": ["p9"] })
        )),
        "the graph's elements hold no p9"
    );
    assert_eq!(
        message(update_block(
            &room,
            "f_graph",
            json!({}),
            json!({ "elements": ["s1", "s1"] })
        )),
        "remove names s1 twice in elements"
    );
    assert_eq!(
        message(update_block(
            &room,
            "f_chart",
            chart(),
            json!({ "series": ["A"] })
        )),
        "a chart's lists have no ids: send its whole block, without remove"
    );
    assert_eq!(
        message(update_block(&room, "p1", json!({ "text": "x" }), json!({}))),
        "update_block changes a chart, plot, graph or table view, not a p; rewrite it with replace_block"
    );
    assert_eq!(
        projected(&room),
        [figure(graph()), figure(chart()), paragraph("intro")]
    );
}
