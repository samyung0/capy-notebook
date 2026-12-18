//! Canonical material document validation (`collaboration/src/materialDocument.ts`,
//! kept in sync with Go `server/internal/materialdoc/document.go`): the store
//! runs it before writing authoritative state so Go can always project it.
//! The checks and their order, and the messages, are the TS ones, plus what
//! Go took from the embed catalog (`crate::catalog`, Epo 2026-10-13): its key
//! rules on every element it lists, and every element listed for the
//! material kind, so a type it does not list is refused.

use std::collections::HashSet;

use serde_json::{Map, Value};

use crate::catalog::{
    self, BLOCK_CAPTION_MAX, CARD_BACK_MAX, CARD_COUNT_MAX, CARD_FRONT_MAX, HTML_EMBED_MAX_BYTES,
    HTML_EMBED_MAX_COUNT, LIST_INDENT_MAX, MEDIA_WIDTH_MAX, MEDIA_WIDTH_MIN, MERMAID_SOURCE_MAX,
    TABLE_VIEW_MAX_COUNT,
};
use crate::limits::merged_cap;
use crate::plate;
use crate::questions::{self, Policy, js_trim};

pub const DEPTH_CEILING: usize = 1024;
/// The interactive HTML block: a top-level void with one snippet.
pub const HTML_EMBED_TYPE: &str = "html_embed";
/// The void block a note stores for an embedded quiz or flashcard set.
pub const MATERIAL_REF_TYPE: &str = "material_ref";
/// A film a note shows: a top-level void naming its file (Go's `FilmType`).
pub const FILM_TYPE: &str = "film";
/// Media blocks name their file: an asset id, never a URL (Epo, 2026-10-10).
/// The catalog's elements that require `assetId`.
pub const MEDIA_TYPES: [&str; 2] = ["img", "audio"];
/// Elements whose children are text leaves only (`validate_text_element`).
pub const TEXT_ELEMENTS: [&str; 3] = ["flashcard_front", "flashcard_back", "mermaid_caption"];

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("invalid material document: {0}")]
pub struct ValidationError(pub String);

type Node = Map<String, Value>;
type Check = Result<(), ValidationError>;

fn fail<T>(message: impl Into<String>) -> Result<T, ValidationError> {
    Err(ValidationError(message.into()))
}

/// `JSON.stringify(value)`; `undefined` (an absent value) prints as such.
fn stringify(value: Option<&Value>) -> String {
    value.map_or("undefined".into(), crate::json::stringify)
}

fn children(node: &Node) -> Vec<&Node> {
    match node.get("children") {
        Some(Value::Array(items)) => items.iter().filter_map(Value::as_object).collect(),
        _ => Vec::new(),
    }
}

fn require_id(node: &Node) -> Check {
    match node.get("id").and_then(Value::as_str) {
        Some(id) if !js_trim(id).is_empty() => Ok(()),
        _ => fail("id is required"),
    }
}

/// Whether a node carries `key`: null counts as absent, as the catalog's
/// key rules (and admission) read it.
fn carries(node: &Node, key: &str) -> bool {
    node.get(key).is_some_and(|value| !value.is_null())
}

fn reject_opaque(node: &Node) -> Check {
    for key in ["questions", "cards", "code"] {
        if carries(node, key) {
            return fail(format!("opaque {key} property is not canonical"));
        }
    }
    Ok(())
}

fn has_text_descendant(node: &Node) -> bool {
    node.get("text").is_some_and(Value::is_string)
        || children(node).into_iter().any(has_text_descendant)
}

/// One child: `{"text":""}` exactly.
fn empty_leaf(leaves: &[&Node]) -> bool {
    leaves.len() == 1
        && leaves[0].len() == 1
        && leaves[0].get("text") == Some(&Value::String(String::new()))
}

/// JS `Set` membership for ids of any JSON type: primitives by value, objects
/// never equal another.
#[derive(Default)]
struct IdSet {
    seen: HashSet<String>,
}

impl IdSet {
    /// Whether `id` was already added; adds it.
    fn repeat(&mut self, id: Option<&Value>) -> bool {
        let key = match id {
            None => "u".to_owned(),
            Some(Value::Object(_) | Value::Array(_)) => return false,
            Some(value) => format!("v{}", crate::json::stringify(value)),
        };
        !self.seen.insert(key)
    }
}

fn validate_text_element(node: &Node) -> Check {
    for (index, child) in children(node).into_iter().enumerate() {
        if !child.get("text").is_some_and(Value::is_string) {
            return fail(format!("children[{index}] must be a text leaf"));
        }
    }
    Ok(())
}

fn validate_quiz(node: &Node) -> Check {
    reject_opaque(node)?;
    require_id(node)?;
    let list = children(node);
    let mut ids = IdSet::default();
    if !empty_leaf(&list) {
        for (index, question) in list.iter().enumerate() {
            if question.get("type").and_then(Value::as_str) != Some("quiz_question") {
                return fail(format!("children[{index}] must be a quiz_question"));
            }
            let id = question.get("id");
            if ids.repeat(id) {
                return fail(format!("duplicate question id {}", stringify(id)));
            }
        }
    }
    if carries(node, "timeLimitMin") {
        return fail("quiz time limits are no longer supported");
    }
    Ok(())
}

fn validate_quiz_question(node: &Node, policy: &Policy) -> Check {
    reject_opaque(node)?;
    require_id(node)?;
    let question = node.get("question").unwrap_or(&Value::Null);
    questions::validate_question(question, policy).map_err(ValidationError)?;
    if node.get("id") != question.get("id") {
        return fail("question id must match wrapper id");
    }
    for key in [
        "questionType",
        "level",
        "points",
        "rubrics",
        "pairs",
        "acceptedAnswers",
        "hints",
        "correctOptionIds",
        "correctBoolean",
    ] {
        if carries(node, key) {
            return fail(format!("obsolete quiz property {key}"));
        }
    }
    if !empty_leaf(&children(node)) {
        return fail("quiz_question requires one void text child");
    }
    Ok(())
}

fn validate_flashcards(node: &Node) -> Check {
    reject_opaque(node)?;
    require_id(node)?;
    let cards = children(node);
    // Go's validateFlashcards: two people adding cards at once may pass the
    // cap, up to twice it (Epo 2026-12-11, 500 cards).
    let most = merged_cap(CARD_COUNT_MAX);
    if cards.len() > most {
        return fail(format!("a flashcard set holds at most {most} cards"));
    }
    let mut ids = IdSet::default();
    for (index, card) in cards.into_iter().enumerate() {
        if card.get("type").and_then(Value::as_str) != Some("flashcard") {
            return fail(format!("children[{index}] must be a flashcard"));
        }
        let id = card.get("id");
        if ids.repeat(id) {
            return fail(format!("duplicate card id {}", stringify(id)));
        }
    }
    Ok(())
}

fn validate_flashcard(node: &Node) -> Check {
    reject_opaque(node)?;
    require_id(node)?;
    let cards = children(node);
    if cards.len() != 2 {
        return fail("flashcard requires front and back children");
    }
    let kind = |n: &Node| n.get("type").and_then(Value::as_str).map(str::to_owned);
    if kind(cards[0]).as_deref() != Some("flashcard_front")
        || kind(cards[1]).as_deref() != Some("flashcard_back")
    {
        return fail("flashcard children must be front then back");
    }
    // Go's limits and image shape (validateFlashcard): a set Go cannot
    // project breaks the material for everyone. Two people typing in one face
    // at once may pass its cap, up to twice it (Epo 2026-11-22).
    let (front, back) = (merged_cap(CARD_FRONT_MAX), merged_cap(CARD_BACK_MAX));
    if text_chars(cards[0]) > front {
        return fail(format!(
            "a flashcard front holds at most {front} characters"
        ));
    }
    if text_chars(cards[1]) > back {
        return fail(format!("a flashcard back holds at most {back} characters"));
    }
    for key in ["frontFigure", "backFigure"] {
        if let Some(block) = node.get(key) {
            if key == "frontFigure" && node.contains_key("image") {
                return fail("a flashcard front holds one visual");
            }
            let kind = block
                .get("type")
                .and_then(Value::as_str)
                .unwrap_or_default();
            if !crate::figure_map::is_figure(kind) {
                return fail("a flashcard figure must be a chart, plot or graph");
            }
            live_figure_block(kind, block)?;
        }
    }
    if let Some(image) = node.get("image") {
        let valid = image.as_object().is_some_and(|image| {
            image.len() == 1
                && image
                    .get("assetId")
                    .and_then(Value::as_str)
                    .is_some_and(|id| !id.trim().is_empty() && id.len() <= 128)
        });
        if !valid {
            return fail("flashcard image must be {assetId}");
        }
    }
    Ok(())
}

/// The characters of a node's text, counted as Go counts runes.
fn text_chars(node: &Node) -> usize {
    match node.get("text").and_then(Value::as_str) {
        Some(text) => text.chars().count(),
        None => children(node).into_iter().map(text_chars).sum(),
    }
}

/// An image or audio block carries its asset id and no URL
/// (`validateMediaElement`).
fn validate_media(node: &Node, kind: &str) -> Check {
    if !node
        .get("assetId")
        .and_then(Value::as_str)
        .is_some_and(|id| !id.is_empty())
    {
        return fail(format!("{kind} requires an assetId"));
    }
    for key in ["url", "src"] {
        if carries(node, key) {
            return fail(format!("{kind} cannot contain {key}"));
        }
    }
    Ok(())
}

fn validate_diagram(node: &Node) -> Check {
    reject_opaque(node)?;
    require_id(node)?;
    let Some(source) = node.get("source").and_then(Value::as_str) else {
        return fail("source must be a string");
    };
    // UTF-16 units, as the browser counts it (Epo 2026-10-22), up to twice
    // the cap two people typing at once may pass (Epo 2026-11-22).
    let max = merged_cap(MERMAID_SOURCE_MAX);
    if crate::plate::utf16_len(source) as usize > max {
        return fail(format!("diagram source is over {max} characters"));
    }
    validate_width(node)?;
    let list = children(node);
    if list.len() != 1 || list[0].get("type").and_then(Value::as_str) != Some("mermaid_caption") {
        return fail("diagram requires one mermaid_caption child");
    }
    Ok(())
}

/// A resizable block's width, exactly what the resize handles write: a whole
/// percentage from the catalog's `MEDIA_WIDTH_MIN` to `MEDIA_WIDTH_MAX`
/// (`^(?:[2-9][0-9]|100)%$`, Epo, 2026-10-08).
pub fn valid_width(width: &str) -> bool {
    width.strip_suffix('%').is_some_and(|n| {
        !n.starts_with('0')
            && n.bytes().all(|b| b.is_ascii_digit())
            && n.parse::<usize>()
                .is_ok_and(|n| (MEDIA_WIDTH_MIN..=MEDIA_WIDTH_MAX).contains(&n))
    })
}

/// A column's width as the editor writes it: the layout presets, or Plate's
/// column normalizer writing a float (`49.9995%`). A plain decimal percentage
/// above 0 and at most 100, as JavaScript writes a number
/// (`^(?:100|[1-9][0-9]?(?:\.[0-9]*[1-9])?|0\.[0-9]*[1-9])%$`, Go's
/// `columnWidth`).
pub fn valid_column_width(width: &str) -> bool {
    let Some(number) = width.strip_suffix('%') else {
        return false;
    };
    if number == "100" {
        return true;
    }
    let (whole, fraction) = match number.split_once('.') {
        Some((whole, fraction)) => (whole, Some(fraction)),
        None => (number, None),
    };
    let whole = match whole.as_bytes() {
        [b'0'] => fraction.is_some(),
        [b'1'..=b'9'] | [b'1'..=b'9', b'0'..=b'9'] => true,
        _ => false,
    };
    whole
        && fraction.is_none_or(|fraction| {
            fraction.bytes().all(|b| b.is_ascii_digit())
                && fraction.bytes().last().is_some_and(|b| b != b'0')
        })
}

/// Go's `validateColumnWidth`: a column's one optional `width`.
fn validate_column_width(node: &Node) -> Check {
    match node.get("width") {
        None => Ok(()),
        Some(Value::String(width)) if valid_column_width(width) => Ok(()),
        Some(_) => fail("column width must be a percentage above 0 and at most 100"),
    }
}

/// The text marks Plate draws straight into a style.
pub const STYLE_MARKS: [&str; 4] = ["color", "backgroundColor", "fontSize", "fontFamily"];

/// A text mark's or a list's style value (Epo Q380): no `;` and no control
/// character, as it goes into a style as written; any other value a browser
/// writes stays accepted (Go's `validateStyleValue`).
pub fn style_value(value: &str) -> bool {
    !value
        .chars()
        .any(|c| c == ';' || c < '\u{20}' || c == '\u{7f}')
}

fn validate_style_value(node: &Node, key: &str) -> Check {
    match node.get(key) {
        None | Some(Value::Null) => Ok(()),
        Some(Value::String(value)) if style_value(value) => Ok(()),
        Some(_) => fail(format!("{key} may hold no semicolon or control character")),
    }
}

/// A table's column size or left margin as Plate's table resizing writes it:
/// px as a finite number of 0 or more (Go's `tableSize`).
pub fn table_size(size: f64) -> bool {
    size.is_finite() && size >= 0.0
}

/// Go's `validateTableSizes`: a table's column sizes (each a size or empty,
/// null) and left margin.
fn validate_table_sizes(node: &Node) -> Check {
    let size = |value: &Value| value.as_f64().is_some_and(table_size);
    if let Some(sizes) = node.get("colSizes")
        && !sizes
            .as_array()
            .is_some_and(|sizes| sizes.iter().all(|s| s.is_null() || size(s)))
    {
        return fail("table colSizes must be a list of sizes");
    }
    if node.get("marginLeft").is_some_and(|margin| !size(margin)) {
        return fail("table marginLeft must be a size");
    }
    Ok(())
}

/// `validateMediaWidth` (plate-2 3a87184d): the one optional `width` of a
/// resizable block (image, YouTube video, Mermaid, chart, graph).
fn validate_width(node: &Node) -> Check {
    let valid = match node.get("width") {
        None => true,
        Some(Value::String(width)) => valid_width(width),
        Some(_) => false,
    };
    if valid {
        Ok(())
    } else {
        fail(format!(
            "width must be a whole percentage from {MEDIA_WIDTH_MIN} to {MEDIA_WIDTH_MAX}"
        ))
    }
}

/// A YouTube video id: 11 characters of `[A-Za-z0-9_-]`.
pub fn youtube_id(id: &str) -> bool {
    id.len() == 11
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// A chart, plot or graph node's `block` as a writer outside a room sends it
/// (an agent's edit, the content API): a question block of the node's type,
/// valid as a question block, a graph drawn from its own SVG.
pub fn figure_block(kind: &str, block: &Value) -> Check {
    figure_block_in(kind, block, false)
}

/// [figure_block] as a room holds it, repaired: it may also have no series,
/// and a pie or stacked chart no positive total (`questions::live_block`,
/// Epo 2026-10-18). [assert_canonical] checks room documents with it.
pub fn live_figure_block(kind: &str, block: &Value) -> Check {
    figure_block_in(kind, block, true)
}

fn figure_block_in(kind: &str, block: &Value, live: bool) -> Check {
    let typed = block
        .as_object()
        .is_some_and(|b| b.get("type").and_then(Value::as_str) == Some(kind));
    if !typed {
        return fail("embed block type must match node type");
    }
    let parsed = if live {
        questions::live_block(block)
    } else {
        questions::block(block)
    }
    .map_err(ValidationError)?;
    parsed.description_fits(false).map_err(ValidationError)?;
    Ok(())
}

/// "chart, plot and graph": the catalog's figure elements (one question
/// block under `block`), as Go's messages name them.
fn figures() -> String {
    let names: Vec<&str> = catalog::ELEMENTS
        .iter()
        .filter(|element| element.index == catalog::Index::Figure)
        .map(|element| element.name)
        .collect();
    match names.split_last() {
        Some((last, rest)) if !rest.is_empty() => format!("{} and {last}", rest.join(", ")),
        _ => names.concat(),
    }
}

fn validate_embed(node: &Node, kind: &str, depth: usize) -> Check {
    if depth != 0 {
        return fail(format!("{} embeds must be top-level blocks", figures()));
    }
    require_id(node)?;
    if !empty_leaf(&children(node)) {
        return fail(format!("{} embeds require one empty text leaf", figures()));
    }
    let block = node.get("block").unwrap_or(&Value::Null);
    let typed = block
        .as_object()
        .is_some_and(|b| b.get("type").and_then(Value::as_str) == Some(kind));
    if !typed {
        return fail("embed block type must match node type");
    }
    if node
        .keys()
        .any(|k| !matches!(k.as_str(), "id" | "type" | "block" | "children" | "width"))
    {
        return fail("unexpected embed field");
    }
    validate_width(node)?;
    live_figure_block(kind, block)
}

fn validate_html_embed(node: &Node, depth: usize) -> Check {
    if depth != 0 {
        return fail("interactive blocks must be top-level blocks");
    }
    require_id(node)?;
    if !empty_leaf(&children(node)) {
        return fail("interactive blocks require one empty text leaf");
    }
    let Some(html) = node.get("html").and_then(Value::as_str) else {
        return fail("interactive html must be a string");
    };
    if html.len() > HTML_EMBED_MAX_BYTES {
        return fail(format!(
            "interactive html is {} bytes, over {HTML_EMBED_MAX_BYTES}",
            html.len()
        ));
    }
    match node.get("caption") {
        Some(Value::String(caption)) if caption.chars().count() > BLOCK_CAPTION_MAX => {
            return fail(format!(
                "interactive caption is over {BLOCK_CAPTION_MAX} characters"
            ));
        }
        Some(caption) if !caption.is_string() => {
            return fail("interactive caption must be a string");
        }
        _ => {}
    }
    for key in node.keys() {
        if !matches!(
            key.as_str(),
            "id" | "type" | "html" | "caption" | "children"
        ) {
            return fail(format!("unexpected interactive field {key}"));
        }
    }
    Ok(())
}

fn validate_material_ref(node: &Node) -> Check {
    require_id(node)?;
    // The block names its row. An imported fence becomes one before it enters
    // a note: its body holds the answer keys, and a note reaches every reader
    // (live-items REVIEW5), so a reference never carries `pending`.
    let Some(material_id) = node.get("materialId").and_then(Value::as_str) else {
        return fail("materialId is required");
    };
    if js_trim(material_id).is_empty() {
        return fail("materialId is required");
    }
    if carries(node, "pending") {
        return fail("material reference carries an imported fence body");
    }
    // The catalog's item kinds (Go's `refKinds`).
    let item = node
        .get("refKind")
        .and_then(Value::as_str)
        .and_then(catalog::material_kind)
        .is_some_and(|kind| kind.item);
    if !item {
        return fail("refKind must be quiz or flashcards");
    }
    let leaves = children(node);
    if leaves.len() != 1 || leaves[0].get("text") != Some(&Value::String(String::new())) {
        return fail("material reference carries one empty text leaf");
    }
    Ok(())
}

fn validate_node(node: &Node, depth: usize, policy: &Policy) -> Check {
    if depth > DEPTH_CEILING {
        return fail("document nesting is too deep to decode");
    }
    for key in node.keys() {
        if key == "suggestion" || key.starts_with("suggestion_") {
            return fail(format!(
                "obsolete suggestion property {} is not allowed",
                crate::json::stringify(&Value::String(key.clone()))
            ));
        }
    }
    if node.contains_key("text") {
        if !node["text"].is_string() {
            return fail("text leaf must contain a string");
        }
        if node.contains_key("children") {
            return fail("text leaf cannot contain children");
        }
        for key in STYLE_MARKS {
            validate_style_value(node, key)?;
        }
        return Ok(());
    }
    let kind = match node.get("type").and_then(Value::as_str) {
        Some(kind) if !js_trim(kind).is_empty() => kind,
        _ => return fail("element type is required"),
    };
    let list = match node.get("children") {
        Some(Value::Array(list)) if !list.is_empty() => list,
        _ => return fail("element children must be a non-empty array"),
    };
    for (index, child) in list.iter().enumerate() {
        let Some(child) = child.as_object() else {
            return fail(format!("children[{index}] must be an object"));
        };
        validate_node(child, depth + 1, policy)?;
    }
    if !has_text_descendant(node) {
        return fail("element must contain a text descendant");
    }
    // Any block's indent (lists, indented paragraphs) is a number that stops
    // at the catalog's LIST_INDENT_MAX (Epo 2026-10-18); Plate draws it as a
    // class and a margin.
    match node.get("indent") {
        None | Some(Value::Null) => {}
        Some(Value::Number(indent)) => {
            if indent.as_f64().is_some_and(|i| i > LIST_INDENT_MAX as f64) {
                return fail(format!("indent is over {LIST_INDENT_MAX} levels"));
            }
        }
        Some(_) => return fail("indent must be a number"),
    }
    validate_style_value(node, "listStyleType")?;
    // A type the catalog does not list is refused by the placement walk
    // (`placement`), as Go's `validateKind` refuses it.
    let Some(element) = catalog::element(kind) else {
        return Ok(());
    };
    validate_element(node, kind, depth, policy)?;
    validate_catalog_keys(node, element, depth)
}

/// The embed catalog's key rules for an element it lists, after the
/// element's own checks (Go's `validateCatalogKeys`): top-level placement,
/// required keys, keys it never carries (null counts as absent), its closed
/// field set, and a void element's one empty text leaf (marks allowed: a
/// mention is a markable void; Epo 2026-10-18).
fn validate_catalog_keys(node: &Node, element: &catalog::Element, depth: usize) -> Check {
    let name = element.name;
    if element.top_level && depth != 0 {
        return fail(format!("{name} must be a top-level block"));
    }
    for key in element.required {
        if node.get(*key).is_none_or(Value::is_null) {
            return fail(format!("{name} requires {key}"));
        }
    }
    for key in element.forbidden {
        if carries(node, key) {
            return fail(format!("{name} cannot carry {key}"));
        }
    }
    if let Some(fields) = element.fields
        && let Some(key) = node.keys().find(|key| !fields.contains(&key.as_str()))
    {
        return fail(format!("unexpected {name} field {key}"));
    }
    if element.void {
        let leaves = children(node);
        if leaves.len() != 1 || leaves[0].get("text") != Some(&Value::String(String::new())) {
            return fail(format!("{name} holds one empty text leaf"));
        }
    }
    Ok(())
}

/// One element's own values (Go's `validateElement`).
fn validate_element(node: &Node, kind: &str, depth: usize, policy: &Policy) -> Check {
    match kind {
        "quiz" => validate_quiz(node),
        "chart" | "plot" | "graph" => validate_embed(node, kind, depth),
        "quiz_question" => validate_quiz_question(node, policy),
        HTML_EMBED_TYPE => validate_html_embed(node, depth),
        crate::table_view::TYPE => {
            require_id(node)?;
            crate::table_view::block(node.get("block").unwrap_or(&Value::Null))
                .map_err(ValidationError)
        }
        _ if TEXT_ELEMENTS.contains(&kind) => validate_text_element(node),
        "flashcards" => validate_flashcards(node),
        "flashcard" => validate_flashcard(node),
        "mermaid" => validate_diagram(node),
        "img" => {
            validate_media(node, kind)?;
            validate_width(node)
        }
        "audio" => validate_media(node, kind),
        "column" => validate_column_width(node),
        "table" => validate_table_sizes(node),
        MATERIAL_REF_TYPE => validate_material_ref(node),
        FILM_TYPE => {
            if node
                .get("fileId")
                .and_then(Value::as_str)
                .is_none_or(|id| js_trim(id).is_empty())
            {
                return fail("fileId is required");
            }
            for key in ["transparent", "hideControls"] {
                if node.get(key).is_some_and(|value| !value.is_boolean()) {
                    return fail(format!("{key} must be a boolean"));
                }
            }
            validate_width(node)
        }
        "video" => {
            if node.get("provider").and_then(Value::as_str) != Some("youtube") {
                return fail("video provider must be youtube");
            }
            if !node
                .get("videoId")
                .and_then(Value::as_str)
                .is_some_and(youtube_id)
            {
                return fail("videoId must be a valid YouTube video ID");
            }
            for key in ["assetId", "url", "src"] {
                if carries(node, key) {
                    return fail(format!("YouTube video cannot contain {key}"));
                }
            }
            validate_width(node)
        }
        _ => Ok(()),
    }
}

fn contains_type(nodes: &[&Node], kind: &str) -> bool {
    nodes.iter().any(|n| {
        n.get("type").and_then(Value::as_str) == Some(kind) || contains_type(&children(n), kind)
    })
}

/// Every element is one the embed catalog lists, in a material kind it lists
/// for it (Go's `validateKind`): study blocks live in their own rows, so a
/// note holds a quiz or a set only through a reference, and only a note holds
/// a reference. Refuses the first element in document order that is not.
fn placement(nodes: &[&Node], kind: &str) -> Check {
    for node in nodes {
        if let Some(name) = node.get("type").and_then(Value::as_str) {
            match catalog::element(name) {
                None => {
                    return fail(format!(
                        "unknown element type {}",
                        stringify(node.get("type"))
                    ));
                }
                Some(element) if !element.materials.contains(&kind) => {
                    return fail(format!("a {kind} cannot hold a {name} block"));
                }
                Some(_) => {}
            }
        }
        placement(&children(node), kind)?;
    }
    Ok(())
}

/// `assertCanonicalMaterialValue(value, kind)`.
pub fn assert_canonical(value: &[Value], kind: &str) -> Check {
    assert_canonical_with(value, kind, &Policy::quiz())
}

/// One count or text length of a document a merge may take past its cap: its
/// place (a block id and field), its value, its cap and how a refusal names it.
struct Measure {
    /// The block (or card) it belongs to: none for the document's counts.
    block: String,
    field: String,
    value: usize,
    cap: usize,
    what: &'static str,
}

/// The [Measure]s of a document's value: its interactive blocks and table
/// views, each table view's lists, each Mermaid source, each figure's lists,
/// a set's cards and each flashcard's faces.
fn measures(value: &[Value]) -> Vec<Measure> {
    let mut out = Vec::new();
    let mut count = |block: &str, field: String, value: usize, cap: usize, what: &'static str| {
        out.push(Measure {
            block: block.to_owned(),
            field,
            value,
            cap,
            what,
        });
    };
    let length = |value: Option<&Value>| value.and_then(Value::as_array).map_or(0, Vec::len);
    let (mut embeds, mut table_views) = (0, 0);
    let mut stack: Vec<&Node> = value.iter().filter_map(Value::as_object).collect();
    while let Some(node) = stack.pop() {
        let id = node.get("id").and_then(Value::as_str).unwrap_or_default();
        let block = node.get("block");
        let field = |key: &str| block.and_then(|block| block.get(key));
        match node.get("type").and_then(Value::as_str).unwrap_or_default() {
            HTML_EMBED_TYPE => embeds += 1,
            crate::table_view::TYPE => {
                table_views += 1;
                for (key, cap, what) in [
                    (
                        "columns",
                        catalog::TABLE_VIEW_COLUMNS_MAX,
                        "table view columns",
                    ),
                    ("rows", catalog::TABLE_VIEW_ROWS_MAX, "table view rows"),
                    (
                        "views",
                        catalog::TABLE_VIEW_VIEWS_MAX,
                        "views in a table view",
                    ),
                ] {
                    count(id, key.into(), length(field(key)), cap, what);
                }
                for column in field("columns")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                {
                    let column_id = column.get("id").and_then(Value::as_str).unwrap_or_default();
                    count(
                        id,
                        format!("{column_id}/options"),
                        length(column.get("options")),
                        catalog::TABLE_VIEW_OPTIONS_MAX,
                        "column options",
                    );
                }
            }
            "mermaid" => count(
                id,
                "source".into(),
                node.get("source")
                    .and_then(Value::as_str)
                    .map_or(0, |source| crate::plate::utf16_len(source) as usize),
                MERMAID_SOURCE_MAX,
                "diagram source characters",
            ),
            "chart" => {
                count(
                    id,
                    "series".into(),
                    length(field("series")),
                    catalog::QUESTION_CHART_SERIES_MAX,
                    "chart series",
                );
                count(
                    id,
                    "labels".into(),
                    length(field("labels")),
                    catalog::QUESTION_CHART_LABELS_MAX,
                    "chart labels",
                );
            }
            "graph" => count(
                id,
                "elements".into(),
                length(field("elements")),
                catalog::QUESTION_GRAPH_ELEMENTS_MAX,
                "graph elements",
            ),
            "flashcards" => count(
                id,
                "cards".into(),
                children(node).len(),
                CARD_COUNT_MAX,
                "flashcards",
            ),
            "flashcard" => {
                let faces = children(node);
                for (face, cap, what) in [
                    (0, CARD_FRONT_MAX, "flashcard front characters"),
                    (1, CARD_BACK_MAX, "flashcard back characters"),
                ] {
                    if let Some(face) = faces.get(face) {
                        count(id, face_at(face).into(), text_chars(face), cap, what);
                    }
                }
            }
            _ => {}
        }
        stack.extend(children(node));
    }
    count(
        "",
        "embeds".into(),
        embeds,
        HTML_EMBED_MAX_COUNT,
        "interactive blocks",
    );
    count(
        "",
        "table views".into(),
        table_views,
        TABLE_VIEW_MAX_COUNT,
        "table views",
    );
    out
}

/// A flashcard face's place on its card.
fn face_at(face: &Node) -> &str {
    face.get("type").and_then(Value::as_str).unwrap_or_default()
}

/// A server writer's edit (an agent's, the content save API) against the
/// document it changed (`before`): no count or text a merge may take past its
/// cap grows past it, as an editor stops there (Epo 2026-11-22, "Yes, A
/// everywhere"); one a merge already took past it may stay or shrink.
/// `rewrites`: a replacement block's id to the block it rewrites
/// ([crate::edit::EditOutcome::rewrites]), compared with what that one held.
/// [assert_canonical] holds them to twice their caps.
pub fn check_written(
    before: &[Value],
    after: &[Value],
    rewrites: &std::collections::HashMap<String, String>,
) -> Check {
    let held: std::collections::HashMap<(String, String), usize> = measures(before)
        .into_iter()
        .map(|measure| ((measure.block, measure.field), measure.value))
        .collect();
    for measure in measures(after) {
        let block = rewrites.get(&measure.block).unwrap_or(&measure.block);
        let was = held
            .get(&(block.clone(), measure.field.clone()))
            .copied()
            .unwrap_or(0);
        if measure.value > measure.cap && measure.value > was {
            return fail(format!(
                "{} {} over {}",
                measure.value, measure.what, measure.cap
            ));
        }
    }
    Ok(())
}

#[derive(Default)]
struct BlockCounts {
    embeds: usize,
    table_views: usize,
}

impl BlockCounts {
    fn add(&mut self, node: &Node) {
        match node.get("type").and_then(Value::as_str) {
            Some(HTML_EMBED_TYPE) => self.embeds += 1,
            Some(crate::table_view::TYPE) => self.table_views += 1,
            _ => {}
        }
    }

    fn check(self) -> Check {
        // Two people inserting at once may pass a count's cap, up to twice it.
        let Self {
            embeds,
            table_views,
        } = self;
        let most = merged_cap(HTML_EMBED_MAX_COUNT);
        if embeds > most {
            return fail(format!("{embeds} interactive blocks over {most}"));
        }
        let most = merged_cap(TABLE_VIEW_MAX_COUNT);
        if table_views > most {
            return fail(format!("{table_views} table views over {most}"));
        }
        Ok(())
    }
}

fn top_level_id(node: &Node, index: usize) -> Result<&str, ValidationError> {
    match node.get("id").and_then(Value::as_str).map(js_trim) {
        Some(id) if !id.is_empty() => Ok(id),
        _ => fail(format!("value[{index}].id is required")),
    }
}

/// A note has no required element, and placement excludes quiz questions at
/// every depth. Only block counts and trimmed IDs span its top-level nodes.
/// Keep one projected block live alongside the Yrs tree and the root delta.
fn valid_note(txn: &impl yrs::ReadTxn) -> Result<bool, plate::ProjectionError> {
    let nodes = plate::root_nodes(txn)?;
    let mut ids = HashSet::with_capacity(nodes.len());
    let mut counts = BlockCounts::default();
    let policy = Policy::quiz();
    for (index, value) in nodes.enumerate() {
        let value = value?;
        let Some(node) = value.as_object() else {
            return Ok(false);
        };
        let Ok(id) = top_level_id(node, index) else {
            return Ok(false);
        };
        if !ids.insert(id.to_owned())
            || validate_node(node, 0, &policy).is_err()
            || placement(&[node], "note").is_err()
        {
            return Ok(false);
        }
        counts.add(node);
    }
    Ok(counts.check().is_ok())
}

/// Room load check after the separate imported-fence guard. On a possible
/// refusal, use the full validator to preserve its error priority, including
/// a projection error in a later block taking precedence over an invalid ID.
pub fn assert_stored(txn: &impl yrs::ReadTxn, kind: &str) -> Result<(), String> {
    if kind == "note" && valid_note(txn).map_err(|error| error.to_string())? {
        return Ok(());
    }
    let value = plate::value(txn).map_err(|error| error.to_string())?;
    assert_canonical(&value, kind).map_err(|error| error.to_string())
}

/// [assert_canonical] with the quiz figure host given.
pub fn assert_canonical_with(value: &[Value], kind: &str, policy: &Policy) -> Check {
    if value.is_empty() {
        return fail("value must be a non-empty array");
    }
    let mut counts = BlockCounts::default();
    let mut nodes = Vec::with_capacity(value.len());
    for (index, node) in value.iter().enumerate() {
        let Some(node) = node.as_object() else {
            return fail(format!("value[{index}] must be an object"));
        };
        validate_node(node, 0, policy)?;
        counts.add(node);
        nodes.push(node);
    }
    counts.check()?;

    let mut found: Vec<&Map<String, Value>> = Vec::new();
    fn collect<'a>(node: &'a Node, out: &mut Vec<&'a Map<String, Value>>) {
        if node.get("type").and_then(Value::as_str) == Some("quiz_question")
            && let Some(question) = node.get("question").and_then(Value::as_object)
        {
            out.push(question);
        }
        for child in children(node) {
            collect(child, out);
        }
    }
    for node in &nodes {
        collect(node, &mut found);
    }
    // Every quiz_question passed validateQuestion above: parts are objects
    // with an answer object each.
    let parts: Vec<&Map<String, Value>> = found
        .iter()
        .flat_map(|q| {
            q.get("parts")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
        })
        .filter_map(Value::as_object)
        .collect();
    let open = parts
        .iter()
        .filter(|p| {
            p.get("answer")
                .and_then(|a| a.get("type"))
                .and_then(Value::as_str)
                == Some("open")
        })
        .count();
    questions::assert_quiz_bounds(parts.len(), open).map_err(ValidationError)?;
    let mut question_ids = IdSet::default();
    let mut part_ids = IdSet::default();
    for question in &found {
        if question_ids.repeat(question.get("id")) {
            return fail("duplicate question id");
        }
        for part in question
            .get("parts")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
        {
            if part_ids.repeat(part.get("id")) {
                return fail("duplicate part id");
            }
        }
    }

    let mut top_level = HashSet::new();
    for (index, node) in nodes.iter().enumerate() {
        let id = top_level_id(node, index)?;
        if !top_level.insert(id) {
            return fail(format!(
                "value[{index}].id {} is duplicated",
                crate::json::stringify(&Value::String(id.into()))
            ));
        }
    }

    let Some(material) = catalog::material_kind(kind) else {
        return fail(format!(
            "unknown material kind {}",
            crate::json::stringify(&Value::String(kind.into()))
        ));
    };
    placement(&nodes, kind)?;
    if let Some(required) = material.requires
        && !contains_type(&nodes, required)
    {
        return fail(format!("{kind} element is required"));
    }
    Ok(())
}
