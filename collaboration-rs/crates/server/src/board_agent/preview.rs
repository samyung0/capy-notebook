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
    let mut omitted = BTreeSet::new();
    let mut outside = HashSet::new();
    let mut attached = HashSet::new();
    for item in &read.records {
        let rec = &item.record;
        if item.kind == "mindmap"
            && let Some(nodes) = rec["nodes"].as_array()
        {
            omitted.extend(nodes.iter().filter_map(|node| node["id"].as_str()));
        }
        if item.kind == "connector" {
            attached.extend(
                ["source", "target"]
                    .into_iter()
                    .filter_map(|end| rec[end]["id"].as_str()),
            );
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
        if !supported {
            omitted.insert(&item.id);
            continue;
        }
        // Keep edge crossings, including a rotated box whose centre lies
        // outside. A joined shape is also needed to locate its connector.
        let corners = area::corners(rec);
        if !corners.is_empty()
            && item.kind != "connector"
            && (corners.iter().all(|p| p[0] < area.x)
                || corners.iter().all(|p| p[0] > area.x + area::AREA_W)
                || corners.iter().all(|p| p[1] < area.y)
                || corners.iter().all(|p| p[1] > area.y + area::AREA_H))
        {
            outside.insert(item.id.as_str());
        }
    }
    outside.retain(|id| !attached.contains(id));
    for item in &read.records {
        if item.kind == "connector"
            && ["source", "target"].iter().any(|end| {
                item.record[*end]["id"]
                    .as_str()
                    .is_some_and(|id| omitted.contains(id))
            })
        {
            omitted.insert(&item.id);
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
    if let Err(reason) = super::server_drawn::pictures(placements) {
        return Err(DocumentError::edit(
            super::PICTURE_REFUSED,
            reason.message(),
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
    let mut out =
        json!({"version":read.version, "area":area.json(), "omitted":omitted, "images":images});
    out["board"] = board;
    Ok(out)
}
