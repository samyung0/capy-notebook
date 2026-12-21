#![allow(clippy::unwrap_used)] // Tests panic on a broken fixture.
//! Quiz documents: the projection round trip over the shared question
//! fixtures, incomplete questions left out, two writers merging (an edit
//! against a move, a type change against typing), the admit's shape, value
//! and cap refusals (work counted, never timed), Undo of removals, the
//! readers' lists of ordering items and matching options (D3 as revised
//! 2026-10-10), the combined limits and the server's own writes.

use std::collections::HashMap;
use std::sync::Arc;

use items::quiz::{self, ReaderLists};
use items::{Admission, Kind, Refusal, Validator};
use notes::edit::DocumentCommand;
use notes::questions::Policy;
use serde_json::{Value, json};
use ydoc::steps::Walk;
use yrs::branch::{Branch, BranchID, BranchPtr};
use yrs::updates::decoder::Decode;
use yrs::{
    Any, Doc, GetString, Map, MapPrelim, MapRef, Out, ReadTxn, StateVector, Text, TextPrelim,
    TextRef, Transact, UndoManager, Update,
};

/// Every quiz-policy fixture the Go validator accepts, ids made unique.
fn fixtures() -> Vec<Value> {
    let dir = format!(
        "{}/../../../server/internal/questions/testdata",
        env!("CARGO_MANIFEST_DIR")
    );
    let mut names: Vec<_> = std::fs::read_dir(&dir)
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .filter(|path| path.extension().is_some_and(|e| e == "json"))
        .collect();
    names.sort();
    let mut out = Vec::new();
    for path in names {
        let fixture: Value =
            serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        if fixture["valid"] != json!(true) || fixture["policy"] != json!({}) {
            continue;
        }
        let mut question = fixture["question"].clone();
        if question.get("parts").and_then(Value::as_array).is_none() {
            continue;
        }
        let n = out.len();
        question["id"] = json!(format!("q{n}"));
        for part in question["parts"].as_array_mut().unwrap() {
            part["id"] = json!(format!("q{n}-{}", part["id"].as_str().unwrap()));
        }
        out.push(question);
    }
    assert!(out.len() >= 10, "{} fixtures", out.len());
    out
}

fn quiz_value(questions: &[Value]) -> Vec<Value> {
    vec![json!({
        "type": "quiz",
        "id": "quiz",
        "children": questions.iter().map(|q| json!({
            "type": "quiz_question", "id": q["id"], "question": q, "children": [{ "text": "" }],
        })).collect::<Vec<_>>(),
    })]
}

fn load(state: &[u8], client: u64) -> Doc {
    let doc = Doc::with_options(ydoc::doc_options(client));
    doc.transact_mut()
        .apply_update(Update::decode_v1(state).unwrap())
        .unwrap();
    doc
}

/// The room's content and keys documents for `questions`, plus a client
/// copy of each.
fn rooms(questions: &[Value]) -> (Doc, Doc, Doc, Doc) {
    let (content, keys) = quiz::states_from_value(&quiz_value(questions), 0);
    (
        load(&content, 1),
        load(&keys, 1),
        load(&content, 2),
        load(&keys, 2),
    )
}

/// A copy of `doc` under client `client`.
fn copy_of(doc: &Doc, client: u64) -> Doc {
    load(
        &doc.transact()
            .encode_state_as_update_v1(&StateVector::default()),
        client,
    )
}

fn projected(content: &Doc, keys: &Doc) -> Vec<Value> {
    quiz::questions_from_value(&quiz::value(&content.transact(), &keys.transact()))
}

fn diff(client: &Doc, room: &Doc) -> Vec<u8> {
    client
        .transact()
        .encode_state_as_update_v1(&room.transact().state_vector())
}

fn validator(kind: Kind, doc: &Doc) -> Validator {
    let metrics = notes::limits::measure_value(&kind.document_value(&doc.transact()));
    Validator::new(kind, Some(metrics))
}

fn admit(validator: &mut Validator, doc: &Doc, update: &[u8]) -> (Result<Admission, Refusal>, u64) {
    let _ = ydoc::steps::take();
    let result = validator.admit(doc, &Update::decode_v1(update).unwrap());
    let steps = ydoc::steps::take().total();
    if matches!(result, Ok(Admission::Accepted)) {
        doc.transact_mut()
            .apply_update(Update::decode_v1(update).unwrap())
            .unwrap();
    }
    (result, steps)
}

fn accepted(validator: &mut Validator, room: &Doc, client: &Doc) {
    let (result, _) = admit(validator, room, &diff(client, room));
    assert!(matches!(result, Ok(Admission::Accepted)), "{result:?}");
}

fn map_in(doc: &Doc, path: &[&str]) -> MapRef {
    let (root, rest) = path.split_first().unwrap();
    let txn = doc.transact();
    let mut map = txn.get_map(*root).unwrap();
    for key in rest {
        map = match map.get(&txn, key) {
            Some(Out::YMap(next)) => next,
            other => panic!("no map at {key}: {other:?}"),
        };
    }
    map
}

fn text_in(doc: &Doc, path: &[&str], key: &str) -> TextRef {
    let map = map_in(doc, path);
    match map.get(&doc.transact(), key) {
        Some(Out::YText(text)) => text,
        other => panic!("no text {key}: {other:?}"),
    }
}

fn first_key(map: &MapRef, doc: &Doc) -> String {
    let txn = doc.transact();
    let mut keys: Vec<String> = map.keys(&txn).map(str::to_owned).collect();
    keys.sort();
    keys.remove(0)
}

/// The part id of the fixture whose first part has `kind`.
fn part_of(questions: &[Value], kind: &str) -> (String, String) {
    let question = questions
        .iter()
        .find(|q| q["parts"][0]["answer"]["type"] == json!(kind))
        .unwrap();
    (
        question["id"].as_str().unwrap().to_owned(),
        question["parts"][0]["id"].as_str().unwrap().to_owned(),
    )
}

#[test]
fn every_fixture_round_trips_through_both_documents() {
    let questions = fixtures();
    let (content, keys, _, _) = rooms(&questions);
    assert_eq!(projected(&content, &keys), questions);
    let value = quiz::value(&content.transact(), &keys.transact());
    assert!(notes::material::assert_canonical(&value, "quiz").is_ok());
    // The content document alone holds no key: no correct options, accepted
    // answers, marking schemes, solutions, pairs, matching options or
    // ordering items.
    let state = content
        .transact()
        .encode_state_as_update_v1(&StateVector::default());
    let held = String::from_utf8_lossy(&state);
    for question in &questions {
        for part in question["parts"].as_array().unwrap() {
            let answer = &part["answer"];
            let mut secrets: Vec<&str> = Vec::new();
            for solution in part["solution"].as_array().unwrap() {
                secrets.extend(solution["text"].as_str());
            }
            if answer["type"] == json!("ordering") {
                secrets.extend(
                    answer["items"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .filter_map(Value::as_str),
                );
            }
            if answer["type"] == json!("matching") {
                secrets.extend(
                    answer["options"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .filter_map(Value::as_str),
                );
            }
            for secret in secrets.into_iter().filter(|t| t.len() > 3) {
                assert!(
                    !held.contains(secret),
                    "the content document holds {secret}"
                );
            }
        }
    }
}

#[test]
fn coding_answers_round_trip_with_hidden_cases_only_in_keys() {
    let question = json!({
        "id": "q", "layout": "paper", "labels": "letters", "stem": [],
        "parts": [{
            "id": "p", "marks": 1, "solution": [],
            "blocks": [{"type": "text", "text": "Uppercase the input."}],
            "answer": {
                "type": "coding", "language": "typescript", "program": true,
                "starter": "function solve(s: string): string {\n  ",
                "samples": [{"input": "x", "expected": "X"}],
                "reference": "function solve(privateInput: string): string { return privateInput.toUpperCase() }",
                "hidden": [{"input": "private", "expected": "PRIVATE"}, {"input": "", "expected": ""}]
            }
        }]
    });
    let (content, keys, _, _) = rooms(&[]);
    let (_, _, client, client_keys) = rooms(std::slice::from_ref(&question));
    let mut check = validator(Kind::Quiz, &content);
    let public = diff(&client, &content);
    assert!(
        !String::from_utf8_lossy(&public)
            .to_lowercase()
            .contains("private")
    );
    accepted(&mut check, &content, &client);
    let mut keys_check = validator(Kind::QuizKeys, &keys);
    accepted(&mut keys_check, &keys, &client_keys);
    assert_eq!(projected(&content, &keys), [question]);

    let answer = map_in(&client, &["questions", "q", "parts", "p", "answer"]);
    answer.insert(&mut client.transact_mut(), "language", "java");
    accepted(&mut check, &content, &client);
    assert_eq!(
        projected(&content, &keys)[0]["parts"][0]["answer"]["language"],
        "java"
    );

    // An empty list can be edited live but cannot enter the graded quiz.
    let hidden = map_in(&client_keys, &["keys", "p", "hidden"]);
    let ids: Vec<String> = hidden
        .keys(&client_keys.transact())
        .map(str::to_owned)
        .collect();
    for id in ids {
        hidden.remove(&mut client_keys.transact_mut(), &id);
    }
    accepted(&mut keys_check, &keys, &client_keys);
    assert!(projected(&content, &keys).is_empty());

    // The starter holds up to twice its 16,384 characters, as two people
    // typing at once may leave it (Epo 2026-11-22), and no more.
    let path = ["questions", "q", "parts", "p", "answer"];
    let starter = text_in(&client, &path, "starter");
    let held = starter.get_string(&client.transact()).chars().count();
    starter.insert(&mut client.transact_mut(), 0, &"💻".repeat(32_768 - held));
    accepted(&mut check, &content, &client);
    starter.insert(&mut client.transact_mut(), 0, "💻");
    let (result, _) = admit(&mut check, &content, &diff(&client, &content));
    assert!(
        matches!(result, Err(Refusal::Shape(ref m)) if m.contains("32768")),
        "{result:?}"
    );
}

/// Two co-authors typing in one coding part at once (Epo 2026-12-15): one
/// in the starter's first line and a hidden test, the other in its second
/// line and another hidden test. Both edits stay, on the room and on each.
#[test]
fn coding_texts_and_tests_merge_two_authors_typing() {
    let question = json!({
        "id": "q", "layout": "paper", "labels": "letters", "stem": [],
        "parts": [{
            "id": "p", "marks": 1, "solution": [],
            "blocks": [{"type": "text", "text": "Add the numbers."}],
            "answer": {
                "type": "coding", "language": "javascript",
                "starter": "line1\nline2",
                "samples": [{"input": "1 2", "expected": "3"}],
                "reference": "solve",
                "hidden": [{"input": "h1", "expected": "x"}, {"input": "h2", "expected": "y"}]
            }
        }]
    });
    let (content, keys, a, a_keys) = rooms(std::slice::from_ref(&question));
    let (b, b_keys) = (copy_of(&a, 3), copy_of(&a_keys, 3));
    let path = ["questions", "q", "parts", "p", "answer"];
    text_in(&a, &path, "starter").insert(&mut a.transact_mut(), 5, " A");
    text_in(&b, &path, "starter").insert(&mut b.transact_mut(), 11, " B");
    let hidden = |doc: &Doc| {
        let list = map_in(doc, &["keys", "p", "hidden"]);
        let txn = doc.transact();
        let mut ids: Vec<(String, String)> = list
            .iter(&txn)
            .filter_map(|(id, entry)| match entry {
                Out::YMap(entry) => match entry.get(&txn, "order") {
                    Some(Out::Any(Any::String(order))) => Some((order.to_string(), id.to_owned())),
                    _ => None,
                },
                _ => None,
            })
            .collect();
        ids.sort();
        ids.into_iter().map(|(_, id)| id).collect::<Vec<_>>()
    };
    let (first, second) = (hidden(&a_keys)[0].clone(), hidden(&a_keys)[1].clone());
    text_in(&a_keys, &["keys", "p", "hidden", &first], "input").insert(
        &mut a_keys.transact_mut(),
        2,
        "-A",
    );
    text_in(&b_keys, &["keys", "p", "hidden", &second], "expected").insert(
        &mut b_keys.transact_mut(),
        1,
        "-B",
    );
    let mut check = validator(Kind::Quiz, &content);
    let mut keys_check = validator(Kind::QuizKeys, &keys);
    accepted(&mut check, &content, &a);
    accepted(&mut check, &content, &b);
    accepted(&mut keys_check, &keys, &a_keys);
    accepted(&mut keys_check, &keys, &b_keys);
    let answer = &projected(&content, &keys)[0]["parts"][0]["answer"];
    assert_eq!(answer["starter"], "line1 A\nline2 B");
    assert_eq!(
        answer["hidden"],
        json!([{"input": "h1-A", "expected": "x"}, {"input": "h2", "expected": "y-B"}])
    );

    // A server write of the same part changes only what differs: the other
    // test's entry, and the text typed into it, stay.
    let mut next = projected(&content, &keys);
    next[0]["parts"][0]["answer"]["hidden"][1]["expected"] = json!("z");
    quiz::set_questions(&mut content.transact_mut(), &mut keys.transact_mut(), &next).unwrap();
    assert_eq!(hidden(&keys), [first, second]);
    assert_eq!(projected(&content, &keys), next);
}

/// The live quiz's block kinds against the embed catalog (openwiki/embeds.md):
/// the room admits every question block the catalog lists, and the shared
/// fixtures hold a block of every kind it admits, so the round trip above
/// reads each one back: a kind added without a reader fails here instead of
/// vanishing from the room's projection, as plot once did.
#[test]
fn every_admitted_block_kind_round_trips() {
    for embed in notes::catalog::EMBEDS.iter().filter(|e| e.question_block) {
        assert!(
            quiz::BLOCK_TYPES.contains(&embed.kind),
            "a live quiz refuses the catalog's {} block",
            embed.kind
        );
    }
    let mut questions = fixtures();
    questions[0]["stem"]
        .as_array_mut()
        .unwrap()
        .push(json!({"type":"film","fileId":"f_demo"}));
    let mut held = std::collections::BTreeSet::new();
    for question in &questions {
        let parts = question["parts"].as_array().unwrap();
        let lists = std::iter::once(&question["stem"])
            .chain(parts.iter().map(|part| &part["blocks"]))
            .chain(parts.iter().map(|part| &part["solution"]));
        for block in lists.filter_map(Value::as_array).flatten() {
            held.insert(block["type"].as_str().unwrap().to_owned());
        }
    }
    let admitted: std::collections::BTreeSet<String> = quiz::BLOCK_TYPES
        .iter()
        .map(|kind| (*kind).to_owned())
        .collect();
    assert_eq!(held, admitted);
    let (content, keys, _, _) = rooms(&questions);
    assert_eq!(projected(&content, &keys), questions);
    assert!(!quiz::holds_unknown_block(&content.transact()));
    assert!(!quiz::holds_unknown_block(&keys.transact()));
}

/// A stored quiz holding a block kind the room does not admit (a newer
/// version wrote it), in a stem or a solution, is found in the document it
/// seeds, so the room loads read-only (Epo 2026-10-13) instead of dropping the
/// block from what it reads. Fails if the check misses either document.
#[test]
fn a_seeded_unknown_block_kind_is_found() {
    let timeline = json!({ "type": "timeline", "events": ["Mitosis"] });
    let mut in_stem = fixtures()[0].clone();
    in_stem["stem"] = json!([timeline]);
    let (content, keys, _, _) = rooms(&[in_stem]);
    assert!(quiz::holds_unknown_block(&content.transact()));
    assert!(!quiz::holds_unknown_block(&keys.transact()));
    let mut in_solution = fixtures()[0].clone();
    in_solution["parts"][0]["solution"] = json!([timeline]);
    let (content, keys, _, _) = rooms(&[in_solution]);
    assert!(!quiz::holds_unknown_block(&content.transact()));
    assert!(quiz::holds_unknown_block(&keys.transact()));
}

#[test]
fn an_incomplete_question_stays_out_of_the_projection() {
    let questions = fixtures();
    let (content, keys, _, _) = rooms(&questions);
    let (question, part) = part_of(&questions, "mcq");
    // An editor clears the correct option: readers still see the question
    // live, the projection (and so grading) leaves it out.
    map_in(&keys, &["keys", &part]).remove(&mut keys.transact_mut(), "correct");
    let ids: Vec<Value> = projected(&content, &keys)
        .iter()
        .map(|q| q["id"].clone())
        .collect();
    assert!(!ids.contains(&json!(question)));
    assert_eq!(ids.len(), questions.len() - 1);
    // Keys written for another answer type count as none.
    map_in(&keys, &["keys", &part]).insert(&mut keys.transact_mut(), "type", "boolean");
    assert_eq!(projected(&content, &keys).len(), questions.len() - 1);
}

/// What Make a quiz sends for parts left with no answer, each after the question
/// printed before it: the room holds them in printed order, the caps a server
/// edit checks pass, and only the complete question projects.
#[test]
fn a_server_insert_holds_questions_with_no_answers() {
    let question = |id: &str, answer: Value| {
        json!({
            "id": id, "stem": [], "layout": "paper", "labels": "letters",
            "parts": [{
                "id": format!("{id}-p"), "blocks": [{ "type": "text", "text": "Answer." }],
                "answer": answer, "marks": 1, "solution": [],
            }],
        })
    };
    let complete = question(
        "q2",
        json!({ "type": "mcq", "options": ["a", "b"], "correct": [0] }),
    );
    let (content, keys, _, _) = rooms(&[complete]);
    let insert = |id: &str, after: Option<&str>, answer: Value| DocumentCommand::InsertChild {
        parent_type: "quiz".into(),
        after_node_id: after.map(str::to_owned),
        node: json!({
            "type": "quiz_question", "id": id, "question": question(id, answer),
            "children": [{ "text": "" }],
        }),
    };
    let commands = [
        insert(
            "q1",
            None,
            json!({ "type": "mcq", "options": ["a", "b"], "correct": [] }),
        ),
        insert("q3", Some("q2"), json!({ "type": "short", "accepted": [] })),
        insert("q4", Some("q3"), json!({ "type": "open", "accepted": [] })),
    ];
    quiz::apply_commands(
        &mut content.transact_mut(),
        &mut keys.transact_mut(),
        &commands,
    )
    .unwrap();

    Kind::Quiz.check_caps(&content.transact()).unwrap();
    Kind::QuizKeys.check_caps(&keys.transact()).unwrap();
    let ids = |questions: Vec<Value>| -> Vec<String> {
        questions
            .iter()
            .map(|q| q["id"].as_str().unwrap().to_owned())
            .collect()
    };
    let live = {
        let (content, keys) = (content.transact(), keys.transact());
        quiz::questions_json(&content, Some(&quiz::KeysRead::new(&keys)))
    };
    assert_eq!(ids(live), ["q1", "q2", "q3", "q4"]);
    assert_eq!(ids(projected(&content, &keys)), ["q2"]);
}

/// Keys are held by part id, so an agent's question naming a part id another
/// question holds is refused, and that question keeps its key (MCP testing
/// on UAT, 2026-12-03: a replace wiped another question's accepted answers).
#[test]
fn a_part_id_another_question_holds_is_refused() {
    let question = |id: &str, part: &str, answer: Value| {
        json!({
            "id": id, "stem": [], "layout": "paper", "labels": "letters",
            "parts": [{
                "id": part, "blocks": [{ "type": "text", "text": "Answer." }],
                "answer": answer, "marks": 1, "solution": [],
            }],
        })
    };
    let short = json!({ "type": "short", "accepted": ["4"] });
    let boolean = json!({ "type": "boolean", "correct": true });
    let (content, keys, _, _) = rooms(&[
        question("q1", "q1-p", short.clone()),
        question("q2", "q2-p", boolean.clone()),
    ]);
    let node = |question: Value| json!({ "type": "quiz_question", "question": question, "children": [{ "text": "" }] });
    for command in [
        DocumentCommand::ReplaceChild {
            parent_type: "quiz".into(),
            node_id: "q2".into(),
            node: node(question("q2", "q1-p", boolean.clone())),
        },
        DocumentCommand::InsertChild {
            parent_type: "quiz".into(),
            after_node_id: Some("q2".into()),
            node: node(question("q3", "q1-p", boolean.clone())),
        },
    ] {
        let refused = quiz::apply_commands(
            &mut content.transact_mut(),
            &mut keys.transact_mut(),
            &[command],
        )
        .unwrap_err();
        assert_eq!(
            refused.to_string(),
            "part id q1-p belongs to question q1: part ids are unique across a quiz"
        );
    }
    let answers: Vec<Value> = projected(&content, &keys)
        .iter()
        .map(|q| q["parts"][0]["answer"].clone())
        .collect();
    assert_eq!(answers, [short, boolean]);
}

#[test]
fn blanks_are_dropped_from_the_projection() {
    let mut questions = fixtures();
    let empty = json!({ "type": "text", "text": "  " });
    // A blank paragraph in a body and a solution leaves the question complete.
    let part = &mut questions[0]["parts"][0];
    let body = part["blocks"].clone();
    part["blocks"].as_array_mut().unwrap().push(empty.clone());
    part["solution"].as_array_mut().unwrap().push(empty.clone());
    // A part holding only blank text has no body: the question is incomplete.
    questions[1]["parts"][0]["blocks"] = json!([empty]);
    // A blank unit means no unit, and a blank accepted answer none.
    let of_type = |questions: &[Value], kind: &str| {
        (2..questions.len())
            .find(|&i| questions[i]["parts"][0]["answer"]["type"] == kind)
            .unwrap()
    };
    let short = of_type(&questions, "short");
    let open = of_type(&questions, "open");
    questions[short]["parts"][0]["answer"]["unit"] = json!(" ");
    let accepted = questions[short]["parts"][0]["answer"]["accepted"].clone();
    questions[short]["parts"][0]["answer"]["accepted"]
        .as_array_mut()
        .unwrap()
        .push(json!(" "));
    // A blank gap answer and a blank marking item go; the part's marks are
    // then the rest's (Epo 2026-10-15).
    let gaps = of_type(&questions, "gaps");
    let gap_answers = questions[gaps]["parts"][0]["answer"]["accepted"].clone();
    questions[gaps]["parts"][0]["answer"]["accepted"][1]
        .as_array_mut()
        .unwrap()
        .push(json!(" "));
    let scheme = questions[open]["parts"][0]["markscheme"].clone();
    let marks = questions[open]["parts"][0]["marks"].clone();
    questions[open]["parts"][0]["markscheme"]
        .as_array_mut()
        .unwrap()
        .push(json!({ "text": " ", "marks": 2 }));
    questions[open]["parts"][0]["marks"] = json!(marks.as_f64().unwrap() + 2.0);
    // A chart series short of its labels takes nulls (empty cells), and a
    // blank description goes.
    let chart_at = |q: &Value| {
        q["stem"]
            .as_array()
            .and_then(|stem| stem.iter().position(|b| b["type"] == "chart"))
    };
    let chart = (2..questions.len())
        .find(|&i| chart_at(&questions[i]).is_some())
        .unwrap();
    let at = chart_at(&questions[chart]).unwrap();
    let block = &mut questions[chart]["stem"][at];
    let labels = block["labels"].as_array().unwrap().len();
    block["series"][0]["values"] = json!([null]);
    block["description"] = json!("  ");
    let (content, keys, _, _) = rooms(&questions);
    let projected = projected(&content, &keys);
    assert_eq!(projected.len(), questions.len() - 1);
    let find = |id: &Value| projected.iter().find(|q| &q["id"] == id).unwrap();
    assert_eq!(find(&questions[0]["id"])["parts"][0]["blocks"], body);
    assert!(!projected.iter().any(|q| q["id"] == questions[1]["id"]));
    let answer = &find(&questions[short]["id"])["parts"][0]["answer"];
    assert!(answer.get("unit").is_none());
    assert_eq!(answer["accepted"], accepted);
    let block = &find(&questions[chart]["id"])["stem"][at];
    assert_eq!(
        block["series"][0]["values"],
        json!(vec![Value::Null; labels])
    );
    assert!(block.get("description").is_none());
    let open_part = &find(&questions[open]["id"])["parts"][0];
    assert_eq!(open_part["markscheme"], scheme);
    assert_eq!(open_part["marks"], marks);
    assert_eq!(
        find(&questions[gaps]["id"])["parts"][0]["answer"]["accepted"],
        gap_answers
    );
}

#[test]
fn two_editors_merge_an_option_and_its_correct_answer() {
    let questions = fixtures();
    let (content, keys, _, keys_b) = rooms(&questions);
    let (question, part) = part_of(&questions, "mcq");
    let options = ["questions", &question, "parts", &part, "answer", "options"];
    // A types into option 0 in the content document; B, in the keys, makes
    // option 1 the correct one.
    let mut check = validator(Kind::Quiz, &content);
    let a = copy_of(&content, 3);
    text_in(&a, &[&options[..], &["o0"]].concat(), "text").insert(
        &mut a.transact_mut(),
        0,
        "Very ",
    );
    accepted(&mut check, &content, &a);
    assert_eq!(check.exact_checks, 0, "typing takes the bound");
    let mut keys_check = validator(Kind::QuizKeys, &keys);
    let ticks = map_in(&keys_b, &["keys", &part, "correct"]);
    {
        let mut txn = keys_b.transact_mut();
        ticks.remove(&mut txn, "o0");
        ticks.insert(&mut txn, "o1", true);
    }
    accepted(&mut keys_check, &keys, &keys_b);
    let after = projected(&content, &keys);
    let merged = after.iter().find(|q| q["id"] == json!(question)).unwrap();
    assert!(
        merged["parts"][0]["answer"]["options"][0]
            .as_str()
            .unwrap()
            .starts_with("Very ")
    );
    assert_eq!(merged["parts"][0]["answer"]["correct"], json!([1]));
}

/// Both writers' updates go to the room in either order: each is admitted,
/// and both orders end in the same document.
fn converge(room: &Doc, kind: Kind, a: &Doc, b: &Doc) -> Doc {
    let other = copy_of(room, 9);
    for (first, second, target) in [(a, b, room), (b, a, &other)] {
        let mut check = validator(kind, target);
        accepted(&mut check, target, first);
        accepted(&mut check, target, second);
    }
    assert_eq!(
        room.transact()
            .encode_state_as_update_v1(&StateVector::default())
            .len(),
        other
            .transact()
            .encode_state_as_update_v1(&StateVector::default())
            .len()
    );
    assert_eq!(
        quiz::content_document_value(&room.transact()),
        quiz::content_document_value(&other.transact())
    );
    other
}

/// DESIGN 9.2: one editor moves a question while another types inside it;
/// both land.
#[test]
fn a_move_during_an_edit_inside_the_question_keeps_both() {
    let questions = fixtures();
    let (content, keys, _, _) = rooms(&questions);
    let moved = questions[0]["id"].as_str().unwrap().to_owned();
    let last = questions.last().unwrap()["id"].as_str().unwrap().to_owned();
    let a = copy_of(&content, 3);
    let b = copy_of(&content, 4);
    let after = {
        let txn = a.transact();
        match map_in(&a, &["questions", &last]).get(&txn, "order") {
            Some(Out::Any(Any::String(order))) => items::order::after(Some(&order)),
            other => panic!("{other:?}"),
        }
    };
    map_in(&a, &["questions", &moved]).insert(&mut a.transact_mut(), "order", after.as_str());
    let part = questions[0]["parts"][0]["id"].as_str().unwrap();
    let blocks = map_in(&b, &["questions", &moved, "parts", part, "blocks"]);
    let block = first_key(&blocks, &b);
    text_in(
        &b,
        &["questions", &moved, "parts", part, "blocks", &block],
        "text",
    )
    .insert(&mut b.transact_mut(), 0, "Typed: ");
    converge(&content, Kind::Quiz, &a, &b);
    let after = projected(&content, &keys);
    assert_eq!(after.last().unwrap()["id"], json!(moved));
    assert!(
        after.last().unwrap()["parts"][0]["blocks"][0]["text"]
            .as_str()
            .unwrap()
            .starts_with("Typed: ")
    );
}

/// DESIGN 9.2: one editor changes a part's type (the answer map replaced, as
/// the dialog does) while another types into one of its options; both
/// orders converge on the new type.
#[test]
fn a_type_change_during_an_edit_in_an_option_converges() {
    let questions = fixtures();
    let (content, _, _, _) = rooms(&questions);
    let (question, part) = part_of(&questions, "mcq");
    let path = ["questions", question.as_str(), "parts", part.as_str()];
    let a = copy_of(&content, 3);
    let b = copy_of(&content, 4);
    {
        let part_map = map_in(&a, &path);
        let mut txn = a.transact_mut();
        let answer = part_map.insert(&mut txn, "answer", MapPrelim::default());
        answer.insert(&mut txn, "type", "ordering");
    }
    text_in(
        &b,
        &[&path[..], &["answer", "options", "o0"]].concat(),
        "text",
    )
    .insert(&mut b.transact_mut(), 0, "Late ");
    let other = converge(&content, Kind::Quiz, &a, &b);
    for doc in [&content, &other] {
        let txn = doc.transact();
        let answer = map_in(doc, &[&path[..], &["answer"]].concat());
        assert!(
            matches!(answer.get(&txn, "type"), Some(Out::Any(Any::String(t))) if &*t == "ordering")
        );
    }
}

/// One crafted edit of the room's `kind` document, refused with `reason`:
/// its shape walks a few steps per struct, and an exact check (an update that
/// may pass a cap) one step per entry of the room for the counted bounds and
/// one for the walk, which visits the parts in no fixed order.
fn refused(kind: Kind, edit: impl FnOnce(&Doc), reason: &str) {
    let questions = fixtures();
    let (content, keys, client_content, client_keys) = rooms(&questions);
    let (room, client, root) = match kind {
        Kind::QuizKeys => (keys, client_keys, quiz::KEYS_ROOT),
        _ => (content, client_content, quiz::QUESTIONS_ROOT),
    };
    edit(&client);
    let update = diff(&client, &room);
    let structs = Update::decode_v1(&update).unwrap().blocks().count() as u64;
    let mut check = validator(kind, &room);
    let _ = ydoc::steps::take();
    let result = check.admit(&room, &Update::decode_v1(&update).unwrap());
    let steps = ydoc::steps::take();
    match result {
        Err(error) => assert!(
            error.to_string().contains(reason),
            "{error} does not say {reason}"
        ),
        Ok(admission) => panic!("{admission:?}: expected a refusal for {reason}"),
    }
    let exact = steps.of(Walk::Exact);
    let shapes = steps.total() - exact;
    assert!(
        shapes <= 64 * structs.max(1),
        "{shapes} steps for {structs} structs"
    );
    let entries = room_entries(&room, root);
    assert!(
        exact <= 2 * entries,
        "{exact} exact steps for {entries} entries"
    );
}

/// Every map entry under the room's root, nested.
fn room_entries(doc: &Doc, root: &str) -> u64 {
    fn count<T: ReadTxn>(txn: &T, map: &MapRef) -> u64 {
        map.iter(txn)
            .map(|(_, value)| match value {
                Out::YMap(inner) => 1 + count(txn, &inner),
                _ => 1,
            })
            .sum()
    }
    let txn = doc.transact();
    txn.get_map(root).map_or(0, |map| count(&txn, &map))
}

#[test]
fn shapes_no_editor_writes_are_refused() {
    let questions = fixtures();
    let (question, ordering) = part_of(&questions, "ordering");
    let answer = ["questions", &question, "parts", &ordering, "answer"];
    // Security regression (D3): nothing derived from the keys' items goes in
    // the content document, nor a server-only field in the keys.
    refused(
        Kind::Quiz,
        |doc| {
            map_in(doc, &answer).insert(&mut doc.transact_mut(), "copy", MapPrelim::default());
        },
        "outside its shape",
    );
    refused(
        Kind::Quiz,
        |doc| {
            map_in(doc, &answer).insert(&mut doc.transact_mut(), "items", MapPrelim::default());
        },
        "outside its shape",
    );
    refused(
        Kind::QuizKeys,
        |doc| {
            let items = map_in(doc, &["keys", &ordering, "items"]);
            let first = first_key(&items, doc);
            map_in(doc, &["keys", &ordering, "items", &first]).insert(
                &mut doc.transact_mut(),
                "slot",
                "mine",
            );
        },
        "outside its shape",
    );
    refused(
        Kind::Quiz,
        |doc| {
            doc.get_or_insert_map("keys").insert(
                &mut doc.transact_mut(),
                "p",
                MapPrelim::default(),
            );
        },
        "outside its shape",
    );
    refused(
        Kind::Quiz,
        |doc| {
            let stem = map_in(doc, &["questions", &question, "stem"]);
            stem.insert(&mut doc.transact_mut(), "bad id!", MapPrelim::default());
        },
        "an id that is not",
    );
    refused(
        Kind::Quiz,
        |doc| {
            let stem = map_in(doc, &["questions", &question, "stem"]);
            let block = stem.insert(&mut doc.transact_mut(), "b9", MapPrelim::default());
            block.insert(&mut doc.transact_mut(), "type", "video");
        },
        "outside its shape",
    );
    refused(
        Kind::Quiz,
        |doc| {
            let (q, p) = part_of(&fixtures(), "mcq");
            let text = text_in(
                doc,
                &["questions", &q, "parts", &p, "answer", "options", "o0"],
                "text",
            );
            let attrs = HashMap::from([(Arc::from("bold"), Any::Bool(true))]);
            text.insert_with_attributes(&mut doc.transact_mut(), 0, "x", attrs);
        },
        "anything but plain text",
    );
    refused(
        Kind::QuizKeys,
        |doc| {
            map_in(doc, &["keys", &ordering]).insert(
                &mut doc.transact_mut(),
                "secret",
                TextPrelim::new("x"),
            );
        },
        "outside its shape",
    );
}

/// A canvas block keyed "bcanvas" added at the front of the section at `path`.
fn add_canvas(doc: &Doc, path: &[&str]) -> MapRef {
    let section = map_in(doc, path);
    let mut txn = doc.transact_mut();
    let block = section.insert(&mut txn, "bcanvas", MapPrelim::default());
    block.insert(&mut txn, "order", items::order::after(None).as_str());
    block.insert(&mut txn, "type", "canvas");
    block
}

/// A canvas (Epo 2026-11-23) sits in the stem, a group's or a part's blocks,
/// never a solution, and a drawn one holds just its board and picture: one in
/// a stem or a group is admitted, one in a solution or a `drawn` of another
/// shape is refused at admission. Fails if the gate takes a canvas where the
/// validators refuse one, or refuses one where they take it.
#[test]
fn a_canvas_in_a_solution_or_drawn_otherwise_is_refused() {
    let questions = fixtures();
    let (question, part) = part_of(&questions, "canvas");
    let grouped = questions
        .iter()
        .find(|q| q.get("groups").is_some())
        .unwrap();
    let group = grouped["groups"][0]["id"].as_str().unwrap();
    let (content, _, client, _) = rooms(&questions);
    add_canvas(&client, &["questions", &question, "stem"]);
    add_canvas(
        &client,
        &[
            "questions",
            grouped["id"].as_str().unwrap(),
            "groups",
            group,
            "blocks",
        ],
    );
    let mut check = validator(Kind::Quiz, &content);
    accepted(&mut check, &content, &client);
    refused(
        Kind::QuizKeys,
        |doc| {
            add_canvas(doc, &["keys", &part, "solution"]);
        },
        "a canvas in a solution",
    );
    let drawn = |entries: &[(&str, &str)]| {
        Any::Map(Arc::new(
            entries
                .iter()
                .map(|(key, id)| ((*key).to_owned(), Any::String(Arc::from(*id))))
                .collect(),
        ))
    };
    for value in [
        drawn(&[("board", "asset_board")]),
        drawn(&[
            ("board", "asset_board"),
            ("image", "asset_image"),
            ("x", "y"),
        ]),
        drawn(&[
            ("board", "asset_board"),
            ("image", "asset_image"),
            ("pictures", "asset_picture"),
        ]),
    ] {
        refused(
            Kind::Quiz,
            |doc| {
                let blocks = ["questions", &question, "parts", &part, "blocks"];
                add_canvas(doc, &blocks).insert(&mut doc.transact_mut(), "drawn", value);
            },
            "a drawn canvas that is not {board, image, pictures?}",
        );
    }
}

/// A drawn canvas's plain value with `pictures` (each picture's id on the
/// board to an image asset id).
fn drawn_with(pictures: &[(&str, &str)]) -> Any {
    let pictures = pictures
        .iter()
        .map(|(id, asset)| ((*id).to_owned(), Any::String(Arc::from(*asset))))
        .collect();
    Any::Map(Arc::new(HashMap::from([
        ("board".to_owned(), Any::String(Arc::from("asset_board"))),
        ("image".to_owned(), Any::String(Arc::from("asset_image"))),
        ("pictures".to_owned(), Any::Map(Arc::new(pictures))),
    ])))
}

/// A drawn canvas holds the pictures on its board (Epo 2026-12-10, P8): one
/// to sixteen, each by its id on the board, is admitted and reads back sorted by
/// id; none, a seventeenth or an id the board could not keep is refused, as
/// the validators refuse them. Fails if the gate takes a `pictures` the
/// validators refuse, or refuses one they take.
#[test]
fn a_drawn_canvas_holds_up_to_sixteen_pictures() {
    let questions = fixtures();
    let (question, _) = part_of(&questions, "canvas");
    let blocks = ["questions", question.as_str(), "stem"];
    let (content, keys, client, _) = rooms(&questions);
    let sixteen: Vec<(String, String)> = (0..16)
        .map(|i| (format!("picture_{i}"), format!("asset_picture_{i}")))
        .collect();
    let sixteen: Vec<(&str, &str)> = sixteen
        .iter()
        .map(|(a, b)| (a.as_str(), b.as_str()))
        .collect();
    add_canvas(&client, &blocks).insert(&mut client.transact_mut(), "drawn", drawn_with(&sixteen));
    let mut check = validator(Kind::Quiz, &content);
    accepted(&mut check, &content, &client);
    let read = projected(&content, &keys)
        .into_iter()
        .find(|q| q["id"] == json!(question))
        .unwrap();
    let canvas = read["stem"]
        .as_array()
        .unwrap()
        .iter()
        .find(|b| b["board"] == json!("asset_board"))
        .unwrap()
        .clone();
    let ids: Vec<&String> = canvas["pictures"].as_object().unwrap().keys().collect();
    assert_eq!(ids.len(), 16);
    assert!(ids.is_sorted(), "{ids:?}");
    let seventeen: Vec<(String, String)> = (0..17)
        .map(|i| (format!("picture_{i}"), format!("asset_picture_{i}")))
        .collect();
    let seventeen: Vec<(&str, &str)> = seventeen
        .iter()
        .map(|(a, b)| (a.as_str(), b.as_str()))
        .collect();
    for pictures in [vec![], seventeen, vec![("not an id", "asset_picture")]] {
        refused(
            Kind::Quiz,
            |doc| {
                add_canvas(doc, &blocks).insert(
                    &mut doc.transact_mut(),
                    "drawn",
                    drawn_with(&pictures),
                );
            },
            "a drawn canvas that is not {board, image, pictures?}",
        );
    }
}

/// One canvas a block list, which two editors' adds at once may make two
/// (Epo 2026-11-22, "Yes, A everywhere"): a part's second is admitted, a
/// third (past twice the cap) refused by the exact check, and a stem's
/// third too (Epo 2026-11-23). Fails if a canvas skips it.
#[test]
fn a_part_takes_a_second_canvas_and_refuses_a_third() {
    let questions = fixtures();
    let shown = questions
        .iter()
        .find(|q| {
            q["parts"][0]["answer"]["type"] != json!("canvas")
                && q["parts"][0]["blocks"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|b| b["type"] == json!("canvas"))
        })
        .unwrap();
    let (question, part) = (
        shown["id"].as_str().unwrap(),
        shown["parts"][0]["id"].as_str().unwrap(),
    );
    let (content, _, client, _) = rooms(&questions);
    add_canvas(&client, &["questions", question, "parts", part, "blocks"]);
    let mut check = validator(Kind::Quiz, &content);
    accepted(&mut check, &content, &client);
    // canvas-at-twice: a canvas part already holding two.
    let (question, part) = part_of(&questions, "canvas");
    refused(
        Kind::Quiz,
        |doc| {
            add_canvas(doc, &["questions", &question, "parts", &part, "blocks"]);
        },
        "the part's canvases: at most 2",
    );
    // canvas-stem-at-twice: a stem already holding two.
    let stem = questions
        .iter()
        .find(|q| {
            q["stem"]
                .as_array()
                .unwrap()
                .iter()
                .filter(|b| b["type"] == json!("canvas"))
                .count()
                == 2
        })
        .unwrap();
    refused(
        Kind::Quiz,
        |doc| {
            add_canvas(doc, &["questions", stem["id"].as_str().unwrap(), "stem"]);
        },
        "the stem's canvases: at most 2",
    );
}

/// A drawn canvas's board, picture and the pictures on its board
/// (canvas-pictures) are the quiz's editor assets, as a drawn sample's are.
/// Fails if the room's asset walk misses any.
#[test]
fn asset_ids_cover_a_drawn_canvas() {
    let questions = fixtures();
    let (content, keys, _, _) = rooms(&questions);
    let ids = quiz::asset_ids(&content.transact(), &keys.transact());
    for id in [
        "asset_board_2",
        "asset_image_2",
        "asset_picture_1",
        "asset_picture_2",
    ] {
        assert!(ids.iter().any(|held| held == id), "{id} not in {ids:?}");
    }
}

/// A question's own topics are at most five distinct ids (Epo 2026-11-15).
#[test]
fn question_topics_past_their_bounds_are_refused() {
    let questions = fixtures();
    let (question, _) = part_of(&questions, "mcq");
    let lists: [Vec<String>; 2] = [
        (1..=6).map(|i| format!("tp_{i}")).collect(),
        vec!["tp_1".into(), "tp_1".into()],
    ];
    for topics in lists {
        refused(
            Kind::Quiz,
            |doc| {
                let topics: Vec<Any> = topics.iter().map(|id| Any::from(id.as_str())).collect();
                map_in(doc, &["questions", &question]).insert(
                    &mut doc.transact_mut(),
                    "topicIds",
                    Any::from(topics),
                );
            },
            "topics that are not distinct ids",
        );
    }
}

/// REVIEW1 M4: every value the store's caps refuse is refused at admission,
/// so the store never meets one (and never discards a room for it).
#[test]
fn values_past_their_caps_are_refused_at_admission() {
    let questions = fixtures();
    let (question, ordering) = part_of(&questions, "ordering");
    let part = ["questions", question.as_str(), "parts", ordering.as_str()];
    for marks in [0.0, 2.5, 41.0, 500.0] {
        refused(
            Kind::Quiz,
            |doc| {
                map_in(doc, &part).insert(&mut doc.transact_mut(), "marks", marks);
            },
            "whole marks",
        );
    }
    refused(
        Kind::Quiz,
        |doc| {
            map_in(doc, &part).insert(&mut doc.transact_mut(), "marks", "two");
        },
        "whole marks",
    );
    let (short_question, short) = part_of(&questions, "short");
    refused(
        Kind::Quiz,
        |doc| {
            map_in(
                doc,
                &["questions", &short_question, "parts", &short, "answer"],
            )
            .insert(&mut doc.transact_mut(), "unit", "m".repeat(101));
        },
        "outside its shape",
    );
    refused(
        Kind::Quiz,
        |doc| {
            let stem = map_in(doc, &["questions", &question, "stem"]);
            let block = stem.insert(&mut doc.transact_mut(), "b9", MapPrelim::default());
            block.insert(&mut doc.transact_mut(), "attribution", "l".repeat(1_001));
        },
        "outside its shape",
    );
    // A text block has no label (Epo 2026-11-15).
    refused(
        Kind::Quiz,
        |doc| {
            let stem = map_in(doc, &["questions", &question, "stem"]);
            let block = stem.insert(&mut doc.transact_mut(), "b9", MapPrelim::default());
            block.insert(&mut doc.transact_mut(), "label", "Reasoning");
        },
        "outside its shape",
    );
    let (open_question, open) = part_of(&questions, "open");
    refused(
        Kind::QuizKeys,
        |doc| {
            let scheme = map_in(doc, &["keys", &open, "markscheme"]);
            let first = first_key(&scheme, doc);
            map_in(doc, &["keys", &open, "markscheme", &first]).insert(
                &mut doc.transact_mut(),
                "marks",
                21.0,
            );
        },
        "whole marks",
    );
    // A part's marks reach up to twice the cap (Epo 2026-11-22): an AI-marked
    // part's items merged at once, kept if it turns closed meanwhile.
    let open_part = ["questions", open_question.as_str(), "parts", open.as_str()];
    refused(
        Kind::Quiz,
        |doc| {
            map_in(doc, &open_part).insert(&mut doc.transact_mut(), "marks", 41.0);
        },
        "whole marks",
    );
    // At the caps exactly, admitted.
    let (content, _, client, _) = rooms(&questions);
    map_in(&client, &open_part).insert(&mut client.transact_mut(), "marks", 40.0);
    map_in(
        &client,
        &["questions", &short_question, "parts", &short, "answer"],
    )
    .insert(&mut client.transact_mut(), "unit", "m".repeat(100));
    map_in(&client, &part).insert(&mut client.transact_mut(), "marks", 20.0);
    let stem = map_in(&client, &["questions", &question, "stem"]);
    let block = stem.insert(&mut client.transact_mut(), "b9", MapPrelim::default());
    block.insert(&mut client.transact_mut(), "order", "a5");
    block.insert(&mut client.transact_mut(), "type", "image");
    block.insert(&mut client.transact_mut(), "attribution", "l".repeat(1_000));
    let mut check = validator(Kind::Quiz, &content);
    accepted(&mut check, &content, &client);
    assert!(items::quiz::check_content_caps(&content.transact()).is_ok());
}

/// An mcq's content answer says `multiple` while several options are correct
/// or the author's Multiple answer flag is set (Epo 2026-11-15), so readers
/// know to answer with checkboxes; an editor's flag is admitted.
#[test]
fn several_correct_options_show_as_multiple() {
    let questions = fixtures();
    let multiple = |doc: &Doc, question: &Value| {
        let (q, part) = (
            question["id"].as_str().unwrap(),
            question["parts"][0]["id"].as_str().unwrap(),
        );
        let answer = map_in(doc, &["questions", q, "parts", part, "answer"]);
        answer.get(&doc.transact(), "multiple")
    };
    let (content, _, client, _) = rooms(&questions);
    let mcqs: Vec<&Value> = questions
        .iter()
        .filter(|q| q["parts"][0]["answer"]["type"] == json!("mcq"))
        .collect();
    let several = |q: &Value| q["parts"][0]["answer"]["correct"].as_array().unwrap().len() > 1;
    let flagged = |q: &Value| q["parts"][0]["answer"]["multiple"] == json!(true);
    let single = mcqs.iter().find(|q| !several(q) && !flagged(q)).unwrap();
    let both = mcqs.iter().find(|q| several(q)).unwrap();
    let one_flagged = mcqs.iter().find(|q| !several(q) && flagged(q)).unwrap();
    assert_eq!(multiple(&content, both), Some(Out::Any(Any::Bool(true))));
    assert_eq!(
        multiple(&content, one_flagged),
        Some(Out::Any(Any::Bool(true)))
    );
    assert_eq!(multiple(&content, single), None);
    let (q, part) = (
        single["id"].as_str().unwrap(),
        single["parts"][0]["id"].as_str().unwrap(),
    );
    map_in(&client, &["questions", q, "parts", part, "answer"]).insert(
        &mut client.transact_mut(),
        "multiple",
        true,
    );
    let mut check = validator(Kind::Quiz, &content);
    accepted(&mut check, &content, &client);
}

/// Shuffle options (Epo 2026-11-15) sits in the content answer with its locks
/// by option id, which readers need to keep those options in place; an
/// editor turning it on and locking an option is admitted.
#[test]
fn shuffle_options_and_locks_are_admitted() {
    let questions = fixtures();
    let (content, _, client, _) = rooms(&questions);
    let mcq = questions
        .iter()
        .find(|q| {
            let answer = &q["parts"][0]["answer"];
            answer["type"] == json!("mcq") && answer.get("shuffle").is_none()
        })
        .unwrap();
    let (q, part) = (
        mcq["id"].as_str().unwrap(),
        mcq["parts"][0]["id"].as_str().unwrap(),
    );
    let answer = map_in(&client, &["questions", q, "parts", part, "answer"]);
    let first = map_in(
        &client,
        &["questions", q, "parts", part, "answer", "options"],
    )
    .keys(&client.transact())
    .next()
    .unwrap()
    .to_owned();
    answer.insert(&mut client.transact_mut(), "shuffle", true);
    let locks = answer.insert(&mut client.transact_mut(), "locked", MapPrelim::default());
    locks.insert(&mut client.transact_mut(), first, true);
    let mut check = validator(Kind::Quiz, &content);
    accepted(&mut check, &content, &client);
}

/// The question and stem block id of the first fixture whose stem holds a
/// `kind` figure (the server names stem blocks `b0`, `b1`, ...).
fn stem_figure(questions: &[Value], kind: &str) -> (String, String) {
    for question in questions {
        if let Some(at) = question["stem"]
            .as_array()
            .and_then(|stem| stem.iter().position(|block| block["type"] == json!(kind)))
        {
            return (
                question["id"].as_str().unwrap().to_owned(),
                format!("b{at}"),
            );
        }
    }
    panic!("no {kind} in a fixture's stem")
}

/// A graph element's entry as the browser writes it (graph/keyed.ts).
fn element(value: Value, order: &str) -> Any {
    serde_json::from_value(json!({ "element": value, "order": order })).unwrap()
}

/// A new figure entry `b9` in a stem, its plain fields set from `fields`.
fn new_figure(doc: &Doc, question: &str, kind: &str, fields: Value) -> MapRef {
    let stem = map_in(doc, &["questions", question, "stem"]);
    let mut txn = doc.transact_mut();
    let block = stem.insert(&mut txn, "b9", MapPrelim::default());
    block.insert(&mut txn, "order", "a5");
    block.insert(&mut txn, "type", kind);
    for (key, value) in fields.as_object().unwrap() {
        let value: Any = serde_json::from_value(value.clone()).unwrap();
        block.insert(&mut txn, key.as_str(), value);
    }
    block
}

/// A chart, plot or graph is held as a map of fields (Epo 2026-11-16): each
/// field, graph element and chart value is held to its cap as it arrives, a
/// figure written as one value (the layout before) is refused, and an
/// unfinished one (D4) is admitted.
#[test]
fn figure_fields_past_their_caps_are_refused_at_admission() {
    let questions = fixtures();
    let (question, _) = part_of(&questions, "boolean");
    let (graph_q, graph) = stem_figure(&questions, "graph");
    refused(
        Kind::Quiz,
        |doc| {
            new_figure(
                doc,
                &question,
                "chart",
                json!({ "value": { "title": "t" } }),
            );
        },
        "a struct outside its shape",
    );
    refused(
        Kind::Quiz,
        |doc| {
            new_figure(doc, &question, "chart", json!({ "title": "t".repeat(101) }));
        },
        "a struct outside its shape",
    );
    refused(
        Kind::Quiz,
        |doc| {
            new_figure(
                doc,
                &question,
                "plot",
                json!({ "series": vec![json!({}); 5] }),
            );
        },
        "too many items",
    );
    refused(
        Kind::Quiz,
        |doc| {
            new_figure(
                doc,
                &question,
                "graph",
                json!({ "description": "d".repeat(501) }),
            );
        },
        "a struct outside its shape",
    );
    refused(
        Kind::Quiz,
        |doc| {
            let block = new_figure(doc, &question, "chart", json!({}));
            let values = block.insert(&mut doc.transact_mut(), "values", MapPrelim::default());
            values.insert(&mut doc.transact_mut(), "ser0/lab0", "7");
        },
        "a chart value that is not a number",
    );
    let elements = ["questions", &graph_q, "stem", &graph, "elements"];
    refused(
        Kind::Quiz,
        |doc| {
            let latex = "x+".repeat(1000) + "x";
            map_in(doc, &elements).insert(
                &mut doc.transact_mut(),
                "f9",
                element(
                    json!({ "type": "expression", "id": "f9", "latex": latex }),
                    "b00",
                ),
            );
        },
        "latex too long",
    );
    refused(
        Kind::Quiz,
        |doc| {
            map_in(doc, &elements).insert(
                &mut doc.transact_mut(),
                "f9",
                element(
                    json!({ "type": "expression", "id": "other", "latex": "y=x" }),
                    "b00",
                ),
            );
        },
        "under its id",
    );
    // Past twice the cap, the exact check refuses the count.
    refused(
        Kind::Quiz,
        |doc| {
            let map = map_in(doc, &elements);
            let mut txn = doc.transact_mut();
            let mut order = items::order::after(Some("b00"));
            for i in 0..2 * notes::questions::QUESTION_GRAPH_ELEMENTS_MAX {
                let id = format!("p{i}");
                let point = json!({ "type": "point", "id": id, "coords": [i, 0] });
                map.insert(&mut txn, id.as_str(), element(point, &order));
                order = items::order::after(Some(&order));
            }
        },
        "a figure's elements",
    );
    // Unfinished, admitted and kept by the store's caps.
    let (content, _, client, _) = rooms(&questions);
    let block = new_figure(&client, &question, "chart", json!({ "title": "" }));
    for map in ["labels", "series", "names", "values"] {
        block.insert(&mut client.transact_mut(), map, MapPrelim::default());
    }
    let mut check = validator(Kind::Quiz, &content);
    accepted(&mut check, &content, &client);
    assert!(items::quiz::check_content_caps(&content.transact()).is_ok());
}

/// Two editors change different elements of one graph and different values
/// of one chart: every change lands, in either order (D9).
#[test]
fn two_editors_merge_different_elements_and_values_of_one_figure() {
    let questions = fixtures();
    let (content, keys, _, _) = rooms(&questions);
    let (graph_q, graph) = stem_figure(&questions, "graph");
    let (chart_q, chart) = stem_figure(&questions, "chart");
    let elements = ["questions", &graph_q, "stem", &graph, "elements"];
    let ids: Vec<String> = {
        let read = projected(&content, &keys);
        let block = &read.iter().find(|q| q["id"] == json!(graph_q)).unwrap()["stem"]
            [graph[1..].parse::<usize>().unwrap()];
        block["elements"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|e| e["type"] == json!("point"))
            .map(|e| e["id"].as_str().unwrap().to_owned())
            .collect()
    };
    let order = |doc: &Doc, id: &str| match map_in(doc, &elements).get(&doc.transact(), id) {
        Some(Out::Any(Any::Map(entry))) => match entry.get("order") {
            Some(Any::String(order)) => order.to_string(),
            _ => panic!("no order"),
        },
        other => panic!("no element {id}: {other:?}"),
    };
    let a = copy_of(&content, 3);
    let b = copy_of(&content, 4);
    let moved = |doc: &Doc, id: &str, x: f64| {
        let held = order(doc, id);
        map_in(doc, &elements).insert(
            &mut doc.transact_mut(),
            id,
            element(
                json!({ "type": "point", "id": id, "coords": [x, 9] }),
                &held,
            ),
        );
    };
    moved(&a, &ids[0], 1.0);
    moved(&b, &ids[1], 2.0);
    let values = ["questions", &chart_q, "stem", &chart, "values"];
    map_in(&a, &values).insert(&mut a.transact_mut(), "ser0/lab0", 41.0);
    map_in(&b, &values).insert(&mut b.transact_mut(), "ser0/lab1", 42.0);
    converge(&content, Kind::Quiz, &a, &b);
    let read = quiz::questions_json(
        &content.transact(),
        Some(&quiz::KeysRead::new(&keys.transact())),
    );
    let block = |q: &str, b: &str| {
        read.iter().find(|x| x["id"] == json!(q)).unwrap()["stem"][b[1..].parse::<usize>().unwrap()]
            .clone()
    };
    let points = block(&graph_q, &graph)["elements"].clone();
    let coords = |id: &str| {
        points
            .as_array()
            .unwrap()
            .iter()
            .find(|e| e["id"] == json!(id))
            .unwrap()["coords"]
            .clone()
    };
    assert_eq!(coords(&ids[0]), json!([1, 9]));
    assert_eq!(coords(&ids[1]), json!([2, 9]));
    let series = block(&chart_q, &chart)["series"][0]["values"].clone();
    assert_eq!(
        (series[0].clone(), series[1].clone()),
        (json!(41), json!(42))
    );
}

/// The save API writes a figure entry by entry: it sets only the element
/// that changed, and an editor's edit to another element meanwhile lands.
#[test]
fn the_save_api_writes_a_graph_element_by_element() {
    let questions = fixtures();
    let (content, keys, client, _) = rooms(&questions);
    let (graph_q, graph) = stem_figure(&questions, "graph");
    let at = questions
        .iter()
        .position(|q| q["id"] == json!(graph_q))
        .unwrap();
    let index: usize = graph[1..].parse().unwrap();
    let held = questions[at]["stem"][index]["elements"]
        .as_array()
        .unwrap()
        .clone();
    let points: Vec<usize> = (0..held.len())
        .filter(|&i| held[i]["type"] == json!("point"))
        .collect();
    let (first, second) = (points[0], points[1]);
    // The editor moves the first point.
    let elements = ["questions", &graph_q, "stem", &graph, "elements"];
    let mut moved = held[first].clone();
    moved["coords"] = json!([7, 7]);
    let id = moved["id"].as_str().unwrap().to_owned();
    let order = match map_in(&client, &elements).get(&client.transact(), &id) {
        Some(Out::Any(Any::Map(entry))) => match entry.get("order") {
            Some(Any::String(order)) => order.to_string(),
            _ => panic!("no order"),
        },
        other => panic!("{other:?}"),
    };
    map_in(&client, &elements).insert(
        &mut client.transact_mut(),
        id.as_str(),
        element(moved.clone(), &order),
    );
    // The save API moves the second one.
    let mut next = questions.clone();
    next[at]["stem"][index]["elements"][second]["coords"] = json!([8, 8]);
    let before = content.transact().state_vector();
    quiz::set_questions(&mut content.transact_mut(), &mut keys.transact_mut(), &next).unwrap();
    let written = content.transact().encode_state_as_update_v1(&before);
    assert_eq!(
        Update::decode_v1(&written).unwrap().blocks().count(),
        1,
        "one element entry written"
    );
    let mut check = validator(Kind::Quiz, &content);
    accepted(&mut check, &content, &client);
    let read = quiz::questions_json(
        &content.transact(),
        Some(&quiz::KeysRead::new(&keys.transact())),
    );
    let elements = read[at]["stem"][index]["elements"]
        .as_array()
        .unwrap()
        .clone();
    assert_eq!(elements[first], moved);
    assert_eq!(elements[second]["coords"], json!([8, 8]));
}

/// A table's row or column ids, in order.
fn axis_ids(doc: &Doc, path: &[&str]) -> Vec<String> {
    let map = map_in(doc, path);
    let txn = doc.transact();
    let mut held: Vec<(String, String)> = map
        .iter(&txn)
        .map(|(id, order)| (order.to_string(&txn), id.to_owned()))
        .collect();
    held.sort();
    held.into_iter().map(|(_, id)| id).collect()
}

/// A save inserting a table row mid-table aligns the rows as the browser's
/// `writeTable`: the held rows and the columns keep their ids, and a peer's
/// cell edit in the last row meanwhile stays in that row.
#[test]
fn a_save_inserting_a_table_row_keeps_the_held_ids() {
    let questions = fixtures();
    let (content, keys, client, _) = rooms(&questions);
    let (table_q, table) = stem_figure(&questions, "table");
    let at = questions
        .iter()
        .position(|q| q["id"] == json!(table_q))
        .unwrap();
    let index: usize = table[1..].parse().unwrap();
    let path = |key| ["questions", table_q.as_str(), "stem", table.as_str(), key];
    let (rows, columns) = (
        axis_ids(&content, &path("rows")),
        axis_ids(&content, &path("columns")),
    );
    // A peer edits the first cell of the last row.
    let last = format!("{}/{}", rows[rows.len() - 1], columns[0]);
    let cell = map_in(&client, &path("cells")).get(&client.transact(), &last);
    let Some(Out::YText(text)) = cell else {
        panic!("no cell {last}: {cell:?}");
    };
    text.insert(&mut client.transact_mut(), 0, "edited ");
    let mut next = questions.clone();
    let width = columns.len();
    next[at]["stem"][index]["rows"]
        .as_array_mut()
        .unwrap()
        .insert(1, json!(vec!["new"; width]));
    quiz::set_questions(&mut content.transact_mut(), &mut keys.transact_mut(), &next).unwrap();
    let now = axis_ids(&content, &path("rows"));
    assert_eq!([&now[..1], &now[2..]].concat(), rows);
    assert_eq!(axis_ids(&content, &path("columns")), columns);
    let mut check = validator(Kind::Quiz, &content);
    accepted(&mut check, &content, &client);
    let read = quiz::questions_json(
        &content.transact(),
        Some(&quiz::KeysRead::new(&keys.transact())),
    );
    let mut wanted = next[at]["stem"][index]["rows"].as_array().unwrap().clone();
    let first = wanted.last().unwrap()[0].as_str().unwrap();
    let last_row = wanted.len() - 1;
    wanted[last_row][0] = json!(format!("edited {first}"));
    assert_eq!(read[at]["stem"][index]["rows"], json!(wanted));
}

const OPTIONS: [&str; 4] = ["Alpha", "Beta", "Gamma", "Delta"];

/// The fixtures with the first mcq question's stem as three texts and its
/// options as [OPTIONS] (the first correct); that question's index.
fn mcq_quiz() -> (Vec<Value>, usize) {
    let mut questions = fixtures();
    let at = questions
        .iter()
        .position(|q| q["parts"][0]["answer"]["type"] == json!("mcq"))
        .unwrap();
    questions[at]["stem"] = json!([
        { "type": "text", "text": "First" },
        { "type": "text", "text": "Second" },
        { "type": "text", "text": "Third" },
    ]);
    questions[at]["parts"][0]["answer"] =
        json!({ "type": "mcq", "options": OPTIONS, "correct": [0] });
    (questions, at)
}

/// A list's entries as (id, order, text).
type Entries = Vec<(String, String, String)>;

/// The entries of the list at `path`, in order.
fn entries(doc: &Doc, path: &[&str]) -> Entries {
    let map = map_in(doc, path);
    let txn = doc.transact();
    let mut out: Vec<_> = map
        .iter(&txn)
        .map(|(id, value)| {
            let Out::YMap(entry) = value else {
                panic!("{id} is no entry: {value:?}");
            };
            let Some(Out::Any(Any::String(order))) = entry.get(&txn, "order") else {
                panic!("{id} has no order");
            };
            let text = match entry.get(&txn, "text") {
                Some(Out::YText(text)) => text.get_string(&txn),
                _ => String::new(),
            };
            (id.to_owned(), order.to_string(), text)
        })
        .collect();
    out.sort_by(|a, b| (&a.1, &a.0).cmp(&(&b.1, &b.0)));
    out
}

/// `path` with `key` after it.
fn under<'a>(path: &[&'a str], key: &'a str) -> Vec<&'a str> {
    [path, &[key]].concat()
}

/// The branch of an entry's text: the same one while nothing rewrote it.
fn text_branch(doc: &Doc, path: &[&str]) -> BranchID {
    let text = text_in(doc, path, "text");
    BranchPtr::from(AsRef::<Branch>::as_ref(&text)).id()
}

/// A save writing an mcq's options as `options` (the option at `correct`
/// ticked) into a room seeded with [mcq_quiz]: the options' entries before
/// and after, and the ticked ids.
fn save_options(options: &[&str], correct: usize) -> (Entries, Entries, Vec<String>) {
    let (questions, at) = mcq_quiz();
    let (content, keys, _, _) = rooms(&questions);
    let (question, part) = part_of(&questions, "mcq");
    let path = ["questions", &question, "parts", &part, "answer", "options"];
    let before = entries(&content, &path);
    let mut next = questions.clone();
    next[at]["parts"][0]["answer"] =
        json!({ "type": "mcq", "options": options, "correct": [correct] });
    quiz::set_questions(&mut content.transact_mut(), &mut keys.transact_mut(), &next).unwrap();
    assert_eq!(projected(&content, &keys)[at], next[at]);
    let ticks = map_in(&keys, &["keys", &part, "correct"]);
    let ticked = ticks.keys(&keys.transact()).map(str::to_owned).collect();
    (before, entries(&content, &path), ticked)
}

/// A save inserting a block mid-stem (the browser's rule, Epo 2026-11-17)
/// adds one entry between its neighbours and leaves the held ones as they
/// were, so a peer typing in the last block meanwhile keeps every character.
#[test]
fn a_save_inserting_a_stem_block_keeps_the_held_entries() {
    let (questions, at) = mcq_quiz();
    let (content, keys, client, _) = rooms(&questions);
    let id = questions[at]["id"].as_str().unwrap();
    let stem = ["questions", id, "stem"];
    let held = entries(&content, &stem);
    let branches: Vec<_> = held
        .iter()
        .map(|(entry, _, _)| text_branch(&content, &under(&stem, entry)))
        .collect();
    let last = held[2].0.clone();
    text_in(&client, &under(&stem, &last), "text").insert(&mut client.transact_mut(), 0, "typed ");
    let mut next = questions.clone();
    next[at]["stem"]
        .as_array_mut()
        .unwrap()
        .insert(1, json!({ "type": "text", "text": "Inserted" }));
    quiz::set_questions(&mut content.transact_mut(), &mut keys.transact_mut(), &next).unwrap();
    let now = entries(&content, &stem);
    assert_eq!(
        [&now[..1], &now[2..]].concat(),
        held,
        "the held entries stay"
    );
    assert_eq!(now[1].2, "Inserted");
    for ((entry, _, _), branch) in held.iter().zip(&branches) {
        assert_eq!(text_branch(&content, &under(&stem, entry)), *branch);
    }
    let mut check = validator(Kind::Quiz, &content);
    accepted(&mut check, &content, &client);
    let update = Update::decode_v1(&diff(&content, &client)).unwrap();
    client.transact_mut().apply_update(update).unwrap();
    for doc in [&content, &client] {
        let texts: Vec<String> = entries(doc, &stem).into_iter().map(|(_, _, t)| t).collect();
        assert_eq!(texts, ["First", "Inserted", "Second", "typed Third"]);
    }
}

#[test]
fn a_save_removing_a_middle_option_keeps_the_others_ids() {
    let (before, after, ticked) = save_options(&["Alpha", "Gamma", "Delta"], 2);
    let kept = [&before[..1], &before[2..]].concat();
    assert_eq!(after, kept);
    assert_eq!(ticked, [before[3].0.clone()], "the tick follows Delta's id");
}

#[test]
fn a_save_moving_an_option_changes_only_order_keys() {
    let (before, after, ticked) = save_options(&["Alpha", "Delta", "Beta", "Gamma"], 1);
    let ids =
        |list: &Entries| -> Vec<String> { list.iter().map(|(id, _, _)| id.clone()).collect() };
    let by_id = |list: &Entries| -> HashMap<String, String> {
        list.iter()
            .map(|(id, _, text)| (id.clone(), text.clone()))
            .collect()
    };
    assert_eq!(by_id(&after), by_id(&before), "each id keeps its text");
    let from = [0, 3, 1, 2];
    assert_eq!(ids(&after), from.map(|i| before[i].0.clone()));
    // The longest rising run of keys stays: only Delta's key changes.
    for i in [0, 2, 3] {
        assert_eq!(after[i].1, before[from[i]].1);
    }
    assert_ne!(after[1].1, before[3].1);
    assert_eq!(ticked, [before[3].0.clone()], "the tick follows Delta's id");
}

#[test]
fn a_save_editing_one_option_keeps_every_id() {
    let (before, after, ticked) = save_options(&["Alpha", "Bravo", "Gamma", "Delta"], 0);
    assert_eq!(after.len(), 4);
    for (i, ((id, order, text), (was_id, was_order, _))) in after.iter().zip(&before).enumerate() {
        assert_eq!((id, order), (was_id, was_order));
        let wanted = if i == 1 { "Bravo" } else { OPTIONS[i] };
        assert_eq!(text, wanted);
    }
    assert_eq!(ticked, [before[0].0.clone()]);
}

/// A merge that leaves an element naming a gone point reads repaired (the
/// element skipped), in both the read and the projection.
#[test]
fn a_figure_merge_reads_repaired() {
    let questions = fixtures();
    let (content, keys, _, _) = rooms(&questions);
    let (graph_q, graph) = stem_figure(&questions, "graph");
    let elements = ["questions", &graph_q, "stem", &graph, "elements"];
    let read = |content: &Doc| {
        let all = quiz::questions_json(
            &content.transact(),
            Some(&quiz::KeysRead::new(&keys.transact())),
        );
        all.iter().find(|q| q["id"] == json!(graph_q)).unwrap()["stem"]
            [graph[1..].parse::<usize>().unwrap()]["elements"]
            .as_array()
            .unwrap()
            .clone()
    };
    let held = read(&content);
    let point = held.iter().find(|e| e["type"] == json!("point")).unwrap()["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let a = copy_of(&content, 3);
    let b = copy_of(&content, 4);
    map_in(&a, &elements).remove(&mut a.transact_mut(), &point);
    map_in(&b, &elements).insert(
        &mut b.transact_mut(),
        "seg9",
        element(
            json!({ "type": "segment", "id": "seg9", "points": [point, point] }),
            "a9",
        ),
    );
    converge(&content, Kind::Quiz, &a, &b);
    let after = read(&content);
    assert!(
        after
            .iter()
            .all(|e| e["id"] != json!("seg9") && e["id"] != json!(point))
    );
}

/// Accepted answers turned open are held to the open bound in the update
/// that turns them; ticks are counted like any answer list, and an open part
/// takes at most one sample answer (Epo 2026-10-15).
#[test]
fn answer_keys_past_their_caps_are_refused() {
    let questions = fixtures();
    let (_, open) = part_of(&questions, "open");
    refused(
        Kind::QuizKeys,
        |doc| {
            let accepted = map_in(doc, &["keys", &open, "accepted"]);
            let mut txn = doc.transact_mut();
            for (id, order) in [("a8", "a5"), ("a9", "a6")] {
                let entry = accepted.insert(&mut txn, id, MapPrelim::default());
                entry.insert(&mut txn, "order", order);
                entry.insert(&mut txn, "text", TextPrelim::new("a sample"));
            }
        },
        "accepted answers",
    );
    let (_, short) = part_of(&questions, "short");
    refused(
        Kind::QuizKeys,
        |doc| {
            let accepted = map_in(doc, &["keys", &short, "accepted"]);
            let first = first_key(&accepted, doc);
            text_in(doc, &["keys", &short, "accepted", &first], "text").insert(
                &mut doc.transact_mut(),
                0,
                &"a".repeat(10_001),
            );
            map_in(doc, &["keys", &short]).insert(&mut doc.transact_mut(), "type", "open");
        },
        "accepted answers",
    );
    let (_, mcq) = part_of(&questions, "mcq");
    refused(
        Kind::QuizKeys,
        |doc| {
            let correct = map_in(doc, &["keys", &mcq, "correct"]);
            for i in 0..201 {
                correct.insert(&mut doc.transact_mut(), format!("t{i}"), true);
            }
        },
        "an answer list",
    );
}

#[test]
fn texts_and_counts_past_their_caps_are_refused() {
    let questions = fixtures();
    let (question, part) = part_of(&questions, "open");
    // A part text past twice its 4,000 characters.
    let (content, _, client, _) = rooms(&questions);
    let blocks = map_in(&client, &["questions", &question, "parts", &part, "blocks"]);
    let first = first_key(&blocks, &client);
    let text = text_in(
        &client,
        &["questions", &question, "parts", &part, "blocks", &first],
        "text",
    );
    text.insert(&mut client.transact_mut(), 0, &"x".repeat(8_001));
    let mut check = validator(Kind::Quiz, &content);
    let (result, _) = admit(&mut check, &content, &diff(&client, &content));
    assert!(
        matches!(result, Err(Refusal::Shape(ref m)) if m.contains("8000")),
        "{result:?}"
    );
    // An eleventh marking item in the keys, past twice the five.
    let (_, keys, _, client_keys) = rooms(&questions);
    let scheme = map_in(&client_keys, &["keys", &part, "markscheme"]);
    for i in 0..10 {
        let item = scheme.insert(
            &mut client_keys.transact_mut(),
            format!("extra{i}"),
            MapPrelim::default(),
        );
        item.insert(&mut client_keys.transact_mut(), "order", "a5");
        item.insert(
            &mut client_keys.transact_mut(),
            "text",
            TextPrelim::new("step"),
        );
        item.insert(&mut client_keys.transact_mut(), "marks", 1.0);
    }
    let mut check = validator(Kind::QuizKeys, &keys);
    let (result, _) = admit(&mut check, &keys, &diff(&client_keys, &keys));
    assert!(
        matches!(result, Err(Refusal::Shape(ref m)) if m.contains("marking scheme")),
        "{result:?}"
    );
}

/// REVIEW1 M3: an image block added before its upload returns is structure
/// (D4): admitted, and the question stays out of the projection until the
/// image names its asset.
#[test]
fn a_blank_image_block_is_admitted_and_leaves_its_question_incomplete() {
    let questions = fixtures();
    let (content, keys, client, _) = rooms(&questions);
    let (question, _) = part_of(&questions, "boolean");
    let stem = map_in(&client, &["questions", &question, "stem"]);
    {
        let mut txn = client.transact_mut();
        let block = stem.insert(&mut txn, "bimg", MapPrelim::default());
        block.insert(&mut txn, "order", items::order::after(None).as_str());
        block.insert(&mut txn, "type", "image");
        let image = Any::Map(Arc::new(HashMap::from([(
            "url".to_owned(),
            Any::String(Arc::from("")),
        )])));
        block.insert(&mut txn, "image", image);
        block.insert(&mut txn, "description", TextPrelim::new(""));
    }
    let mut check = validator(Kind::Quiz, &content);
    accepted(&mut check, &content, &client);
    assert!(
        !projected(&content, &keys)
            .iter()
            .any(|q| q["id"] == json!(question))
    );
}

/// Live quiz rooms accept only hosted question images, as a stored question
/// keeps them: with the quiz figure host set (`BANK_ASSETS_URL`), an image
/// linking a URL under it is admitted, one linking anywhere else is
/// refused at admission, and an uploaded asset and the blank image waiting
/// for its upload are admitted. Fails if admission takes any URL again, or
/// none under the host.
#[test]
fn a_live_quiz_admits_only_hosted_question_images() {
    let questions = fixtures();
    let (question, _) = part_of(&questions, "boolean");
    let hosted = "https://assets.example.test/bank/q1/figure.png";
    let elsewhere = "https://images.example.test/a.png";
    let block = |doc: &Doc, kind: &str, key: &str, value: Value| {
        let stem = map_in(doc, &["questions", &question, "stem"]);
        let mut txn = doc.transact_mut();
        let block = stem.insert(&mut txn, "bfig", MapPrelim::default());
        block.insert(&mut txn, "order", items::order::after(None).as_str());
        block.insert(&mut txn, "type", kind);
        block.insert(&mut txn, key, serde_json::from_value::<Any>(value).unwrap());
    };
    let admitted = |kind: &str, key: &str, value: Value| {
        let (content, _, client, _) = rooms(&questions);
        block(&client, kind, key, value);
        let mut check = validator(Kind::Quiz, &content);
        check.policy = Policy {
            quiz_assets_url: Some("https://assets.example.test/bank".into()),
            ..Policy::default()
        };
        admit(&mut check, &content, &diff(&client, &content)).0
    };
    for image in [
        json!({ "assetId": "ea_upload" }),
        json!({ "url": "" }),
        json!({ "url": hosted }),
    ] {
        let result = admitted("image", "image", image.clone());
        assert!(
            matches!(result, Ok(Admission::Accepted)),
            "{image}: {result:?}"
        );
    }
    let result = admitted("image", "image", json!({ "url": elsewhere }));
    assert!(
        matches!(&result, Err(Refusal::Shape(m)) if m.contains("an image that is not {assetId} or a hosted {url}")),
        "{result:?}"
    );
}

/// REVIEW1 S2: a structural edit (Add option) on a large quiz takes the
/// counted bound, not a copy and a walk of the whole quiz: no exact check,
/// and the work follows the touched list.
#[test]
fn a_structural_edit_scales_with_the_touched_item() {
    let mcq = fixtures()
        .into_iter()
        .find(|q| q["parts"][0]["answer"]["type"] == json!("mcq"))
        .unwrap();
    let quiz_of = |count: usize| -> Vec<Value> {
        (0..count)
            .map(|n| {
                let mut q = mcq.clone();
                q["id"] = json!(format!("q{n}"));
                q["parts"][0]["id"] = json!(format!("q{n}-p"));
                q
            })
            .collect()
    };
    let mut steps_of = Vec::new();
    for count in [2, 90] {
        let questions = quiz_of(count);
        let (content, _, client, _) = rooms(&questions);
        let options = map_in(
            &client,
            &["questions", "q1", "parts", "q1-p", "answer", "options"],
        );
        {
            let mut txn = client.transact_mut();
            let entry = options.insert(&mut txn, "added", MapPrelim::default());
            entry.insert(&mut txn, "order", items::order::after(Some("a5")).as_str());
            entry.insert(&mut txn, "text", TextPrelim::new("A new option"));
        }
        let mut check = validator(Kind::Quiz, &content);
        let (result, steps) = admit(&mut check, &content, &diff(&client, &content));
        assert!(matches!(result, Ok(Admission::Accepted)), "{result:?}");
        assert_eq!(check.exact_checks, 0, "Add option copied the room");
        steps_of.push(steps);
    }
    assert!(
        steps_of[1] <= steps_of[0] + 8,
        "steps grew with the quiz: {steps_of:?}"
    );
}

/// REVIEW1 S3: the content and keys documents count together against the
/// material's limits: an update the content document alone would fit is
/// refused once the keys take the rest.
#[test]
fn both_documents_count_against_the_limits() {
    let questions = fixtures();
    let (content, _, client, _) = rooms(&questions);
    let (question, part) = part_of(&questions, "open");
    let blocks = map_in(&client, &["questions", &question, "parts", &part, "blocks"]);
    let first = first_key(&blocks, &client);
    text_in(
        &client,
        &["questions", &question, "parts", &part, "blocks", &first],
        "text",
    )
    .insert(&mut client.transact_mut(), 0, &"y".repeat(5_000));
    let update = diff(&client, &content);
    let mut alone = validator(Kind::Quiz, &content);
    let probe = copy_of(&content, 5);
    let (result, _) = admit(&mut alone, &probe, &update);
    assert!(matches!(result, Ok(Admission::Accepted)), "{result:?}");
    let mut together = validator(Kind::Quiz, &content);
    together.peer = Some(notes::limits::Metrics {
        content_bytes: notes::limits::MAX_CONTENT_BYTES - 1_000,
        max_depth: 1,
        node_count: 1,
    });
    let (result, _) = admit(&mut together, &content, &update);
    assert!(matches!(result, Err(Refusal::Limit { .. })), "{result:?}");
}

/// REVIEW1 M1: Undo of a removal re-creates only what an editor wrote, so the
/// room admits it: a question, an ordering item, a matching option, a type
/// change. Fails if the server writes into either document again (a reader
/// copy, a slot), which an editor's Undo would re-create and the room refuse.
#[test]
fn undo_of_removals_and_type_changes_is_admitted() {
    let questions = fixtures();
    let (ordering_question, ordering) = part_of(&questions, "ordering");
    let (_, matching) = part_of(&questions, "matching");
    type Edit = Box<dyn Fn(&Doc)>;
    let cases: Vec<(Kind, &str, Edit)> = vec![
        (
            Kind::Quiz,
            "questions",
            Box::new({
                let q = ordering_question.clone();
                move |doc| {
                    doc.get_or_insert_map("questions")
                        .remove(&mut doc.transact_mut(), &q);
                }
            }),
        ),
        (
            Kind::QuizKeys,
            "keys",
            Box::new({
                let part = ordering.clone();
                move |doc| {
                    doc.get_or_insert_map("keys")
                        .remove(&mut doc.transact_mut(), &part);
                }
            }),
        ),
        (
            Kind::QuizKeys,
            "keys",
            Box::new({
                let part = ordering.clone();
                move |doc| {
                    let items = map_in(doc, &["keys", &part, "items"]);
                    let first = first_key(&items, doc);
                    items.remove(&mut doc.transact_mut(), &first);
                }
            }),
        ),
        (
            Kind::QuizKeys,
            "keys",
            Box::new({
                let part = matching.clone();
                move |doc| {
                    let options = map_in(doc, &["keys", &part, "options"]);
                    let first = first_key(&options, doc);
                    options.remove(&mut doc.transact_mut(), &first);
                }
            }),
        ),
        (
            Kind::QuizKeys,
            "keys",
            Box::new({
                let part = ordering.clone();
                move |doc| {
                    let root = doc.get_or_insert_map("keys");
                    let mut txn = doc.transact_mut();
                    let key = root.insert(&mut txn, part.as_str(), MapPrelim::default());
                    key.insert(&mut txn, "type", "mcq");
                }
            }),
        ),
    ];
    for (kind, root_name, edit) in cases {
        let (content, keys, client_content, client_keys) = rooms(&questions);
        let (room, client) = match kind {
            Kind::QuizKeys => (keys, client_keys),
            _ => (content, client_content),
        };
        let root = client.get_or_insert_map(root_name);
        let mut undo: UndoManager = UndoManager::with_options(Default::default());
        undo.expand_scope(&client, &root);
        edit(&client);
        let mut check = validator(kind, &room);
        accepted(&mut check, &room, &client);
        assert!(undo.undo_blocking(), "nothing to undo");
        accepted(&mut check, &room, &client);
    }
}

/// A seeded pick: the same shuffle every run.
fn seeded(seed: u64) -> impl FnMut(usize) -> usize {
    let mut state = seed;
    move |n| {
        state = state
            .wrapping_mul(6_364_136_223_846_793_005)
            .wrapping_add(1_442_695_040_888_963_407);
        ((state >> 33) % n as u64) as usize
    }
}

/// Security regression (D3 as revised by Epo 2026-10-10): an editor typing
/// ordering items one by one in answer order. The readers' lists are plain
/// texts outside Yjs: every list a set change makes is a fresh shuffle (not
/// the last list with the new item added), the content document never holds
/// an item, and a reader who arrives afterwards gets one list whose order is
/// not the typing order. Fails if the lists follow the keys' order or grow
/// by appending.
#[test]
fn the_readers_lists_never_follow_typing_order() {
    let questions = fixtures();
    let (content, keys, _, _) = rooms(&questions);
    let (_, part) = part_of(&questions, "ordering");
    let items = map_in(&keys, &["keys", &part, "items"]);
    let held: Vec<String> = items.keys(&keys.transact()).map(str::to_owned).collect();
    for id in held {
        items.remove(&mut keys.transact_mut(), &id);
    }
    let mut lists = ReaderLists::default();
    let mut pick = seeded(42);
    lists.follow(&quiz::item_parts(&keys.transact()), &mut pick);
    let typed: Vec<String> = (1..=8).map(|n| format!("step {n}")).collect();
    let mut order: Option<String> = None;
    let mut appended = 0;
    let mut previous: Vec<String> = Vec::new();
    for (n, text) in typed.iter().enumerate() {
        let next = items::order::after(order.as_deref());
        let entry = items.insert(
            &mut keys.transact_mut(),
            format!("t{n}"),
            MapPrelim::default(),
        );
        entry.insert(&mut keys.transact_mut(), "order", next.as_str());
        entry.insert(
            &mut keys.transact_mut(),
            "text",
            TextPrelim::new(text.as_str()),
        );
        order = Some(next);
        let changed = lists.follow(&quiz::item_parts(&keys.transact()), &mut pick);
        let list = changed
            .into_iter()
            .find(|(id, _)| *id == part)
            .and_then(|(_, list)| list)
            .unwrap()
            .items;
        let mut sorted = list.clone();
        sorted.sort();
        let mut want = typed[..=n].to_vec();
        want.sort();
        assert_eq!(sorted, want, "each list holds the items once");
        if n > 0 && list[..n] == previous[..] {
            appended += 1;
        }
        previous = list;
    }
    assert!(appended < typed.len() - 2, "the lists grew by appending");
    // A reader arriving now gets one list, not in typing order, and the
    // content document holds none of the items.
    let (_, list) = lists.all().into_iter().find(|(id, _)| *id == part).unwrap();
    assert_ne!(list.items, typed, "the list follows the typing order");
    let state = content
        .transact()
        .encode_state_as_update_v1(&StateVector::default());
    let held = String::from_utf8_lossy(&state);
    assert!(typed.iter().all(|t| !held.contains(t.as_str())));
    // A text edit keeps the order and changes only that text.
    let before = list.items.clone();
    text_in(&keys, &["keys", &part, "items", "t0"], "text").insert(
        &mut keys.transact_mut(),
        6,
        "!",
    );
    let changed = lists.follow(&quiz::item_parts(&keys.transact()), &mut pick);
    let after = changed[0].1.clone().unwrap().items;
    let edited: Vec<String> = before
        .iter()
        .map(|t| {
            if t == "step 1" {
                "step 1!".to_owned()
            } else {
                t.clone()
            }
        })
        .collect();
    assert_eq!(after, edited);
    // A part whose type changes away from ordering has no list any more.
    map_in(&keys, &["keys", &part]).insert(&mut keys.transact_mut(), "type", "short");
    let changed = lists.follow(&quiz::item_parts(&keys.transact()), &mut pick);
    assert_eq!(changed, vec![(part.clone(), None)]);
}

/// Security regression (REVIEW2 M2): a server write (the save API, the
/// agent's `replace_question`, bank copy) that reorders and edits at once is
/// not a move, so it changes the list by position: the item ids stay and
/// texts move between them. The readers'
/// list must then be a fresh shuffle, not the last list with each text
/// replaced by its new neighbour, which would show a reader old position to
/// new. Fails if the list keeps its order whenever the ids stay.
#[test]
fn a_server_reorder_reshuffles_the_readers_list() {
    let questions = fixtures();
    let (content, keys, _, _) = rooms(&questions);
    let (question, part) = part_of(&questions, "ordering");
    let at = questions
        .iter()
        .position(|q| q["id"] == json!(question))
        .unwrap();
    let periods = ["Permian", "Triassic", "Jurassic", "Cretaceous", "Paleogene"];
    let mut next = questions.clone();
    next[at]["parts"][0]["answer"]["items"] = json!(periods);
    quiz::set_questions(&mut content.transact_mut(), &mut keys.transact_mut(), &next).unwrap();
    let mut lists = ReaderLists::default();
    let mut pick = seeded(7);
    lists.follow(&quiz::item_parts(&keys.transact()), &mut pick);
    let before = lists
        .all()
        .into_iter()
        .find(|(id, _)| *id == part)
        .unwrap()
        .1
        .items;
    // What each reader slot would show if the order stayed: the id behind a
    // text before carries the text now at its keys position.
    let ids_before: Vec<(String, String)> = quiz::item_parts(&keys.transact())
        .into_iter()
        .find(|p| p.part == part)
        .unwrap()
        .entries;
    let mut reversed = periods;
    reversed.reverse();
    reversed[4] = "Late Permian";
    next[at]["parts"][0]["answer"]["items"] = json!(reversed);
    quiz::set_questions(&mut content.transact_mut(), &mut keys.transact_mut(), &next).unwrap();
    let ids_after: Vec<(String, String)> = quiz::item_parts(&keys.transact())
        .into_iter()
        .find(|p| p.part == part)
        .unwrap()
        .entries;
    assert_eq!(
        ids_before.iter().map(|(id, _)| id).collect::<Vec<_>>(),
        ids_after.iter().map(|(id, _)| id).collect::<Vec<_>>(),
        "the server write kept the ids (it changes the middle by position)"
    );
    let text_of = |id: &str| ids_after.iter().find(|(i, _)| i == id).unwrap().1.clone();
    let id_of = |text: &str| {
        ids_before
            .iter()
            .find(|(_, t)| t == text)
            .unwrap()
            .0
            .clone()
    };
    let leaky: Vec<String> = before.iter().map(|text| text_of(&id_of(text))).collect();
    let changed = lists.follow(&quiz::item_parts(&keys.transact()), &mut pick);
    let after = changed
        .into_iter()
        .find(|(id, _)| *id == part)
        .and_then(|(_, list)| list)
        .expect("a push")
        .items;
    let mut sorted = after.clone();
    sorted.sort();
    let mut want: Vec<String> = reversed.iter().map(|p| (*p).to_owned()).collect();
    want.sort();
    assert_eq!(sorted, want);
    assert_ne!(after, leaky, "the push maps old positions to new");
}

/// Security regression (REVIEW3 N1): an editor retyping two items in
/// separate windows (A to B, then B to A) changes one text each time. Kept
/// in place, a watching reader would see A's place become B and then B's
/// become A, so the two swapped places in the answer. A text retyped into
/// one another entry shows reshuffles the list. Fails if a single changed
/// text always keeps the order.
#[test]
fn a_text_retyped_into_another_entrys_reshuffles_the_readers_list() {
    let part = |texts: [&str; 4]| {
        vec![quiz::ItemsPart {
            part: "p1".to_owned(),
            kind: "ordering".to_owned(),
            entries: texts
                .iter()
                .enumerate()
                .map(|(n, text)| (format!("i{n}"), (*text).to_owned()))
                .collect(),
            total: None,
        }]
    };
    let draws = std::cell::Cell::new(0);
    let mut rng = seeded(3);
    let mut pick = |n: usize| {
        draws.set(draws.get() + 1);
        rng(n)
    };
    let mut lists = ReaderLists::default();
    lists.follow(&part(["Alpha", "Beta", "Gamma", "Delta"]), &mut pick);
    assert!(draws.get() > 0, "the first list is a shuffle");
    // Typing a text no other entry shows keeps the order.
    draws.set(0);
    lists.follow(&part(["Alphas", "Beta", "Gamma", "Delta"]), &mut pick);
    assert_eq!(draws.get(), 0, "typing keeps the order");
    // Retyping it into the text the second entry shows reshuffles.
    lists.follow(&part(["Beta", "Beta", "Gamma", "Delta"]), &mut pick);
    assert!(
        draws.get() > 0,
        "a retype into another entry's text keeps the order"
    );
    let mut held = lists.all().remove(0).1.items;
    held.sort();
    assert_eq!(held, ["Beta", "Beta", "Delta", "Gamma"]);
}

/// A part with marking items is worth their total, which two editors' adds
/// at once may take past the cap (Epo 2026-11-22, "Yes, A everywhere"):
/// learners never read the keys, so the readers' lists carry it. A marking item two editors' adds merged past the
/// part's own marks reaches them as the new total. Fails if readers get no
/// total or keep the part's own marks.
#[test]
fn the_readers_lists_carry_a_marked_parts_total() {
    let questions = fixtures();
    let (_, keys, _, _) = rooms(&questions);
    let (_, part) = part_of(&questions, "open");
    let mut lists = ReaderLists::default();
    let mut pick = seeded(1);
    lists.follow(&quiz::item_parts(&keys.transact()), &mut pick);
    let first = lists
        .all()
        .into_iter()
        .find(|(id, _)| *id == part)
        .unwrap()
        .1;
    assert_eq!((first.kind.as_str(), first.total), ("open", Some(1)));
    assert!(first.items.is_empty());
    let scheme = map_in(&keys, &["keys", &part, "markscheme"]);
    {
        let mut txn = keys.transact_mut();
        let entry = scheme.insert(&mut txn, "m-late", MapPrelim::default());
        entry.insert(&mut txn, "order", "a9");
        entry.insert(&mut txn, "text", TextPrelim::new("Names the cause"));
        entry.insert(&mut txn, "marks", 19.0);
    }
    let changed = lists.follow(&quiz::item_parts(&keys.transact()), &mut pick);
    assert_eq!(
        quiz::reader_message(false, &changed)["parts"][&part],
        json!({ "kind": "open", "items": [], "total": 20 })
    );
}

/// REVIEW1 S6: the save API writes what differs, so an editor typing into
/// the same question keeps their characters.
#[test]
fn the_save_api_keeps_concurrent_typing() {
    let questions = fixtures();
    let (content, keys, client, _) = rooms(&questions);
    let (question, part) = part_of(&questions, "mcq");
    let option = [
        "questions",
        &question,
        "parts",
        &part,
        "answer",
        "options",
        "o0",
    ];
    text_in(&client, &option, "text").insert(&mut client.transact_mut(), 0, "Very ");
    let mut next = questions.clone();
    let at = next
        .iter()
        .position(|q| q["id"] == json!(question))
        .unwrap();
    next[at]["stem"] = json!([{ "type": "text", "text": "A rewritten stem" }]);
    quiz::set_questions(&mut content.transact_mut(), &mut keys.transact_mut(), &next).unwrap();
    let mut check = validator(Kind::Quiz, &content);
    accepted(&mut check, &content, &client);
    let after = projected(&content, &keys);
    let merged = after.iter().find(|q| q["id"] == json!(question)).unwrap();
    assert_eq!(merged["stem"][0]["text"], json!("A rewritten stem"));
    assert!(
        merged["parts"][0]["answer"]["options"][0]
            .as_str()
            .unwrap()
            .starts_with("Very "),
        "{merged}"
    );
}

#[test]
fn the_save_api_rewrites_only_changed_questions() {
    let questions = fixtures();
    let (content, keys, _, _) = rooms(&questions);
    let mut next = questions.clone();
    let (question, _) = part_of(&questions, "boolean");
    let at = next
        .iter()
        .position(|q| q["id"] == json!(question))
        .unwrap();
    next[at]["parts"][0]["answer"]["correct"] = json!(true);
    next.swap(0, 1);
    let untouched = next[2]["id"].as_str().unwrap().to_owned();
    let branch =
        |doc: &Doc, id: &str| BranchPtr::from(map_in(doc, &["questions", id]).as_ref()).id();
    let kept = branch(&content, &untouched);
    quiz::set_questions(&mut content.transact_mut(), &mut keys.transact_mut(), &next).unwrap();
    assert_eq!(projected(&content, &keys), next);
    assert_eq!(
        branch(&content, &untouched),
        kept,
        "an unchanged question is not rewritten"
    );
    next.pop();
    quiz::set_questions(&mut content.transact_mut(), &mut keys.transact_mut(), &next).unwrap();
    assert_eq!(projected(&content, &keys), next);
}

/// The agent's question commands, computed on copies of both documents as
/// the server does, land in the two rooms, and each room's Undo
/// (`ydoc::undo`) brings the quiz back.
#[test]
fn agent_question_commands_apply_and_undo_in_the_rooms() {
    let questions = fixtures();
    let (content, keys, _, _) = rooms(&questions);
    let mut replaced = questions[0].clone();
    replaced["stem"] = json!([{ "type": "text", "text": "Rewritten stem" }]);
    let id = replaced["id"].as_str().unwrap().to_owned();
    let node = json!({ "type": "quiz_question", "id": id, "question": replaced, "children": [{ "text": "" }] });
    let commands = vec![DocumentCommand::ReplaceChild {
        parent_type: "quiz".into(),
        node_id: id.clone(),
        node,
    }];
    let copy = |room: &Doc, client: u64| {
        let doc = Doc::with_client_id(client);
        let whole = room
            .transact()
            .encode_state_as_update_v1(&StateVector::default());
        doc.transact_mut()
            .apply_update(Update::decode_v1(&whole).unwrap())
            .unwrap();
        doc
    };
    let (content_copy, keys_copy) = (copy(&content, 71), copy(&keys, 72));
    let (content_edit, keys_edit) = {
        let mut content_txn = content_copy.transact_mut();
        let mut keys_txn = keys_copy.transact_mut();
        quiz::apply_commands(&mut content_txn, &mut keys_txn, &commands).unwrap();
        (
            ydoc::undo::Captured::of(&mut content_txn),
            ydoc::undo::Captured::of(&mut keys_txn),
        )
    };
    let mut changes = Vec::new();
    for (room, copy, edit) in [
        (&content, &content_copy, content_edit),
        (&keys, &keys_copy, keys_edit),
    ] {
        let update = copy
            .transact()
            .encode_state_as_update_v1(&room.transact().state_vector());
        ydoc::undo::apply_kept(room, Update::decode_v1(&update).unwrap()).unwrap();
        changes.push((room, edit.change(room)));
    }
    assert_eq!(projected(&content, &keys)[0], replaced);
    for (room, change) in changes {
        // A document the edit left as it was has nothing to revert.
        let _ = ydoc::undo::revert(room, change);
    }
    assert_eq!(projected(&content, &keys), questions);
}

/// The asset ids a projection names beside its value: every image, in
/// complete questions or not.
#[test]
fn asset_ids_cover_incomplete_questions() {
    let questions = fixtures();
    let (content, keys, _, _) = rooms(&questions);
    let with_asset = questions
        .iter()
        .find(|q| serde_json::to_string(q).unwrap().contains("assetId"))
        .unwrap();
    let ids = quiz::asset_ids(&content.transact(), &keys.transact());
    assert!(!ids.is_empty());
    // Incomplete now (no correct option on any mcq does not matter here):
    // drop every key, the projection empties, the ids stay.
    let root = keys.get_or_insert_map("keys");
    let parts: Vec<String> = root.keys(&keys.transact()).map(str::to_owned).collect();
    for part in parts {
        let key = map_in(&keys, &["keys", &part]);
        key.insert(&mut keys.transact_mut(), "type", "none");
    }
    assert!(
        !projected(&content, &keys)
            .iter()
            .any(|q| q["id"] == with_asset["id"])
    );
    assert_eq!(quiz::asset_ids(&content.transact(), &keys.transact()), ids);
}

/* Grouped parts (Epo 2026-11-04): a group holds text and figures, a part names
 * its group, and what a merge leaves reads repaired. */

/// The shared fixture: a stem, (a), a group of a text, a chart, an image and
/// a table over two parts, then (c).
fn grouped() -> Value {
    let path = format!(
        "{}/../../../server/internal/questions/testdata/group-valid.json",
        env!("CARGO_MANIFEST_DIR")
    );
    let fixture: Value = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
    fixture["question"].clone()
}

const QUESTION: &str = "q1";
const GROUP: [&str; 4] = ["questions", QUESTION, "groups", "g1"];
const GROUP_TEXT: [&str; 6] = ["questions", QUESTION, "groups", "g1", "blocks", "b0"];
const PARTS: [&str; 3] = ["questions", QUESTION, "parts"];

/// The question as editors read it, complete or not.
fn typed(content: &Doc, keys: &Doc) -> Value {
    let (content, keys) = (content.transact(), keys.transact());
    let read = quiz::KeysRead::new(&keys);
    quiz::questions_json(&content, Some(&read)).remove(0)
}

fn part_ids(question: &Value) -> Vec<&str> {
    question["parts"]
        .as_array()
        .unwrap()
        .iter()
        .map(|part| part["id"].as_str().unwrap())
        .collect()
}

fn order_of(doc: &Doc, path: &[&str]) -> String {
    let txn = doc.transact();
    match map_in(doc, path).get(&txn, "order") {
        Some(Out::Any(Any::String(order))) => order.to_string(),
        other => panic!("{other:?}"),
    }
}

/// A sub-part written as the dialog's Add sub-part does.
fn add_sub_part(doc: &Doc, id: &str, group: &str, order: &str) {
    let parts = map_in(doc, &PARTS);
    let mut txn = doc.transact_mut();
    let part = parts.insert(&mut txn, id, MapPrelim::default());
    part.insert(&mut txn, "order", order);
    part.insert(&mut txn, "marks", 1.0);
    part.insert(&mut txn, "group", group);
    let blocks = part.insert(&mut txn, "blocks", MapPrelim::default());
    let block = blocks.insert(&mut txn, "b0", MapPrelim::default());
    block.insert(&mut txn, "order", "a0");
    block.insert(&mut txn, "type", "text");
    block.insert(&mut txn, "text", TextPrelim::new("New sub-part."));
    let answer = part.insert(&mut txn, "answer", MapPrelim::default());
    answer.insert(&mut txn, "type", "short");
}

#[test]
fn a_group_round_trips_in_reading_order() {
    let question = grouped();
    let (content, keys, _, _) = rooms(std::slice::from_ref(&question));
    assert_eq!(projected(&content, &keys), vec![question.clone()]);
    assert_eq!(typed(&content, &keys), question);
    assert_eq!(
        quiz::asset_ids(&content.transact(), &keys.transact()),
        vec!["asset_clotting".to_owned()]
    );
}

/// DESIGN 9.2 for groups: one editor types in the group's text while another
/// adds a sub-part; both land, the sub-part after its group's others.
#[test]
fn two_editors_merge_a_groups_text_and_a_new_sub_part() {
    let question = grouped();
    let (content, keys, _, _) = rooms(std::slice::from_ref(&question));
    let a = copy_of(&content, 3);
    let b = copy_of(&content, 4);
    text_in(&a, &GROUP_TEXT, "text").insert(&mut a.transact_mut(), 0, "Typed: ");
    let last = order_of(&b, &[&PARTS[..], &["part-b2"]].concat());
    let next = order_of(&b, &[&PARTS[..], &["part-c"]].concat());
    let order = items::order::between(Some(&last), Some(&next)).unwrap();
    add_sub_part(&b, "part-b3", "g1", &order);
    converge(&content, Kind::Quiz, &a, &b);
    let merged = typed(&content, &keys);
    assert_eq!(
        part_ids(&merged),
        ["part-a", "part-b1", "part-b2", "part-b3", "part-c"]
    );
    assert_eq!(merged["parts"][3]["group"], json!("g1"));
    assert!(
        merged["groups"][0]["blocks"][0]["text"]
            .as_str()
            .unwrap()
            .starts_with("Typed: ")
    );
}

/// One editor removes the group with its parts while another adds a sub-part:
/// the new part reads ungrouped, not lost.
#[test]
fn a_sub_part_added_as_its_group_goes_reads_ungrouped() {
    let question = grouped();
    let (content, keys, _, _) = rooms(std::slice::from_ref(&question));
    let a = copy_of(&content, 3);
    let b = copy_of(&content, 4);
    {
        let groups = map_in(&a, &GROUP[..3]);
        let parts = map_in(&a, &PARTS);
        let mut txn = a.transact_mut();
        groups.remove(&mut txn, "g1");
        parts.remove(&mut txn, "part-b1");
        parts.remove(&mut txn, "part-b2");
    }
    let last = order_of(&b, &[&PARTS[..], &["part-b2"]].concat());
    let next = order_of(&b, &[&PARTS[..], &["part-c"]].concat());
    let order = items::order::between(Some(&last), Some(&next)).unwrap();
    add_sub_part(&b, "part-b3", "g1", &order);
    converge(&content, Kind::Quiz, &a, &b);
    let merged = typed(&content, &keys);
    assert_eq!(part_ids(&merged), ["part-a", "part-b3", "part-c"]);
    assert!(merged["parts"][1].get("group").is_none());
    assert!(merged.get("groups").is_none());
}

/// One editor moves the group while another reorders inside it: the keys
/// merge per part and may split the group; readers keep it together at the
/// first part's place, and the question still projects.
#[test]
fn parts_a_merge_separates_read_together() {
    let question = grouped();
    let (content, keys, _, _) = rooms(std::slice::from_ref(&question));
    let a = copy_of(&content, 3);
    let last = order_of(&a, &[&PARTS[..], &["part-c"]].concat());
    map_in(&a, &[&PARTS[..], &["part-b2"]].concat()).insert(
        &mut a.transact_mut(),
        "order",
        items::order::after(Some(&last)).as_str(),
    );
    let mut check = validator(Kind::Quiz, &content);
    accepted(&mut check, &content, &a);
    let read = typed(&content, &keys);
    assert_eq!(part_ids(&read), ["part-a", "part-b1", "part-b2", "part-c"]);
    assert_eq!(projected(&content, &keys), vec![question]);
}

/// Two editors remove a group's last two parts: the group is a shell nothing
/// shows, the question stays marked, and its image stays in use until a write
/// takes the group.
#[test]
fn a_group_with_no_parts_reads_as_gone_and_keeps_its_image() {
    let question = grouped();
    let (content, keys, _, _) = rooms(std::slice::from_ref(&question));
    let a = copy_of(&content, 3);
    let b = copy_of(&content, 4);
    map_in(&a, &PARTS).remove(&mut a.transact_mut(), "part-b1");
    map_in(&b, &PARTS).remove(&mut b.transact_mut(), "part-b2");
    converge(&content, Kind::Quiz, &a, &b);
    let read = typed(&content, &keys);
    assert_eq!(part_ids(&read), ["part-a", "part-c"]);
    assert!(read.get("groups").is_none());
    assert_eq!(projected(&content, &keys).len(), 1);
    assert_eq!(
        quiz::asset_ids(&content.transact(), &keys.transact()),
        vec!["asset_clotting".to_owned()]
    );
    // The limits still measure what the document holds.
    let measured = serde_json::to_string(&quiz::content_document_value(&content.transact()));
    assert!(measured.unwrap().contains("the stages of clotting"));
}

#[test]
fn a_groups_blank_text_leaves_the_projection() {
    let mut question = grouped();
    question["groups"][0]["blocks"] = json!([{ "type": "text", "text": "  " }]);
    let (content, keys, _, _) = rooms(std::slice::from_ref(&question));
    let projected = projected(&content, &keys);
    assert_eq!(projected[0]["groups"][0]["blocks"], json!([]));
    assert_eq!(projected[0]["groups"][0]["id"], json!("g1"));
}

#[test]
fn a_seeded_unknown_block_kind_in_a_group_is_found() {
    let mut question = grouped();
    question["groups"][0]["blocks"] = json!([{ "type": "timeline" }]);
    let (content, _, _, _) = rooms(&[question]);
    assert!(quiz::holds_unknown_block(&content.transact()));
}

/// The server's own writes: a save takes a group away with its map entry, and
/// a question with no group gets no `groups` map.
#[test]
fn a_server_write_syncs_groups_as_what_differs() {
    let question = grouped();
    let (content, keys, _, _) = rooms(std::slice::from_ref(&question));
    let mut ungrouped = question.clone();
    ungrouped.as_object_mut().unwrap().remove("groups");
    for part in ungrouped["parts"].as_array_mut().unwrap() {
        part.as_object_mut().unwrap().remove("group");
    }
    quiz::set_questions(
        &mut content.transact_mut(),
        &mut keys.transact_mut(),
        std::slice::from_ref(&ungrouped),
    )
    .unwrap();
    assert_eq!(typed(&content, &keys), ungrouped);
    assert_eq!(map_in(&content, &GROUP[..3]).len(&content.transact()), 0);

    let question = fixtures().remove(0);
    let (plain, _, _, _) = rooms(std::slice::from_ref(&question));
    let held = map_in(&plain, &["questions", question["id"].as_str().unwrap()]);
    assert!(!held.contains_key(&plain.transact(), "groups"));
}

/// Every question the browser writes (tests/parity/ts.json: groups, and
/// figures as maps in a stem, a part and a solution) passes admission into a
/// room that holds nothing yet, in both documents.
#[test]
fn a_room_admits_the_questions_the_browser_writes() {
    let path = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/parity/ts.json");
    let browser: Value = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
    let unhex = |text: &str| -> Vec<u8> {
        (0..text.len())
            .step_by(2)
            .map(|at| u8::from_str_radix(&text[at..at + 2], 16).unwrap())
            .collect()
    };
    let mut seen = 0;
    for entry in browser["questions"].as_array().unwrap() {
        if entry["question"].get("groups").is_some() {
            seen += 1;
        }
        for (kind, name) in [(Kind::Quiz, "content"), (Kind::QuizKeys, "keys")] {
            let room = Doc::with_options(ydoc::doc_options(1));
            let mut check = validator(kind, &room);
            let (result, _) = admit(&mut check, &room, &unhex(entry[name].as_str().unwrap()));
            assert!(
                matches!(result, Ok(Admission::Accepted)),
                "{name}: {result:?}"
            );
        }
    }
    assert!(seen >= 4, "{seen} grouped questions");
}

#[test]
fn group_shapes_no_editor_writes_are_refused() {
    let questions = fixtures();
    let question = questions
        .iter()
        .find(|q| q.get("groups").is_some())
        .unwrap();
    let id = question["id"].as_str().unwrap();
    let group = question["groups"][0]["id"].as_str().unwrap();
    let group_path = ["questions", id, "groups", group];
    let part = question["parts"][1]["id"].as_str().unwrap();
    let part_path = ["questions", id, "parts", part];
    // A group holds blocks and nothing else: no answer, marks or a group.
    for field in ["marks", "group", "order", "answer"] {
        refused(
            Kind::Quiz,
            |doc| {
                map_in(doc, &group_path).insert(&mut doc.transact_mut(), field, "x");
            },
            "outside its shape",
        );
    }
    refused(
        Kind::Quiz,
        |doc| {
            map_in(doc, &part_path).insert(&mut doc.transact_mut(), "group", "g".repeat(129));
        },
        "group",
    );
    refused(
        Kind::Quiz,
        |doc| {
            map_in(doc, &part_path).insert(&mut doc.transact_mut(), "group", 3.0);
        },
        "group",
    );
}

/// A group's id is held to what the validators hold it to, as a part's is: a
/// stored question's "sheet 1.a" seeds, passes the store's check and takes a new
/// sub-part. Only a key a client creates must be `valid_id`, so the fixture stays
/// out of the corpus (its policy is not `{}`), whose browser-written questions
/// the room admits from nothing.
#[test]
fn a_group_id_the_validators_accept_stays_in_the_room() {
    let path = format!(
        "{}/../../../server/internal/questions/testdata/group-id-space-dot.json",
        env!("CARGO_MANIFEST_DIR")
    );
    let fixture: Value = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
    let question = fixture["question"].clone();
    let (content, keys, _, _) = rooms(std::slice::from_ref(&question));
    quiz::check_content_caps(&content.transact()).unwrap();
    assert_eq!(typed(&content, &keys), question);

    let client = copy_of(&content, 3);
    let last = order_of(&client, &[&PARTS[..], &["part-b2"]].concat());
    add_sub_part(
        &client,
        "part-b3",
        "sheet 1.a",
        &items::order::after(Some(&last)),
    );
    let mut check = validator(Kind::Quiz, &content);
    accepted(&mut check, &content, &client);
    quiz::check_content_caps(&content.transact()).unwrap();
    let parts = &typed(&content, &keys)["parts"];
    assert!(
        parts
            .as_array()
            .unwrap()
            .iter()
            .any(|part| part["id"] == json!("part-b3") && part["group"] == json!("sheet 1.a"))
    );
}

/// A question's id is held to the validators too: a stored `q1.1` stays in the
/// room, takes an edit and saves, where it once left the room without a word.
#[test]
fn a_question_id_the_validators_accept_stays_in_the_room() {
    let mut question = fixtures().remove(0);
    question["id"] = json!("q1.1");
    let (content, keys, _, _) = rooms(std::slice::from_ref(&question));
    assert_eq!(typed(&content, &keys), question);

    let client = copy_of(&content, 3);
    map_in(&client, &["questions", "q1.1"]).insert(&mut client.transact_mut(), "layout", "split");
    let mut check = validator(Kind::Quiz, &content);
    accepted(&mut check, &content, &client);
    question["layout"] = json!("split");
    assert_eq!(typed(&content, &keys), question);

    quiz::set_questions(
        &mut content.transact_mut(),
        &mut keys.transact_mut(),
        std::slice::from_ref(&question),
    )
    .unwrap();
    assert_eq!(typed(&content, &keys), question);
}

/// A group's blocks take the stem's caps, at admission as in the exact check.
#[test]
fn group_values_past_their_caps_are_refused() {
    let questions = fixtures();
    let question = questions
        .iter()
        .find(|q| q.get("groups").is_some())
        .unwrap();
    let id = question["id"].as_str().unwrap();
    let group = question["groups"][0]["id"].as_str().unwrap();
    let blocks = ["questions", id, "groups", group, "blocks"];

    // Text past twice its 4,000 characters.
    let (content, _, client, _) = rooms(&questions);
    let first = first_key(&map_in(&client, &blocks), &client);
    text_in(&client, &[&blocks[..], &[first.as_str()]].concat(), "text").insert(
        &mut client.transact_mut(),
        0,
        &"x".repeat(8_001),
    );
    let mut check = validator(Kind::Quiz, &content);
    let (result, _) = admit(&mut check, &content, &diff(&client, &content));
    assert!(
        matches!(result, Err(Refusal::Shape(ref m)) if m.contains("8000")),
        "{result:?}"
    );

    // A group's 81st block, past twice the 40.
    let (content, _, client, _) = rooms(&questions);
    {
        let list = map_in(&client, &blocks);
        let mut txn = client.transact_mut();
        for i in 0..80 {
            let block = list.insert(&mut txn, format!("extra{i}"), MapPrelim::default());
            block.insert(&mut txn, "order", "a5");
            block.insert(&mut txn, "type", "text");
            block.insert(&mut txn, "text", TextPrelim::new("x"));
        }
    }
    let mut check = validator(Kind::Quiz, &content);
    let (result, _) = admit(&mut check, &content, &diff(&client, &content));
    assert!(
        matches!(result, Err(Refusal::Shape(ref m)) if m.contains(&format!("group {group}'s blocks"))),
        "{result:?}"
    );

    // A fifteenth group in a question, past twice the seven (a group has at
    // least one part).
    let (content, _, client, _) = rooms(&questions);
    {
        let list = map_in(&client, &blocks[..3]);
        let mut txn = client.transact_mut();
        for i in 0..14 {
            list.insert(&mut txn, format!("extra{i}"), MapPrelim::default());
        }
    }
    let mut check = validator(Kind::Quiz, &content);
    let (result, _) = admit(&mut check, &content, &diff(&client, &content));
    assert!(
        matches!(result, Err(Refusal::Shape(ref m)) if m.contains("groups")),
        "{result:?}"
    );
}

/// The room's projection leaves out a calculated question of several parts,
/// which Go refuses to read (Epo 2026-12-21), as it leaves out any question
/// its checks refuse; the one-part question projects.
#[test]
fn a_calculated_question_of_several_parts_is_not_projected() {
    let template = r#"{"prompt":"Square {x}","solution":"","variables":[{"name":"x","values":[2,3]}],"answers":[["x","2","^"]],"tolerance":0,"percent":false}"#;
    let part = |id: &str| {
        json!({
            "id": id, "blocks": [{ "type": "text", "text": "Square 2" }], "solution": [], "marks": 1,
            "answer": { "type": "short", "accepted": ["4"] }, "calculation": template,
        })
    };
    let question = |id: &str, parts: Vec<Value>| json!({ "id": id, "stem": [], "layout": "paper", "labels": "letters", "parts": parts });
    let lone = question("q1", vec![part("q1-a")]);
    let mut plain = part("q2-b");
    plain.as_object_mut().unwrap().remove("calculation");
    let (content, keys, _, _) = rooms(&[lone.clone(), question("q2", vec![part("q2-a"), plain])]);
    assert_eq!(projected(&content, &keys), vec![lone]);
}
