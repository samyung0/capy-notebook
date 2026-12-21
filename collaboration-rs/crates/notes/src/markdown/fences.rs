//! Fenced code (ours, `src/features/notes/markdown.ts`'s `code_block` rule
//! and `blocks/shared.ts`): an embed's fence becomes its block, any other a
//! code block of lines. Quiz and flashcards fences become references holding
//! their body (`pending`) until Go creates their rows from the drafts
//! [embedded] reads (`parseEmbeddedFence`, `src/features/materials/blocks.ts`).

use markdown::mdast;
use serde_json::{Map, Value};

use super::rules::{element, empty_leaf, object};
use super::{Card, Embedded, json, yaml};
use crate::catalog::{EMBEDS, HTML_EMBED_MAX_BYTES};
use crate::questions::js_trim;

const TABLE_VIEW_LANG: &str = "table-view";
const HTML_EMBED_LANG: &str = "html-embed";

/// The `code_block` rule.
pub(super) fn code(
    code: &mdast::Code,
    ids: &mut dyn FnMut(&str) -> String,
) -> Result<Value, String> {
    let lang = code.lang.as_deref();
    // A table view that isn't one a writer may store stays code.
    if lang == Some(TABLE_VIEW_LANG)
        && let Some(node) = table_view(&code.value, ids)
    {
        return Ok(node);
    }
    if let Some(lang) = lang
        && lang != TABLE_VIEW_LANG
        && EMBEDS.iter().any(|embed| embed.fence_lang == lang)
    {
        return custom(lang, &code.value, ids);
    }
    let lines = code
        .value
        .split('\n')
        .map(|line| element(vec![object(vec![("text", line.into())])], "code_line"))
        .collect();
    let mut block = vec![("children", Value::Array(lines))];
    if let Some(lang) = lang {
        block.push(("lang", lang.into()));
    }
    block.push(("type", "code_block".into()));
    Ok(object(block))
}

/// `tableViewFenceNode`: the fence's JSON as a table view when it is one a
/// writer may store.
fn table_view(code: &str, ids: &mut dyn FnMut(&str) -> String) -> Option<Value> {
    let block = json::parse(code).ok()?;
    crate::table_view::block(&block).ok()?;
    Some(object(vec![
        ("block", block),
        ("children", Value::Array(vec![empty_leaf()])),
        ("id", ids("block").into()),
        ("type", crate::table_view::TYPE.into()),
    ]))
}

/// `customBlockNode`.
fn custom(lang: &str, code: &str, ids: &mut dyn FnMut(&str) -> String) -> Result<Value, String> {
    match lang {
        "quiz" | "flashcards" => {
            let body = if !js_trim(code).is_empty() {
                code
            } else if lang == "quiz" {
                "questions: []"
            } else {
                "cards: []"
            };
            Ok(object(vec![
                ("children", Value::Array(vec![empty_leaf()])),
                ("id", ids("block").into()),
                ("materialId", "".into()),
                ("pending", body.into()),
                ("refKind", lang.into()),
                ("type", crate::material::MATERIAL_REF_TYPE.into()),
            ]))
        }
        "chart" | "plot" | "graph" => {
            let block = json::parse(code)?;
            // `questionBlockSchema.parse`: zod's own message differs.
            crate::questions::block(&block)?;
            if block.get("type").and_then(Value::as_str) != Some(lang) {
                return Err("Invalid figure block.".into());
            }
            Ok(object(vec![
                ("block", zod_output(block)),
                ("children", Value::Array(vec![empty_leaf()])),
                ("id", ids("block").into()),
                ("type", lang.into()),
            ]))
        }
        "film" => {
            let value = json::parse(code)?;
            let Some(fields) = value.as_object() else {
                return Err("A film needs a fileId.".into());
            };
            let mut node = Map::new();
            for (key, value) in fields {
                match key.as_str() {
                    "type" if value == "film" => continue,
                    "fileId" if value.as_str().is_some_and(|id| !id.trim().is_empty()) => (),
                    "transparent" | "hideControls" if value.is_boolean() => (),
                    _ => return Err(format!("Invalid film field: {key}")),
                }
                node.insert(key.clone(), value.clone());
            }
            if !node.contains_key("fileId") {
                return Err("A film needs a fileId.".into());
            }
            node.insert("id".into(), ids("block").into());
            node.insert("type".into(), "film".into());
            node.insert("children".into(), Value::Array(vec![empty_leaf()]));
            Ok(Value::Object(node))
        }
        HTML_EMBED_LANG => html_embed(code, ids),
        "mermaid" => Ok(object(vec![
            (
                "children",
                Value::Array(vec![element(vec![empty_leaf()], "mermaid_caption")]),
            ),
            ("id", ids("mermaid").into()),
            ("source", code.into()),
            ("type", "mermaid".into()),
        ])),
        TABLE_VIEW_LANG => Err("Invalid table view block.".into()),
        _ => Err(format!("No block reads a {lang} fence.")),
    }
}

/// `htmlEmbedFenceNode`: YAML `caption` and `html`, no fallback.
fn html_embed(code: &str, ids: &mut dyn FnMut(&str) -> String) -> Result<Value, String> {
    let data = yaml::parse(code).map_err(|error| {
        let first = error.lines().next().unwrap_or_default();
        format!("An html-embed fence is not YAML: {first}")
    })?;
    let html = match data.get("html") {
        Some(Value::String(html)) if !js_trim(html).is_empty() => html.clone(),
        _ => {
            return Err(
                "An html-embed fence needs html: `html: |` with the snippet indented under it."
                    .into(),
            );
        }
    };
    let caption = match data.get("caption") {
        None => None,
        Some(Value::String(caption)) => Some(caption.clone()),
        Some(_) => return Err("An html-embed caption must be text.".into()),
    };
    // `TextEncoder` bytes: a Rust string holds no lone surrogate to replace.
    if html.len() > HTML_EMBED_MAX_BYTES {
        return Err(format!(
            "html-embed html is {} bytes, over {HTML_EMBED_MAX_BYTES}.",
            html.len()
        ));
    }
    let mut node = Vec::new();
    if let Some(caption) = caption.filter(|caption| !caption.is_empty()) {
        node.push(("caption", caption.into()));
    }
    node.push(("children", Value::Array(vec![empty_leaf()])));
    node.push(("html", html.into()));
    node.push(("id", ids("block").into()));
    node.push(("type", crate::material::HTML_EMBED_TYPE.into()));
    Ok(object(node))
}

/// `parseEmbeddedFence`: a non-empty questions list, or cards each with a
/// front and a back. The message is the reason, without the fence's place.
pub(super) fn embedded(kind: &str, body: &str) -> Result<Embedded, String> {
    let doc = yaml::parse(body).map_err(|error| format!("is not YAML: {error}"))?;
    if kind == "quiz" {
        return match doc.get("questions") {
            Some(Value::Array(questions)) if !questions.is_empty() => Ok(Embedded::Quiz {
                questions: questions.clone(),
            }),
            _ => Err("needs a non-empty questions list".into()),
        };
    }
    let face = |card: &Value, key: &str| match card.get(key) {
        Some(Value::String(text)) if !js_trim(text).is_empty() => Some(text.clone()),
        _ => None,
    };
    let cards = doc
        .get("cards")
        .and_then(Value::as_array)
        .filter(|cards| !cards.is_empty())
        .and_then(|cards| {
            cards
                .iter()
                .map(|card| {
                    Some(Card {
                        back: face(card, "back")?,
                        front: face(card, "front")?,
                    })
                })
                .collect::<Option<Vec<_>>>()
        });
    cards
        .map(|cards| Embedded::Flashcards { cards })
        .ok_or_else(|| "needs cards, each with a front and a back".into())
}

/* ------------------------------------------------------------ zod output */

/// One object shape of the figure schemas (`src/features/questions/
/// validation.ts`): its keys in schema order, the keys zod trims, and the
/// shapes of its nested objects and lists of objects.
struct Shape {
    keys: &'static [&'static str],
    trimmed: &'static [&'static str],
    nested: &'static [(&'static str, Nested)],
}

#[derive(Clone, Copy)]
enum Nested {
    Object(&'static Shape),
    List(&'static Shape),
    /// Graph elements and point rules: the shape named by a key's value.
    Union(&'static str, &'static [(&'static str, &'static Shape)]),
}

const fn shape(keys: &'static [&'static str]) -> Shape {
    Shape {
        keys,
        trimmed: &[],
        nested: &[],
    }
}

const CHART: Shape = Shape {
    keys: &[
        "description",
        "gridlines",
        "kind",
        "labels",
        "series",
        "title",
        "type",
        "xTitle",
        "yTitle",
    ],
    trimmed: &["description", "labels"],
    nested: &[("series", Nested::List(&shape(&["name", "values"])))],
};
const PLOT: Shape = Shape {
    keys: &[
        "description",
        "kind",
        "lines",
        "marks",
        "series",
        "title",
        "type",
        "unit",
        "xTitle",
        "yTitle",
    ],
    trimmed: &["description"],
    nested: &[
        ("lines", Nested::List(&shape(&["axis", "label", "value"]))),
        ("marks", Nested::List(&shape(&["label", "x", "y"]))),
        ("series", Nested::List(&shape(&["name", "points"]))),
    ],
};
const RULES: &[(&str, &Shape)] = &[
    ("on", &shape(&["kind", "of", "t"])),
    ("cross", &shape(&["kind", "of"])),
    ("parallel", &shape(&["from", "kind", "of"])),
    ("perpendicular", &shape(&["from", "kind", "of"])),
    ("foot", &shape(&["from", "kind", "of"])),
    ("bisector", &shape(&["from", "kind", "of"])),
    ("divide", &shape(&["kind", "of", "ratio"])),
    ("touch", &shape(&["from", "kind", "of", "pick"])),
    ("equal", &shape(&["from", "kind", "of", "turn"])),
    (
        "angle",
        &shape(&["at", "clockwise", "far", "from", "kind", "of"]),
    ),
];
const POINT: Shape = Shape {
    keys: &[
        "coords",
        "labelOffset",
        "dotless",
        "hidden",
        "id",
        "name",
        "rule",
        "type",
    ],
    trimmed: &[],
    nested: &[("rule", Nested::Union("kind", RULES))],
};
const TEXT: Shape = Shape {
    keys: &["coords", "hidden", "id", "size", "text", "type"],
    trimmed: &["text"],
    nested: &[],
};
const ELEMENTS: &[(&str, &Shape)] = &[
    (
        "expression",
        &shape(&[
            "id",
            "latex",
            "type",
            "fillRange",
            "fillTo",
            "hatch",
            "dash",
            "weight",
            "hidden",
        ]),
    ),
    ("point", &POINT),
    (
        "line",
        &shape(&["id", "points", "type", "dash", "weight", "hidden"]),
    ),
    (
        "segment",
        &shape(&[
            "arrow",
            "id",
            "label",
            "leader",
            "measure",
            "points",
            "ticks",
            "parallel",
            "labelOffset",
            "type",
            "dash",
            "weight",
            "hidden",
        ]),
    ),
    (
        "circle",
        &shape(&["center", "id", "radius", "type", "dash", "weight", "hidden"]),
    ),
    ("text", &TEXT),
    (
        "angle",
        &shape(&[
            "arcs",
            "arcScale",
            "labelDistance",
            "labelOffset",
            "hidden",
            "id",
            "label",
            "measure",
            "points",
            "reflex",
            "type",
        ]),
    ),
    (
        "arc",
        &shape(&[
            "center",
            "fillTo",
            "hatch",
            "clockwise",
            "id",
            "points",
            "type",
            "dash",
            "weight",
            "hidden",
        ]),
    ),
    (
        "sector",
        &shape(&[
            "center",
            "clockwise",
            "id",
            "points",
            "shade",
            "hatch",
            "type",
            "dash",
            "weight",
            "hidden",
        ]),
    ),
    (
        "polygon",
        &shape(&[
            "id", "points", "shade", "hatch", "type", "dash", "weight", "hidden",
        ]),
    ),
    (
        "polyline",
        &shape(&["arrow", "coords", "id", "type", "dash", "weight", "hidden"]),
    ),
    (
        "curve",
        &shape(&[
            "coords", "handles", "id", "type", "dash", "weight", "hidden",
        ]),
    ),
    (
        "ellipse",
        &shape(&["center", "id", "radii", "type", "dash", "weight", "hidden"]),
    ),
    (
        "formula",
        &shape(&["coords", "hidden", "id", "latex", "size", "type"]),
    ),
];
const GRAPH: Shape = Shape {
    keys: &[
        "board",
        "elements",
        "type",
        "height",
        "width",
        "description",
    ],
    trimmed: &["description"],
    nested: &[
        (
            "board",
            Nested::Object(&shape(&["axis", "bbox", "grid", "polar"])),
        ),
        ("elements", Nested::Union("type", ELEMENTS)),
    ],
};

/// What `questionBlockSchema.parse` returns for a figure block it took: its
/// keys in the schema's order, the strings zod trims trimmed (`.trim()`).
fn zod_output(block: Value) -> Value {
    let shape = match block.get("type").and_then(Value::as_str) {
        Some("chart") => &CHART,
        Some("plot") => &PLOT,
        Some("graph") => &GRAPH,
        _ => return block,
    };
    reshape(block, shape)
}

fn reshape(value: Value, shape: &Shape) -> Value {
    let Value::Object(mut map) = value else {
        return value;
    };
    let mut out = Map::new();
    for key in shape.keys {
        let Some(mut item) = map.remove(*key) else {
            continue;
        };
        if shape.trimmed.contains(key) {
            item = trim(item);
        }
        if let Some((_, nested)) = shape.nested.iter().find(|(name, _)| name == key) {
            item = match (*nested, item) {
                (Nested::Object(inner), item) => reshape(item, inner),
                (Nested::List(inner), Value::Array(items)) => {
                    Value::Array(items.into_iter().map(|i| reshape(i, inner)).collect())
                }
                (Nested::Union(tag, options), Value::Array(items)) => Value::Array(
                    items
                        .into_iter()
                        .map(|i| reshape_union(i, tag, options))
                        .collect(),
                ),
                (Nested::Union(tag, options), item) => reshape_union(item, tag, options),
                (_, item) => item,
            };
        }
        out.insert((*key).to_owned(), item);
    }
    // The schemas are strict: a block they took holds no other key.
    out.extend(map);
    Value::Object(out)
}

fn reshape_union(value: Value, tag: &str, options: &[(&str, &Shape)]) -> Value {
    let name = value.get(tag).and_then(Value::as_str).unwrap_or_default();
    match options.iter().find(|(option, _)| *option == name) {
        Some((_, shape)) => reshape(value, shape),
        None => value,
    }
}

/// A trimmed string, or each string of a list trimmed.
fn trim(value: Value) -> Value {
    match value {
        Value::String(text) => Value::String(js_trim(&text).to_owned()),
        Value::Array(items) => Value::Array(items.into_iter().map(trim).collect()),
        other => other,
    }
}
