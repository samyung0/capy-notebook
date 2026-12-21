//! Question and embed-block validation (`collaboration/src/questions.ts`, a
//! zod schema plus checks; Go `internal/questions` keeps the same contract and
//! the shared fixtures in `server/internal/questions/testdata` exercise all
//! three). Values are JSON as stored; strings are measured as JS measures them
//! (`length` in UTF-16 units, `[...value].length` in code points, `trim()`
//! with the ECMAScript whitespace set).
//!
//! Where the TS raises a zod error, this returns its own message: callers only
//! show it. The checks after the schema keep the TS messages.

use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;

use regex::Regex;
use serde_json::{Map, Value};

use crate::limits::merged_cap;
use crate::server_drawn;

// The question bounds every validator shares, from the embed catalog
// (Go `fieldlimits.QuestionBounds`).
pub use crate::catalog::{
    QUESTION_ANSWERS_MAX, QUESTION_ASSET_URL_MAX, QUESTION_BLOCKS_MAX, QUESTION_CANVASES_MAX,
    QUESTION_CHART_LABEL_MAX, QUESTION_CHART_LABELS_MAX, QUESTION_CHART_SERIES_MAX,
    QUESTION_CHART_SERIES_NAME_MAX, QUESTION_CHART_TITLE_MAX, QUESTION_CHART_VALUE_MAX,
    QUESTION_DESCRIPTION_MAX, QUESTION_GRAPH_DIMENSION_MAX, QUESTION_GRAPH_DIMENSION_MIN,
    QUESTION_GRAPH_ELEMENTS_MAX, QUESTION_GRAPH_EXPRESSION_MAX, QUESTION_GRAPH_LABEL_MAX,
    QUESTION_GRAPH_LABEL_OFFSET_MAX, QUESTION_GRAPH_LATEX_MAX, QUESTION_GRAPH_NAME_MAX,
    QUESTION_GRAPH_PATH_MAX, QUESTION_GRAPH_POLYGON_MAX, QUESTION_GRAPH_TEXT_SIZE_MAX,
    QUESTION_GRAPH_TEXT_SIZE_MIN, QUESTION_ID_MAX, QUESTION_IMAGE_DIMENSION_MAX,
    QUESTION_IMAGES_MAX, QUESTION_MARK_ITEM_MAX, QUESTION_MARKS_MAX, QUESTION_MARKSCHEME_MAX,
    QUESTION_METADATA_MAX, QUESTION_PARTS_MAX, QUESTION_PLOT_LABEL_MAX, QUESTION_PLOT_MARKS_MAX,
    QUESTION_PLOT_POINTS_MAX, QUESTION_PLOT_SERIES_MAX, QUESTION_PLOT_TITLE_MAX,
    QUESTION_TABLE_COLUMNS_MAX, QUESTION_TABLE_ROWS_MAX, QUESTION_TEXT_MAX, QUESTION_TOPICS_MAX,
    QUESTION_UNIT_MAX, QUIZ_MARKSCHEME_MAX, QUIZ_OPEN_ANSWER_MAX, QUIZ_OPEN_PARTS_MAX,
    QUIZ_PARTS_MAX, QUIZ_QUESTION_PARTS_MAX,
};

/// `QuestionPolicy`, plus the host a quiz figure may link: the TS reads
/// `process.env.BANK_ASSETS_URL` there (Go's QuizBankAssetsURL).
#[derive(Debug, Clone, Default)]
pub struct Policy {
    pub bank: bool,
    pub bank_assets_url: Option<String>,
    pub snapshot: bool,
    pub quiz_assets_url: Option<String>,
}

impl Policy {
    /// A quiz question's policy, the host read from `BANK_ASSETS_URL` per
    /// call as the Node server reads it.
    pub fn quiz() -> Self {
        Policy {
            quiz_assets_url: std::env::var("BANK_ASSETS_URL").ok(),
            ..Policy::default()
        }
    }

    fn figure_host(&self) -> Option<&str> {
        if self.bank {
            self.bank_assets_url.as_deref()
        } else {
            self.quiz_assets_url.as_deref()
        }
        .filter(|host| !host.is_empty())
    }

    /// Whether a figure's `{url}` (an image's or a graph's) is one this
    /// policy keeps: hosted under its figure host. Live quiz rooms admit the
    /// same links a stored question keeps.
    pub fn hosted(&self, url: &str) -> bool {
        hosted_asset(js_trim(url), self.figure_host())
    }

    /// A count or text length a live quiz's merges can pass, as this policy
    /// takes it (Epo 2026-11-22, "Yes, A everywhere"): twice the cap
    /// ([merged_cap]) for quizzes, notes and attempt snapshots; the bank's
    /// questions, which no room merges, at the cap.
    pub fn held(&self, cap: usize) -> usize {
        if self.bank { cap } else { merged_cap(cap) }
    }
}

type Check = Result<(), String>;

fn fail<T>(message: impl Into<String>) -> Result<T, String> {
    Err(message.into())
}

/* ------------------------------------------------------------- JS strings */

/// ECMAScript `String.prototype.trim` whitespace: WhiteSpace and
/// LineTerminator code points.
pub fn js_whitespace(c: char) -> bool {
    matches!(
        c,
        '\t' | '\n' | '\u{b}' | '\u{c}' | '\r' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'
            ..='\u{200a}'
                | '\u{2028}'
                | '\u{2029}'
                | '\u{202f}'
                | '\u{205f}'
                | '\u{3000}'
                | '\u{feff}'
    )
}

pub fn js_trim(text: &str) -> &str {
    text.trim_matches(js_whitespace)
}

/// `value.length`.
fn utf16_len(text: &str) -> usize {
    text.encode_utf16().count()
}

/// `[...value].length`.
fn code_points(text: &str) -> usize {
    text.chars().count()
}

/// JS `\s` as a regex class body.
const WS: &str = r"\t\n\x0B\x0C\r \u{a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}";

fn js_regex(pattern: &str) -> Regex {
    Regex::new(
        &pattern
            .replace(r"\s", &format!("[{WS}]"))
            .replace(r"\S", &format!("[^{WS}]")),
    )
    .expect("valid regex")
}

/* ------------------------------------------------------------ primitives */

fn object<'a>(value: &'a Value, what: &str) -> Result<&'a Map<String, Value>, String> {
    value
        .as_object()
        .ok_or_else(|| format!("{what}: expected an object"))
}

/// A strict object: every required key present, nothing outside the lists.
fn strict(map: &Map<String, Value>, what: &str, required: &[&str], optional: &[&str]) -> Check {
    for key in required {
        if !map.contains_key(*key) {
            return fail(format!("{what}: {key} is required"));
        }
    }
    for key in map.keys() {
        if !required.contains(&key.as_str()) && !optional.contains(&key.as_str()) {
            return fail(format!("{what}: unrecognized key {key}"));
        }
    }
    Ok(())
}

fn present<'a>(map: &'a Map<String, Value>, key: &str) -> Option<&'a Value> {
    map.get(key)
}

/// `text`: trimmed, non-empty, at most `max` code points (QUESTION_TEXT_MAX,
/// a live quiz's twice it: `Policy::held`).
fn text(value: &Value, what: &str, max: usize) -> Result<String, String> {
    let Some(raw) = value.as_str() else {
        return fail(format!("{what}: expected a string"));
    };
    let trimmed = js_trim(raw);
    if utf16_len(trimmed) < 1 {
        return fail(format!("{what}: too short"));
    }
    if code_points(trimmed) > max {
        return fail(format!("{what}: Text is too long."));
    }
    Ok(trimmed.to_owned())
}

/// `identifier`.
pub fn identifier(value: &Value, what: &str) -> Result<String, String> {
    let Some(raw) = value.as_str() else {
        return fail(format!("{what}: expected a string"));
    };
    if utf16_len(raw) < 1 || js_trim(raw).is_empty() {
        return fail(format!("{what}: An ID is required."));
    }
    if code_points(raw) > QUESTION_ID_MAX {
        return fail(format!("{what}: Text is too long."));
    }
    Ok(raw.to_owned())
}

/// `meta`: a string of at most QUESTION_METADATA_MAX UTF-16 units.
fn meta(value: &Value, what: &str) -> Check {
    match value.as_str() {
        Some(raw) if utf16_len(raw) <= QUESTION_METADATA_MAX => Ok(()),
        Some(_) => fail(format!("{what}: too long")),
        None => fail(format!("{what}: expected a string")),
    }
}

/// Plain text, including empty strings and whitespace: at most
/// `max` code points, as Go counts them.
fn bounded_text(value: &Value, max: usize, what: &str) -> Check {
    match value.as_str() {
        Some(raw) if code_points(raw) <= max => Ok(()),
        Some(_) => fail(format!("{what}: too long")),
        None => fail(format!("{what}: expected a string")),
    }
}

/// A chart value: a finite number within ±QUESTION_CHART_VALUE_MAX.
pub(crate) fn chart_value(value: &Value, what: &str) -> Result<f64, String> {
    let n = number(value, what)?;
    // 1e12 is exact as an f64.
    #[allow(clippy::cast_precision_loss)]
    if n.abs() > QUESTION_CHART_VALUE_MAX as f64 {
        return fail(format!("{what}: value out of range"));
    }
    Ok(n)
}

/// A graph's point name or angle label: at most QUESTION_GRAPH_NAME_MAX code
/// points, as Go counts them.
fn graph_name(value: &Value, what: &str) -> Check {
    match value.as_str() {
        Some(raw) if code_points(raw) <= QUESTION_GRAPH_NAME_MAX => Ok(()),
        Some(_) => fail(format!("{what}: too long")),
        None => fail(format!("{what}: expected a string")),
    }
}

fn optional<F: FnOnce(&Value) -> Check>(map: &Map<String, Value>, key: &str, check: F) -> Check {
    match present(map, key) {
        Some(value) => check(value),
        None => Ok(()),
    }
}

fn number(value: &Value, what: &str) -> Result<f64, String> {
    value
        .as_f64()
        .filter(|n| n.is_finite())
        .ok_or_else(|| format!("{what}: expected a number"))
}

/// `z.number().int()`: a safe integer.
fn integer(value: &Value, what: &str) -> Result<f64, String> {
    let n = number(value, what)?;
    if n.fract() != 0.0 || n.abs() > 9_007_199_254_740_991.0 {
        return fail(format!("{what}: expected an integer"));
    }
    Ok(n)
}

fn index(value: &Value, what: &str) -> Result<f64, String> {
    let n = integer(value, what)?;
    if n < 0.0 {
        return fail(format!("{what}: expected a nonnegative integer"));
    }
    Ok(n)
}

/// A segment's hatch marks or an angle's arcs: 1 to 3, equal counts marking
/// equal sides or angles.
fn one_to_three(value: &Value, what: &str, key: &str) -> Check {
    if (1.0..=3.0).contains(&integer(value, what)?) {
        Ok(())
    } else {
        fail(format!("{what}: {key} out of range"))
    }
}

fn boolean(value: &Value, what: &str) -> Check {
    if value.is_boolean() {
        Ok(())
    } else {
        fail(format!("{what}: expected a boolean"))
    }
}

fn one_of<'a>(value: &'a Value, what: &str, options: &[&str]) -> Result<&'a str, String> {
    match value.as_str() {
        Some(v) if options.contains(&v) => Ok(v),
        _ => fail(format!("{what}: expected one of {options:?}")),
    }
}

fn array<'a>(value: &'a Value, what: &str, min: usize, max: usize) -> Result<&'a [Value], String> {
    let Some(items) = value.as_array() else {
        return fail(format!("{what}: expected an array"));
    };
    if items.len() < min {
        return fail(format!("{what}: too few items"));
    }
    if items.len() > max {
        return fail(format!("{what}: too many items"));
    }
    Ok(items)
}

/// `list`: 1..=QUESTION_ANSWERS_MAX texts (a live quiz's twice it).
fn list(value: &Value, what: &str, min: usize, policy: &Policy) -> Result<Vec<String>, String> {
    let max = policy.held(QUESTION_TEXT_MAX);
    array(value, what, min, policy.held(QUESTION_ANSWERS_MAX))?
        .iter()
        .map(|item| text(item, what, max))
        .collect()
}

fn coords(value: &Value, what: &str) -> Check {
    let items = array(value, what, 2, 2)?;
    for item in items {
        number(item, what)?;
    }
    Ok(())
}

/// A graph's width and height: whole pixels within the graph bounds, past
/// image_size's whole-pixel check.
fn graph_size(map: &Map<String, Value>, what: &str) -> Check {
    for key in ["height", "width"] {
        let n = integer(&map[key], what)?;
        if !(QUESTION_GRAPH_DIMENSION_MIN..=QUESTION_GRAPH_DIMENSION_MAX).contains(&n) {
            return fail(format!("{what}: {key} out of range"));
        }
    }
    Ok(())
}

fn image_size(map: &Map<String, Value>, what: &str) -> Check {
    for key in ["height", "width"] {
        let n = integer(&map[key], what)?;
        if !(1.0..=QUESTION_IMAGE_DIMENSION_MAX).contains(&n) {
            return fail(format!("{what}: {key} out of range"));
        }
    }
    Ok(())
}

fn style(map: &Map<String, Value>, what: &str) -> Check {
    optional(map, "dash", |v| {
        if v == "dotted" {
            Ok(())
        } else {
            boolean(v, what)
        }
    })?;
    optional(map, "weight", |v| one_to_three(v, what, "weight"))?;
    optional(map, "hidden", |v| boolean(v, what))
}

/// A label's or formula's text size: whole pixels within the graph's range.
fn text_size(value: &Value, what: &str) -> Check {
    let n = integer(value, what)?;
    if !(QUESTION_GRAPH_TEXT_SIZE_MIN as f64..=QUESTION_GRAPH_TEXT_SIZE_MAX as f64).contains(&n) {
        return fail(format!("{what}: size out of range"));
    }
    Ok(())
}

/// A stroke's or curve's points: one while a stroke is drawn on the canvas
/// plane, at most QUESTION_GRAPH_PATH_MAX.
fn path_points(value: &Value, what: &str) -> Result<usize, String> {
    let points = array(value, what, 1, QUESTION_GRAPH_PATH_MAX)?;
    for point in points {
        coords(point, what)?;
    }
    Ok(points.len())
}

/// `z.url().max(QUESTION_ASSET_URL_MAX)`: a WHATWG URL after trimming.
fn url(value: &Value, what: &str) -> Result<String, String> {
    let Some(raw) = value.as_str() else {
        return fail(format!("{what}: expected a string"));
    };
    let trimmed = js_trim(raw);
    if url::Url::parse(trimmed).is_err() {
        return fail(format!("{what}: Invalid URL"));
    }
    if utf16_len(trimmed) > QUESTION_ASSET_URL_MAX {
        return fail(format!("{what}: too long"));
    }
    Ok(trimmed.to_owned())
}

/* ------------------------------------------------------------- patterns */

static QUANTITY: LazyLock<Regex> = LazyLock::new(|| {
    js_regex(
        r"^[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?(?:\s*/\s*[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?)?$",
    )
});
static GAP_MARKER: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\(([0-9]+)\) ?_{3,}").expect("valid regex"));
/// `validQuantityValue`: values only; a fraction's denominator not zero.
pub fn valid_quantity_value(value: &str) -> bool {
    let input = js_trim(value);
    if !QUANTITY.is_match(input) {
        return false;
    }
    match input.split('/').nth(1) {
        None => true,
        Some(denominator) => {
            let mantissa = denominator.split(['e', 'E']).next().unwrap_or("");
            mantissa.chars().any(|c| ('1'..='9').contains(&c))
        }
    }
}

/* ----------------------------------------------------------- the schema */

/// A block as the schema leaves it, for the checks after it.
pub struct Block {
    pub kind: String,
    pub text: Option<String>,
    /// An image's `image.url` (trimmed) or `image.assetId`; a drawn canvas's
    /// picture, an `assetId`.
    pub image: Option<(&'static str, String)>,
    /// A figure's description (trimmed), when it has one.
    pub description: Option<String>,
}

impl Block {
    /// The description within its bound: QUESTION_DESCRIPTION_MAX in
    /// quizzes and notes (an image's typed one up to twice it, as two
    /// people typing at once may pass it; a figure's is written whole), the
    /// bank's QUESTION_TEXT_MAX (`block` checked).
    pub fn description_fits(&self, bank: bool) -> Check {
        let max = if self.kind == "image" {
            merged_cap(QUESTION_DESCRIPTION_MAX)
        } else {
            QUESTION_DESCRIPTION_MAX
        };
        match &self.description {
            Some(description) if !bank && code_points(description) > max => {
                fail("block: Text is too long.")
            }
            _ => Ok(()),
        }
    }
}

/// `graphElement`.
/// A graph element as the schema leaves it, for the board checks.
struct GraphElement {
    id: String,
    kind: &'static str,
    points: Vec<String>,
    center: Option<String>,
}

/// One graph element as a writer writes it (a live figure's entry,
/// `figure_map::check_entry`).
pub(crate) fn graph_element_shape(value: &Value) -> Check {
    graph_element(value).map(|_| ())
}

fn graph_element(value: &Value) -> Result<GraphElement, String> {
    let what = "graph element";
    let map = object(value, what)?;
    let kind = map.get("type").and_then(Value::as_str).unwrap_or("");
    optional(map, "labelOffset", |v| {
        for n in array(v, what, 2, 2)? {
            if number(n, what)?.abs() > QUESTION_GRAPH_LABEL_OFFSET_MAX as f64 {
                return fail(format!("{what}: invalid label offset"));
            }
        }
        Ok(())
    })?;
    optional(map, "hatch", |v| boolean(v, what))?;
    optional(map, "fillTo", |v| {
        if kind == "arc" && v.is_array() {
            for id in array(v, what, 1, QUESTION_GRAPH_POLYGON_MAX - 1)? {
                identifier(id, what)?;
            }
        } else {
            identifier(v, what)?;
        }
        Ok(())
    })?;
    optional(map, "fillRange", |v| {
        let pair = array(v, what, 2, 2)?;
        let (a, b) = (number(&pair[0], what)?, number(&pair[1], what)?);
        let reach = QUESTION_CHART_VALUE_MAX as f64;
        if a >= b || a < -reach || b > reach {
            return fail(format!("{what}: invalid fill interval"));
        }
        Ok(())
    })?;
    let mut points = Vec::new();
    let mut center = None;
    let kind: &'static str = match kind {
        // A formula row's LaTeX as typed (Epo 2026-11-18): browsers read what
        // it draws, so no grammar is checked here.
        "expression" => {
            strict(
                map,
                what,
                &["id", "latex", "type"],
                &["dash", "weight", "hidden", "fillRange", "fillTo", "hatch"],
            )?;
            latex(map, QUESTION_GRAPH_EXPRESSION_MAX, code_points, what)?;
            style(map, what)?;
            "expression"
        }
        "point" => {
            // dotless: the name without the dot, as exam figures print vertices.
            // rule: what keeps it where it was caught.
            strict(
                map,
                what,
                &["coords", "id", "type"],
                &["dotless", "hidden", "name", "rule", "labelOffset"],
            )?;
            coords(&map["coords"], what)?;
            optional(map, "dotless", |v| boolean(v, what))?;
            optional(map, "hidden", |v| boolean(v, what))?;
            optional(map, "name", |v| graph_name(v, what))?;
            optional(map, "rule", point_rule)?;
            "point"
        }
        "line" | "segment" => {
            let segment = kind == "segment";
            // A segment's label is typed text by its middle, or with measure
            // its length.
            let extra: &[&str] = if segment {
                &[
                    "ticks",
                    "parallel",
                    "labelOffset",
                    "arrow",
                    "leader",
                    "label",
                    "measure",
                    "dash",
                    "weight",
                    "hidden",
                ]
            } else {
                &["dash", "weight", "hidden"]
            };
            strict(map, what, &["id", "points", "type"], extra)?;
            for p in array(&map["points"], what, 2, 2)? {
                points.push(identifier(p, what)?);
            }
            if segment {
                optional(map, "parallel", |v| one_to_three(v, what, "parallel"))?;
                optional(map, "ticks", |v| one_to_three(v, what, "ticks"))?;
                if map.get("arrow").and_then(Value::as_str) != Some("both") {
                    optional(map, "arrow", |v| boolean(v, what))?;
                }
                optional(map, "leader", |v| boolean(v, what))?;
                optional(map, "label", |v| graph_name(v, what))?;
                optional(map, "measure", |v| boolean(v, what))?;
            }
            style(map, what)?;
            if segment { "segment" } else { "line" }
        }
        "circle" => {
            strict(
                map,
                what,
                &["center", "id", "radius", "type"],
                &["dash", "weight", "hidden"],
            )?;
            center = Some(identifier(&map["center"], what)?);
            if number(&map["radius"], what)? <= 0.0 {
                return fail(format!("{what}: radius must be positive"));
            }
            style(map, what)?;
            "circle"
        }
        "text" => {
            strict(
                map,
                what,
                &["coords", "id", "text", "type"],
                &["hidden", "size"],
            )?;
            coords(&map["coords"], what)?;
            optional(map, "hidden", |v| boolean(v, what))?;
            optional(map, "size", |v| text_size(v, what))?;
            text(&map["text"], what, QUESTION_TEXT_MAX)?;
            if map["text"]
                .as_str()
                .is_some_and(|raw| code_points(raw) > QUESTION_GRAPH_LABEL_MAX)
            {
                return fail(format!("{what}: Text is too long."));
            }
            "text"
        }
        "angle" => {
            // label: typed text, or with measure its size; arcs: 1 to 3 marking
            // equal angles; reflex: the angle round the other way.
            strict(
                map,
                what,
                &["id", "points", "type"],
                &[
                    "arcs",
                    "arcScale",
                    "labelDistance",
                    "hidden",
                    "label",
                    "labelOffset",
                    "measure",
                    "reflex",
                ],
            )?;
            for key in ["arcScale", "labelDistance"] {
                optional(map, key, |v| {
                    if board_catalog::ANGLE_SCALES.contains(&number(v, what)?) {
                        Ok(())
                    } else {
                        fail(format!(
                            "{what}: {key} must be {}",
                            board_catalog::ANGLE_SCALES_TEXT
                        ))
                    }
                })?;
            }
            optional(map, "arcs", |v| one_to_three(v, what, "arcs"))?;
            optional(map, "hidden", |v| boolean(v, what))?;
            optional(map, "label", |v| graph_name(v, what))?;
            optional(map, "measure", |v| boolean(v, what))?;
            optional(map, "reflex", |v| boolean(v, what))?;
            for p in array(&map["points"], what, 3, 3)? {
                points.push(identifier(p, what)?);
            }
            "angle"
        }
        "arc" | "sector" => {
            let sector = kind == "sector";
            // clockwise: the arc the other way round (Swap ends).
            let extra: &[&str] = if sector {
                &["shade", "hatch", "dash", "weight", "hidden", "clockwise"]
            } else {
                &["dash", "weight", "hidden", "clockwise", "fillTo", "hatch"]
            };
            strict(map, what, &["center", "id", "points", "type"], extra)?;
            center = Some(identifier(&map["center"], what)?);
            for p in array(&map["points"], what, 2, 2)? {
                points.push(identifier(p, what)?);
            }
            if sector {
                optional(map, "shade", |v| boolean(v, what))?;
            }
            optional(map, "clockwise", |v| boolean(v, what))?;
            style(map, what)?;
            if sector { "sector" } else { "arc" }
        }
        "polygon" => {
            strict(
                map,
                what,
                &["id", "points", "type"],
                &["shade", "hatch", "dash", "weight", "hidden"],
            )?;
            for p in array(&map["points"], what, 3, QUESTION_GRAPH_POLYGON_MAX)? {
                points.push(identifier(p, what)?);
            }
            optional(map, "shade", |v| boolean(v, what))?;
            style(map, what)?;
            "polygon"
        }
        // The free marks hold their own coordinates (Epo 2026-11-16, D1).
        "polyline" => {
            strict(
                map,
                what,
                &["coords", "id", "type"],
                &["arrow", "dash", "weight", "hidden"],
            )?;
            path_points(&map["coords"], what)?;
            optional(map, "arrow", |v| boolean(v, what))?;
            style(map, what)?;
            "polyline"
        }
        // Optional [in, out] Bézier handles, a pair for each point.
        "curve" => {
            strict(
                map,
                what,
                &["coords", "id", "type"],
                &["dash", "weight", "handles", "hidden"],
            )?;
            let count = path_points(&map["coords"], what)?;
            optional(map, "handles", |v| {
                for pair in array(v, what, count, count)? {
                    for handle in array(pair, what, 2, 2)? {
                        coords(handle, what)?;
                    }
                }
                Ok(())
            })?;
            style(map, what)?;
            "curve"
        }
        "ellipse" => {
            strict(
                map,
                what,
                &["center", "id", "radii", "type"],
                &["dash", "weight", "hidden"],
            )?;
            coords(&map["center"], what)?;
            coords(&map["radii"], what)?;
            style(map, what)?;
            "ellipse"
        }
        // LaTeX centred on its point (D6).
        "formula" => {
            strict(
                map,
                what,
                &["coords", "id", "latex", "type"],
                &["hidden", "size"],
            )?;
            coords(&map["coords"], what)?;
            // In UTF-16 units, as the server's picture counts a formula
            // (Epo 2026-12-11, todo-canvas-picture-renderer.md §12).
            latex(map, QUESTION_GRAPH_LATEX_MAX, utf16_len, what)?;
            optional(map, "hidden", |v| boolean(v, what))?;
            optional(map, "size", |v| text_size(v, what))?;
            "formula"
        }
        _ => return fail(format!("{what}: invalid type")),
    };
    let id = identifier(&map["id"], what)?;
    Ok(GraphElement {
        id,
        kind,
        points,
        center,
    })
}

/// What keeps a point where it was caught (Epo 2026-12-06): its shape only.
/// A rule naming an element that is gone is dropped where it is read, the
/// point kept where it stands, so a merge that removes the element is never
/// refused for it.
fn point_rule(value: &Value) -> Check {
    let what = "point rule";
    let map = object(value, what)?;
    let pair = |key: &str| -> Check {
        for id in array(&map[key], what, 2, 2)? {
            identifier(id, what)?;
        }
        Ok(())
    };
    match map.get("kind").and_then(Value::as_str).unwrap_or("") {
        "on" => {
            strict(map, what, &["kind", "of", "t"], &[])?;
            identifier(&map["of"], what)?;
            number(&map["t"], what)?;
        }
        "cross" => {
            strict(map, what, &["kind", "of"], &[])?;
            pair("of")?;
        }
        "parallel" | "perpendicular" | "foot" | "bisector" => {
            strict(map, what, &["from", "kind", "of"], &[])?;
            pair("of")?;
            identifier(&map["from"], what)?;
        }
        "divide" => {
            strict(map, what, &["kind", "of", "ratio"], &[])?;
            pair("of")?;
            for n in array(&map["ratio"], what, 2, 2)? {
                if number(n, what)? <= 0.0 {
                    return fail(format!("{what}: positive ratio expected"));
                }
            }
        }
        "touch" => {
            strict(map, what, &["from", "kind", "of", "pick"], &[])?;
            identifier(&map["of"], what)?;
            identifier(&map["from"], what)?;
            if index(&map["pick"], what)? > 1.0 {
                return fail(format!("{what}: pick out of range"));
            }
        }
        "equal" => {
            strict(map, what, &["from", "kind", "of", "turn"], &[])?;
            pair("of")?;
            identifier(&map["from"], what)?;
            number(&map["turn"], what)?;
        }
        "angle" => {
            strict(
                map,
                what,
                &["at", "far", "from", "kind", "of"],
                &["clockwise"],
            )?;
            for key in ["of", "at", "from"] {
                identifier(&map[key], what)?;
            }
            if number(&map["far"], what)? <= 0.0 {
                return fail(format!("{what}: far must be positive"));
            }
            optional(map, "clockwise", |v| boolean(v, what))?;
        }
        _ => return fail(format!("{what}: invalid kind")),
    }
    Ok(())
}

/// A formula row's or a formula's LaTeX: not blank, within the cap.
fn latex(map: &Map<String, Value>, cap: usize, length: fn(&str) -> usize, what: &str) -> Check {
    text(&map["latex"], what, QUESTION_TEXT_MAX)?;
    if map["latex"].as_str().is_some_and(|raw| length(raw) > cap) {
        return fail(format!("{what}: Text is too long."));
    }
    Ok(())
}

/// A figure's optional description: a non-blank text when present (optional
/// on every figure, Epo 2026-10-14).
fn optional_description(
    map: &Map<String, Value>,
    what: &str,
    policy: &Policy,
) -> Result<Option<String>, String> {
    present(map, "description")
        .map(|v| text(v, what, policy.held(QUESTION_TEXT_MAX)))
        .transpose()
}

/// `questionBlockSchema` outside the bank: its lists and texts up to twice
/// their caps, as a live quiz's or note's merges may leave them (Epo
/// 2026-11-22).
pub fn block(value: &Value) -> Result<Block, String> {
    block_in(value, false, &Policy::default())
}

/// A live figure's block as a room holds it once repaired
/// ([repair_figure]): [block], with the two states a merge leaves that the
/// repair keeps (Epo 2026-10-18): a chart or plot without series, and a pie
/// or stacked chart whose values have no positive total or a negative one.
/// Only room documents take it (`material::live_figure_block`); every write
/// from outside a room takes [block]. It reads a repaired block only, so it
/// is narrower than Go's `Policy.Live` (a pie's extra series, a line's
/// one-point series): never pass it a raw one.
pub fn live_block(value: &Value) -> Result<Block, String> {
    block_in(value, true, &Policy::default())
}

fn block_in(value: &Value, live: bool, policy: &Policy) -> Result<Block, String> {
    let what = "block";
    let map = object(value, what)?;
    let kind = map.get("type").and_then(Value::as_str).unwrap_or("");
    let held = |cap| policy.held(cap);
    match kind {
        "text" => {
            strict(map, what, &["text", "type"], &[])?;
            let text = text(&map["text"], what, held(QUESTION_TEXT_MAX))?;
            Ok(Block {
                kind: "text".into(),
                text: Some(text),
                image: None,
                description: None,
            })
        }
        "table" => {
            strict(map, what, &["header", "rows", "type"], &[])?;
            boolean(&map["header"], what)?;
            let rows = array(&map["rows"], what, 1, held(QUESTION_TABLE_ROWS_MAX))?;
            let mut widths = Vec::new();
            for row in rows {
                let cells = array(row, what, 1, held(QUESTION_TABLE_COLUMNS_MAX))?;
                for cell in cells {
                    match cell.as_str() {
                        Some(cell) if code_points(cell) <= held(QUESTION_TEXT_MAX) => {}
                        _ => return fail(format!("{what}: invalid cell")),
                    }
                }
                widths.push(cells.len());
            }
            if widths.iter().any(|w| *w != widths[0]) {
                return fail("Table rows must have the same number of cells.");
            }
            Ok(Block {
                kind: "table".into(),
                text: None,
                image: None,
                description: None,
            })
        }
        "chart" => {
            strict(
                map,
                what,
                &["kind", "labels", "series", "title", "type"],
                &["description", "gridlines", "xTitle", "yTitle"],
            )?;
            optional(map, "gridlines", |v| {
                one_of(v, what, &["normal", "fine"]).map(|_| ())
            })?;
            let chart = one_of(
                &map["kind"],
                what,
                &["bar", "hbar", "line", "area", "pie", "stacked"],
            )?;
            let labels = array(&map["labels"], what, 1, held(QUESTION_CHART_LABELS_MAX))?;
            for entry in labels {
                label(entry, what)?;
            }
            let series = array(
                &map["series"],
                what,
                usize::from(!live),
                held(QUESTION_CHART_SERIES_MAX),
            )?;
            let mut values_of = Vec::new();
            for entry in series {
                let entry_map = object(entry, what)?;
                strict(entry_map, what, &["name", "values"], &[])?;
                bounded_text(&entry_map["name"], QUESTION_CHART_SERIES_NAME_MAX, what)?;
                let values = array(
                    &entry_map["values"],
                    what,
                    1,
                    held(QUESTION_CHART_LABELS_MAX),
                )?;
                // null is an empty cell, drawn as nothing (Epo 2026-10-14).
                let mut numbers = Vec::new();
                for value in values {
                    numbers.push(match value {
                        Value::Null => None,
                        value => Some(chart_value(value, what)?),
                    });
                }
                values_of.push(numbers);
            }
            bounded_text(&map["title"], QUESTION_CHART_TITLE_MAX, what)?;
            for key in ["xTitle", "yTitle"] {
                optional(map, key, |v| {
                    bounded_text(v, QUESTION_CHART_TITLE_MAX, what)
                })?;
            }
            if values_of.iter().any(|v| v.len() != labels.len()) {
                return fail("Each series needs a value for every label.");
            }
            // A live one keeps at most its first series and any values.
            let single = matches!(chart, "pie" | "stacked");
            if single && live && values_of.len() > 1 {
                return fail("Pie and stacked charts have one series.");
            }
            if single
                && !live
                && (values_of.len() != 1
                    || values_of[0].iter().flatten().any(|n| *n < 0.0)
                    || !values_of[0].iter().flatten().any(|n| *n > 0.0))
            {
                return fail(
                    "Pie and stacked charts need one nonnegative series with a positive total.",
                );
            }
            Ok(Block {
                kind: "chart".into(),
                text: None,
                image: None,
                description: optional_description(map, what, policy)?,
            })
        }
        "plot" => {
            // Go's validatePlot: one to four series of [x, y] points drawn
            // as a line or a scatter, optional reference lines and labelled
            // points.
            strict(
                map,
                what,
                &["series", "title", "type", "xTitle", "yTitle"],
                &["description", "kind", "lines", "marks", "unit"],
            )?;
            optional(map, "kind", |v| {
                one_of(v, what, &["line", "scatter"]).map(|_| ())
            })?;
            // A scatter series needs one point, a line two (Epo 2026-10-14).
            let scatter = map.get("kind").and_then(Value::as_str) == Some("scatter");
            let min_points = if scatter { 1 } else { 2 };
            for key in ["title", "xTitle", "yTitle"] {
                bounded_text(&map[key], QUESTION_PLOT_TITLE_MAX, what)?;
            }
            optional(map, "unit", |v| {
                bounded_text(v, QUESTION_PLOT_TITLE_MAX, what)
            })?;
            for curve in array(
                &map["series"],
                what,
                usize::from(!live),
                QUESTION_PLOT_SERIES_MAX,
            )? {
                let curve = object(curve, what)?;
                strict(curve, what, &["name", "points"], &[])?;
                bounded_text(&curve["name"], QUESTION_PLOT_LABEL_MAX, what)?;
                for point in array(&curve["points"], what, min_points, QUESTION_PLOT_POINTS_MAX)? {
                    coords(point, what)?;
                }
            }
            optional(map, "lines", |v| {
                for line in array(v, what, 0, QUESTION_PLOT_MARKS_MAX)? {
                    let line = object(line, what)?;
                    strict(line, what, &["axis", "value"], &["label"])?;
                    one_of(&line["axis"], what, &["x", "y"])?;
                    number(&line["value"], what)?;
                    optional(line, "label", |v| {
                        bounded_text(v, QUESTION_PLOT_LABEL_MAX, what)
                    })?;
                }
                Ok(())
            })?;
            optional(map, "marks", |v| {
                for mark in array(v, what, 0, QUESTION_PLOT_MARKS_MAX)? {
                    let mark = object(mark, what)?;
                    strict(mark, what, &["label", "x", "y"], &[])?;
                    bounded_text(&mark["label"], QUESTION_PLOT_LABEL_MAX, what)?;
                    number(&mark["x"], what)?;
                    number(&mark["y"], what)?;
                }
                Ok(())
            })?;
            Ok(Block {
                kind: "plot".into(),
                text: None,
                image: None,
                description: optional_description(map, what, policy)?,
            })
        }
        "film" => {
            strict(map, what, &["type", "fileId"], &[])?;
            identifier(&map["fileId"], what)?;
            Ok(Block {
                kind: "film".into(),
                text: None,
                image: None,
                description: None,
            })
        }
        "image" => {
            strict(
                map,
                what,
                &["height", "image", "type", "width"],
                &["attribution", "description"],
            )?;
            let image = figure(&map["image"])?;
            image_size(map, what)?;
            optional(map, "attribution", |v| meta(v, what))?;
            let description = optional_description(map, what, policy)?;
            Ok(Block {
                kind: "image".into(),
                text: None,
                image: Some(image),
                description,
            })
        }
        "graph" => {
            strict(
                map,
                what,
                &["board", "elements", "height", "type", "width"],
                &["description"],
            )?;
            let board = object(&map["board"], what)?;
            strict(board, what, &["axis", "bbox", "grid"], &["polar"])?;
            boolean(&board["axis"], what)?;
            optional(board, "polar", |v| boolean(v, what))?;
            let bbox: Vec<f64> = array(&board["bbox"], what, 4, 4)?
                .iter()
                .map(|v| number(v, what))
                .collect::<Result<_, _>>()?;
            boolean(&board["grid"], what)?;
            let elements: Vec<_> =
                array(&map["elements"], what, 0, held(QUESTION_GRAPH_ELEMENTS_MAX))?
                    .iter()
                    .map(graph_element)
                    .collect::<Result<_, _>>()?;
            image_size(map, what)?;
            graph_size(map, what)?;
            let description = optional_description(map, what, policy)?;
            let (left, top, right, bottom) = (bbox[0], bbox[1], bbox[2], bbox[3]);
            if left >= right || bottom >= top {
                return fail("Graph bounds must have positive width and height.");
            }
            let point_ids: HashSet<&str> = elements
                .iter()
                .filter(|e| e.kind == "point")
                .map(|e| e.id.as_str())
                .collect();
            let mut ids = HashSet::new();
            for GraphElement {
                id,
                kind,
                points,
                center,
            } in &elements
            {
                if !ids.insert(id.as_str()) {
                    return fail("Graph element IDs must be unique.");
                }
                let has_points = matches!(
                    *kind,
                    "line" | "segment" | "angle" | "arc" | "sector" | "polygon"
                );
                // Each names the element and the point, so a writer sees
                // which one to fix.
                if has_points {
                    if let Some(missing) = points.iter().find(|p| !point_ids.contains(p.as_str())) {
                        return fail(format!(
                            "{kind} {id} names {missing}, which is not a point of the graph"
                        ));
                    }
                    let unique: HashSet<&String> = points.iter().collect();
                    if unique.len() != points.len() {
                        return fail(format!("{kind} {id} names a point twice"));
                    }
                }
                if let Some(center) = center {
                    if !point_ids.contains(center.as_str()) {
                        return fail(format!(
                            "{kind} {id}'s center {center} is not a point of the graph"
                        ));
                    }
                    if has_points && points.contains(center) {
                        return fail(format!("{kind} {id}'s center is one of its points too"));
                    }
                }
            }
            Ok(Block {
                kind: "graph".into(),
                text: None,
                image: None,
                description,
            })
        }
        _ => fail(format!("{what}: invalid type")),
    }
}

/// An image's `image`: `{url}` or `{assetId}`.
fn figure(value: &Value) -> Result<(&'static str, String), String> {
    let what = "image";
    let map = object(value, what)?;
    if map.contains_key("url") && map.len() == 1 {
        return Ok(("url", url(&map["url"], what)?));
    }
    if map.contains_key("assetId") && map.len() == 1 {
        return Ok(("assetId", identifier(&map["assetId"], what)?));
    }
    fail(format!("{what}: invalid input"))
}

/* ------------------------------------------------------- figure sizes */

/// A metadata string (a title, a name, a label) past its cap.
fn cap_meta(map: &Map<String, Value>, key: &str, what: &str) -> Check {
    match map.get(key).and_then(Value::as_str) {
        Some(raw) if utf16_len(raw) > QUESTION_METADATA_MAX => {
            fail(format!("{what}: {key} too long"))
        }
        _ => Ok(()),
    }
}

/// A string past `max` code points.
fn cap_chars(map: &Map<String, Value>, key: &str, max: usize, what: &str) -> Check {
    match map.get(key).and_then(Value::as_str) {
        Some(raw) if code_points(raw) > max => fail(format!("{what}: {key} too long")),
        _ => Ok(()),
    }
}

/// A string past `max` UTF-16 units.
fn cap_units(map: &Map<String, Value>, key: &str, max: usize, what: &str) -> Check {
    match map.get(key).and_then(Value::as_str) {
        Some(raw) if utf16_len(raw) > max => fail(format!("{what}: {key} too long")),
        _ => Ok(()),
    }
}

/// A question text past its cap.
fn cap_text(value: Option<&Value>, what: &str) -> Check {
    match value.and_then(Value::as_str) {
        Some(raw) if code_points(raw) > QUESTION_TEXT_MAX => {
            fail(format!("{what}: Text is too long."))
        }
        _ => Ok(()),
    }
}

/// A list's items, refused past `max`; anything else is no list.
fn cap_list<'a>(value: Option<&'a Value>, max: usize, what: &str) -> Result<&'a [Value], String> {
    match value.and_then(Value::as_array) {
        Some(items) if items.len() > max => fail(format!("{what}: too many items")),
        Some(items) => Ok(items),
        None => Ok(&[]),
    }
}

/// A figure's description past QUESTION_DESCRIPTION_MAX (a live quiz and a
/// note; the bank's longer bound is checked on save).
fn cap_description(map: &Map<String, Value>, what: &str) -> Check {
    match map.get("description").and_then(Value::as_str) {
        Some(d) if code_points(d) > QUESTION_DESCRIPTION_MAX => {
            fail(format!("{what}: description too long"))
        }
        _ => Ok(()),
    }
}

/// `label`: a chart category label that may be empty (Epo 2026-10-14), at
/// most QUESTION_CHART_LABEL_MAX code points (Epo 2026-10-17).
fn label(value: &Value, what: &str) -> Check {
    let Some(raw) = value.as_str() else {
        return fail(format!("{what}: expected a string"));
    };
    if code_points(js_trim(raw)) > QUESTION_CHART_LABEL_MAX {
        return fail(format!("{what}: Text is too long."));
    }
    Ok(())
}

fn objects(items: &[Value]) -> impl Iterator<Item = &Map<String, Value>> {
    items.iter().filter_map(Value::as_object)
}

/// A chart's, plot's or graph's sizes only: every text, list and image within
/// its cap (a chart's labels and series and a graph's elements, which merge
/// entry by entry, within twice theirs). A live quiz keeps an unfinished
/// figure (an empty title, no labels yet), so nothing here asks for a field
/// or a value's form; `block` does that for a finished one. `value` is the
/// block without its `type`.
pub fn figure_caps(kind: &str, value: &Value) -> Check {
    let what = kind;
    let Some(map) = value.as_object() else {
        return Ok(());
    };
    match kind {
        "chart" => {
            cap_description(map, what)?;
            for key in ["title", "xTitle", "yTitle"] {
                cap_chars(map, key, QUESTION_CHART_TITLE_MAX, what)?;
            }
            let labels = merged_cap(QUESTION_CHART_LABELS_MAX);
            for label in cap_list(map.get("labels"), labels, what)? {
                if label
                    .as_str()
                    .is_some_and(|raw| code_points(raw) > QUESTION_CHART_LABEL_MAX)
                {
                    return fail(format!("{what}: label too long"));
                }
            }
            for series in objects(cap_list(
                map.get("series"),
                merged_cap(QUESTION_CHART_SERIES_MAX),
                what,
            )?) {
                cap_chars(series, "name", QUESTION_CHART_SERIES_NAME_MAX, what)?;
                cap_list(series.get("values"), labels, what)?;
            }
        }
        "plot" => {
            cap_description(map, what)?;
            for key in ["title", "xTitle", "yTitle", "unit"] {
                cap_chars(map, key, QUESTION_PLOT_TITLE_MAX, what)?;
            }
            for curve in objects(cap_list(map.get("series"), QUESTION_PLOT_SERIES_MAX, what)?) {
                cap_chars(curve, "name", QUESTION_PLOT_LABEL_MAX, what)?;
                cap_list(curve.get("points"), QUESTION_PLOT_POINTS_MAX, what)?;
            }
            for key in ["lines", "marks"] {
                for mark in objects(cap_list(map.get(key), QUESTION_PLOT_MARKS_MAX, what)?) {
                    cap_chars(mark, "label", QUESTION_PLOT_LABEL_MAX, what)?;
                }
            }
        }
        "graph" => {
            cap_description(map, what)?;
            for element in objects(cap_list(
                map.get("elements"),
                merged_cap(QUESTION_GRAPH_ELEMENTS_MAX),
                what,
            )?) {
                cap_meta(element, "name", what)?;
                cap_meta(element, "label", what)?;
                cap_text(element.get("text"), what)?;
                // A formula's, in UTF-16 units as the server's picture counts
                // it; an expression row's own cap is far below.
                cap_units(element, "latex", QUESTION_GRAPH_LATEX_MAX, what)?;
                cap_list(element.get("points"), QUESTION_GRAPH_POLYGON_MAX, what)?;
                cap_list(element.get("fillTo"), QUESTION_GRAPH_POLYGON_MAX - 1, what)?;
                cap_list(element.get("coords"), QUESTION_GRAPH_PATH_MAX, what)?;
                cap_list(element.get("handles"), QUESTION_GRAPH_PATH_MAX, what)?;
            }
            // Its elements alone: no picture is stored (Epo 2026-11-16).
            if map.contains_key("image") {
                return fail(format!("{what}: a stored picture"));
            }
        }
        _ => {}
    }
    Ok(())
}

/// A live chart, plot or graph as its merges are read (Epo 2026-10-17,
/// 2026-10-18): two editors' changes to one figure merge entry by entry,
/// which can leave what neither wrote and the validators refuse; the type
/// wins on read and no merge is refused. A chart's series and a graph's
/// elements are all kept up to twice their caps, which two people's adds at
/// once may reach (or a pasted or duplicated figure hold) and admission
/// bounds (Epo 2026-11-22), and only a hand-made list past that keeps its
/// first ones in document order; a pie or stacked
/// chart keeps its first series; a chart series' values are padded with empty
/// cells (null) or cut to its labels; a line plot's series with fewer than two
/// points is skipped (before the cap); a graph element naming a point that is
/// gone is skipped (only points are referenced, so one pass). A chart or plot
/// left without series, and a pie or stacked chart without a positive total,
/// stay as they are and draw empty ([live_block] takes them). A block needing
/// none of it is left as it is; anything else stays for the validators. The
/// browser's `repairFigureBlock` is the same.
pub fn repair_figure(block: &mut Value) {
    let Some(map) = block.as_object_mut() else {
        return;
    };
    let kind = map.get("kind").and_then(Value::as_str);
    let (list, cap) = match map.get("type").and_then(Value::as_str) {
        Some("chart") if matches!(kind, Some("pie" | "stacked")) => ("series", 1),
        Some("chart") => ("series", merged_cap(QUESTION_CHART_SERIES_MAX)),
        Some("plot") => ("series", QUESTION_PLOT_SERIES_MAX),
        Some("graph") => ("elements", merged_cap(QUESTION_GRAPH_ELEMENTS_MAX)),
        _ => return,
    };
    let line = map.get("type").and_then(Value::as_str) == Some("plot") && kind != Some("scatter");
    let labels = (map.get("type").and_then(Value::as_str) == Some("chart"))
        .then(|| map.get("labels").and_then(Value::as_array).map(Vec::len))
        .flatten();
    let graph = list == "elements";
    let Some(Value::Array(entries)) = map.get_mut(list) else {
        return;
    };
    if line {
        entries.retain(|series| {
            series
                .get("points")
                .and_then(Value::as_array)
                .is_none_or(|points| points.len() >= 2)
        });
    }
    entries.truncate(cap);
    if let Some(labels) = labels {
        for series in entries.iter_mut() {
            if let Some(Value::Array(values)) = series.get_mut("values") {
                values.resize(labels, Value::Null);
            }
        }
    }
    if graph {
        let points: HashSet<String> = entries
            .iter()
            .filter(|element| element.get("type").and_then(Value::as_str) == Some("point"))
            .filter_map(|element| element.get("id").and_then(Value::as_str))
            .map(str::to_owned)
            .collect();
        entries.retain(|element| {
            let named = element
                .get("points")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .chain(element.get("center"));
            named
                .filter_map(Value::as_str)
                .all(|id| points.contains(id))
        });
    }
}

/// One part as the schema leaves it.
struct Part {
    id: String,
    group: Option<String>,
    answer: String,
    gaps: usize,
    open_accepted: Vec<String>,
    awarded: Option<f64>,
    item_awards: Option<Vec<f64>>,
    marks: f64,
    markscheme: Option<Vec<f64>>,
    blocks: Vec<Block>,
    solution: Vec<Block>,
    /// A canvas part answered in the canvas above it (Epo 2026-11-23).
    shared: bool,
    /// A canvas part's drawn sample answer, one of the question's canvases.
    sample: bool,
    /// It holds a calculation (its private template).
    calculated: bool,
}

/// What `answer` leaves for the part's own checks.
struct Answer {
    kind: String,
    gaps: usize,
    /// An open answer's accepted texts.
    open_accepted: Vec<String>,
    shared: bool,
    sample: bool,
}

impl Answer {
    fn of(kind: &str) -> Self {
        Self {
            kind: kind.into(),
            gaps: 0,
            open_accepted: vec![],
            shared: false,
            sample: false,
        }
    }
}

/// A coding part's starter and sample answer, in characters.
pub const CODING_SOURCE_MAX: usize = 16_384;
/// A coding part's sample or hidden tests.
pub const CODING_CASES_MAX: usize = 20;
/// A coding test's input or expected output, in characters.
pub const CODING_TEXT_MAX: usize = 2048;

/// A coding field as quiz JSON holds it. In live rooms the language and
/// program flag are plain values and the rest merge as texts (Epo
/// 2026-12-15), held to these caps there by the quiz's own checks. Empty
/// strings, spaces and newlines in the program and cases are significant.
pub fn coding_field(name: &str, value: &Value) -> Check {
    const SOURCE_MAX: usize = CODING_SOURCE_MAX;
    const CASES_MAX: usize = CODING_CASES_MAX;
    const TEXT_MAX: usize = CODING_TEXT_MAX;
    match name {
        "language" => {
            one_of(value, name, &["javascript", "typescript", "python", "java"])?;
        }
        "starter" | "reference" => bounded_text(value, SOURCE_MAX, name)?,
        // A whole program on standard input (Epo 2026-12-14); absent for solve(input).
        "program" => {
            if value != &Value::Bool(true) {
                return fail("answer: program must be true");
            }
        }
        "samples" | "hidden" => {
            for case in array(value, name, 1, CASES_MAX)? {
                let fields = object(case, name)?;
                strict(fields, name, &["input", "expected"], &[])?;
                bounded_text(&fields["input"], TEXT_MAX, "input")?;
                bounded_text(&fields["expected"], TEXT_MAX, "expected")?;
            }
        }
        _ => return fail("unknown coding field"),
    }
    Ok(())
}

/// `answerSchema`.
fn answer(value: &Value, policy: &Policy) -> Result<Answer, String> {
    let what = "answer";
    let answers = policy.held(QUESTION_ANSWERS_MAX);
    let map = object(value, what)?;
    let kind = map.get("type").and_then(Value::as_str).unwrap_or("");
    match kind {
        "coding" => {
            strict(
                map,
                what,
                &["type", "language", "starter", "samples", "hidden"],
                &["reference", "program"],
            )?;
            optional(map, "reference", |v| coding_field("reference", v))?;
            optional(map, "program", |v| coding_field("program", v))?;
            for field in ["language", "starter", "samples", "hidden"] {
                coding_field(field, &map[field])?;
            }
            Ok(Answer::of(kind))
        }
        "mcq" => {
            // Multiple answer (Epo 2026-11-15): checkboxes even with one correct;
            // Shuffle options with the options locked in place (Epo 2026-11-15).
            strict(
                map,
                what,
                &["correct", "options", "type"],
                &["locked", "multiple", "shuffle"],
            )?;
            if present(map, "multiple").is_some_and(|v| v != &Value::Bool(true)) {
                return fail(format!("{what}: multiple must be true"));
            }
            let shuffle = present(map, "shuffle");
            if shuffle.is_some_and(|v| v != &Value::Bool(true)) {
                return fail(format!("{what}: shuffle must be true"));
            }
            let correct: Vec<f64> = array(&map["correct"], what, 1, answers)?
                .iter()
                .map(|v| index(v, what))
                .collect::<Result<_, _>>()?;
            let options = list(&map["options"], what, 2, policy)?;
            let distinct: HashSet<u64> = correct.iter().map(|n| *n as u64).collect();
            // One or more distinct correct options (Epo 2026-10-15).
            if distinct.len() != correct.len() || correct.iter().any(|n| *n >= options.len() as f64)
            {
                return fail("Choose valid, distinct correct options.");
            }
            // Sorted, distinct option indices, only with shuffle.
            if let Some(locked) = present(map, "locked") {
                let locked: Vec<f64> = array(locked, what, 1, answers)?
                    .iter()
                    .map(|v| index(v, what))
                    .collect::<Result<_, _>>()?;
                if shuffle.is_none()
                    || locked.windows(2).any(|w| w[0] >= w[1])
                    || locked.iter().any(|n| *n >= options.len() as f64)
                {
                    return fail("Locked options must be distinct options of a shuffled question.");
                }
            }
            Ok(Answer::of(kind))
        }
        "boolean" => {
            strict(map, what, &["correct", "type"], &[])?;
            boolean(&map["correct"], what)?;
            Ok(Answer::of(kind))
        }
        "short" => {
            strict(map, what, &["accepted", "type"], &["unit"])?;
            let accepted = list(&map["accepted"], what, 1, policy)?;
            let unit = match present(map, "unit") {
                Some(unit) => {
                    let Some(raw) = unit.as_str() else {
                        return fail(format!("{what}: unit must be a string"));
                    };
                    let trimmed = js_trim(raw);
                    if trimmed.is_empty() || code_points(trimmed) > QUESTION_UNIT_MAX {
                        return fail(format!("{what}: invalid unit"));
                    }
                    true
                }
                None => false,
            };
            if unit && !accepted.iter().all(|a| valid_quantity_value(a)) {
                return fail("Accepted answers must contain values only, in the required unit.");
            }
            Ok(Answer::of(kind))
        }
        "matching" => {
            strict(map, what, &["options", "pairs", "type"], &[])?;
            let options = list(&map["options"], what, 1, policy)?;
            let pairs = array(&map["pairs"], what, 1, answers)?;
            let mut rights = Vec::new();
            for pair in pairs {
                let pair = object(pair, what)?;
                strict(pair, what, &["left", "right"], &[])?;
                text(&pair["left"], what, policy.held(QUESTION_TEXT_MAX))?;
                rights.push(index(&pair["right"], what)?);
            }
            if rights.iter().any(|r| *r >= options.len() as f64) {
                return fail("Every pair needs a choice from the pool.");
            }
            Ok(Answer::of(kind))
        }
        "ordering" => {
            strict(map, what, &["items", "type"], &[])?;
            list(&map["items"], what, 2, policy)?;
            Ok(Answer::of(kind))
        }
        "gaps" => {
            strict(map, what, &["accepted", "type"], &[])?;
            // As many as the text numbers (a gap's number is its key, which
            // two editors cannot both add past the cap).
            let lists = array(&map["accepted"], what, 1, QUESTION_ANSWERS_MAX)?;
            for item in lists {
                list(item, what, 1, policy)?;
            }
            Ok(Answer {
                gaps: lists.len(),
                ..Answer::of(kind)
            })
        }
        "open" => {
            strict(map, what, &["accepted", "type"], &[])?;
            // At most one sample answer, and it is optional (Epo 2026-10-15):
            // a quiz's within its own cap, the bank's a question text, as Go
            // holds them (a question text may be shorter than a sample).
            let max = policy.held(if policy.bank {
                QUESTION_TEXT_MAX
            } else {
                QUIZ_OPEN_ANSWER_MAX
            });
            let accepted = array(&map["accepted"], what, 0, 1)?
                .iter()
                .map(|item| text(item, what, max))
                .collect::<Result<Vec<_>, _>>()?;
            Ok(Answer {
                open_accepted: accepted,
                ..Answer::of(kind)
            })
        }
        "canvas" => {
            // Answered on the part's canvas or, shared, the one above it (Epo
            // 2026-11-23), with an optional drawn sample answer: its board and
            // image, both the quiz's editor assets (Q3).
            strict(map, what, &["type"], &["sample", "shared"])?;
            let shared = present(map, "shared");
            if shared.is_some_and(|v| v != &Value::Bool(true)) {
                return fail(format!("{what}: shared must be true"));
            }
            let sample = present(map, "sample");
            if let Some(sample) = sample {
                let sample = object(sample, "sample")?;
                strict(sample, "sample", &["board", "image"], &[])?;
                identifier(&sample["board"], "sample")?;
                identifier(&sample["image"], "sample")?;
            }
            Ok(Answer {
                shared: shared.is_some(),
                sample: sample.is_some(),
                ..Answer::of(kind)
            })
        }
        _ => fail(format!("{what}: invalid type")),
    }
}

/// A question's block list: a canvas among them too, which the checks after
/// the schema place ([validate_question]).
fn block_list(value: &Value, min: usize, policy: &Policy) -> Result<Vec<Block>, String> {
    array(value, "blocks", min, policy.held(QUESTION_BLOCKS_MAX))?
        .iter()
        .map(|block| match block.get("type").and_then(Value::as_str) {
            Some("canvas") => canvas(object(block, "block")?),
            _ => block_in(block, false, policy),
        })
        .collect()
}

/// A canvas (Epo 2026-11-23): empty, or its board (an editor asset of the
/// `board` purpose, holding the board JSON, Epo 2026-12-12) and its picture
/// (a quiz image) together,
/// both the quiz's editor assets, and a drawn one's pictures (Epo 2026-12-10,
/// P8, [canvas_pictures]). Only a question's block lists take one; [block], a
/// note's, refuses it.
fn canvas(map: &Map<String, Value>) -> Result<Block, String> {
    let what = "block";
    strict(map, what, &["type"], &["board", "image", "pictures"])?;
    let board = present(map, "board")
        .map(|v| identifier(v, what))
        .transpose()?;
    let image = present(map, "image")
        .map(|v| identifier(v, what))
        .transpose()?;
    if board.is_some() != image.is_some() {
        return fail("A drawn canvas needs both its board and its picture.");
    }
    if let Some(pictures) = present(map, "pictures") {
        if board.is_none() {
            return fail("Only a drawn canvas holds pictures.");
        }
        canvas_pictures(pictures)?;
    }
    Ok(Block {
        kind: "canvas".into(),
        text: None,
        image: image.map(|id| ("assetId", id)),
        description: None,
    })
}

/// A picture's id on a board, the one its image block keeps (`sourceId`):
/// BlockSuite's hash of the file (base64url), or the asset id an agent's
/// image names (Go `questions.PictureID`).
pub fn picture_id(id: &str) -> bool {
    (1..=128).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'=' | b'-'))
}

/// A drawn canvas's pictures (Epo 2026-12-10, P8): each picture's id on the
/// board ([picture_id]) to the image asset holding its file, at least one
/// and at most the server-drawn board's ([server_drawn::pictures], counting
/// files as Go's save does); answers the assets, in the ids' order. The ids
/// stay with the board, so a copy changes only the assets.
pub fn canvas_pictures(value: &Value) -> Result<Vec<String>, String> {
    let what = "block";
    let Some(pictures) = value.as_object().filter(|map| !map.is_empty()) else {
        return fail(format!("{what}: invalid canvas pictures"));
    };
    server_drawn::pictures(pictures.len()).map_err(|refused| refused.message())?;
    pictures
        .iter()
        .map(|(id, asset)| {
            if !picture_id(id) {
                return fail(format!("{what}: invalid canvas picture"));
            }
            identifier(asset, what)
        })
        .collect()
}

/// The canvases one block list holds, the stem's, a group's or a part's (Epo
/// 2026-11-23): one, which an editor stops at (TS `PART_CANVASES_MAX`).
pub const PART_CANVASES_MAX: usize = 1;

fn part(value: &Value, policy: &Policy) -> Result<Part, String> {
    let what = "part";
    let map = object(value, what)?;
    strict(
        map,
        what,
        &["answer", "blocks", "id", "marks", "solution"],
        &[
            "awarded",
            "calculation",
            "group",
            "itemAwards",
            "markscheme",
        ],
    )?;
    let calculated = present(map, "calculation").is_some();
    // How many answer formulas the template holds: one makes a short answer,
    // several an mcq, as Go reads it (Epo 2026-12-21, "Rust answer-type check").
    let mut formulas = None;
    if let Some(raw) = present(map, "calculation") {
        let spec = text(raw, what, 4096)?;
        // At most 4096 bytes, as Go and the editor cap it (`text` counts code
        // points). Its keys are read with their exact case, as Go reads them.
        if raw.as_str().map_or(0, str::len) > 4096 {
            return fail("invalid calculation".to_string());
        }
        let Ok(Value::Object(spec)) = serde_json::from_str::<Value>(&spec) else {
            return fail("invalid calculation".to_string());
        };
        match spec.get("answers").and_then(Value::as_array).map(Vec::len) {
            Some(n) if n > 0 => formulas = Some(n),
            _ => return fail("invalid calculation".to_string()),
        }
    }
    let group = match present(map, "group") {
        Some(group) => Some(identifier(group, what)?),
        None => None,
    };
    let Answer {
        kind: answer,
        gaps,
        open_accepted,
        shared,
        sample,
    } = answer(&map["answer"], policy)?;
    if let Some(n) = formulas
        && answer != if n == 1 { "short" } else { "mcq" }
    {
        return fail("invalid calculated question");
    }
    let awarded = match present(map, "awarded") {
        Some(v) => {
            let n = number(v, what)?;
            if n < 0.0 {
                return fail(format!("{what}: awarded must be nonnegative"));
            }
            Some(n)
        }
        None => None,
    };
    let blocks = block_list(&map["blocks"], 1, policy)?;
    let id = identifier(&map["id"], what)?;
    let item_awards = match present(map, "itemAwards") {
        Some(v) => Some(
            array(v, what, 0, usize::MAX)?
                .iter()
                .map(|n| number(n, what))
                .collect::<Result<Vec<_>, _>>()?,
        ),
        None => None,
    };
    let marks = integer(&map["marks"], what)?;
    let markscheme = match present(map, "markscheme") {
        Some(v) => {
            let mut items = Vec::new();
            for item in array(v, what, 1, QUESTION_MARKSCHEME_MAX)? {
                let item = object(item, what)?;
                strict(item, what, &["marks", "text"], &[])?;
                let marks = integer(&item["marks"], what)?;
                if marks < 1.0 {
                    return fail(format!("{what}: marking item marks below 1"));
                }
                let Some(raw) = item["text"].as_str() else {
                    return fail(format!("{what}: marking item text must be a string"));
                };
                let trimmed = js_trim(raw);
                if trimmed.is_empty() || utf16_len(trimmed) > policy.held(QUESTION_MARK_ITEM_MAX) {
                    return fail(format!("{what}: invalid marking item text"));
                }
                items.push(marks);
            }
            Some(items)
        }
        None => None,
    };
    // A part's marks are its marking items' total where it has them, which two
    // editors' items merged at once may take past the cap, up to twice it; a
    // part turned closed meanwhile keeps it, so any part may hold it.
    let max_marks = policy.held(QUESTION_MARKS_MAX as usize) as f64;
    if !(1.0..=max_marks).contains(&marks) {
        return fail(format!("{what}: marks out of range"));
    }
    let solution = block_list(&map["solution"], 0, policy)?;
    Ok(Part {
        id,
        group,
        answer,
        gaps,
        open_accepted,
        awarded,
        item_awards,
        marks,
        markscheme,
        blocks,
        solution,
        shared,
        sample,
        calculated,
    })
}

/// A group of parts (Epo 2026-11-04): text and figures, the stem's block kinds
/// and caps, with no answer or marks. Strict, so it holds no group of its own.
struct Group {
    id: String,
    blocks: Vec<Block>,
}

fn group(value: &Value, policy: &Policy) -> Result<Group, String> {
    let what = "group";
    let map = object(value, what)?;
    strict(map, what, &["blocks", "id"], &[])?;
    Ok(Group {
        id: identifier(&map["id"], what)?,
        blocks: block_list(&map["blocks"], 0, policy)?,
    })
}

/// A part names a group the question holds, a group's parts sit next to each
/// other in the flat list, and a group has at least one part.
fn check_groups(groups: &[Group], parts: &[Part]) -> Check {
    let mut held = HashSet::new();
    for group in groups {
        if !held.insert(group.id.as_str()) {
            return fail("Group IDs must be unique.");
        }
    }
    let mut seen = HashSet::new();
    let mut previous = None;
    for part in parts {
        let Some(id) = part.group.as_deref() else {
            previous = None;
            continue;
        };
        if !held.contains(id) {
            return fail("A part names a group the question does not have.");
        }
        if seen.contains(id) && previous != Some(id) {
            return fail("A group's parts must sit next to each other.");
        }
        seen.insert(id);
        previous = Some(id);
    }
    if seen.len() != held.len() {
        return fail("A group needs at least one part.");
    }
    Ok(())
}

/// What a merge of two editors' changes can leave, as readers take it (Epo
/// 2026-11-04): a part naming a group that is gone has no group, a group with
/// no parts goes, and a group's parts come together at the first one's place,
/// in their order; `groups` lists what is left in reading order. The
/// browser's `repairGroups` is the same; both run
/// testdata/repairs/groups.json.
pub fn repair_groups(question: &mut Value) {
    let held: HashMap<String, Value> = question
        .get("groups")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|group| {
            let id = group.get("id")?.as_str()?;
            Some((id.to_owned(), group.clone()))
        })
        .collect();
    let Some(parts) = question.get_mut("parts").and_then(Value::as_array_mut) else {
        return;
    };
    let mut gathered: Vec<Value> = Vec::with_capacity(parts.len());
    let mut groups: Vec<Value> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    let of = |part: &Value| part.get("group").and_then(Value::as_str).map(str::to_owned);
    for at in 0..parts.len() {
        let Some(id) = of(&parts[at]) else {
            gathered.push(parts[at].clone());
            continue;
        };
        let Some(group) = held.get(&id) else {
            let mut part = parts[at].clone();
            if let Some(part) = part.as_object_mut() {
                part.remove("group");
            }
            gathered.push(part);
            continue;
        };
        if seen.insert(id.clone()) {
            groups.push(group.clone());
            gathered.extend(
                parts
                    .iter()
                    .filter(|part| of(part).as_deref() == Some(&id))
                    .cloned(),
            );
        }
    }
    *parts = gathered;
    let Some(question) = question.as_object_mut() else {
        return;
    };
    if groups.is_empty() {
        question.remove("groups");
    } else {
        question.insert("groups".into(), Value::Array(groups));
    }
}

/// A question as the schema leaves it.
pub struct Question {
    pub id: String,
    pub open_parts: usize,
    pub part_ids: Vec<String>,
}

/// `hostedAsset(url, base)`.
fn hosted_asset(value: &str, base: Option<&str>) -> bool {
    let Some(base) = base else {
        return false;
    };
    let (Ok(url), Ok(allowed)) = (url::Url::parse(value), url::Url::parse(base)) else {
        return false;
    };
    let prefix = format!(
        "{}/",
        allowed.path().strip_suffix('/').unwrap_or(allowed.path())
    );
    url.scheme() == "https"
        && url.username().is_empty()
        && url.password().is_none_or(str::is_empty)
        && url.query().is_none_or(str::is_empty)
        && url.fragment().is_none_or(str::is_empty)
        && url.origin() == allowed.origin()
        && url.path().starts_with(&prefix)
}

/// `validateQuestion(value, policy)`.
pub fn validate_question(value: &Value, policy: &Policy) -> Result<Question, String> {
    let what = "question";
    let map = object(value, what)?;
    strict(
        map,
        what,
        &["id", "labels", "layout", "parts", "stem"],
        &["groups", "level", "topicIds"],
    )?;
    let id = identifier(&map["id"], what)?;
    // Its own topics (Epo 2026-11-15); absent or empty follows the quiz's.
    optional(map, "topicIds", |v| {
        let mut seen = HashSet::new();
        for topic in array(v, what, 0, QUESTION_TOPICS_MAX)? {
            if !seen.insert(identifier(topic, what)?) {
                return fail(format!("{what}: a topic is listed twice"));
            }
        }
        Ok(())
    })?;
    one_of(&map["labels"], what, &["letters", "numbers"])?;
    one_of(&map["layout"], what, &["paper", "split"])?;
    optional(map, "level", |v| {
        one_of(v, what, &["recall", "application", "analysis"]).map(|_| ())
    })?;
    let parts: Vec<Part> = array(&map["parts"], what, 1, QUESTION_PARTS_MAX)?
        .iter()
        .map(|value| part(value, policy))
        .collect::<Result<_, _>>()?;
    let stem = block_list(&map["stem"], 0, policy)?;
    let groups = match present(map, "groups") {
        Some(groups) => array(groups, what, 0, QUESTION_PARTS_MAX)?
            .iter()
            .map(|value| group(value, policy))
            .collect::<Result<Vec<_>, _>>()?,
        None => Vec::new(),
    };
    check_groups(&groups, &parts)?;
    // A calculated question is one part, as Go reads it: a tab from before
    // calculations could add one around it (Epo 2026-12-21).
    if parts.len() > 1 && parts.iter().any(|p| p.calculated) {
        return fail("A calculated question has one part.");
    }

    let mut ids = HashSet::new();
    for part in &parts {
        if !ids.insert(part.id.as_str()) {
            return fail("Part IDs must be unique.");
        }
        if !policy.snapshot && (part.awarded.is_some() || part.item_awards.is_some()) {
            return fail("Authored questions cannot contain awarded marks.");
        }
        if part.answer == "gaps" {
            let numbers: Vec<String> = part
                .blocks
                .iter()
                .filter(|b| b.kind == "text")
                .flat_map(|b| {
                    GAP_MARKER
                        .captures_iter(b.text.as_deref().unwrap_or(""))
                        .map(|c| js_number_string(&c[1]))
                        .collect::<Vec<_>>()
                })
                .collect();
            let expected: Vec<String> = (1..=part.gaps).map(|n| n.to_string()).collect();
            if numbers.join(",") != expected.join(",") {
                return fail(
                    "Write each gap in the text as (1) ______, (2) ______ and so on, one per accepted list.",
                );
            }
        }
        if model_marked(&part.answer) != part.markscheme.is_some() {
            // The frozen Node corpus pins this wording (tests/validation.rs).
            return fail("Open answers need a marking scheme, and only open answers have one.");
        }
        let marks = part.markscheme.clone().unwrap_or_default();
        if part.markscheme.is_some() && marks.iter().sum::<f64>() != part.marks {
            return fail("The marking items must add up to the part's marks.");
        }
        if let Some(awarded) = part.awarded
            && (awarded > part.marks || (awarded * 2.0) % 1.0 != 0.0)
        {
            return fail("Awarded marks exceed the part or are not half marks.");
        }
        if let Some(awards) = &part.item_awards {
            let valid = part.markscheme.is_some()
                && awards.len() == marks.len()
                && awards
                    .iter()
                    .zip(&marks)
                    .all(|(award, item)| *award == 0.0 || *award == item / 2.0 || award == item)
                && Some(awards.iter().sum::<f64>()) == part.awarded;
            if !valid {
                return fail(
                    "Item awards must give none, half or all of each marking item's marks.",
                );
            }
        }
        if policy.bank && part.solution.is_empty() {
            return fail("Bank questions need a worked solution for every part.");
        }
        // A canvas part answers on a canvas, which bank images (public links)
        // cannot hold yet: its own, or the one above it (shared, Epo
        // 2026-11-23), its group's else the stem's.
        if policy.bank && part.answer == "canvas" {
            return fail("Bank questions can't hold a canvas yet.");
        }
        let group = groups
            .iter()
            .find(|g| part.group.as_deref() == Some(g.id.as_str()));
        let above = group.is_some_and(|g| canvases(&g.blocks) > 0) || canvases(&stem) > 0;
        if part.answer == "canvas" && part.shared && !above {
            return fail(
                "A canvas part answered in the canvas above needs one in the opening text or its group.",
            );
        }
        if part.answer == "canvas" && !part.shared && canvases(&part.blocks) == 0 {
            return fail("A canvas part needs its canvas.");
        }
        // A quiz's caps as its merges may leave them: up to twice each.
        let items = merged_cap(QUIZ_MARKSCHEME_MAX);
        if !policy.bank && marks.len() > items {
            return fail(format!("A part has at most {items} marking items."));
        }
        let length = merged_cap(QUIZ_OPEN_ANSWER_MAX);
        if !policy.bank
            && part.answer == "open"
            && part.open_accepted.iter().any(|t| code_points(t) > length)
        {
            return fail(format!(
                "Sample answers are limited to {length} characters."
            ));
        }
    }
    let most = merged_cap(QUIZ_QUESTION_PARTS_MAX);
    if !policy.bank && parts.len() > most {
        return fail(format!("A question has at most {most} parts."));
    }
    // The stem, a group and a part each take one canvas (Epo 2026-11-23),
    // which two editors' adds at once may make two; the bank none yet, and
    // an explanation none.
    let lists: Vec<&[Block]> = std::iter::once(stem.as_slice())
        .chain(groups.iter().map(|g| g.blocks.as_slice()))
        .chain(parts.iter().map(|p| p.blocks.as_slice()))
        .collect();
    if policy.bank
        && lists
            .iter()
            .any(|blocks| blocks.iter().any(|b| b.kind == "film"))
    {
        return fail("Bank questions can't hold a film.");
    }
    if policy.bank && lists.iter().any(|blocks| canvases(blocks) > 0) {
        return fail("Bank questions can't hold a canvas yet.");
    }
    if lists
        .iter()
        .any(|blocks| canvases(blocks) > policy.held(PART_CANVASES_MAX))
    {
        return fail("The opening text, a group and a part each hold at most one canvas.");
    }
    if parts
        .iter()
        .any(|p| p.solution.iter().any(|b| b.kind == "film"))
    {
        return fail("Films belong in question content.");
    }
    if parts.iter().any(|p| canvases(&p.solution) > 0) {
        return fail(
            "A canvas goes in the opening text, a group or a part's text, not an explanation.",
        );
    }
    // The grader is sent every image but the explanations' (Epo 2026-11-23,
    // Go's `questionFigures`); canvases are counted on their own, their
    // blocks and the drawn sample answers.
    let images: usize = lists
        .iter()
        .map(|blocks| blocks.iter().filter(|b| b.kind == "image").count())
        .sum();
    if images > QUESTION_IMAGES_MAX {
        return fail(format!(
            "A question has at most {QUESTION_IMAGES_MAX} images outside its explanations."
        ));
    }
    let total: usize = lists.iter().map(|blocks| canvases(blocks)).sum::<usize>()
        + parts.iter().filter(|p| p.sample).count();
    if total > QUESTION_CANVASES_MAX {
        return fail(format!(
            "A question has at most {QUESTION_CANVASES_MAX} canvases, its drawn sample answers included."
        ));
    }
    for block in stem
        .iter()
        .chain(groups.iter().flat_map(|g| g.blocks.iter()))
        .chain(
            parts
                .iter()
                .flat_map(|p| p.blocks.iter().chain(&p.solution)),
        )
    {
        block.description_fits(policy.bank)?;
        if block.kind != "image" {
            continue;
        }
        let refused = match &block.image {
            Some(("url", url)) => !policy.hosted(url),
            Some(("assetId", _)) => policy.bank,
            _ => false,
        };
        if refused {
            return fail("Figures must use the configured bank asset host.");
        }
    }
    Ok(Question {
        id,
        open_parts: parts.iter().filter(|p| model_marked(&p.answer)).count(),
        part_ids: parts.into_iter().map(|p| p.id).collect(),
    })
}

/// The canvases a block list holds.
fn canvases(blocks: &[Block]) -> usize {
    blocks.iter().filter(|b| b.kind == "canvas").count()
}

/// Answer types a model marks against the part's marking items: written
/// (open) and drawn (canvas) answers.
pub fn model_marked(answer: &str) -> bool {
    answer == "open" || answer == "canvas"
}

/// `Number(digits)` as JS prints it (leading zeros dropped).
fn js_number_string(digits: &str) -> String {
    let trimmed = digits.trim_start_matches('0');
    if trimmed.is_empty() {
        return "0".into();
    }
    match trimmed.parse::<f64>() {
        Ok(n) => crate::json::js_number(n),
        Err(_) => trimmed.into(),
    }
}

/// `assertQuizBounds`: one attempt's open parts fit one grading request; a
/// quiz's parts and AI-marked parts up to twice their caps, as two editors'
/// adds at once may leave them (Epo 2026-11-22).
pub fn assert_quiz_bounds(parts: usize, open_parts: usize) -> Check {
    let (most, open) = (merged_cap(QUIZ_PARTS_MAX), merged_cap(QUIZ_OPEN_PARTS_MAX));
    if parts > most {
        return fail(format!("A quiz has at most {most} parts."));
    }
    if open_parts > open {
        return fail(format!("A quiz has at most {open} AI-marked parts."));
    }
    Ok(())
}
