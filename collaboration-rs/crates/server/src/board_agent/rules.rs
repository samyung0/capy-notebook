//! The board catalog's key table (`board-catalog`, generated from
//! server/internal/boardcatalog) as collab's agent writer checks it: each
//! value name's rule as `boardRules.ts` maps it, ported to the stored values
//! an element or block holds ([Held]). Every element and block an agent edit
//! writes passes [element_fits] or [block_fits] before its update leaves
//! collab (todo-canvas-mcp.md §6.3).

use std::collections::BTreeMap;

use yrs::Any;

use super::records::{Held, NATIVE};
use super::{shape_marks, solid};
use board_catalog::{self as catalog, Block, Element, EnumValue, Key};

/// Which board an agent writes, as the catalog names it: a workspace canvas,
/// or a question's canvas (a quiz or bank question's drawing, which a student
/// answers on), which holds fewer kinds.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Board {
    Workspace,
    Question,
}

impl Board {
    fn name(self) -> &'static str {
        match self {
            Board::Workspace => "workspace",
            Board::Question => "question",
        }
    }
}

/// An element type the board holds.
pub fn element(board: Board, kind: &str) -> Option<&'static Element> {
    catalog::ELEMENTS
        .iter()
        .find(|element| element.kind == kind && element.boards.contains(&board.name()))
}

/// An element type's keys, whichever board holds it (a record reads the same
/// on both).
pub fn element_keys(kind: &str) -> Option<&'static [Key]> {
    catalog::ELEMENTS
        .iter()
        .find(|element| element.kind == kind)
        .map(|element| element.keys)
}

/// A block flavour the board holds.
pub fn block(board: Board, flavour: &str) -> Option<&'static Block> {
    catalog::BLOCKS
        .iter()
        .find(|block| block.flavour == flavour && block.boards.contains(&board.name()))
}

pub fn key(keys: &'static [Key], name: &str) -> Option<&'static Key> {
    keys.iter().find(|key| key.name == name)
}

/// A limit of the catalog by its name, as a parameterised value names it.
pub fn limit(name: &str) -> Option<i64> {
    use catalog::limits::*;
    Some(match name {
        "AXIS_MAX" => AXIS_MAX,
        "BARS_MAX" => BARS_MAX,
        "CARD_TITLE_MAX" => CARD_TITLE_MAX,
        "ELEMENTS_MAX" => ELEMENTS_MAX,
        "LABELS_MAX" => LABELS_MAX,
        "LABEL_LENGTH_MAX" => LABEL_LENGTH_MAX,
        "LATEX_MAX" => LATEX_MAX,
        "LINK_URL_MAX" => LINK_URL_MAX,
        "MATERIAL_ID_MAX" => MATERIAL_ID_MAX,
        "PICTURE_LABEL_MAX" => PICTURE_LABEL_MAX,
        "PICTURE_REF_MAX" => PICTURE_REF_MAX,
        "SHAPE_MARKS_MAX" => SHAPE_MARKS_MAX,
        "SOLID_MARKS_KEPT_MAX" => SOLID_MARKS_KEPT_MAX,
        "SPOKES_MAX" => SPOKES_MAX,
        _ => return None,
    })
}

/// An element's or block's id, and a key of the lists keyed by id.
pub fn is_id(id: &str) -> bool {
    (1..=128).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        && id != "__proto__"
}

/// A plain value as stored: no bytes or bigint at any depth and no
/// `__proto__` key (`boardRules.ts` `isPlain`).
fn is_plain(value: &Any) -> bool {
    match value {
        Any::Buffer(_) | Any::BigInt(_) => false,
        Any::Array(items) => items.iter().all(is_plain),
        Any::Map(map) => !map.contains_key("__proto__") && map.values().all(is_plain),
        _ => true,
    }
}

fn plain(held: &Held, fits: impl FnOnce(&Any) -> bool) -> bool {
    matches!(held, Held::Plain(value) if is_plain(value) && fits(value))
}

pub fn finite(value: &Any) -> Option<f64> {
    match value {
        Any::Number(number) if number.is_finite() => Some(*number),
        _ => None,
    }
}

fn is_str(value: &Any) -> bool {
    matches!(value, Any::String(_))
}

fn object(value: &Any) -> Option<&std::collections::HashMap<String, Any>> {
    match value {
        Any::Map(map) => Some(map),
        _ => None,
    }
}

fn field<'a>(value: &'a Any, name: &str) -> Option<&'a Any> {
    object(value)?.get(name)
}

fn absent(value: Option<&Any>) -> bool {
    matches!(value, None | Some(Any::Undefined))
}

fn numbers(value: &Any, length: usize) -> bool {
    matches!(value, Any::Array(items) if items.len() == length && items.iter().all(|item| finite(item).is_some()))
}

/// A JavaScript string's length, in UTF-16 units.
pub fn js_length(text: &str) -> usize {
    text.encode_utf16().count()
}

fn up_to(value: &Any, max: i64) -> bool {
    matches!(value, Any::String(text) if js_length(text) as i64 <= max)
}

fn up_to_limit(value: Option<&Any>, name: &str) -> bool {
    value.is_some_and(|value| limit(name).is_some_and(|max| up_to(value, max)))
}

/// Whether a stored value is a board colour (`boardData.ts` `isColour`):
/// `dark` and `light` when both keys are there, else `normal`.
pub fn is_colour(value: &Any) -> bool {
    match value {
        Any::String(_) => true,
        Any::Map(map) => {
            if map.contains_key("dark") && map.contains_key("light") {
                map.get("dark").is_some_and(is_str) && map.get("light").is_some_and(is_str)
            } else {
                map.get("normal").is_some_and(is_str)
            }
        }
        _ => false,
    }
}

/// `[x,y,w,h]`, as the board and its preview read a place.
pub fn place(xywh: &str) -> Option<[f64; 4]> {
    let parsed: Vec<f64> = serde_json::from_str(xywh).ok()?;
    match parsed.as_slice() {
        [x, y, w, h] if parsed.iter().all(|n| n.is_finite()) => Some([*x, *y, *w, *h]),
        _ => None,
    }
}

pub fn in_enum(name: &str, value: &Any) -> bool {
    let Some((_, values)) = catalog::ENUMS
        .iter()
        .find(|(enum_name, _)| *enum_name == name)
    else {
        return false;
    };
    values.iter().any(|allowed| match (allowed, value) {
        (EnumValue::Str(allowed), Any::String(value)) => *allowed == &**value,
        (EnumValue::Int(allowed), Any::Number(value)) => *allowed as f64 == *value,
        _ => false,
    })
}

fn is_connection(value: &Any) -> bool {
    object(value).is_some()
        && (field(value, "id").is_some_and(is_str)
            || field(value, "position").is_some_and(|position| numbers(position, 2)))
}

fn is_shadow(value: &Any) -> bool {
    matches!(value, Any::Null)
        || (["blur", "offsetX", "offsetY"]
            .iter()
            .all(|name| field(value, name).and_then(finite).is_some())
            && field(value, "color").is_some_and(is_colour))
}

fn is_label_constraints(value: &Any) -> bool {
    matches!(field(value, "hasMaxWidth"), Some(Any::Bool(_)))
        && field(value, "maxWidth").and_then(finite).is_some()
}

fn is_label_offset(value: &Any) -> bool {
    field(value, "distance").and_then(finite).is_some()
        && (absent(field(value, "anchor"))
            || field(value, "anchor").is_some_and(|anchor| in_enum("labelAnchor", anchor)))
}

fn is_label_style(value: &Any) -> bool {
    field(value, "color").is_some_and(is_colour)
        && field(value, "fontFamily").is_some_and(is_str)
        && field(value, "fontSize").and_then(finite).is_some()
        && field(value, "fontStyle").is_some_and(|v| in_enum("fontStyle", v))
        && field(value, "fontWeight").is_some_and(|v| in_enum("fontWeight", v))
        && field(value, "textAlign").is_some_and(|v| in_enum("textAlign", v))
}

fn is_mindmap_node(value: &Any) -> bool {
    object(value).is_some()
        && field(value, "index").is_some_and(is_str)
        && (absent(field(value, "parent")) || field(value, "parent").is_some_and(is_str))
        && (absent(field(value, "collapsed"))
            || matches!(field(value, "collapsed"), Some(Any::Bool(_))))
}

/// A stroke's points: one binary value of whole points (`strokePoints.ts`).
fn stroke_points(bytes: &[u8]) -> bool {
    bytes.len() >= 4
        && bytes[1..4] == [0, 0, 0]
        && matches!(bytes[0], 2 | 3)
        && (bytes.len() - 4).is_multiple_of(usize::from(bytes[0]) * 4)
}

/// How many points a stroke's stored points hold.
pub fn point_count(bytes: &[u8]) -> usize {
    if stroke_points(bytes) {
        (bytes.len() - 4) / (usize::from(bytes[0]) * 4)
    } else {
        0
    }
}

fn text_size(value: Option<&Any>) -> bool {
    match value {
        None | Some(Any::Undefined) => true,
        Some(Any::Number(size)) => {
            size.fract() == 0.0
                && *size >= catalog::limits::TEXT_SIZE_MIN as f64
                && *size <= catalog::limits::TEXT_SIZE_MAX as f64
        }
        _ => false,
    }
}

fn optional_colour(value: Option<&Any>) -> bool {
    absent(value) || value.is_some_and(is_colour)
}

/// One item of a keyed list, by the item name its value gives.
pub fn item_fits(item: &str, key: &str, entry: &Any) -> bool {
    if item == "graphElement" {
        // The graph model's one element check (quizzes, notes, planes).
        return notes::figure_map::check_entry("elements", key, entry).is_ok();
    }
    let Some(element) = field(entry, "element") else {
        return false;
    };
    let order_ok = field(entry, "order").is_some_and(is_str);
    let own = matches!(field(element, "id"), Some(Any::String(id)) if &**id == key);
    let label = |name: &str| up_to_limit(field(element, name), "LABEL_LENGTH_MAX");
    let number = |name: &str| field(element, name).and_then(finite).is_some();
    order_ok
        && own
        && match item {
            "bar" => number("value") && label("label") && optional_colour(field(element, "fill")),
            "pieLabel" => {
                label("text")
                    && number("angle")
                    && number("reach")
                    && text_size(field(element, "size"))
            }
            // A circle's or flat polygon's marks (Epo 2026-12-06, N1).
            "shapeMark" => shape_marks::is_shape_mark(element),
            // A solid's marks, naming parts and segments by id.
            "solidMark" => solid::check_solid_mark(element).is_ok(),
            "spoke" => {
                number("angle")
                    && optional_colour(field(element, "fill"))
                    && field(element, "arcs")
                        .is_none_or(|value| matches!(finite(value), Some(1.0 | 2.0 | 3.0)))
            }
            _ => false,
        }
}

/// What a keyed list's items are counted in (`boardRules.ts` `GROUPS`): a
/// shape's marks on each shape type they were made on, every other list's
/// as one.
pub fn group_of<'a>(item: &str, element: &'a Any) -> Option<&'a str> {
    match (item, field(element, "shape")) {
        ("shapeMark", Some(Any::String(shape))) => Some(shape),
        _ => None,
    }
}

/// A keyed list (a plane's elements, a chart's bars, labels and lines, a
/// shape's or solid's marks): id to `{order, element}`, at most `cap`
/// entries in each group.
fn keyed(held: &Held, cap: usize, item: &str) -> bool {
    let Held::Map(entries) = held else {
        return false;
    };
    let mut counts: std::collections::HashMap<Option<&str>, usize> =
        std::collections::HashMap::new();
    entries.iter().all(|(key, entry)| {
        let Held::Plain(entry) = entry else {
            return false;
        };
        let fits = is_id(key) && is_plain(entry) && item_fits(item, key, entry);
        let count = counts
            .entry(field(entry, "element").and_then(|element| group_of(item, element)))
            .or_default();
        *count += 1;
        fits && *count <= cap
    })
}

fn map_of(held: &Held, fits: impl Fn(&str, &Held) -> bool) -> bool {
    matches!(held, Held::Map(entries) if entries.iter().all(|(key, entry)| is_id(key) && fits(key, entry)))
}

const NOTE_COLOURS: [&str; 3] = ["dark", "light", "normal"];

/// A note's background: a colour, or a map of its colours' strings that is
/// one by the same rule.
fn background(held: &Held) -> bool {
    if plain(held, is_colour) {
        return true;
    }
    let Held::Map(entries) = held else {
        return false;
    };
    let mut colours = std::collections::HashMap::new();
    for (key, entry) in entries {
        let Held::Plain(value @ Any::String(_)) = entry else {
            return false;
        };
        if !NOTE_COLOURS.contains(&key.as_str()) {
            return false;
        }
        colours.insert(key.clone(), value.clone());
    }
    is_colour(&Any::Map(colours.into()))
}

/// A nested map's keys: (name, required, rule).
type Nested = &'static [(&'static str, bool, fn(&Held) -> bool)];

fn nested(held: &Held, table: Nested) -> bool {
    let Held::Map(entries) = held else {
        return false;
    };
    let mut found = 0;
    for (key, entry) in entries {
        let Some((_, required, fits)) = table.iter().find(|(name, ..)| name == key) else {
            return false;
        };
        if matches!(entry, Held::Plain(Any::Undefined)) {
            continue;
        }
        if !fits(entry) {
            return false;
        }
        found += usize::from(*required);
    }
    found == table.iter().filter(|(_, required, _)| *required).count()
}

fn plain_number(held: &Held) -> bool {
    plain(held, |value| finite(value).is_some())
}

fn plain_boolean(held: &Held) -> bool {
    plain(held, |value| matches!(value, Any::Bool(_)))
}

const NOTE_STYLE: Nested = &[
    ("borderRadius", false, plain_number),
    ("borderSize", false, plain_number),
    ("borderStyle", false, |held| {
        plain(held, |value| in_enum("strokeStyle", value))
    }),
    ("shadowType", false, |held| {
        plain(held, |value| in_enum("noteShadow", value))
    }),
];

const NOTE_EDGELESS: Nested = &[
    ("collapse", false, plain_boolean),
    ("collapsedHeight", false, plain_number),
    ("scale", false, plain_number),
    ("style", true, |held| nested(held, NOTE_STYLE)),
];

fn surface_elements(held: &Held) -> bool {
    let Held::Map(entries) = held else {
        return false;
    };
    entries.len() == 2
        && matches!(entries.get("type"), Some(Held::Plain(Any::String(kind))) if &**kind == NATIVE)
        && matches!(entries.get("value"), Some(Held::Map(_)))
}

/// Whether a stored value fits the rule its key's `value` names; `id` is its
/// element's or block's id.
pub fn fits(value: &str, held: &Held, id: &str) -> bool {
    if let Some(name) = value.strip_prefix("enum:") {
        return plain(held, |value| in_enum(name, value));
    }
    if let Some(name) = value.strip_prefix("upTo:") {
        return limit(name).is_some_and(|max| plain(held, |value| up_to(value, max)));
    }
    if let Some(rest) = value.strip_prefix("keyed:") {
        let Some((cap, item)) = rest.split_once(':') else {
            return false;
        };
        return limit(cap)
            .is_some_and(|cap| keyed(held, notes::limits::merged_cap(cap as usize), item));
    }
    match value {
        "string" => plain(held, is_str),
        "number" => plain_number(held),
        "positive" => plain(held, |value| finite(value).is_some_and(|n| n > 0.0)),
        "boolean" => plain_boolean(held),
        "colour" => plain(held, is_colour),
        "place" => plain(
            held,
            |value| matches!(value, Any::String(xywh) if place(xywh).is_some()),
        ),
        "box" => plain(held, |value| numbers(value, 4)),
        "pair" => plain(held, |value| numbers(value, 2)),
        "booleans" => plain(held, |value| {
            object(value).is_some_and(|map| map.values().all(|v| matches!(v, Any::Bool(_))))
        }),
        "maxWidth" => plain(held, |value| {
            matches!(value, Any::Bool(false)) || finite(value).is_some()
        }),
        "listOrder" => plain(held, |value| {
            matches!(value, Any::Null) || finite(value).is_some()
        }),
        "axisMax" => plain(held, |value| {
            finite(value).is_some_and(|n| n > 0.0 && n <= catalog::limits::AXIS_MAX as f64)
        }),
        // A `polygon` shape's own corners and the box a dragged one's marks
        // are shared on (vendored local change 88).
        "polygonCorners" => plain(held, shape_marks::is_polygon_corners),
        "marksFrame" => plain(held, shape_marks::is_marks_frame),
        // A solid's parts stacked face to face, and its tilt (Epo
        // 2026-12-05, R1; 2026-12-06, C1).
        "solidForm" => plain(held, solid::is_solid_form),
        "statisticsData" => plain(held, picture::valid_statistics),
        "depthScale" => plain(held, |v| {
            finite(v).is_some_and(|n| (0.0..=1.0).contains(&n))
        }),
        "depthAngle" => plain(held, |v| finite(v).is_some_and(|n| n.abs() <= 180.0)),
        "pitch" => plain(held, |value| {
            finite(value).is_some_and(|n| n.abs() <= PITCH_MAX)
        }),
        "id" => matches!(held, Held::Plain(Any::String(own)) if &**own == id),
        "text" => matches!(held, Held::Text(text) if text.fits),
        "strokePoints" => matches!(held, Held::Bytes(bytes) if stroke_points(bytes)),
        "children" => matches!(held, Held::Array(items)
            if items.iter().all(|item| matches!(item, Held::Plain(Any::String(id)) if is_id(id)))),
        "surfaceElements" => surface_elements(held),
        "connection" => plain(held, is_connection),
        "shadow" => plain(held, is_shadow),
        "labelStyle" => plain(held, is_label_style),
        "labelOffset" => plain(held, is_label_offset),
        "labelConstraints" => plain(held, is_label_constraints),
        "groupChildren" => map_of(held, |_, entry| {
            matches!(entry, Held::Plain(Any::Bool(true)))
        }),
        "mindmapChildren" => map_of(held, |_, entry| plain(entry, is_mindmap_node)),
        "booleanMap" => map_of(held, |_, entry| plain_boolean(entry)),
        "background" => background(held),
        "edgeless" => nested(held, NOTE_EDGELESS),
        // A card's own keys are strings; [card_fits] reads them together.
        "card:link" | "card:material" | "card:picture" => plain(held, is_str),
        _ => false,
    }
}

/// Whether a stored map holds only its keys, each fitting, and every
/// required one, present and not undefined (`boardRules.ts` `tableFits`).
/// Why not, otherwise.
pub fn table_fits(stored: &BTreeMap<String, Held>, keys: &[Key], id: &str) -> Result<(), String> {
    for (name, held) in stored {
        let Some(key) = keys.iter().find(|key| key.name == name) else {
            return Err(format!("{name} is not one of its keys"));
        };
        if matches!(held, Held::Plain(Any::Undefined)) {
            if !key.unset {
                return Err(format!("{name} holds no value"));
            }
            continue;
        }
        if !fits(key.value, held, id) {
            if key.value == "statisticsData" && plain(held, picture::invalid_stem_key) {
                return Err(format!(
                    "{name}.key must be a nonblank single line of at most {} characters. Omit key to hide it.",
                    catalog::limits::STATS_KEY_MAX
                ));
            }
            if let Some(kind) = key.value.strip_prefix("enum:")
                && let Some((_, allowed)) = catalog::ENUMS.iter().find(|(k, _)| *k == kind)
            {
                let choices = allowed
                    .iter()
                    .map(|v| match v {
                        EnumValue::Str(s) => s.to_string(),
                        EnumValue::Int(n) => n.to_string(),
                    })
                    .collect::<Vec<_>>()
                    .join(", ");
                return Err(format!("{name} must be one of {choices}"));
            }
            return Err(format!("{name} does not fit its rule ({})", key.value));
        }
    }
    let missing: Vec<&str> = keys
        .iter()
        .filter(|key| {
            key.required
                && stored
                    .get(key.name)
                    .is_none_or(|held| matches!(held, Held::Plain(Any::Undefined)))
        })
        .map(|key| key.name)
        .collect();
    if missing.is_empty() {
        Ok(())
    } else {
        Err(format!("{} is required", missing.join(", ")))
    }
}

/// A canvas element under its key `id`, as the board's rules take it.
pub fn element_fits(board: Board, id: &str, stored: &BTreeMap<String, Held>) -> Result<(), String> {
    let Some(Held::Plain(Any::String(kind))) = stored.get("type") else {
        return Err("an element without its type".into());
    };
    let Some(element) = element(board, kind) else {
        return Err(format!("the canvas holds no element of type {kind}"));
    };
    if !is_id(id) {
        return Err(format!("{id} is not an element id"));
    }
    table_fits(stored, element.keys, id)
        .and_then(|()| whole_fits(kind, stored))
        .map_err(|why| format!("{kind} {id}: {why}"))
}

/// A solid's tilt at most, either way (`solid/figure.ts`).
const PITCH_MAX: f64 = 89.9;

/// What an element type checks across its keys (`boardRules.ts` `WHOLE`):
/// a `polygon` shape draws from its corners, so it has them.
fn whole_fits(kind: &str, stored: &BTreeMap<String, Held>) -> Result<(), String> {
    let polygon = matches!(stored.get("shapeType"), Some(Held::Plain(Any::String(shape))) if &**shape == "polygon");
    let cornered = matches!(stored.get("corners"), Some(Held::Plain(corners)) if shape_marks::is_polygon_corners(corners));
    if kind == "shape" && polygon && !cornered {
        return Err("a polygon shape needs its corners".into());
    }
    Ok(())
}

/// A block under its key `id`, as the board's rules take it, one block at a
/// time (where it sits is [child_fits]'s).
pub fn block_fits(board: Board, id: &str, stored: &BTreeMap<String, Held>) -> Result<(), String> {
    let Some(Held::Plain(Any::String(flavour))) = stored.get("sys:flavour") else {
        return Err("a block without its flavour".into());
    };
    let Some(block) = block(board, flavour) else {
        return Err(format!("the canvas holds no block {flavour}"));
    };
    if !is_id(id) {
        return Err(format!("{id} is not a block id"));
    }
    table_fits(stored, block.keys, id)
        .and_then(|()| card_fits(block, stored))
        .map_err(|why| format!("{flavour} {id}: {why}"))
}

/// Whether `child` may sit under a block of flavour `parent`.
pub fn child_fits(board: Board, parent: &str, child: &str) -> bool {
    block(board, child).is_some_and(|block| block.parents.contains(&parent))
}

/// A capy card's own props checked together, as its renderer reads them:
/// the keys whose value is `card:<kind>`.
fn card_fits(block: &Block, stored: &BTreeMap<String, Held>) -> Result<(), String> {
    let Some(kind) = block
        .keys
        .iter()
        .find_map(|key| key.value.strip_prefix("card:"))
    else {
        return Ok(());
    };
    let prop = |name: &str| match stored.get(&format!("prop:{name}")) {
        Some(Held::Plain(value)) => Some(value),
        _ => None,
    };
    let text = |name: &str| match prop(name) {
        Some(Any::String(text)) => Some(text.to_string()),
        _ => None,
    };
    let fits = match kind {
        "link" => {
            let url = text("url").unwrap_or_default();
            let video = text("videoId");
            up_to_limit(prop("url"), "LINK_URL_MAX")
                && is_web_address(&url)
                && video.is_some_and(|video| video.is_empty() || is_youtube_id(&video))
        }
        "material" => {
            let material = text("materialId").unwrap_or_default();
            matches!(
                text("kind").as_deref(),
                Some("quiz" | "flashcards" | "film")
            ) && !material.is_empty()
                && js_length(&material) as i64 <= catalog::limits::MATERIAL_ID_MAX
                && up_to_limit(prop("title"), "CARD_TITLE_MAX")
        }
        "picture" => {
            let reference = text("ref").unwrap_or_default();
            up_to_limit(prop("ref"), "PICTURE_REF_MAX")
                && up_to_limit(prop("label"), "PICTURE_LABEL_MAX")
                && match text("kind").as_deref() {
                    Some("emoji") => catalog::EMOJI.contains(&reference.as_str()),
                    Some("klipy") => is_klipy_media(&reference),
                    _ => false,
                }
        }
        _ => false,
    };
    if fits {
        Ok(())
    } else {
        Err(format!("its {kind} card's props do not fit together"))
    }
}

/// An http(s) address: what a link card holds and opens.
pub fn is_web_address(href: &str) -> bool {
    reqwest::Url::parse(href).is_ok_and(|url| matches!(url.scheme(), "http" | "https"))
}

/// Where a KLIPY GIF may come from: any https *.klipy.com host.
fn is_klipy_media(href: &str) -> bool {
    reqwest::Url::parse(href).is_ok_and(|url| {
        url.scheme() == "https"
            && url
                .host_str()
                .is_some_and(|host| host.ends_with(".klipy.com"))
    })
}

/// `youtubeUrl.ts` `YOUTUBE_ID`.
fn is_youtube_id(id: &str) -> bool {
    id.len() == 11
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// A video id from a link (watch, youtu.be, embed, shorts) or the id itself,
/// as `youtubeUrl.ts` `youtubeVideoId` reads one.
pub fn youtube_video_id(input: &str) -> Option<String> {
    let value = input.trim();
    if is_youtube_id(value) {
        return Some(value.to_owned());
    }
    let url = reqwest::Url::parse(value).ok()?;
    let host = url.host_str()?.to_lowercase();
    let host = host.strip_prefix("www.").unwrap_or(&host);
    let segments: Vec<&str> = url
        .path_segments()
        .map(Iterator::collect)
        .unwrap_or_default();
    let id = match host {
        "youtu.be" => segments
            .iter()
            .find(|segment| !segment.is_empty())
            .map(|s| s.to_string()),
        "youtube.com" | "m.youtube.com" | "youtube-nocookie.com" => url
            .query_pairs()
            .find(|(name, _)| name == "v")
            .map(|(_, id)| id.into_owned())
            .or_else(|| match segments.as_slice() {
                ["embed" | "shorts", id, ..] => Some((*id).to_owned()),
                _ => None,
            }),
        _ => None,
    }?;
    is_youtube_id(&id).then_some(id)
}

/// An emoji's character, for its picture's label (`boardPictureData.ts`
/// `emojiText`).
pub fn emoji_text(code: &str) -> Option<String> {
    code.split('_')
        .map(|part| u32::from_str_radix(part, 16).ok().and_then(char::from_u32))
        .collect()
}
