#![allow(clippy::unwrap_used)] // Tests panic on a broken fixture.
//! Flashcard set documents: projection and bootstrap, two writers merging,
//! the admit's shape and cap refusals (each with its work counted, never
//! timed: Epo 2026-10-08), and the server's own writes with their Undo.

use std::collections::HashMap;
use std::sync::Arc;

use items::flashcards::{self, Card, Visual};
use items::{Admission, Kind, Refusal, Validator};
use notes::edit::{DocumentCommand, EditError, EditErrorCode};
use serde_json::{Value, json};
use yrs::updates::decoder::Decode;
use yrs::{
    Any, Doc, GetString, Map, MapPrelim, MapRef, Out, ReadTxn, StateVector, Text, TextPrelim,
    TextRef, Transact, Update, WriteTxn,
};

fn set_value(cards: &[(&str, &str, &str)]) -> Vec<Value> {
    vec![json!({
        "type": "flashcards",
        "id": "flashcards_1",
        "children": cards.iter().map(|(id, front, back)| json!({
            "type": "flashcard",
            "id": id,
            "children": [
                { "type": "flashcard_front", "children": [{ "text": front }] },
                { "type": "flashcard_back", "children": [{ "text": back }] },
            ],
        })).collect::<Vec<_>>(),
    })]
}

/// A room document holding `value`, plus a client copy of it.
fn room(value: &[Value]) -> (Doc, Doc) {
    let state = flashcards::state_from_value(value, 0);
    let room = Doc::with_options(ydoc::doc_options(1));
    let client = Doc::with_options(ydoc::doc_options(2));
    for doc in [&room, &client] {
        doc.transact_mut()
            .apply_update(Update::decode_v1(&state).unwrap())
            .unwrap();
    }
    (room, client)
}

fn root(doc: &Doc) -> MapRef {
    doc.get_or_insert_map(flashcards::ROOT)
}

fn card(doc: &Doc, id: &str) -> MapRef {
    match root(doc).get(&doc.transact(), id) {
        Some(Out::YMap(card)) => card,
        _ => panic!("no card {id}"),
    }
}

fn face(doc: &Doc, id: &str, field: &str) -> TextRef {
    match card(doc, id).get(&doc.transact(), field) {
        Some(Out::YText(text)) => text,
        _ => panic!("no {field} on {id}"),
    }
}

/// Another client's copy of `doc`.
fn copy_of(doc: &Doc, client: u64) -> Doc {
    let copy = Doc::with_options(ydoc::doc_options(client));
    let state = doc
        .transact()
        .encode_state_as_update_v1(&StateVector::default());
    copy.transact_mut()
        .apply_update(Update::decode_v1(&state).unwrap())
        .unwrap();
    copy
}

/// What `client` holds that `room` lacks, as the client would send it.
fn diff(client: &Doc, room: &Doc) -> Vec<u8> {
    client
        .transact()
        .encode_state_as_update_v1(&room.transact().state_vector())
}

fn metrics(doc: &Doc) -> notes::limits::Metrics {
    notes::limits::measure_value(&Kind::Flashcards.document_value(&doc.transact()))
}

fn validator(doc: &Doc) -> Validator {
    Validator::new(Kind::Flashcards, Some(metrics(doc)))
}

/// Admits `update` into `doc` (applying it when accepted), with the walk
/// steps it took.
fn admit(validator: &mut Validator, doc: &Doc, update: &[u8]) -> (Result<Admission, Refusal>, u64) {
    let _ = ydoc::steps::take();
    let decoded = Update::decode_v1(update).unwrap();
    let result = validator.admit(doc, &decoded);
    let steps = ydoc::steps::take().total();
    if matches!(result, Ok(Admission::Accepted)) {
        doc.transact_mut()
            .apply_update(Update::decode_v1(update).unwrap())
            .unwrap();
    }
    (result, steps)
}

fn cards(doc: &Doc) -> Vec<Card> {
    flashcards::cards(&doc.transact())
}

/// A face's visual slot as the editor writes it.
fn slot(key: &str, id: &str) -> Any {
    Any::Map(Arc::new(HashMap::from([(
        key.to_owned(),
        Any::String(id.into()),
    )])))
}

fn visual_slot(visual: &Visual) -> Any {
    match visual {
        Visual::Picture(asset) => slot("assetId", asset),
        Visual::Film(file) => slot("fileId", file),
    }
}

#[test]
fn projection_round_trips_the_stored_set() {
    let value = set_value(&[
        ("c1", "Osmosis", "Water across a membrane"),
        ("c2", "Diffusion", ""),
    ]);
    let (doc, _) = room(&value);
    let got = cards(&doc);
    assert_eq!(
        got.iter()
            .map(|c| (c.id.as_str(), c.front.as_str(), c.back.as_str()))
            .collect::<Vec<_>>(),
        [
            ("c1", "Osmosis", "Water across a membrane"),
            ("c2", "Diffusion", "")
        ]
    );
    assert!(got[0].order < got[1].order);
    let projected = Kind::Flashcards.value(&doc.transact());
    assert!(notes::material::assert_canonical(&projected, "flashcards").is_ok());
    assert_eq!(flashcards::cards_from_value(&projected).len(), 2);
}

#[test]
fn blank_cards_stay_out_of_the_projection_but_one_card_remains() {
    let (doc, _) = room(&set_value(&[("c1", " ", ""), ("c2", "Front", "")]));
    let projected = Kind::Flashcards.value(&doc.transact());
    let ids: Vec<String> = flashcards::cards_from_value(&projected)
        .into_iter()
        .map(|c| c.id)
        .collect();
    assert_eq!(ids, ["c2"]);
    let (doc, _) = room(&set_value(&[("c1", "", "")]));
    let projected = Kind::Flashcards.value(&doc.transact());
    assert_eq!(flashcards::cards_from_value(&projected)[0].id, "c1");
    assert!(notes::material::assert_canonical(&projected, "flashcards").is_ok());
}

#[test]
fn two_writers_typing_in_one_card_merge_through_the_room() {
    let value = set_value(&[("c1", "Osmosis", "Water moves")]);
    let (room_doc, a) = room(&value);
    let b = Doc::with_options(ydoc::doc_options(3));
    let seed = diff(&room_doc, &b);
    b.transact_mut()
        .apply_update(Update::decode_v1(&seed).unwrap())
        .unwrap();
    let mut check = validator(&room_doc);
    // A types at the end of the back, B at its start, and B adds a card.
    face(&a, "c1", "back").insert(&mut a.transact_mut(), 11, " in");
    face(&b, "c1", "back").insert(&mut b.transact_mut(), 0, "Net: ");
    {
        let last = cards(&b).last().unwrap().order.clone();
        let set = root(&b);
        let mut txn = b.transact_mut();
        set.insert(
            &mut txn,
            "c2",
            MapPrelim::from([
                (
                    "order",
                    yrs::In::Any(Any::String(Arc::from(items::order::after(Some(&last))))),
                ),
                ("front", yrs::In::from(TextPrelim::new("Turgor"))),
                ("back", yrs::In::from(TextPrelim::new(""))),
            ]),
        );
    }
    for peer in [&a, &b] {
        let update = diff(peer, &room_doc);
        let (result, _) = admit(&mut check, &room_doc, &update);
        assert_eq!(result.unwrap(), Admission::Accepted);
    }
    for peer in [&a, &b] {
        let update = diff(&room_doc, peer);
        peer.transact_mut()
            .apply_update(Update::decode_v1(&update).unwrap())
            .unwrap();
    }
    assert_eq!(cards(&a), cards(&b));
    assert_eq!(cards(&a), cards(&room_doc));
    assert_eq!(cards(&a)[0].back, "Net: Water moves in");
    assert_eq!(cards(&a)[1].front, "Turgor");
    // Typing stays on the bound: no copy of the room.
    assert_eq!(check.exact_checks, 0);
}

/// One crafted client edit, refused with its reason; the walk it cost stays
/// a few steps per struct.
fn refused(edit: impl FnOnce(&Doc), reason: &str) {
    let (room_doc, client) = room(&set_value(&[("c1", "Front", "Back")]));
    edit(&client);
    let update = diff(&client, &room_doc);
    let structs = Update::decode_v1(&update).unwrap().blocks().count() as u64;
    let mut check = validator(&room_doc);
    let (result, steps) = admit(&mut check, &room_doc, &update);
    match result {
        Err(error) => assert!(
            error.to_string().contains(reason),
            "{error} does not say {reason}"
        ),
        Ok(admission) => panic!("{admission:?}: expected a refusal for {reason}"),
    }
    assert!(
        steps <= 64 * structs.max(1),
        "{steps} steps for {structs} structs"
    );
}

#[test]
fn shapes_no_editor_writes_are_refused() {
    refused(
        |doc| {
            root(doc).insert(&mut doc.transact_mut(), "c2", TextPrelim::new("x"));
        },
        "a card that is not a map",
    );
    refused(
        |doc| {
            root(doc).insert(&mut doc.transact_mut(), "bad id!", MapPrelim::default());
        },
        "a card id",
    );
    refused(
        |doc| {
            card(doc, "c1").insert(&mut doc.transact_mut(), "front", MapPrelim::default());
        },
        "a card face that is not a text",
    );
    refused(
        |doc| {
            card(doc, "c1").insert(&mut doc.transact_mut(), "colour", "red");
        },
        "a struct outside its shape",
    );
    refused(
        |doc| {
            card(doc, "c1").insert(&mut doc.transact_mut(), "order", "not a key!");
        },
        "an order that is not an order key",
    );
    refused(
        |doc| {
            card(doc, "c1").insert(
                &mut doc.transact_mut(),
                "image",
                Any::Map(Arc::new(HashMap::from([(
                    "url".to_owned(),
                    Any::String("https://x".into()),
                )]))),
            );
        },
        "a visual that is not {assetId} or {fileId}",
    );
    // Go reads a blank asset id as none and refuses the projection
    // (`materialdoc` trims it), so the room refuses it first.
    refused(
        |doc| {
            card(doc, "c1").insert(
                &mut doc.transact_mut(),
                "image",
                Any::Map(Arc::new(HashMap::from([(
                    "assetId".to_owned(),
                    Any::String(" 	 ".into()),
                )]))),
            );
        },
        "a visual that is not {assetId} or {fileId}",
    );
    // One key per slot, holding an id of at most 128 bytes.
    refused(
        |doc| {
            card(doc, "c1").insert(
                &mut doc.transact_mut(),
                "backImage",
                Any::Map(Arc::new(HashMap::from([
                    ("assetId".to_owned(), Any::String("asset_1".into())),
                    ("fileId".to_owned(), Any::String("file_1".into())),
                ]))),
            );
        },
        "a visual that is not {assetId} or {fileId}",
    );
    refused(
        |doc| {
            card(doc, "c1").insert(
                &mut doc.transact_mut(),
                "image",
                slot("fileId", &"f".repeat(129)),
            );
        },
        "a visual that is not {assetId} or {fileId}",
    );
    refused(
        |doc| {
            let text = face(doc, "c1", "front");
            let attrs = HashMap::from([(Arc::from("bold"), Any::Bool(true))]);
            text.insert_with_attributes(&mut doc.transact_mut(), 0, "x", attrs);
        },
        "anything but plain text",
    );
    refused(
        |doc| {
            let text = face(doc, "c1", "back");
            text.insert_embed(&mut doc.transact_mut(), 0, MapPrelim::default());
        },
        "anything but plain text",
    );
    refused(
        |doc| {
            doc.get_or_insert_text("other")
                .insert(&mut doc.transact_mut(), 0, "x");
        },
        "a struct outside its shape",
    );
}

#[test]
fn a_back_past_twice_its_cap_is_refused_at_once_or_bit_by_bit() {
    // One update past twice the cap (Epo 2026-11-22).
    refused(
        |doc| {
            face(doc, "c1", "back").insert(&mut doc.transact_mut(), 0, &"é".repeat(2001));
        },
        "a flashcard back holds at most 2000 characters",
    );
    // Up to twice the cap in one update, past it in the next: the bound sends
    // the second to the exact check, which refuses it.
    let (room_doc, client) = room(&set_value(&[("c1", "Front", "")]));
    let mut check = validator(&room_doc);
    face(&client, "c1", "back").insert(&mut client.transact_mut(), 0, &"a".repeat(2000));
    let (result, _) = admit(&mut check, &room_doc, &diff(&client, &room_doc));
    assert_eq!(result.unwrap(), Admission::Accepted);
    face(&client, "c1", "back").insert(&mut client.transact_mut(), 0, "b");
    let (result, _) = admit(&mut check, &room_doc, &diff(&client, &room_doc));
    assert!(result.unwrap_err().to_string().contains("at most 2000"));
}

#[test]
fn a_front_two_people_type_past_its_cap_at_once_is_kept_whole() {
    let (room_doc, _) = room(&set_value(&[(
        "c1",
        &"f".repeat(flashcards::MAX_FRONT - 1),
        "Back",
    )]));
    let mut check = validator(&room_doc);
    let a = copy_of(&room_doc, 7);
    let b = copy_of(&room_doc, 8);
    face(&a, "c1", "front").insert(&mut a.transact_mut(), 0, "aa");
    face(&b, "c1", "front").insert(&mut b.transact_mut(), 0, "bb");
    for client in [&a, &b] {
        let (result, _) = admit(&mut check, &room_doc, &diff(client, &room_doc));
        assert_eq!(result.unwrap(), Admission::Accepted);
    }
    let front = face(&room_doc, "c1", "front").get_string(&room_doc.transact());
    assert_eq!(front.chars().count(), flashcards::MAX_FRONT + 3);
}

/// Adds `count` blank cards after the client's last one.
fn add_blank_cards(client: &Doc, count: usize) {
    let mut key = cards(client).last().unwrap().order.clone();
    let mut txn = client.transact_mut();
    let root = txn.get_or_insert_map(flashcards::ROOT);
    for _ in 0..count {
        key = items::order::after(Some(&key));
        root.insert(
            &mut txn,
            format!("blank_{key}"),
            MapPrelim::from([
                ("order", yrs::In::Any(Any::String(Arc::from(key.as_str())))),
                ("front", yrs::In::from(TextPrelim::new(""))),
                ("back", yrs::In::from(TextPrelim::new(""))),
            ]),
        );
    }
}

/// A set holds up to twice its card cap, as two people adding at once may
/// pass it (Epo 2026-12-11, 500 cards); the card that takes it past twice is
/// refused, blank ones counted as the projection's limits count them.
#[test]
fn blank_cards_count_against_twice_the_card_cap() {
    let most = 2 * flashcards::MAX_CARDS;
    let (room_doc, client) = room(&set_value(&[("c1", "Front", "Back")]));
    let mut check = validator(&room_doc);
    add_blank_cards(&client, most - 1);
    let (result, _) = admit(&mut check, &room_doc, &diff(&client, &room_doc));
    assert_eq!(result.unwrap(), Admission::Accepted);
    assert_eq!(cards(&room_doc).len(), most);
    add_blank_cards(&client, 1);
    let (result, _) = admit(&mut check, &room_doc, &diff(&client, &room_doc));
    match result {
        Err(Refusal::Shape(reason)) => {
            assert_eq!(reason, "a flashcard set holds at most 1000 cards")
        }
        other => panic!("expected the card cap's refusal, got {other:?}"),
    }
}

fn node(id: &str, front: &str, back: &str) -> Value {
    flashcards::card_node(&Card {
        id: id.into(),
        order: String::new(),
        front: front.into(),
        back: back.into(),
        front_visual: None,
        back_visual: None,
    })
}

#[test]
/// The agent's card commands, computed on a copy as the server does, land in
/// the room, and the room's Undo of them (`ydoc::undo`) brings the set back.
fn agent_card_commands_apply_and_undo_in_the_room() {
    let (doc, _) = room(&set_value(&[("c1", "A", "a"), ("c2", "B", "b")]));
    let commands = vec![
        DocumentCommand::ReplaceCard {
            card_id: "c1".into(),
            front: Some("A2".into()),
            back: Some("a2".into()),
            expected_front: Some("A".into()),
            expected_back: Some("a".into()),
            image: None,
            back_image: None,
            film: None,
            back_film: None,
        },
        DocumentCommand::InsertChild {
            parent_type: "flashcards".into(),
            after_node_id: Some("c1".into()),
            node: node("c3", "C", "c"),
        },
        DocumentCommand::RemoveChild {
            parent_type: "flashcards".into(),
            node_id: "c2".into(),
        },
    ];
    let copy = Doc::with_client_id(77);
    let whole = doc
        .transact()
        .encode_state_as_update_v1(&yrs::StateVector::default());
    copy.transact_mut()
        .apply_update(Update::decode_v1(&whole).unwrap())
        .unwrap();
    let captured = {
        let mut txn = copy.transact_mut();
        Kind::Flashcards
            .apply_commands(&mut txn, &commands)
            .unwrap();
        ydoc::undo::Captured::of(&mut txn)
    };
    let update = copy
        .transact()
        .encode_state_as_update_v1(&doc.transact().state_vector());
    ydoc::undo::apply_kept(&doc, Update::decode_v1(&update).unwrap()).unwrap();
    let after: Vec<(String, String)> = cards(&doc).into_iter().map(|c| (c.id, c.front)).collect();
    assert_eq!(
        after,
        [("c1".into(), "A2".into()), ("c3".into(), "C".into())]
    );
    ydoc::undo::revert(&doc, captured.change(&doc)).unwrap();
    let restored: Vec<(String, String, String)> = cards(&doc)
        .into_iter()
        .map(|c| (c.id, c.front, c.back))
        .collect();
    assert_eq!(
        restored,
        [
            ("c1".into(), "A".into(), "a".into()),
            ("c2".into(), "B".into(), "b".into())
        ]
    );
}

/// An agent's add_card (an insert_child) past the card cap is refused by the
/// writer's check the server runs on it (`notes::material::check_written`),
/// where a person's add, held to twice the cap, would merge in.
#[test]
fn an_agent_card_past_the_cap_is_refused() {
    let full: Vec<(String, &str, &str)> = (0..flashcards::MAX_CARDS)
        .map(|i| (format!("c{i}"), "Front", "Back"))
        .collect();
    let full: Vec<(&str, &str, &str)> = full
        .iter()
        .map(|(id, f, b)| (id.as_str(), *f, *b))
        .collect();
    let (doc, _) = room(&set_value(&full));
    let before = Kind::Flashcards.document_value(&doc.transact());
    Kind::Flashcards
        .apply_commands(
            &mut doc.transact_mut(),
            &[DocumentCommand::InsertChild {
                parent_type: "flashcards".into(),
                after_node_id: None,
                node: node("extra", "Front", "Back"),
            }],
        )
        .unwrap();
    let after = Kind::Flashcards.document_value(&doc.transact());
    notes::material::assert_canonical(&after, "flashcards").unwrap();
    let refused = notes::material::check_written(&before, &after, &Default::default());
    assert_eq!(refused.unwrap_err().0, "501 flashcards over 500");
}

/// replace_card reads the set as the room holds it (Epo 2026-10-21): typing
/// in a card since the agent inspected it stays in the side the command
/// leaves out, and the image stays; a side whose text moved on refuses as
/// stale with the card's sides as they read now. Fails if the left-out side
/// is written from anything but the live set (Go filled it from the stored
/// set, which reverted the typing).
#[test]
fn replace_card_keeps_typing_in_the_side_it_leaves_out() {
    let mut value = set_value(&[("c1", "Osmosis", "Water moves")]);
    value[0]["children"][0]["image"] = json!({ "assetId": "a1" });
    let (doc, client) = room(&value);
    // The agent inspected "Osmosis" / "Water moves"; then a person typed.
    face(&client, "c1", "back").insert(&mut client.transact_mut(), 11, " in");
    let typed = diff(&client, &doc);
    doc.transact_mut()
        .apply_update(Update::decode_v1(&typed).unwrap())
        .unwrap();
    let replace = |front: &str| DocumentCommand::ReplaceCard {
        card_id: "c1".into(),
        front: Some(front.into()),
        back: None,
        expected_front: Some("Osmosis".into()),
        expected_back: None,
        image: None,
        back_image: None,
        film: None,
        back_film: None,
    };
    Kind::Flashcards
        .apply_commands(&mut doc.transact_mut(), &[replace("Osmosis (cells)")])
        .unwrap();
    let after = cards(&doc);
    assert_eq!(
        (after[0].front.as_str(), after[0].back.as_str()),
        ("Osmosis (cells)", "Water moves in")
    );
    assert_eq!(after[0].front_visual, Some(Visual::Picture("a1".into())));

    let stale = Kind::Flashcards.apply_commands(
        &mut doc.transact_mut(),
        &[DocumentCommand::ReplaceCard {
            card_id: "c1".into(),
            front: None,
            back: Some("Water crosses".into()),
            expected_front: None,
            expected_back: Some("Water moves".into()),
            image: None,
            back_image: None,
            film: None,
            back_film: None,
        }],
    );
    match stale {
        Err(notes::edit::EditError::Edit {
            code: notes::edit::EditErrorCode::StaleTarget,
            details: Some(details),
            ..
        }) => assert_eq!(
            details,
            json!({ "block": {
                "id": "c1",
                "text": notes::edit::card_text("Osmosis (cells)", "Water moves in"),
                "type": "flashcard",
            } })
        ),
        other => panic!("expected a stale refusal, got {other:?}"),
    }
    // Sent again, the first command's expected front is stale too.
    let again = Kind::Flashcards.apply_commands(&mut doc.transact_mut(), &[replace("x")]);
    assert!(
        matches!(
            again,
            Err(notes::edit::EditError::Edit {
                code: notes::edit::EditErrorCode::StaleTarget,
                ..
            })
        ),
        "{again:?}"
    );
}

/// A card's front and back are separate targets (Epo 2026-10-22): the front
/// changes after the agent's inspection, and a back-only replace_card still
/// lands, even carrying the front it inspected, which only a front it
/// replaced would be held to. The front keeps the typing. Fails if the
/// other side's expectation or text makes the edit stale.
#[test]
fn typing_on_the_front_never_makes_a_back_only_replace_card_stale() {
    let (doc, client) = room(&set_value(&[("c1", "Osmosis", "Water moves")]));
    face(&client, "c1", "front").insert(&mut client.transact_mut(), 7, " (cells)");
    let typed = diff(&client, &doc);
    doc.transact_mut()
        .apply_update(Update::decode_v1(&typed).unwrap())
        .unwrap();
    Kind::Flashcards
        .apply_commands(
            &mut doc.transact_mut(),
            &[DocumentCommand::ReplaceCard {
                card_id: "c1".into(),
                front: None,
                back: Some("Water crosses a membrane".into()),
                expected_front: Some("Osmosis".into()),
                expected_back: Some("Water moves".into()),
                image: None,
                back_image: None,
                film: None,
                back_film: None,
            }],
        )
        .unwrap();
    let after = cards(&doc);
    assert_eq!(
        (after[0].front.as_str(), after[0].back.as_str()),
        ("Osmosis (cells)", "Water crosses a membrane")
    );
}

/// A card's sides as inspect prints them (JSON, Epo 2026-10-21) read back
/// exactly: a side holding a quote, a backslash and a line break, parsed from
/// the inspection, is an expectation the live card meets, so the agent's
/// replace_card is not refused as stale (review r1 L5).
#[test]
fn a_card_with_a_quote_and_a_line_break_round_trips_through_inspect() {
    let front = r#"Who said "osmosis"?"#;
    let back = "Pfeffer, 1877\nC:\\notes";
    let (doc, _) = room(&set_value(&[("c1", front, back)]));
    let value = Kind::Flashcards.value(&doc.transact());
    let plate = Doc::with_options(ydoc::doc_options(5));
    plate
        .transact_mut()
        .apply_update(Update::decode_v1(&notes::slate_yjs::state_from_value(&value, 0)).unwrap())
        .unwrap();
    let inspected = notes::edit::inspect_material(&plate.transact()).unwrap();
    let card = &inspected[0].children.as_ref().unwrap()[0];
    let sides: Value = serde_json::from_str(&card.text).unwrap();
    assert_eq!(
        (sides["front"].as_str(), sides["back"].as_str()),
        (Some(front), Some(back))
    );
    Kind::Flashcards
        .apply_commands(
            &mut doc.transact_mut(),
            &[DocumentCommand::ReplaceCard {
                card_id: "c1".into(),
                front: Some(r#"Who named "osmosis"?"#.into()),
                back: Some("Pfeffer\n1877".into()),
                expected_front: sides["front"].as_str().map(Into::into),
                expected_back: sides["back"].as_str().map(Into::into),
                image: None,
                back_image: None,
                film: None,
                back_film: None,
            }],
        )
        .unwrap();
    let after = cards(&doc);
    assert_eq!(
        (after[0].front.as_str(), after[0].back.as_str()),
        (r#"Who named "osmosis"?"#, "Pfeffer\n1877")
    );
}

#[test]
fn the_save_api_writes_only_what_differs() {
    let (room_doc, client) = room(&set_value(&[("c1", "Osmosis", "Water"), ("c2", "B", "b")]));
    // A peer types in c2's back while the save rewrites c1 and adds c3.
    face(&client, "c2", "back").insert(&mut client.transact_mut(), 1, "ee");
    let desired = flashcards::cards_from_value(&set_value(&[
        ("c1", "Osmosis!", "Water"),
        ("c2", "B", "b"),
        ("c3", "New", "card"),
    ]));
    let typed = diff(&client, &room_doc);
    flashcards::set_cards(&mut room_doc.transact_mut(), &desired);
    room_doc
        .transact_mut()
        .apply_update(Update::decode_v1(&typed).unwrap())
        .unwrap();
    let got: Vec<(String, String, String)> = cards(&room_doc)
        .into_iter()
        .map(|c| (c.id, c.front, c.back))
        .collect();
    assert_eq!(
        got,
        [
            ("c1".into(), "Osmosis!".into(), "Water".into()),
            ("c2".into(), "B".into(), "bee".into()),
            ("c3".into(), "New".into(), "card".into())
        ]
    );
    // A reorder rewrites the keys and keeps every card.
    let reordered = flashcards::cards_from_value(&set_value(&[
        ("c3", "New", "card"),
        ("c1", "Osmosis!", "Water"),
    ]));
    flashcards::set_cards(&mut room_doc.transact_mut(), &reordered);
    let ids: Vec<String> = cards(&room_doc).into_iter().map(|c| c.id).collect();
    assert_eq!(ids, ["c3", "c1"]);
    let state = room_doc
        .transact()
        .encode_state_as_update_v1(&StateVector::default());
    assert!(!state.is_empty());
}

/// Security regression (room reset as last resort, Epo 2026-10-19): two
/// writers each delete one of a set's last two cards, as people editing
/// together do. Both go in, and the emptied set gets a blank card as the
/// second arrives (the entry repair), where the store refused a set with no
/// card and reset the room. Fails if the repair is reverted.
#[test]
fn an_emptied_set_gets_a_blank_card() {
    let (room, a) = room(&set_value(&[("c1", "One", "1"), ("c2", "Two", "2")]));
    let b = Doc::with_options(ydoc::doc_options(3));
    b.transact_mut()
        .apply_update(Update::decode_v1(&diff(&a, &Doc::new())).unwrap())
        .unwrap();
    root(&a).remove(&mut a.transact_mut(), "c1");
    root(&b).remove(&mut b.transact_mut(), "c2");
    let mut validator = validator(&room);
    for writer in [&a, &b] {
        let (result, _) = admit(&mut validator, &room, &diff(writer, &room));
        assert!(matches!(result, Ok(Admission::Accepted)));
        flashcards::repair(&mut room.transact_mut(), "card_fresh");
        let value = Kind::Flashcards.document_value(&room.transact());
        notes::material::assert_canonical(&value, "flashcards").unwrap();
    }
    let left = cards(&room);
    assert_eq!(left.len(), 1);
    assert!(left[0].front.is_empty() && left[0].back.is_empty());
    assert_eq!(left[0].id, "card_fresh");
    // A set holding a card is left alone.
    assert!(!flashcards::repair(&mut room.transact_mut(), "card_other"));
}

/// A visual alone keeps a card in the projection (Epo 2026-12-18). Each
/// face's picture or film projects under its typed key (`image`|`film`,
/// `backImage`|`backFilm`), inspect reports it under the same keys, and the
/// set reopens from its projection unchanged.
#[test]
fn visuals_on_either_face_project_inspect_and_reopen() {
    let cases = [
        (
            None,
            Some(Visual::Picture("asset_b".into())),
            json!({ "backImage": { "assetId": "asset_b" } }),
            json!({ "backImage": "asset_b" }),
        ),
        (
            Some(Visual::Film("file_f".into())),
            Some(Visual::Film("file_b".into())),
            json!({ "film": { "fileId": "file_f" }, "backFilm": { "fileId": "file_b" } }),
            json!({ "film": "file_f", "backFilm": "file_b" }),
        ),
    ];
    let visuals = |node: &Value| -> Value {
        node.as_object()
            .unwrap()
            .iter()
            .filter(|(key, _)| ["image", "backImage", "film", "backFilm"].contains(&key.as_str()))
            .map(|(key, value)| (key.clone(), value.clone()))
            .collect()
    };
    for (front, back, projected, inspected) in cases {
        let (doc, client) = room(&set_value(&[("c1", "", ""), ("c2", "Front", "")]));
        {
            let map = card(&client, "c1");
            let mut txn = client.transact_mut();
            for (key, visual) in [("image", &front), ("backImage", &back)] {
                if let Some(visual) = visual {
                    map.insert(&mut txn, key, visual_slot(visual));
                }
            }
        }
        let mut check = validator(&doc);
        let (result, _) = admit(&mut check, &doc, &diff(&client, &doc));
        assert_eq!(result.unwrap(), Admission::Accepted);
        let value = Kind::Flashcards.value(&doc.transact());
        notes::material::assert_canonical(&value, "flashcards").unwrap();
        let first = &value[0]["children"][0];
        assert_eq!(first["id"], "c1");
        assert_eq!(visuals(first), projected);

        let plate = Doc::with_options(ydoc::doc_options(5));
        plate
            .transact_mut()
            .apply_update(
                Update::decode_v1(&notes::slate_yjs::state_from_value(&value, 0)).unwrap(),
            )
            .unwrap();
        let blocks = notes::edit::inspect_material(&plate.transact()).unwrap();
        let child = serde_json::to_value(&blocks[0].children.as_ref().unwrap()[0]).unwrap();
        assert_eq!(visuals(&child), inspected);

        let (reopened, _) = room(&value);
        assert_eq!(Kind::Flashcards.value(&reopened.transact()), value);
        let card = &cards(&reopened)[0];
        assert_eq!((&card.front_visual, &card.back_visual), (&front, &back));
    }
}

/// Two writers adding a picture and a film to one face at once converge on
/// one of them: a face has one slot, never both (Epo 2026-12-18), and the
/// store refuses a face holding both.
#[test]
fn a_picture_and_a_film_added_to_one_face_at_once_converge_to_one() {
    let (doc, a) = room(&set_value(&[("c1", "Osmosis", "")]));
    let b = copy_of(&doc, 3);
    card(&a, "c1").insert(
        &mut a.transact_mut(),
        "backImage",
        slot("assetId", "asset_1"),
    );
    card(&b, "c1").insert(&mut b.transact_mut(), "backImage", slot("fileId", "file_1"));
    let updates = [diff(&a, &doc), diff(&b, &doc)];
    let mut check = validator(&doc);
    for update in &updates {
        let (result, _) = admit(&mut check, &doc, update);
        assert_eq!(result.unwrap(), Admission::Accepted);
    }
    for peer in [&a, &b] {
        let update = diff(&doc, peer);
        peer.transact_mut()
            .apply_update(Update::decode_v1(&update).unwrap())
            .unwrap();
    }
    assert_eq!(cards(&a), cards(&b));
    assert_eq!(cards(&a), cards(&doc));
    assert!(cards(&doc)[0].back_visual.is_some());
    let mut value = Kind::Flashcards.value(&doc.transact());
    notes::material::assert_canonical(&value, "flashcards").unwrap();
    let node = &mut value[0]["children"][0];
    node["backImage"] = json!({ "assetId": "asset_1" });
    node["backFilm"] = json!({ "fileId": "file_1" });
    assert!(notes::material::assert_canonical(&value, "flashcards").is_err());
}

/// MCP's save_flashcards sets a picture on either face by asset id and
/// removes it with "" (Epo 2026-12-05; the back's since 2026-12-18), leaving
/// the sides as they are. A face holding a film refuses a picture, naming the
/// face, and keeps its film on "": the omitted film field keeps its live value.
#[test]
fn replace_card_sets_and_removes_pictures_and_keeps_films() {
    let (doc, _client) = room(&set_value(&[("c1", "Osmosis", "Water moves")]));
    let pictures = |image: Option<&str>, back_image: Option<&str>| {
        Kind::Flashcards.apply_commands(
            &mut doc.transact_mut(),
            &[DocumentCommand::ReplaceCard {
                card_id: "c1".into(),
                front: None,
                back: None,
                expected_front: None,
                expected_back: None,
                image: image.map(Into::into),
                back_image: back_image.map(Into::into),
                film: None,
                back_film: None,
            }],
        )
    };
    let picture = |asset: &str| Some(Visual::Picture(asset.into()));
    pictures(Some("a1"), Some("b1")).unwrap();
    let after = cards(&doc);
    assert_eq!(
        (&after[0].front_visual, &after[0].back_visual),
        (&picture("a1"), &picture("b1"))
    );
    assert_eq!(after[0].front, "Osmosis");
    pictures(None, Some("")).unwrap();
    let after = cards(&doc);
    assert_eq!(
        (&after[0].front_visual, &after[0].back_visual),
        (&picture("a1"), &None)
    );

    // A person puts a film on the back.
    card(&doc, "c1").insert(
        &mut doc.transact_mut(),
        "backImage",
        slot("fileId", "file_1"),
    );
    match pictures(None, Some("b2")) {
        Err(EditError::Edit {
            code: EditErrorCode::InvalidInput,
            message,
            ..
        }) => assert_eq!(message, "the back of card c1 already holds a visual"),
        other => panic!("expected the film face's refusal, got {other:?}"),
    }
    pictures(Some(""), Some("")).unwrap();
    let after = cards(&doc);
    assert_eq!(
        (&after[0].front_visual, &after[0].back_visual),
        (&None, &Some(Visual::Film("file_1".into())))
    );
}

#[test]
fn agent_links_films_on_either_face() {
    let (doc, _client) = room(&set_value(&[("c1", "Osmosis", "Water moves")]));
    let node = flashcards::card_node(&Card {
        id: "c2".into(),
        order: String::new(),
        front: "Wave".into(),
        back: "Crest".into(),
        front_visual: Some(Visual::Film("file_1".into())),
        back_visual: None,
    });
    Kind::Flashcards
        .apply_commands(
            &mut doc.transact_mut(),
            &[DocumentCommand::InsertChild {
                parent_type: "flashcards".into(),
                after_node_id: Some("c1".into()),
                node,
            }],
        )
        .unwrap();
    assert_eq!(
        cards(&doc)[1].front_visual,
        Some(Visual::Film("file_1".into()))
    );
    let change = serde_json::from_value(
        json!({"type":"replace_card","cardId":"c2","film":"","backFilm":"file_2"}),
    )
    .unwrap();
    Kind::Flashcards
        .apply_commands(&mut doc.transact_mut(), &[change])
        .unwrap();
    let after = cards(&doc);
    assert_eq!(after[1].front_visual, None);
    assert_eq!(after[1].back_visual, Some(Visual::Film("file_2".into())));
}
