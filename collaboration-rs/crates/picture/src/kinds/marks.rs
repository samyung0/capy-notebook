//! A canvas shape's marks (`shapeMarks.ts`, `boardShapeMarks.ts`'s painter
//! and extent, the vendored shape renderer's local changes 87 to 89): the
//! marks made on the shape's type, placed on its outline (`outlineOf`,
//! `placeAt`, `marksToGraph`) and drawn by the graph engine's `drawMarks`
//! over the shape and under its text, in the shape's frame (its box inside
//! half its stroke, turned with it), the figure's own polygons, circles and
//! ellipses in the shape's line. Their reach widens the shape's figure
//! (`figureOf`), which Done culls and frames by.

use std::collections::{HashMap, HashSet};
use std::f64::consts::PI;

use yrs::Any;

use super::plane::canvas::Canvas;
use super::plane::graph::{
    self, Element, Kind, Screen, ShapeLine, Vec2, View, export_paper, number, vec2,
};
use super::plane::keyed;
use super::{Ctx, Props};
use crate::board::Value;
use crate::geometry::Matrix;
use crate::{Refusal, colour, display};

/// `DefaultTheme.shapeStrokeColor` (Medium yellow).
const SHAPE_COLOUR: &str = "#fcd34d";

/// The board's polygon types (the catalog's `boardPolygon`) and their
/// corners as fractions of the box, clockwise from the top, as BlockSuite
/// draws them (`shapeKinds.ts` `BOX_CORNERS`).
fn box_corners(shape: &str) -> Option<&'static [Vec2]> {
    Some(match shape {
        "rect" => &[[0.0, 0.0], [1.0, 0.0], [1.0, 1.0], [0.0, 1.0]],
        "diamond" => &[[0.5, 0.0], [1.0, 0.5], [0.5, 1.0], [0.0, 0.5]],
        "triangle" => &[[0.5, 0.0], [1.0, 1.0], [0.0, 1.0]],
        "rightTriangle" => &[[0.0, 0.0], [1.0, 1.0], [0.0, 1.0]],
        "parallelogram" => &[[0.25, 0.0], [1.0, 0.0], [0.75, 1.0], [0.0, 1.0]],
        "trapezium" => &[[0.25, 0.0], [0.75, 0.0], [1.0, 1.0], [0.0, 1.0]],
        "pentagon" => &[
            [0.5, 0.0],
            [1.0, 0.38],
            [0.81, 1.0],
            [0.19, 1.0],
            [0.0, 0.38],
        ],
        "hexagon" => &[
            [0.25, 0.0],
            [0.75, 0.0],
            [1.0, 0.5],
            [0.75, 1.0],
            [0.25, 1.0],
            [0.0, 0.5],
        ],
        _ => return None,
    })
}

/// `inMarkOrder`: from the bottom left, round anticlockwise as the page
/// shows it.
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

/// `MARK_CORNERS`: a board polygon's corners in mark order.
fn mark_corners(shape: &str) -> Option<Vec<Vec2>> {
    box_corners(shape).map(in_mark_order)
}

/// `tidy`: to a millionth, without float dust or a negative zero.
fn tidy(value: f64) -> f64 {
    let rounded = (value * 1e6 + 0.5).floor() / 1e6;
    if rounded == 0.0 || rounded.is_nan() {
        0.0
    } else {
        rounded
    }
}

/// `Outline`: what the marks stand on, in the shape's frame (its middle at
/// (0, 0), y up).
struct Outline {
    /// The box the marks' places are shares of: middle and span.
    middle: Vec2,
    base_span: Vec2,
    /// The box the outline fills, in board pixels and in frame units.
    size: Vec2,
    span: Vec2,
    /// A circle's radius, or a polygon's corners.
    circle: Option<f64>,
    corners: Vec<Vec2>,
}

/// A point's place on the outline (`Place`).
enum Place {
    Centre,
    Along(f64),
    Shares(Vec2),
}

impl Outline {
    /// `outlineOf`: inside the box by half the stroke.
    fn of(
        shape: &str,
        w: f64,
        h: f64,
        stroke_width: f64,
        corners: &[Vec2],
        marks_frame: Option<[f64; 4]>,
    ) -> Result<Outline, Refusal> {
        let inset = stroke_width.max(0.0);
        let size = [(w - inset).max(1.0), (h - inset).max(1.0)];
        let [width, height] = size;
        if shape == "ellipse" {
            let r = (width + height) / 4.0;
            return Ok(Outline {
                middle: [0.0, 0.0],
                base_span: [r * 2.0, r * 2.0],
                size,
                span: [r * 2.0, r * 2.0],
                circle: Some(r),
                corners: Vec::new(),
            });
        }
        let [x, y, fw, fh] = match marks_frame {
            Some(frame) if shape == "polygon" => frame,
            _ => [0.0, 0.0, 1.0, 1.0],
        };
        let corners = if shape == "polygon" {
            corners.to_vec()
        } else {
            mark_corners(shape).ok_or_else(|| Refusal::Board(format!("marks on {shape}")))?
        };
        Ok(Outline {
            middle: [x * width, y * height],
            base_span: [fw * width, fh * height],
            size,
            span: size,
            circle: None,
            corners: corners
                .iter()
                .map(|[fx, fy]| [(fx - 0.5) * width, (0.5 - fy) * height])
                .collect(),
        })
    }

    /// `fromShares`.
    fn shares_at(&self, [sx, sy]: Vec2) -> Vec2 {
        [
            tidy(self.middle[0] + sx * self.base_span[0]),
            tidy(self.middle[1] + sy * self.base_span[1]),
        ]
    }

    /// `placeAt`: None where the outline has no such place.
    fn place_at(&self, at: &Place) -> Option<Vec2> {
        match (at, self.circle) {
            (Place::Shares(shares), _) => Some(self.shares_at(*shares)),
            (Place::Centre, Some(_)) => Some([0.0, 0.0]),
            (Place::Along(degrees), Some(r)) => {
                let turn = degrees * (PI / 180.0);
                Some([tidy(r * turn.cos()), tidy(r * turn.sin())])
            }
            (Place::Centre, None) => None,
            (Place::Along(t), None) => {
                let n = self.corners.len();
                if !(*t >= 0.0 && *t < n as f64) {
                    return None;
                }
                let side = t.floor();
                let share = t - side;
                let a = self.corners[side as usize];
                let b = self.corners[(side as usize + 1) % n];
                Some([
                    tidy(a[0] + (b[0] - a[0]) * share),
                    tidy(a[1] + (b[1] - a[1]) * share),
                ])
            }
        }
    }

    /// `readyPlaces`: a circle's centre and a polygon's corners by fixed id.
    fn ready(&self, shape: &str) -> HashMap<String, Place> {
        if shape == "ellipse" {
            return HashMap::from([(format!("{shape}-o"), Place::Centre)]);
        }
        (0..self.corners.len())
            .map(|i| (format!("{shape}-{i}"), Place::Along(i as f64)))
            .collect()
    }
}

/// What a shape's marks draw from, read off its props.
struct Marked {
    elements: Vec<Element>,
    outline: Outline,
}

/// `drawnMarks`: the marks made on the type they draw on as graph elements
/// on the outline; None for a shape that takes none (`takesMarks`) or holds
/// none (`marksCount`).
fn drawn(p: &Props) -> Result<Option<Marked>, Refusal> {
    let what = format!("shape {} marks", p.0.id);
    let held = match p.raw("marks") {
        None => return Ok(None),
        Some(Value::Map(held)) if held.is_empty() => return Ok(None),
        Some(Value::Map(_)) => p.raw("marks"),
        Some(_) => return Err(Refusal::Board(what)),
    };
    let shape = p.string("shapeType", "rect")?;
    let marked = shape == "ellipse" || shape == "polygon" || box_corners(shape).is_some();
    if !marked || (shape == "rect" && p.number("radius", 0.0)? > 0.0) {
        return Ok(None);
    }
    let [_, _, w, h] = p.xywh()?;
    let corners: Option<Vec<Vec2>> = match p.raw("corners") {
        None => None,
        Some(Value::Plain(Any::Array(items))) => Some(
            items
                .iter()
                .map(vec2)
                .collect::<Option<_>>()
                .ok_or_else(|| Refusal::Board(format!("shape {}: corners", p.0.id)))?,
        ),
        Some(_) => return Err(Refusal::Board(format!("shape {}: corners", p.0.id))),
    };
    let marks_frame = match p.raw("marksFrame") {
        None => None,
        Some(Value::Plain(Any::Array(items))) => Some(
            items
                .iter()
                .map(number)
                .collect::<Option<Vec<f64>>>()
                .and_then(|frame| <[f64; 4]>::try_from(frame).ok())
                .ok_or_else(|| Refusal::Board(format!("shape {}: marksFrame", p.0.id)))?,
        ),
        Some(_) => return Err(Refusal::Board(format!("shape {}: marksFrame", p.0.id))),
    };
    let outline = Outline::of(
        shape,
        w,
        h,
        p.number("strokeWidth", 4.0)?,
        corners.as_deref().unwrap_or_default(),
        marks_frame,
    )?;
    // `markTypeOf`: a dragged polygon keeps drawing its old type's marks
    // while its corners number that type's.
    let from = p.string("from", "")?;
    let mark_type = match mark_corners(from) {
        Some(old) if shape == "polygon" && corners.as_ref().map(Vec::len) == Some(old.len()) => {
            from
        }
        _ => shape,
    };
    let marks = keyed(held, &what, true)?;
    let elements = marks_to_graph(&marks, mark_type, &outline, &what)?;
    Ok(Some(Marked { elements, outline }))
}

/// A stored mark's place (`at`).
fn place(at: Option<&Any>, what: &str) -> Result<Place, Refusal> {
    match at {
        Some(Any::String(centre)) if &**centre == "centre" => Ok(Place::Centre),
        Some(value) => match (number(value), vec2(value)) {
            (Some(t), _) => Ok(Place::Along(t)),
            (_, Some(shares)) => Ok(Place::Shares(shares)),
            _ => Err(Refusal::Board(format!("{what}: at"))),
        },
        None => Err(Refusal::Board(format!("{what}: at"))),
    }
}

fn pair(v: Vec2) -> Any {
    Any::Array(vec![Any::Number(v[0]), Any::Number(v[1])].into())
}

/// The ids a built mark stands on (`standsOn`).
fn stands_on(element: &Element) -> Vec<&str> {
    match &element.kind {
        Kind::Arc { center, points, .. } | Kind::Sector { center, points, .. } => {
            vec![center.as_str(), points[0].as_str(), points[1].as_str()]
        }
        Kind::Circle { center, .. } => vec![center.as_str()],
        Kind::Line { points } | Kind::Segment { points, .. } => {
            points.iter().map(String::as_str).collect()
        }
        Kind::Angle { points, .. } => points.iter().map(String::as_str).collect(),
        Kind::Polygon { points, .. } => points.iter().map(String::as_str).collect(),
        _ => Vec::new(),
    }
}

/// `marksToGraph`: the marks made on `shape` as graph elements on its
/// outline; a point whose place the outline has not is left out, and what
/// stands on it with it; a centre or corner something stands on but not
/// stored comes as a hidden point.
fn marks_to_graph(
    marks: &[&HashMap<String, Any>],
    shape: &str,
    outline: &Outline,
    what: &str,
) -> Result<Vec<Element>, Refusal> {
    let on_shape = |mark: &&&HashMap<String, Any>| matches!(mark.get("shape"), Some(Any::String(made)) if &**made == shape);
    let kind = |mark: &HashMap<String, Any>| match mark.get("type") {
        Some(Any::String(kind)) => kind.to_string(),
        _ => String::new(),
    };
    let ready = outline.ready(shape);
    let mut out: Vec<Element> = Vec::new();
    let mut placed: HashSet<String> = HashSet::new();
    for mark in marks.iter().filter(on_shape) {
        let mut fields: HashMap<String, Any> = (*mark).clone();
        match kind(mark).as_str() {
            "point" => {
                let Some(coords) = outline.place_at(&place(mark.get("at"), what)?) else {
                    continue;
                };
                fields.insert("coords".into(), pair(coords));
                let element = graph::element(&fields, what)?;
                placed.insert(element.id.clone());
                out.push(element);
            }
            "text" => {
                let shares = mark
                    .get("coords")
                    .and_then(vec2)
                    .ok_or_else(|| Refusal::Board(format!("{what}: coords")))?;
                fields.insert("coords".into(), pair(outline.shares_at(shares)));
                out.push(graph::element(&fields, what)?);
            }
            _ => {}
        }
    }
    for mark in marks.iter().filter(on_shape) {
        if matches!(kind(mark).as_str(), "point" | "text") {
            continue;
        }
        let mut element = graph::element(mark, what)?;
        let ids: Vec<String> = stands_on(&element).into_iter().map(str::to_owned).collect();
        if !ids
            .iter()
            .all(|id| placed.contains(id) || ready.contains_key(id))
        {
            continue;
        }
        for id in ids {
            let coords = ready.get(&id).and_then(|at| outline.place_at(at));
            let Some(coords) = coords.filter(|_| !placed.contains(&id)) else {
                continue;
            };
            placed.insert(id.clone());
            out.insert(
                0,
                Element {
                    id,
                    hidden: true,
                    dash: &[],
                    weight: 2.0,
                    label_offset: [0.0; 2],
                    hatch: false,
                    kind: Kind::Point {
                        name: None,
                        coords,
                        dotless: false,
                    },
                },
            );
        }
        if let Kind::Circle { radius, .. } = &mut element.kind {
            // A circle's radius is kept as a share of the box's mean side.
            *radius = tidy(*radius * (outline.base_span[0] + outline.base_span[1]) / 2.0);
        }
        out.push(element);
    }
    Ok(out)
}

/// `marksBox`: where the marks reach in frame units, `[left, bottom,
/// right, top]`: points, circles (an arc or sector by its circle), labels
/// by their point; None with none shown.
fn marks_box(elements: &[Element], [kx, ky]: Vec2) -> Option<[f64; 4]> {
    let at: HashMap<&str, Vec2> = elements
        .iter()
        .filter_map(|element| match &element.kind {
            Kind::Point { coords, .. } => Some((element.id.as_str(), *coords)),
            _ => None,
        })
        .collect();
    let mut found: Option<[f64; 4]> = None;
    let mut take = |[x, y]: Vec2, r: f64| {
        found = Some(match found {
            Some(b) => [
                b[0].min(x - r),
                b[1].min(y - r),
                b[2].max(x + r),
                b[3].max(y + r),
            ],
            None => [x - r, y - r, x + r, y + r],
        });
    };
    for element in elements.iter().filter(|element| !element.hidden) {
        let [dx, dy] = element.label_offset;
        if (dx != 0.0 || dy != 0.0) && kx != 0.0 && ky != 0.0 {
            let named = |s: &Option<String>| s.as_ref().is_some_and(|s| !s.is_empty());
            let anchor = match &element.kind {
                Kind::Point { name, coords, .. } if named(name) => Some(*coords),
                Kind::Segment {
                    points: [a, b],
                    measure,
                    label,
                    ..
                } if *measure || named(label) => at
                    .get(a.as_str())
                    .zip(at.get(b.as_str()))
                    .map(|(a, b)| [(a[0] + b[0]) / 2.0, (a[1] + b[1]) / 2.0]),
                Kind::Angle {
                    points: [_, v, _],
                    measure,
                    label,
                    ..
                } if *measure || named(label) => at.get(v.as_str()).copied(),
                _ => None,
            };
            if let Some([x, y]) = anchor {
                take([x + dx / kx, y - dy / ky], 0.0);
            }
        }
        match &element.kind {
            Kind::Point { coords, .. } | Kind::Text { coords, .. } => take(*coords, 0.0),
            Kind::Circle { center, radius } => {
                if let Some(c) = at.get(center.as_str()) {
                    take(*c, *radius);
                }
            }
            Kind::Arc { center, points, .. } | Kind::Sector { center, points, .. } => {
                if let (Some(c), Some(from)) = (at.get(center.as_str()), at.get(points[0].as_str()))
                {
                    take(*c, (from[0] - c[0]).hypot(from[1] - c[1]));
                }
            }
            _ => {}
        }
    }
    found
}

/// `figureOf`: the shape's box united with where its marks reach
/// (`shapeMarksPainter.extent`), as a box turned with the shape about its
/// own middle; the box itself when they reach no further.
pub fn figure(p: &Props) -> Result<[f64; 4], Refusal> {
    let [x, y, w, h] = p.xywh()?;
    let Some(marked) = drawn(p)? else {
        return Ok([x, y, w, h]);
    };
    let outline = &marked.outline;
    let (kx, ky) = (
        outline.size[0] / outline.span[0],
        outline.size[1] / outline.span[1],
    );
    let Some(reach) = marks_box(&marked.elements, [kx, ky]) else {
        return Ok([x, y, w, h]);
    };
    let inset = p.number("strokeWidth", 4.0)?.max(0.0) / 2.0;
    let [dx, dy, dw, dh] = [
        inset + outline.size[0] / 2.0 + reach[0] * kx,
        inset + outline.size[1] / 2.0 - reach[3] * ky,
        (reach[2] - reach[0]) * kx,
        (reach[3] - reach[1]) * ky,
    ];
    let (left, top) = (dx.min(0.0), dy.min(0.0));
    let (right, bottom) = ((dx + dw).max(w), (dy + dh).max(h));
    if left == 0.0 && top == 0.0 && right == w && bottom == h {
        return Ok([x, y, w, h]);
    }
    let (fw, fh) = (right - left, bottom - top);
    let (ox, oy) = ((left + right - w) / 2.0, (top + bottom - h) / 2.0);
    let rad = p.number("rotate", 0.0)? * PI / 180.0;
    let (sin, cos) = rad.sin_cos();
    let cx = x + w / 2.0 + ox * cos - oy * sin;
    let cy = y + h / 2.0 + ox * sin + oy * cos;
    Ok([cx - fw / 2.0, cy - fh / 2.0, fw, fh])
}

/// The marks' paint (`shapeMarksPainter.paint`), from `origin`, the matrix
/// the shape's renderer got: over the shape, in its frame.
pub fn draw(p: &Props, ctx: &Ctx, origin: Matrix) -> Result<Vec<display::Item>, Refusal> {
    let Some(Marked { elements, outline }) = drawn(p)? else {
        return Ok(Vec::new());
    };
    if elements.is_empty() {
        return Ok(Vec::new());
    }
    let [_, _, w, h] = p.xywh()?;
    let stroke_width = p.number("strokeWidth", 4.0)?;
    let offset = stroke_width.max(0.0) / 2.0;
    let (cx, cy) = (w / 2.0 - offset, h / 2.0 - offset);
    let matrix = origin
        .translate(offset + cx, offset + cy)
        .rotate(p.number("rotate", 0.0)?)
        .translate(-cx, -cy);
    let mut canvas = Canvas::new(ctx.fonts, matrix);
    // What the shape's renderer leaves on the context: a General shape's
    // line width and dash.
    if p.string("shapeStyle", "General")? == "General" {
        canvas.set_line_width(stroke_width);
        if p.string("strokeStyle", "solid")? == "dash" {
            canvas.set_line_dash(&[12.0, 12.0]);
        }
    }
    let [ow, oh] = outline.size;
    let [span_x, span_y] = outline.span;
    let screen = Screen {
        frame: [0.0, 0.0, ow, oh],
        view: View {
            left: -span_x / 2.0,
            top: span_y / 2.0,
            ppu_x: ow / span_x,
            ppu_y: oh / span_y,
        },
        paper: export_paper(),
    };
    let ink = colour::resolve(p.raw("strokeColor"), SHAPE_COLOUR)?;
    graph::draw_marks(
        &mut canvas,
        &screen,
        &elements,
        ShapeLine {
            ink,
            width: stroke_width,
        },
    )?;
    Ok(canvas.items)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn corners_count_from_the_bottom_left_anticlockwise() {
        // shapeKinds.ts MARK_CORNERS (vitest): triangle [[0,1],[1,1],[0.5,0]],
        // rect [[0,1],[1,1],[1,0],[0,0]], pentagon from its bottom left.
        assert_eq!(
            mark_corners("triangle").unwrap(),
            vec![[0.0, 1.0], [1.0, 1.0], [0.5, 0.0]]
        );
        assert_eq!(
            mark_corners("rect").unwrap(),
            vec![[0.0, 1.0], [1.0, 1.0], [1.0, 0.0], [0.0, 0.0]]
        );
        assert_eq!(
            mark_corners("pentagon").unwrap(),
            vec![
                [0.19, 1.0],
                [0.81, 1.0],
                [1.0, 0.38],
                [0.5, 0.0],
                [0.0, 0.38]
            ]
        );
    }

    fn mark(json: &str) -> HashMap<String, Any> {
        match Any::from_json(json).unwrap() {
            Any::Map(map) => (*map).clone(),
            _ => panic!("a mark is a map"),
        }
    }

    #[test]
    fn marks_become_graph_elements_as_marks_to_graph() {
        // shapeMarks.ts marksToGraph on outlineOf({triangle, 300 × 240,
        // strokeWidth 4}), and marksBox of the result (vitest, 2026-12-10).
        let outline = Outline::of("triangle", 300.0, 240.0, 4.0, &[], None).unwrap();
        let marks = [
            r#"{"at":0,"id":"triangle-0","name":"A","shape":"triangle","type":"point"}"#,
            r#"{"at":1.5,"id":"m","name":"M","shape":"triangle","type":"point"}"#,
            r#"{"id":"ang","points":["triangle-2","triangle-0","triangle-1"],"measure":true,"shape":"triangle","type":"angle"}"#,
            r#"{"coords":[0.6,0.6],"id":"t","text":"far","shape":"triangle","type":"text"}"#,
            r#"{"center":"triangle-1","id":"c","radius":0.2,"shape":"triangle","type":"circle"}"#,
            r#"{"at":0,"id":"e","shape":"ellipse","type":"point"}"#,
        ]
        .map(mark);
        let refs: Vec<&HashMap<String, Any>> = marks.iter().collect();
        let elements = marks_to_graph(&refs, "triangle", &outline, "test").unwrap();
        let ids: Vec<&str> = elements.iter().map(|e| e.id.as_str()).collect();
        assert_eq!(
            ids,
            [
                "triangle-1",
                "triangle-2",
                "triangle-0",
                "m",
                "t",
                "ang",
                "c"
            ]
        );
        let coords = |i: usize| match &elements[i].kind {
            Kind::Point { coords, .. } | Kind::Text { coords, .. } => *coords,
            _ => panic!("placed"),
        };
        assert_eq!(coords(0), [148.0, -118.0]);
        assert!(elements[0].hidden);
        assert_eq!(coords(3), [74.0, 0.0]);
        assert_eq!(coords(4), [177.6, 141.6]);
        assert!(matches!(elements[6].kind, Kind::Circle { radius, .. } if radius == 53.2));
        assert_eq!(
            marks_box(&elements, [1.0, 1.0]),
            Some([-148.0, -171.2, 201.2, 141.6])
        );
    }

    #[test]
    fn label_offsets_expand_the_figure_in_frame_units() {
        let elements = [
            r#"{"type":"point","id":"a","name":"A","coords":[0,0],"labelOffset":[-20,40]}"#,
            r#"{"type":"point","id":"b","coords":[10,0]}"#,
            r#"{"type":"segment","id":"s","points":["a","b"],"label":"s","labelOffset":[30,-40]}"#,
        ]
        .map(|row| graph::element(&mark(row), "test").unwrap());
        assert_eq!(marks_box(&elements, [2., 4.]), Some([-10., -10., 20., 10.]));
    }

    #[test]
    fn places_sit_on_the_outline() {
        // outlineOf({shapeType:'triangle', w:204, h:164, strokeWidth:4}):
        // size [200, 160], corners [[-100,-80],[100,-80],[0,80]].
        let outline = Outline::of("triangle", 204.0, 164.0, 4.0, &[], None).unwrap();
        assert_eq!(
            outline.corners,
            vec![[-100.0, -80.0], [100.0, -80.0], [0.0, 80.0]]
        );
        assert_eq!(outline.place_at(&Place::Along(1.5)), Some([50.0, 0.0]));
        assert_eq!(outline.place_at(&Place::Along(3.0)), None);
        assert_eq!(outline.place_at(&Place::Centre), None);
        assert_eq!(
            outline.place_at(&Place::Shares([0.25, -0.5])),
            Some([50.0, -80.0])
        );
        let circle = Outline::of("ellipse", 104.0, 64.0, 4.0, &[], None).unwrap();
        assert_eq!(circle.circle, Some(40.0));
        assert_eq!(circle.place_at(&Place::Along(90.0)), Some([0.0, 40.0]));
    }
}
