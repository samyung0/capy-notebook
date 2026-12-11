//! `createMaterialDocument` (`src/features/materials/document.ts`) on the
//! import's nodes: every element gets an id (a repeated top-level one a new
//! one), leaves lose comment marks, and the document must be one a writer may
//! store: `assertWritable`, which is `isMaterialDocument` without its `live`
//! repairs. The element rules are the embed catalog's; the custom checks are
//! the ones for the elements the import makes (the others it never makes).

use std::collections::HashSet;

use serde_json::Value;

use super::rules::Object;
use crate::catalog::{self, HTML_EMBED_MAX_BYTES, HTML_EMBED_MAX_COUNT, LIST_INDENT_MAX};
use crate::limits::merged_cap;
use crate::material::{HTML_EMBED_TYPE, MATERIAL_REF_TYPE, STYLE_MARKS, style_value};
use crate::questions::js_trim;

const INVALID: &str = "Invalid or unsupported material document";

/// `normalizeMaterialValue`.
pub(super) fn normalize(value: Vec<Value>, ids: &mut dyn FnMut(&str) -> String) -> Vec<Value> {
    let mut top_level = HashSet::new();
    value
        .into_iter()
        .map(|node| normalize_node(node, 0, &mut top_level, ids))
        .collect()
}

fn normalize_node(
    node: Value,
    depth: usize,
    top_level: &mut HashSet<String>,
    ids: &mut dyn FnMut(&str) -> String,
) -> Value {
    let Value::Object(mut node) = node else {
        return node;
    };
    if node.contains_key("text") {
        let mut leaf = Object::new();
        // `shift_remove`: `remove` swaps the last key into its place.
        let text = match node.shift_remove("text") {
            Some(Value::String(text)) => text,
            _ => String::new(),
        };
        leaf.insert("text".into(), text.into());
        for (key, mark) in node {
            if key != "comment" && !key.starts_with("comment_") {
                leaf.insert(key, mark);
            }
        }
        return Value::Object(leaf);
    }
    let current = node
        .get("id")
        .and_then(Value::as_str)
        .filter(|id| !js_trim(id).is_empty())
        .map(str::to_owned);
    let id = match current {
        Some(id) if depth == 0 && top_level.contains(&id) => ids("block"),
        Some(id) => id,
        None => ids("block"),
    };
    if depth == 0 {
        top_level.insert(id.clone());
    }
    if let Some(Value::Array(children)) = node.get_mut("children") {
        let normalized = std::mem::take(children)
            .into_iter()
            .map(|child| normalize_node(child, depth + 1, top_level, ids))
            .collect();
        *children = normalized;
    }
    node.insert("id".into(), id.into());
    Value::Object(node)
}

/// `assertWritable`: the first element type the catalog does not list, then
/// whether the document is one a writer may store.
pub(super) fn check(value: &[Value]) -> Result<(), String> {
    if let Some(unknown) = unknown_type(value) {
        return Err(format!("Unknown element type {unknown}"));
    }
    if writable(value) {
        Ok(())
    } else {
        Err(INVALID.into())
    }
}

fn unknown_type(nodes: &[Value]) -> Option<String> {
    for node in nodes {
        if node.get("text").is_some() {
            continue;
        }
        let kind = node.get("type").and_then(Value::as_str).unwrap_or_default();
        if catalog::element(kind).is_none() {
            return Some(kind.to_owned());
        }
        if let Some(Value::Array(children)) = node.get("children")
            && let Some(unknown) = unknown_type(children)
        {
            return Some(unknown);
        }
    }
    None
}

/// `isMaterialDocument(value, false)` (the quiz parts it also checks are
/// never in an import).
fn writable(value: &[Value]) -> bool {
    if value.is_empty()
        || !value
            .iter()
            .all(|node| element_node(node) && node_ok(node, 0))
    {
        return false;
    }
    let count = |kind: &str| {
        value
            .iter()
            .filter(|node| node.get("type").and_then(Value::as_str) == Some(kind))
            .count()
    };
    count(HTML_EMBED_TYPE) <= merged_cap(HTML_EMBED_MAX_COUNT)
        && count(crate::table_view::TYPE) <= merged_cap(catalog::TABLE_VIEW_MAX_COUNT)
}

/// `isTextNode`.
fn text_node(node: &Value) -> bool {
    node.get("text").is_some_and(Value::is_string) && node.get("children").is_none()
}

/// `isElementNode`.
fn element_node(node: &Value) -> bool {
    node.get("type").is_some_and(Value::is_string)
        && node
            .get("children")
            .and_then(Value::as_array)
            .is_some_and(|children| !children.is_empty())
}

fn present(node: &Value, key: &str) -> bool {
    node.get(key).is_some_and(|value| !value.is_null())
}

/// `isMaterialNode(value, depth, false)`.
fn node_ok(node: &Value, depth: usize) -> bool {
    if text_node(node) {
        return STYLE_MARKS.iter().all(|mark| match node.get(*mark) {
            None | Some(Value::Null) => true,
            Some(Value::String(value)) => style_value(value),
            Some(_) => false,
        });
    }
    if !element_node(node) {
        return false;
    }
    let children = node["children"].as_array().map_or(&[][..], Vec::as_slice);
    if !children.iter().all(|child| node_ok(child, depth + 1)) {
        return false;
    }
    match node.get("indent") {
        None | Some(Value::Null) => {}
        Some(Value::Number(indent))
            if indent.as_f64().is_some_and(|i| i <= LIST_INDENT_MAX as f64) => {}
        Some(_) => return false,
    }
    match node.get("listStyleType") {
        None | Some(Value::Null) => {}
        Some(Value::String(style)) if style_value(style) => {}
        Some(_) => return false,
    }
    let kind = node["type"].as_str().unwrap_or_default();
    let Some(element) = catalog::element(kind) else {
        return true;
    };
    media_ok(node, kind, element)
        && custom_ok(node, kind)
        && follows_catalog(node, kind, element, depth)
}

/// `validateMediaElement`.
fn media_ok(node: &Value, kind: &str, element: &catalog::Element) -> bool {
    if kind == "video" {
        return node.get("provider").and_then(Value::as_str) == Some("youtube")
            && node
                .get("videoId")
                .and_then(Value::as_str)
                .is_some_and(crate::material::youtube_id);
    }
    !element.assets.contains(&"assetId")
        || node
            .get("assetId")
            .and_then(Value::as_str)
            .is_some_and(|id| !id.is_empty())
}

fn has_id(node: &Value) -> bool {
    node.get("id")
        .and_then(Value::as_str)
        .is_some_and(|id| !id.is_empty())
}

/// One child: an empty text leaf.
fn one_empty_leaf(children: &[Value]) -> bool {
    children.len() == 1
        && text_node(&children[0])
        && children[0].get("text").and_then(Value::as_str) == Some("")
}

/// `validateCustomElement(element, false)` for the elements the import
/// makes; the others pass, as its default does.
fn custom_ok(node: &Value, kind: &str) -> bool {
    let children = node["children"].as_array().map_or(&[][..], Vec::as_slice);
    match kind {
        "chart" | "plot" | "graph" => {
            has_id(node)
                && one_empty_leaf(children)
                && node
                    .get("block")
                    .is_some_and(|block| crate::material::figure_block(kind, block).is_ok())
        }
        "mermaid_caption" => children.iter().all(text_node),
        "mermaid" => {
            has_id(node)
                && node
                    .get("source")
                    .and_then(Value::as_str)
                    .is_some_and(|source| {
                        crate::plate::utf16_len(source) as usize
                            <= merged_cap(catalog::MERMAID_SOURCE_MAX)
                    })
                && children.len() == 1
                && element_node(&children[0])
                && children[0].get("type").and_then(Value::as_str) == Some("mermaid_caption")
        }
        HTML_EMBED_TYPE => {
            has_id(node)
                && node
                    .get("html")
                    .and_then(Value::as_str)
                    .is_some_and(|html| html.len() <= HTML_EMBED_MAX_BYTES)
                && matches!(node.get("caption"), None | Some(Value::String(_)))
                && one_empty_leaf(children)
        }
        crate::table_view::TYPE => {
            has_id(node)
                && node
                    .get("block")
                    .is_some_and(|block| crate::table_view::block(block).is_ok())
                && one_empty_leaf(children)
        }
        MATERIAL_REF_TYPE => {
            let material = node.get("materialId");
            let resolved = material
                .and_then(Value::as_str)
                .is_some_and(|id| !js_trim(id).is_empty());
            let pending = material.and_then(Value::as_str) == Some("")
                && node
                    .get("pending")
                    .and_then(Value::as_str)
                    .is_some_and(|body| !body.is_empty());
            let ref_kind = node.get("refKind").and_then(Value::as_str);
            has_id(node)
                && (resolved || pending)
                && catalog::material_kind(ref_kind.unwrap_or_default())
                    .is_some_and(|kind| kind.item)
                && one_empty_leaf(children)
        }
        _ => true,
    }
}

/// `followsCatalog`: top-level placement, required keys, forbidden keys (a
/// reference's `pending` excepted), the closed field set and a resizable
/// block's width.
fn follows_catalog(node: &Value, kind: &str, element: &catalog::Element, depth: usize) -> bool {
    if element.top_level && depth != 0 {
        return false;
    }
    if element.required.iter().any(|key| !present(node, key)) {
        return false;
    }
    if element
        .forbidden
        .iter()
        .any(|key| present(node, key) && !(*key == "pending" && kind == MATERIAL_REF_TYPE))
    {
        return false;
    }
    if let (Some(fields), Some(map)) = (element.fields, node.as_object())
        && map.keys().any(|key| !fields.contains(&key.as_str()))
    {
        return false;
    }
    !element.resizable
        || match node.get("width") {
            None => true,
            Some(Value::String(width)) => crate::material::valid_width(width),
            Some(_) => false,
        }
}
