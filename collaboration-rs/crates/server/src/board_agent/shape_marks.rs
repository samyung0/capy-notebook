//! A canvas shape's figure (`shapeMarks.ts`, `shapeKinds.ts`,
//! `polygonShape.ts`): the marks a shape that takes them stores, as the
//! board's rules check them, and the frame they are drawn in, as the editor
//! reads them as graph elements and stores them back. A point on the outline
//! is stored by where it sits on it (degrees round a circle, a polygon's side
//! number plus a share of it), the centre or a corner by its ready-made id,
//! any other point and a label as shares of the marks' box from its middle,
//! y up, and a circle's radius as a share of its mean side.

use serde_json::{Map, Value, json};
use yrs::Any;

use super::records::number_json;
use super::rules::{finite, in_enum};
use super::settle::tidy;
use crate::board_catalog::limits::{SHAPE_CORNERS_MAX, SHAPE_CORNERS_MIN};

pub type Vec2 = [f64; 2];

const DEGREE: f64 = std::f64::consts::PI / 180.0;

/// How far past the shape's box the editor places a point or label, in
/// boxes from its middle.
const PLACE_REACH: f64 = 2.0;
/// The sides a marks frame may have, as shares of the shape's box.
const FRAME_SIDE_MIN: f64 = 1.0 / 4.0;
const FRAME_SIDE_MAX: f64 = 4.0;
/// How far a stored point or label may sit from its box's middle, in shares
/// of it.
const SHARE_MAX: f64 = (PLACE_REACH * 2.0) / FRAME_SIDE_MIN;

/// Each board polygon's corners as fractions of its box, clockwise from the
/// top, as BlockSuite draws them (`shapeKinds.ts` `BOX_CORNERS`).
fn box_corners(kind: &str) -> Option<&'static [Vec2]> {
    Some(match kind {
        "diamond" => &[[0.5, 0.0], [1.0, 0.5], [0.5, 1.0], [0.0, 0.5]],
        "rect" => &[[0.0, 0.0], [1.0, 0.0], [1.0, 1.0], [0.0, 1.0]],
        "triangle" => &[[0.5, 0.0], [1.0, 1.0], [0.0, 1.0]],
        "hexagon" => &[
            [0.25, 0.0],
            [0.75, 0.0],
            [1.0, 0.5],
            [0.75, 1.0],
            [0.25, 1.0],
            [0.0, 0.5],
        ],
        "parallelogram" => &[[0.25, 0.0], [1.0, 0.0], [0.75, 1.0], [0.0, 1.0]],
        "pentagon" => &[
            [0.5, 0.0],
            [1.0, 0.38],
            [0.81, 1.0],
            [0.19, 1.0],
            [0.0, 0.38],
        ],
        "rightTriangle" => &[[0.0, 0.0], [1.0, 1.0], [0.0, 1.0]],
        "trapezium" => &[[0.25, 0.0], [0.75, 0.0], [1.0, 1.0], [0.0, 1.0]],
        _ => return None,
    })
}

/// Corners as a figure's marks count them: from the bottom left, round the
/// way textbooks letter a figure (`shapeKinds.ts` `inMarkOrder`).
fn in_mark_order(corners: &[Vec2]) -> Vec<Vec2> {
    let round: Vec<Vec2> = corners.iter().rev().copied().collect();
    let mut first = 0;
    for (i, [x, y]) in round.iter().enumerate() {
        let [fx, fy] = round[first];
        if *y > fy + 1e-9 || ((y - fy).abs() <= 1e-9 && *x < fx) {
            first = i;
        }
    }
    [&round[first..], &round[..first]].concat()
}

/// Whether a value is one of the board's polygon shape types (the catalog's
/// `boardPolygon`).
pub fn is_board_polygon(kind: &str) -> bool {
    in_enum("boardPolygon", &Any::from(kind))
}

/// The shapes that take marks: a circle, the board's polygons and a polygon
/// of its own corners.
pub fn is_marked_shape(kind: &str) -> bool {
    kind == "ellipse" || kind == "polygon" || is_board_polygon(kind)
}

/// A board polygon's corners in mark order, as fractions of its box.
fn board_corners(kind: &str) -> Vec<Vec2> {
    box_corners(kind).map(in_mark_order).unwrap_or_default()
}

/// The type a shape's marks are made on (`markTypeOf`): its own, or for a
/// `polygon` the board polygon it was made from while its corners number
/// that type's.
pub fn mark_type_of<'a>(
    shape_type: &'a str,
    corners: Option<usize>,
    from: Option<&'a str>,
) -> &'a str {
    match from {
        Some(from)
            if shape_type == "polygon"
                && is_board_polygon(from)
                && corners == Some(board_corners(from).len()) =>
        {
            from
        }
        _ => shape_type,
    }
}

/// Whether a shape takes marks: a rounded rectangle's corners are curves.
pub fn takes_marks(shape_type: &str, radius: f64) -> bool {
    is_marked_shape(shape_type) && !(shape_type == "rect" && radius > 0.0)
}

/// A shape's corners in mark order, as fractions of its box: a board
/// polygon's own, a `polygon`'s stored ones, a circle none.
fn mark_corners(shape_type: &str, corners: Option<&[Vec2]>) -> Vec<Vec2> {
    match shape_type {
        "ellipse" => Vec::new(),
        "polygon" => corners.map(<[Vec2]>::to_vec).unwrap_or_default(),
        kind => board_corners(kind),
    }
}

/// What a shape's outline is drawn from (`ShapeFrame`).
pub struct ShapeFrame<'a> {
    pub shape_type: &'a str,
    pub corners: Option<&'a [Vec2]>,
    pub marks_frame: Option<[f64; 4]>,
    pub stroke_width: f64,
    pub w: f64,
    pub h: f64,
}

pub enum Rim {
    Circle(f64),
    Polygon(Vec<Vec2>),
}

/// The outline the marks stand on, in the shape's frame: the box it fills in
/// the frame's units (`span`), and the box the marks' places, labels and
/// circles are shares of (`base`).
pub struct Outline {
    pub base_middle: Vec2,
    pub base_span: Vec2,
    pub span: Vec2,
    pub rim: Rim,
}

impl Outline {
    fn corner_count(&self) -> usize {
        match &self.rim {
            Rim::Circle(_) => 0,
            Rim::Polygon(corners) => corners.len(),
        }
    }
}

/// JavaScript's `Math.max`: NaN when either is.
fn js_max(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() {
        f64::NAN
    } else {
        a.max(b)
    }
}

fn js_min(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() {
        f64::NAN
    } else {
        a.min(b)
    }
}

/// The outline as BlockSuite draws it: inside the box by half the stroke
/// (`outlineOf`).
pub fn outline_of(frame: &ShapeFrame) -> Outline {
    let inset = js_max(frame.stroke_width, 0.0);
    let (width, height) = (js_max(1.0, frame.w - inset), js_max(1.0, frame.h - inset));
    if frame.shape_type == "ellipse" {
        let r = (width + height) / 4.0;
        let span = [r * 2.0, r * 2.0];
        return Outline {
            base_middle: [0.0, 0.0],
            base_span: span,
            span,
            rim: Rim::Circle(r),
        };
    }
    let [x, y, fw, fh] = match frame.marks_frame {
        Some(marks_frame) if frame.shape_type == "polygon" => marks_frame,
        _ => [0.0, 0.0, 1.0, 1.0],
    };
    Outline {
        base_middle: [x * width, y * height],
        base_span: [fw * width, fh * height],
        span: [width, height],
        rim: Rim::Polygon(
            mark_corners(frame.shape_type, frame.corners)
                .into_iter()
                .map(|[fx, fy]| [(fx - 0.5) * width, (0.5 - fy) * height])
                .collect(),
        ),
    }
}

/// Where a point sits: a circle's centre, along the outline, or anywhere as
/// shares of the marks' box (`Place`).
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Place {
    Centre,
    Along(f64),
    Shares(Vec2),
}

impl Place {
    pub fn of(value: &Value) -> Option<Place> {
        match value {
            Value::String(text) if text == "centre" => Some(Place::Centre),
            Value::Number(number) => number.as_f64().map(Place::Along),
            value => vec2(value).map(Place::Shares),
        }
    }

    pub fn json(self) -> Value {
        match self {
            Place::Centre => json!("centre"),
            Place::Along(at) => number_json(at),
            Place::Shares([x, y]) => json!([number_json(x), number_json(y)]),
        }
    }
}

/// Two numbers, as a place, a coordinate or shares.
pub fn vec2(value: &Value) -> Option<Vec2> {
    match value.as_array()?.as_slice() {
        [x, y] => Some([x.as_f64()?, y.as_f64()?]),
        _ => None,
    }
}

fn vec2_json([x, y]: Vec2) -> Value {
    json!([number_json(x), number_json(y)])
}

/// A circle's radius is kept as a share of the box's mean side.
fn mean_side([width, height]: Vec2) -> f64 {
    (width + height) / 2.0
}

/// Shares of the marks' box as a place in the frame.
fn from_shares(outline: &Outline, [sx, sy]: Vec2) -> Vec2 {
    let (middle, span) = (outline.base_middle, outline.base_span);
    [
        tidy(middle[0] + sx * span[0]),
        tidy(middle[1] + sy * span[1]),
    ]
}

/// A place in the frame, held within `PLACE_REACH` of the shape's box, as
/// shares of the marks' box.
fn to_shares(outline: &Outline, [x, y]: Vec2) -> Vec2 {
    let (middle, span) = (outline.base_middle, outline.base_span);
    let [width, height] = outline.span;
    let near =
        |value: f64, side: f64| js_max(-PLACE_REACH * side, js_min(PLACE_REACH * side, value));
    [
        tidy((near(x, width) - middle[0]) / span[0]),
        tidy((near(y, height) - middle[1]) / span[1]),
    ]
}

/// Where a place is in the shape's frame; none where the outline has no such
/// place (`placeAt`).
pub fn place_at(outline: &Outline, at: Place) -> Option<Vec2> {
    let at = match at {
        Place::Shares(shares) => return Some(from_shares(outline, shares)),
        Place::Centre => {
            return matches!(outline.rim, Rim::Circle(_)).then_some([0.0, 0.0]);
        }
        Place::Along(at) => at,
    };
    match &outline.rim {
        Rim::Circle(r) => Some([tidy(r * (at * DEGREE).cos()), tidy(r * (at * DEGREE).sin())]),
        Rim::Polygon(corners) => {
            if !(at >= 0.0 && at < corners.len() as f64) {
                return None;
            }
            let side = at.floor();
            let t = at - side;
            let side = side as usize;
            let (a, b) = (corners[side], corners[(side + 1) % corners.len()]);
            Some([
                tidy(a[0] + (b[0] - a[0]) * t),
                tidy(a[1] + (b[1] - a[1]) * t),
            ])
        }
    }
}

/// The points every shape has before any is stored: a circle's centre and a
/// polygon's corners, by fixed ids (`readyPlaces`).
pub fn ready_places(shape: &str, corners: usize) -> Vec<(Place, String)> {
    if shape == "ellipse" {
        return vec![(Place::Centre, format!("{shape}-o"))];
    }
    (0..corners)
        .map(|i| (Place::Along(i as f64), format!("{shape}-{i}")))
        .collect()
}

/// The id of the outline as the editor sees it.
pub fn outline_id(shape: &str) -> String {
    format!("{shape}-outline")
}

/// The outline as a hidden element on the ready points (`outlineElement`).
pub fn outline_element(shape: &str, outline: &Outline) -> Value {
    match &outline.rim {
        Rim::Circle(r) => json!({
            "center": format!("{shape}-o"),
            "hidden": true,
            "id": outline_id(shape),
            "radius": number_json(*r),
            "type": "circle",
        }),
        Rim::Polygon(corners) => json!({
            "hidden": true,
            "id": outline_id(shape),
            "points": ready_places(shape, corners.len()).into_iter().map(|(_, id)| id).collect::<Vec<_>>(),
            "type": "polygon",
        }),
    }
}

/// A place along the outline kept within it (`along`).
fn along(outline: &Outline, t: f64) -> f64 {
    let whole = match outline.rim {
        Rim::Circle(_) => 360.0,
        Rim::Polygon(ref corners) => corners.len() as f64,
    };
    let at = tidy(((t % whole) + whole) % whole);
    if at >= whole { 0.0 } else { at }
}

fn without(value: &Value, keys: &[&str]) -> Map<String, Value> {
    let mut map = value.as_object().cloned().unwrap_or_default();
    for key in keys {
        map.remove(*key);
    }
    map
}

fn str_at<'v>(value: &'v Value, key: &str) -> Option<&'v str> {
    value.get(key).and_then(Value::as_str)
}

fn ids_at(value: &Value, key: &str) -> Vec<String> {
    value
        .get(key)
        .and_then(Value::as_array)
        .map(|ids| {
            ids.iter()
                .filter_map(|id| id.as_str().map(str::to_owned))
                .collect()
        })
        .unwrap_or_default()
}

/// The ids a built mark stands on.
fn stands_on(mark: &Value) -> Vec<String> {
    match str_at(mark, "type") {
        Some("arc" | "sector") => {
            let mut ids: Vec<String> = str_at(mark, "center")
                .map(str::to_owned)
                .into_iter()
                .collect();
            ids.extend(ids_at(mark, "points"));
            ids
        }
        Some("circle") => str_at(mark, "center")
            .map(str::to_owned)
            .into_iter()
            .collect(),
        _ => ids_at(mark, "points"),
    }
}

/// The marks made on `shape` as graph elements on its outline
/// (`marksToGraph`): a point whose place the outline has not is left out,
/// and what stands on it with it; a point along the outline holds a rule on
/// it; a ready-made point something stands on but not stored comes as a
/// hidden point.
pub fn marks_to_graph(marks: &[Value], shape: &str, outline: &Outline) -> Vec<Value> {
    let mut out: Vec<Value> = Vec::new();
    let mut placed = std::collections::HashSet::new();
    let ready: Vec<(Place, String)> = ready_places(shape, outline.corner_count());
    let ready_at = |id: &str| ready.iter().find(|(_, own)| own == id).map(|(at, _)| *at);
    let ours = |mark: &&Value| str_at(mark, "shape") == Some(shape);
    for mark in marks.iter().filter(ours) {
        match str_at(mark, "type") {
            Some("point") => {
                let Some(at) = mark.get("at").and_then(Place::of) else {
                    continue;
                };
                let Some(coords) = place_at(outline, at) else {
                    continue;
                };
                let id = str_at(mark, "id").unwrap_or_default();
                placed.insert(id.to_owned());
                let mut point = without(mark, &["at", "shape"]);
                point.insert("coords".into(), vec2_json(coords));
                if let Place::Along(t) = at
                    && ready_at(id).is_none()
                {
                    point.insert(
                        "rule".into(),
                        json!({ "kind": "on", "of": outline_id(shape), "t": number_json(t) }),
                    );
                }
                out.push(Value::Object(point));
            }
            Some("text") => {
                let Some(shares) = mark.get("coords").and_then(vec2) else {
                    continue;
                };
                let mut text = without(mark, &["shape"]);
                text.insert("coords".into(), vec2_json(from_shares(outline, shares)));
                out.push(Value::Object(text));
            }
            _ => {}
        }
    }
    for mark in marks.iter().filter(ours) {
        if matches!(str_at(mark, "type"), Some("point" | "text")) {
            continue;
        }
        let ids = stands_on(mark);
        if !ids
            .iter()
            .all(|id| placed.contains(id) || ready_at(id).is_some())
        {
            continue;
        }
        for id in &ids {
            let coords = ready_at(id).and_then(|at| place_at(outline, at));
            let Some(coords) = coords.filter(|_| !placed.contains(id)) else {
                continue;
            };
            placed.insert(id.clone());
            out.insert(
                0,
                json!({ "coords": vec2_json(coords), "hidden": true, "id": id, "type": "point" }),
            );
        }
        let mut built = without(mark, &["shape"]);
        if str_at(mark, "type") == Some("circle")
            && let Some(radius) = mark.get("radius").and_then(Value::as_f64)
        {
            built.insert(
                "radius".into(),
                number_json(tidy(radius * mean_side(outline.base_span))),
            );
        }
        out.push(Value::Object(built));
    }
    out
}

/// A graph element as stored on `shape` (`markOfGraph`): a ready-made point
/// at its own place, one caught on the outline where it caught, any other as
/// shares of the marks' box with what keeps it there; a label as shares; a
/// circle's radius as a share of the mean side; none for a kind a shape does
/// not hold.
pub fn mark_of_graph(element: &Value, shape: &str, outline: &Outline) -> Option<Value> {
    let tagged = |mut map: Map<String, Value>| {
        map.insert("shape".into(), json!(shape));
        Some(Value::Object(map))
    };
    match str_at(element, "type")? {
        "point" => {
            let mut point = without(element, &["coords", "rule"]);
            let id = str_at(element, "id").unwrap_or_default();
            let ready = ready_places(shape, outline.corner_count());
            if let Some((at, _)) = ready.iter().find(|(_, own)| own == id) {
                point.insert("at".into(), at.json());
                return tagged(point);
            }
            let rule = element.get("rule").filter(|rule| rule.is_object());
            if let Some(rule) = rule
                && str_at(rule, "kind") == Some("on")
                && str_at(rule, "of") == Some(outline_id(shape).as_str())
            {
                let t = rule.get("t").and_then(Value::as_f64).unwrap_or(f64::NAN);
                point.insert("at".into(), number_json(along(outline, t)));
                return tagged(point);
            }
            let coords = element.get("coords").and_then(vec2)?;
            point.insert(
                "at".into(),
                Place::Shares(to_shares(outline, coords)).json(),
            );
            if let Some(rule) = rule {
                point.insert("rule".into(), rule.clone());
            }
            tagged(point)
        }
        "text" => {
            let coords = element.get("coords").and_then(vec2)?;
            let mut text = without(element, &[]);
            text.insert("coords".into(), vec2_json(to_shares(outline, coords)));
            tagged(text)
        }
        "circle" => {
            let radius = element.get("radius").and_then(Value::as_f64)?;
            let mut circle = without(element, &[]);
            circle.insert(
                "radius".into(),
                number_json(tidy(radius / mean_side(outline.base_span))),
            );
            tagged(circle)
        }
        "segment" | "line" | "polygon" | "arc" | "sector" | "angle" => {
            tagged(without(element, &[]))
        }
        _ => None,
    }
}

/* ------------------------------------------------------------- checks */

fn numbers(value: &Any) -> Option<Vec<f64>> {
    match value {
        Any::Array(items) => items.iter().map(finite).collect(),
        _ => None,
    }
}

/// A polygon's stored corners (`isPolygonCorners`): 3 to 12, each a pair of
/// shares of its box.
pub fn is_polygon_corners(value: &Any) -> bool {
    let Any::Array(corners) = value else {
        return false;
    };
    (SHAPE_CORNERS_MIN as usize..=SHAPE_CORNERS_MAX as usize).contains(&corners.len())
        && corners.iter().all(|corner| {
            numbers(corner).is_some_and(|shares| {
                shares.len() == 2 && shares.iter().all(|share| (0.0..=1.0).contains(share))
            })
        })
}

/// A marks frame within its bounds (`isMarksFrame`).
pub fn is_marks_frame(value: &Any) -> bool {
    let side = |n: f64| (FRAME_SIDE_MIN..=FRAME_SIDE_MAX).contains(&n);
    matches!(numbers(value).as_deref(), Some(&[x, y, w, h])
        if x.abs() <= PLACE_REACH && y.abs() <= PLACE_REACH && side(w) && side(h))
}

/// A stored mark (`isShapeMark`): made on a shape that takes marks, a
/// point at a place that shape can have, a point or label within
/// `SHARE_MAX` of its box, the rest as every graph element is checked. A
/// `polygon` mark may stand on any corner a polygon can have. An agent's
/// refusal names the reason (`write.rs`), as a plane's element's does.
pub fn shape_mark_issue(mark: &Any) -> Result<(), String> {
    let Any::Map(map) = mark else {
        return Err("a mark is an object".into());
    };
    let Some(Any::String(shape)) = map.get("shape") else {
        return Err("a mark names the shape type it is on (shape)".into());
    };
    if !is_marked_shape(shape) {
        return Err(format!("the shape type {shape} takes no marks"));
    }
    let mut rest = (**map).clone();
    rest.remove("shape");
    match rest.get("type") {
        Some(Any::String(kind)) if &**kind == "point" => {
            let at = rest.remove("at");
            let sides = match &**shape {
                "ellipse" => 360.0,
                "polygon" => SHAPE_CORNERS_MAX as f64,
                kind => board_corners(kind).len() as f64,
            };
            let placed = match &at {
                Some(Any::String(at)) => &**at == "centre" && &**shape == "ellipse",
                Some(Any::Number(at)) => at.is_finite() && *at >= 0.0 && *at < sides,
                Some(at) => numbers(at).is_some_and(|shares| {
                    shares.len() == 2 && shares.iter().all(|share| share.abs() <= SHARE_MAX)
                }),
                None => false,
            };
            if !placed {
                let number = match &**shape {
                    "ellipse" => "\"centre\", degrees from 0 to below 360".to_owned(),
                    "polygon" => "a number below the polygon's corner count".to_owned(),
                    _ => format!("a number from 0 to below {sides}"),
                };
                return Err(format!(
                    "its at is no place on the {shape}: {number}, or [x, y] shares of the box"
                ));
            }
            rest.insert(
                "coords".into(),
                Any::Array(vec![Any::Number(0.0), Any::Number(0.0)].into()),
            );
            notes::figure_map::check_element(&Any::Map(rest.into()))
        }
        Some(Any::String(kind)) if &**kind == "text" => {
            let within = rest
                .get("coords")
                .and_then(numbers)
                .is_some_and(|coords| coords.iter().all(|value| value.abs() <= SHARE_MAX));
            notes::figure_map::check_element(&Any::Map(rest.into()))?;
            if within {
                Ok(())
            } else {
                Err("its coords reach too far from the box".into())
            }
        }
        Some(Any::String(kind))
            if matches!(
                &**kind,
                "segment" | "line" | "polygon" | "circle" | "angle" | "arc" | "sector"
            ) =>
        {
            notes::figure_map::check_element(&Any::Map(rest.into()))
        }
        Some(Any::String(kind)) => Err(format!("a shape holds no {kind}")),
        _ => Err("a mark needs its type".into()),
    }
}

pub fn is_shape_mark(mark: &Any) -> bool {
    shape_mark_issue(mark).is_ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::board_catalog::ENUMS;

    fn any(value: Value) -> Any {
        notes::figure_map::json_any(&value)
    }

    #[test]
    fn every_board_polygon_has_corners_in_mark_order() {
        let (_, polygons) = ENUMS
            .iter()
            .find(|(name, _)| *name == "boardPolygon")
            .unwrap();
        for polygon in *polygons {
            let crate::board_catalog::EnumValue::Str(kind) = polygon else {
                panic!("a board polygon is a name");
            };
            assert!(box_corners(kind).is_some(), "{kind}");
        }
        // From the bottom left, anticlockwise as the page shows it.
        assert_eq!(
            board_corners("triangle"),
            [[0.0, 1.0], [1.0, 1.0], [0.5, 0.0]]
        );
        assert_eq!(
            board_corners("rect"),
            [[0.0, 1.0], [1.0, 1.0], [1.0, 0.0], [0.0, 0.0]]
        );
    }

    #[test]
    fn a_polygon_takes_its_old_type_while_its_corners_number_it() {
        assert_eq!(
            mark_type_of("polygon", Some(3), Some("triangle")),
            "triangle"
        );
        assert_eq!(
            mark_type_of("polygon", Some(4), Some("triangle")),
            "polygon"
        );
        assert_eq!(mark_type_of("polygon", Some(3), None), "polygon");
        assert_eq!(mark_type_of("rect", Some(3), Some("triangle")), "rect");
        assert!(takes_marks("rect", 0.0) && !takes_marks("rect", 4.0));
        assert!(takes_marks("ellipse", 4.0) && !takes_marks("star", 0.0));
    }

    #[test]
    fn polygon_corners_are_three_to_twelve_shares() {
        assert!(is_polygon_corners(&any(json!([[0, 1], [1, 1], [0.5, 0]]))));
        assert!(!is_polygon_corners(&any(json!([[0, 1], [1, 1]]))));
        assert!(!is_polygon_corners(&any(json!([
            [0, 1],
            [1, 1],
            [0.5, 1.5]
        ]))));
        assert!(!is_polygon_corners(&any(json!([[0, 1], [1, 1], [0.5]]))));
        let thirteen: Vec<Value> = (0..13).map(|_| json!([0, 0])).collect();
        assert!(!is_polygon_corners(&any(json!(thirteen))));
    }

    #[test]
    fn a_marks_frame_stays_within_its_bounds() {
        assert!(is_marks_frame(&any(json!([0, 0, 1, 1]))));
        assert!(is_marks_frame(&any(json!([-2, 2, 0.25, 4]))));
        assert!(!is_marks_frame(&any(json!([2.5, 0, 1, 1]))));
        assert!(!is_marks_frame(&any(json!([0, 0, 0.2, 1]))));
        assert!(!is_marks_frame(&any(json!([0, 0, 1]))));
    }

    #[test]
    fn a_shape_mark_is_placed_where_its_shape_can_have_it() {
        let point = |shape: &str, at: Value| {
            is_shape_mark(&any(
                json!({ "id": "P", "type": "point", "shape": shape, "at": at }),
            ))
        };
        assert!(point("ellipse", json!("centre")));
        assert!(!point("triangle", json!("centre")));
        assert!(point("ellipse", json!(359.5)) && !point("ellipse", json!(360)));
        assert!(point("triangle", json!(2.5)) && !point("triangle", json!(3)));
        assert!(point("polygon", json!(11.9)) && !point("polygon", json!(12)));
        assert!(point("rect", json!([16, -16])) && !point("rect", json!([16.5, 0])));
        assert!(!point("star", json!(0)));
        assert!(is_shape_mark(&any(
            json!({ "id": "L", "type": "text", "shape": "rect", "coords": [0.5, 0.5], "text": "x" })
        )));
        assert!(!is_shape_mark(&any(
            json!({ "id": "L", "type": "text", "shape": "rect", "coords": [17, 0], "text": "x" })
        )));
        assert!(is_shape_mark(&any(
            json!({ "id": "s", "type": "segment", "shape": "rect", "points": ["rect-0", "rect-1"], "ticks": 1 })
        )));
        // A plane's own kinds a shape never holds.
        assert!(!is_shape_mark(&any(
            json!({ "id": "f", "type": "formula", "shape": "rect", "coords": [0, 0], "latex": "x" })
        )));
        assert!(!is_shape_mark(&any(
            json!({ "id": "P", "type": "point", "shape": "rect", "at": 0, "colour": "red" })
        )));
    }

    #[test]
    fn marks_go_to_the_graph_and_back() {
        // A 104 × 84 triangle with a stroke of 4 is 100 × 80 inside it.
        let outline = outline_of(&ShapeFrame {
            shape_type: "triangle",
            corners: None,
            marks_frame: None,
            stroke_width: 4.0,
            w: 104.0,
            h: 84.0,
        });
        let marks = [
            json!({ "id": "M", "type": "point", "shape": "triangle", "at": 0.5, "name": "M" }),
            json!({ "id": "C", "type": "point", "shape": "triangle", "at": [0, 0.25] }),
            json!({ "id": "s", "type": "segment", "shape": "triangle", "points": ["triangle-2", "M"] }),
            json!({ "id": "o", "type": "point", "shape": "rect", "at": 0 }),
        ];
        let graph = marks_to_graph(&marks, "triangle", &outline);
        assert_eq!(
            graph,
            [
                json!({ "id": "triangle-2", "type": "point", "coords": [0, 40], "hidden": true }),
                json!({ "id": "M", "type": "point", "name": "M", "coords": [0, -40], "rule": { "kind": "on", "of": "triangle-outline", "t": 0.5 } }),
                json!({ "id": "C", "type": "point", "coords": [0, 20] }),
                json!({ "id": "s", "type": "segment", "points": ["triangle-2", "M"] }),
            ]
        );
        for (element, mark) in graph[1..].iter().zip(&marks) {
            assert_eq!(
                mark_of_graph(element, "triangle", &outline).as_ref(),
                Some(mark)
            );
        }
        assert_eq!(
            outline_element("triangle", &outline),
            json!({ "hidden": true, "id": "triangle-outline", "points": ["triangle-0", "triangle-1", "triangle-2"], "type": "polygon" })
        );
    }
}
