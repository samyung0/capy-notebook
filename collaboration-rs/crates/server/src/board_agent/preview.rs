//! A window into a live workspace canvas. Only this detached document changes.
//! Use the ordinary question renderer and its admission limits. The caller
//! checks image ownership and supplies files only for the retained blocks.

use std::collections::{BTreeSet, HashSet};

use serde_json::{Value, json};
use yrs::{Any, Array, Doc, Map, Out, Transact};

use super::{area, board_json, records, rules, unreadable};
use crate::edits::DocumentError;
use rules::Board::Question;

pub(super) fn prepare(doc: Doc, [x, y]: [i64; 2]) -> Result<Value, DocumentError> {
    let area = area::Area {
        x: x as f64,
        y: y as f64,
    };
    let mut txn = doc.transact_mut();
    let layout = records::layout(&txn).map_err(unreadable)?;
    let read = records::read(&txn).map_err(unreadable)?;
    // `omitted` is every record the crop leaves out for the renderer; the
    // answer lists those not wholly outside the area (`away`).
    let mut omitted = BTreeSet::new();
    let mut away = HashSet::new();
    let mut attached = HashSet::new();
    let mut maps = Vec::new();
    let mut drawn = Vec::new();
    for item in &read.records {
        let rec = &item.record;
        if item.kind == "mindmap"
            && let Some(nodes) = rec["nodes"].as_array()
        {
            let nodes: Vec<&str> = nodes
                .iter()
                .filter_map(|node| node["id"].as_str())
                .collect();
            omitted.extend(nodes.iter().copied());
            maps.push((item.id.as_str(), nodes));
        }
        if item.kind == "connector" {
            attached.extend(
                ["source", "target"]
                    .into_iter()
                    .filter_map(|end| rec[end]["id"].as_str()),
            );
        }
        // Keep edge crossings, including a rotated box whose centre lies
        // outside.
        let corners = area::corners(rec);
        if !corners.is_empty()
            && item.kind != "connector"
            && (corners.iter().all(|p| p[0] < area.x)
                || corners.iter().all(|p| p[0] > area.x + area::AREA_W)
                || corners.iter().all(|p| p[1] < area.y)
                || corners.iter().all(|p| p[1] > area.y + area::AREA_H))
        {
            away.insert(item.id.as_str());
        }
        let supported = match item.place {
            records::Place::Element => rules::element(Question, &item.kind).is_some(),
            records::Place::Block { .. } => {
                let Some(Out::YMap(block)) = layout.blocks.get(&txn, &item.id) else {
                    return Err(unreadable("missing canvas block".into()));
                };
                matches!(block.get(&txn,"sys:flavour"), Some(Out::Any(Any::String(kind))) if rules::block(Question, &kind).is_some())
                    && !(item.kind == "note" && rec["displayMode"] == "doc")
            }
        };
        if supported {
            drawn.push(item);
        } else {
            omitted.insert(item.id.as_str());
        }
    }
    // A mind map lies where its nodes do.
    for (id, nodes) in maps {
        if !nodes.is_empty() && nodes.iter().all(|node| away.contains(node)) {
            away.insert(id);
        }
    }
    // A joined shape is kept to locate its connector.
    let outside: HashSet<&str> = away
        .iter()
        .copied()
        .filter(|id| !attached.contains(id))
        .collect();
    // Text the renderer cannot draw (`picture::drawable`) leaves its record
    // out rather than refusing the whole preview.
    for item in drawn {
        if !outside.contains(item.id.as_str())
            && item
                .record
                .as_object()
                .is_some_and(|rec| super::server_drawn::undrawable(rec).is_some())
        {
            omitted.insert(item.id.as_str());
        }
    }
    for item in &read.records {
        if item.kind == "connector" {
            let ends: Vec<&str> = ["source", "target"]
                .iter()
                .filter_map(|end| item.record[*end]["id"].as_str())
                .filter(|id| omitted.contains(id))
                .collect();
            if !ends.is_empty()
                && omitted.insert(item.id.as_str())
                && ends.iter().all(|id| away.contains(id))
            {
                away.insert(item.id.as_str());
            }
        }
        if item.place != records::Place::Element {
            continue;
        }
        if omitted.contains(item.id.as_str()) || outside.contains(item.id.as_str()) {
            layout.elements.remove(&mut txn, &item.id);
        } else if let Some(Out::YMap(element)) = layout.elements.get(&txn, &item.id) {
            // A workspace lock is not a question background.
            element.remove(&mut txn, "lockedBySelf");
        }
    }
    let mut kept = HashSet::new();
    let mut images = BTreeSet::new();
    let mut todo = vec![layout.page.clone()];
    let mut placements = 0;
    while let Some(id) = todo.pop() {
        if !kept.insert(id.clone()) {
            continue;
        }
        let Some(Out::YMap(block)) = layout.blocks.get(&txn, &id) else {
            return Err(unreadable("missing preview block".into()));
        };
        if id == layout.page {
            block.insert(
                &mut txn,
                "prop:area",
                Any::from(vec![Any::Number(area.x), Any::Number(area.y)]),
            );
        }
        block.remove(&mut txn, "prop:lockedBySelf");
        if matches!(block.get(&txn, "sys:flavour"), Some(Out::Any(Any::String(k))) if super::server_drawn::counts(&k))
        {
            placements += 1;
            if let Some(Out::Any(Any::String(asset))) = block.get(&txn, "prop:sourceId") {
                images.insert(asset.to_string());
            }
        }
        if let Some(Out::YArray(children)) = block.get(&txn, "sys:children") {
            for (at, child) in records::child_ids(&txn, &block)
                .into_iter()
                .enumerate()
                .rev()
            {
                if omitted.contains(child.as_str()) || outside.contains(child.as_str()) {
                    children.remove(&mut txn, at as u32);
                } else {
                    todo.push(child);
                }
            }
        }
    }
    if super::server_drawn::pictures(placements).is_err() {
        return Err(DocumentError::edit(
            super::PICTURE_REFUSED,
            format!(
                "this preview area holds more than {} pictures; move the area",
                notes::server_drawn::PICTURES_MAX
            ),
        ));
    }
    let removed: Vec<_> = layout
        .blocks
        .keys(&txn)
        .filter(|id| !kept.contains(*id))
        .map(str::to_owned)
        .collect();
    for id in removed {
        layout.blocks.remove(&mut txn, &id);
    }
    let board = board_json::json_of(&txn).map_err(unreadable)?;
    if board_json::text(&board).len() > notes::catalog::DRAWING_BOARD_MAX {
        return Err(DocumentError::edit(
            super::PICTURE_REFUSED,
            "too much content in this preview area",
        ));
    }
    omitted.retain(|id| !away.contains(id));
    let mut out =
        json!({"version":read.version, "area":area.json(), "omitted":omitted, "images":images});
    out["board"] = board;
    Ok(out)
}
