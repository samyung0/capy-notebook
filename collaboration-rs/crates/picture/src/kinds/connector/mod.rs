//! Connectors (`affine/gfx/connector/src/renderer/element-renderer.ts`,
//! `renderer/utils.ts`; the model in `affine/model/src/elements/connector/
//! connector.ts`): the route the editor computes on load ([route]), its
//! place (`updatePath`: the route's bound is the connector's `xywh`), the
//! line plain or hand-drawn, its two endpoint marks, and the label: clipped
//! out of the line with a margin, its text wrapped to the label's box and
//! set on the middle baseline at its offset along the route.

mod astar;
mod route;

use std::collections::HashMap;
use std::f64::consts::PI;

use tiny_skia::{Color, FillRule, LineCap, LineJoin, PathBuilder, Point as SkPoint, Stroke};
use yrs::Any;

use self::route::{BOX, End, Joined, Mode, Outline};
use super::rough::{self, FillStyle, Paint, generator};
use super::{Align, Ctx, Props, fill_text};
use crate::board::{Item, Read, Value};
use crate::conic::conic_to;
use crate::display::Dash;
use crate::geometry::{Matrix, intersects};
use crate::gfx::{self, Bezier, Bound, Point, V, add, mul, rot};
use crate::text::{Font, wrapped_lines};
use crate::{Refusal, colour, display};

/// `DefaultTheme.connectorColor`'s light side (Medium grey).
const CONNECTOR_COLOUR: &str = "#929292";
/// `DefaultTheme.black`'s light side.
const LABEL_COLOUR: &str = "#000000";
/// `DEFAULT_ARROW_SIZE`.
const ARROW_SIZE: f64 = 15.0;

/// A connector placed as the model holds it after `updatePath`.
pub struct Routed {
    mode: Mode,
    /// `xywh`: the route's bound.
    bound: Bound,
    /// `path`: the route from the bound's corner.
    path: Vec<Point>,
    /// `absolutePath`.
    absolute: Vec<Point>,
}

/// An end's stored connection: `{id?, position?}`.
fn connection(p: &Props, key: &str) -> Result<(Option<String>, Option<V>), Refusal> {
    let wrong = || Refusal::Board(format!("connector {}: {key}", p.0.id));
    let map = match p.raw(key) {
        None => return Ok((None, Some([0.0, 0.0]))),
        Some(Value::Plain(Any::Map(map))) => map,
        Some(_) => return Err(wrong()),
    };
    let id = match map.get("id") {
        None | Some(Any::Null | Any::Undefined) => None,
        // An empty id is falsy: no element.
        Some(Any::String(id)) => (!id.is_empty()).then(|| id.to_string()),
        Some(_) => return Err(wrong()),
    };
    let number = |value: &Any| match value {
        Any::Number(n) => Some(*n),
        Any::BigInt(n) => Some(*n as f64),
        _ => None,
    };
    let position = match map.get("position") {
        None | Some(Any::Null | Any::Undefined) => None,
        Some(Any::Array(pair)) => match pair.as_ref() {
            [x, y] => Some([number(x).ok_or_else(wrong)?, number(y).ok_or_else(wrong)?]),
            _ => return Err(wrong()),
        },
        Some(_) => return Err(wrong()),
    };
    Ok((id, position))
}

/// An end's element as its model meets lines: a shape by its type, the
/// cards and text by their turned box (DOMMatrix), a block by its box
/// turned with JS's `rotatePoints`.
fn joined(item: &Item) -> Result<Joined, Refusal> {
    let (xywh, rotate) = super::joined_bound(item)?;
    let polygon = |corners: &[V], dom: bool| Outline::Polygon {
        corners: corners.to_vec(),
        dom,
    };
    let outline = if item.block {
        polygon(&BOX, false)
    } else {
        match item.kind.as_str() {
            "shape" => {
                let p = Props(item);
                match p.string("shapeType", "rect")? {
                    "rect" => polygon(&BOX, true),
                    "ellipse" => Outline::Ellipse,
                    "diamond" => polygon(&[[0.0, 0.5], [0.5, 0.0], [1.0, 0.5], [0.5, 1.0]], true),
                    "triangle" => polygon(&[[0.0, 1.0], [0.5, 0.0], [1.0, 1.0]], true),
                    other => polygon(&rough::corners(&p, other)?, true),
                }
            }
            "text" | "plane" | "chart" | "formula" | "solid" | "statistics" => polygon(&BOX, true),
            other => {
                return Err(Refusal::Unsupported(format!(
                    "connectors joined to {other} elements"
                )));
            }
        }
    };
    Ok(Joined {
        bound: Bound::of(xywh),
        rotate,
        outline,
    })
}

/// The connector's route and place, or None where the editor computes no
/// route (`connectorWatcher`): an end naming an element the board lacks, or
/// a free end without a point. A route of fewer than two points draws
/// nothing.
fn routed(item: &Item, read: &Read) -> Result<Option<Routed>, Refusal> {
    let p = Props(item);
    let mode = match p.number("mode", 2.0)? {
        0.0 => Mode::Straight,
        1.0 => Mode::Orthogonal,
        2.0 => Mode::Curve,
        _ => return Err(Refusal::Board(format!("connector {}: mode", item.id))),
    };
    let mut ends = Vec::with_capacity(2);
    for key in ["source", "target"] {
        let (id, position) = connection(&p, key)?;
        let end = match id {
            Some(id) => {
                let Some(found) = read.items.iter().find(|other| other.id == id) else {
                    return Ok(None);
                };
                End {
                    joined: Some(joined(found)?),
                    id: true,
                    position,
                }
            }
            None if position.is_some() => End {
                joined: None,
                id: false,
                position,
            },
            None => return Ok(None),
        };
        ends.push(end);
    }
    let points = route::route(mode, &ends[0], &ends[1])?;
    if points.len() < 2 {
        return Ok(None);
    }
    let bound = route::route_bound(mode, &points);
    let (path, absolute) = route::placed(&points, bound);
    Ok(Some(Routed {
        mode,
        bound,
        path,
        absolute,
    }))
}

/// The label as `hasLabel` sees it: shown, placed and with text.
struct Label<'a> {
    runs: &'a [String],
    /// `labelXYWH` as stored.
    stored: [f64; 4],
    distance: f64,
    style: &'a std::collections::HashMap<String, Any>,
}

fn label<'a>(p: &Props<'a>) -> Result<Option<Label<'a>>, Refusal> {
    let wrong = |key: &str| Refusal::Board(format!("connector {}: {key}", p.0.id));
    if !p.boolean("labelDisplay", true)? {
        return Ok(None);
    }
    let Some(runs) = p.text("text")? else {
        return Ok(None);
    };
    if runs.iter().all(String::is_empty) {
        return Ok(None);
    }
    let stored = match p.raw("labelXYWH") {
        None => return Ok(None),
        Some(Value::Plain(Any::Array(values))) => {
            let numbers: Option<Vec<f64>> = values
                .iter()
                .map(|value| match value {
                    Any::Number(n) => Some(*n),
                    Any::BigInt(n) => Some(*n as f64),
                    _ => None,
                })
                .collect();
            numbers
                .and_then(|n| <[f64; 4]>::try_from(n).ok())
                .ok_or_else(|| wrong("labelXYWH"))?
        }
        Some(_) => return Err(wrong("labelXYWH")),
    };
    let distance = match p.raw("labelOffset") {
        None => 0.5,
        Some(Value::Plain(Any::Map(offset))) => match offset.get("distance") {
            Some(Any::Number(n)) => *n,
            Some(Any::BigInt(n)) => *n as f64,
            _ => return Err(wrong("labelOffset")),
        },
        Some(_) => return Err(wrong("labelOffset")),
    };
    static DEFAULT_STYLE: std::sync::LazyLock<std::collections::HashMap<String, Any>> =
        std::sync::LazyLock::new(|| {
            [
                ("color", Any::from(LABEL_COLOUR)),
                ("fontFamily", Any::from("blocksuite:surface:Inter")),
                ("fontSize", Any::Number(16.0)),
                ("fontStyle", Any::from("normal")),
                ("fontWeight", Any::from("400")),
                ("textAlign", Any::from("center")),
            ]
            .into_iter()
            .map(|(key, value)| (key.to_owned(), value))
            .collect()
        });
    let style = match p.raw("labelStyle") {
        None => &*DEFAULT_STYLE,
        Some(Value::Plain(Any::Map(style))) => style.as_ref(),
        Some(_) => return Err(wrong("labelStyle")),
    };
    Ok(Some(Label {
        runs,
        stored,
        distance,
        style,
    }))
}

/// `shownLabelXYWH`: the stored size centred at the offset along the
/// route.
fn shown(label: &Label, routed: &Routed) -> [f64; 4] {
    let [_, _, w, h] = label.stored;
    let [x, y] = route::point_at(routed.mode, &routed.absolute, label.distance, routed.bound);
    [x - w / 2.0, y - h / 2.0, w, h]
}

/// Each connector's route by its id, routed once a draw; none where the
/// editor computes none.
pub type Routes = HashMap<String, Option<Routed>>;

/// The board's connectors routed.
pub fn routes(read: &Read) -> Result<Routes, Refusal> {
    read.items
        .iter()
        .filter(|item| item.kind == "connector" && !item.block)
        .map(|item| Ok((item.id.clone(), routed(item, read)?)))
        .collect()
}

/// The connector's route, as [Ctx::new] made it.
fn route<'c>(item: &Item, ctx: &'c Ctx) -> Option<&'c Routed> {
    ctx.routes.get(&item.id).and_then(Option::as_ref)
}

/// The connector's `elementBound`: its route's bound with its label.
pub fn element_bound(item: &Item, ctx: &Ctx) -> Result<Option<[f64; 4]>, Refusal> {
    let Some(routed) = route(item, ctx) else {
        return Ok(None);
    };
    let mut bound = routed.bound;
    if let Some(label) = label(&Props(item))? {
        bound = bound.unite(Bound::of(shown(&label, routed)));
    }
    Ok(Some(bound.xywh()))
}

pub fn draw(item: &Item, ctx: &Ctx) -> Result<Vec<display::Item>, Refusal> {
    let Some(routed) = route(item, ctx) else {
        return Ok(Vec::new());
    };
    // The renderer culls by the connector's box, without its label.
    if !intersects(routed.bound.xywh(), ctx.frame.bound) {
        return Ok(Vec::new());
    }
    let p = Props(item);
    let stroke_width = p.number("strokeWidth", 4.0)?;
    let colour = colour::resolve(p.raw("stroke"), CONNECTOR_COLOUR)?;
    let rough = p.boolean("rough", false)?;
    let matrix = ctx.frame.origin(routed.bound.x, routed.bound.y);
    let style = p.string("strokeStyle", "solid")?;
    let dash = match style {
        "dash" => Some([12.0, 12.0]),
        "dot" => Some([1.0, (stroke_width * 2.0 + 2.0) as f32]),
        _ => None,
    };

    let mut lines = if rough {
        let mut lines = rough_line(&p, routed, stroke_width, colour, dash, matrix)?;
        // Round caps make a dotted line's short dashes dots, as the canvas
        // draws a rough dotted connector.
        if style == "dot" {
            for line in &mut lines {
                if let display::Item::Stroke { stroke, .. } = line {
                    stroke.line_cap = LineCap::Round;
                }
            }
        }
        lines
    } else {
        plain_line(routed, stroke_width, colour, dash, matrix)
    };
    let tolerance = (0.25 / ctx.frame.scale) as f32;
    for (end, key, default) in [
        (Endpoint::Front, "frontEndpointStyle", "None"),
        (Endpoint::Rear, "rearEndpointStyle", "Arrow"),
    ] {
        let style = p.string(key, default)?;
        lines.extend(endpoint(
            &p,
            routed,
            end,
            style,
            stroke_width,
            colour,
            rough,
            matrix,
            tolerance,
        )?);
    }

    let Some(label) = label(&p)? else {
        return Ok(lines);
    };
    let [lx, ly, lw, lh] = shown(&label, routed);
    let Bound { x, y, w, h } = routed.bound;
    let (dx, dy) = (lx - x, ly - y);
    let offset = ARROW_SIZE * stroke_width;
    let mut out = clip_out(
        lines,
        matrix,
        [-offset / 2.0, -offset / 2.0, w + offset, h + offset],
        [
            dx - 3.0 - 0.5,
            dy - 3.0 - 0.5,
            lw + 6.0 + 1.0,
            lh + 6.0 + 1.0,
        ],
    );
    out.extend(label_text(&label, ctx, matrix.translate(dx, dy))?);
    Ok(out)
}

/// `renderPoints` without `rough`: a round-capped, round-joined stroke.
fn plain_line(
    routed: &Routed,
    stroke_width: f64,
    colour: Option<Color>,
    dash: Option<[f32; 2]>,
    matrix: Matrix,
) -> Vec<display::Item> {
    let Some(color) = colour else {
        return Vec::new();
    };
    let mut ops = Vec::new();
    for (index, point) in routed.path.iter().enumerate() {
        if index == 0 {
            ops.push(generator::Op::Move(point.at));
        } else if routed.mode == Mode::Curve {
            let last = routed.path[index - 1];
            let (c1, c2) = (last.abs_out(), point.abs_in());
            ops.push(generator::Op::Curve([
                c1[0],
                c1[1],
                c2[0],
                c2[1],
                point.at[0],
                point.at[1],
            ]));
        } else {
            ops.push(generator::Op::Line(point.at));
        }
    }
    let Some(path) = rough::trace(&ops) else {
        return Vec::new();
    };
    vec![display::Item::Stroke {
        path,
        color,
        stroke: round_stroke(stroke_width),
        dash: dash.map(|pattern| Dash::new(pattern.to_vec())),
        transform: matrix.transform(),
    }]
}

fn round_stroke(width: f64) -> Stroke {
    Stroke {
        width: if width > 0.0 { width as f32 } else { 1.0 },
        miter_limit: 10.0,
        line_cap: LineCap::Round,
        line_join: LineJoin::Round,
        dash: None,
    }
}

/// `renderPoints` with `rough`: the curve as a path, the rest as a linear
/// path, from the connector's seed.
fn rough_line(
    p: &Props,
    routed: &Routed,
    stroke_width: f64,
    colour: Option<Color>,
    dash: Option<[f32; 2]>,
    matrix: Matrix,
) -> Result<Vec<display::Item>, Refusal> {
    let roughness = p.number("roughness", 1.4)?;
    let mut o = rough::options(p, roughness, stroke_width)?;
    let drawable = if routed.mode == Mode::Curve {
        let b = gfx::bezier_of(&routed.path);
        generator::path(
            &[
                rough::path::Segment::M(b[0]),
                rough::path::Segment::C([b[1][0], b[1][1], b[2][0], b[2][1], b[3][0], b[3][1]]),
            ],
            &mut o,
        )
    } else {
        let points: Vec<V> = routed.path.iter().map(|point| point.at).collect();
        generator::linear_path(&points, &mut o)
    };
    Ok(rough::paint(
        &drawable,
        &Paint {
            stroke: colour,
            fill: None,
            stroke_width,
            dash,
            transform: matrix,
        },
    ))
}

#[derive(Clone, Copy, PartialEq)]
enum Endpoint {
    Front,
    Rear,
}

/// `getPointWithTangent`: the end's point and the direction the route
/// leaves it by.
fn with_tangent(routed: &Routed, end: Endpoint, bezier: &Bezier) -> Point {
    let path = &routed.path;
    let (anchor, toward) = match end {
        Endpoint::Rear => (path.len() - 1, path.len() - 2),
        Endpoint::Front => (0, 1),
    };
    let (a, b) = (path[anchor], path[toward]);
    let tangent = if routed.mode == Mode::Curve {
        gfx::bezier_tangent(bezier, if end == Endpoint::Rear { 1.0 } else { 0.0 })
    } else if end == Endpoint::Rear {
        Some(gfx::tangent(a.at, b.at))
    } else {
        Some(gfx::tangent(b.at, a.at))
    };
    Point {
        tangent: tangent.unwrap_or([0.0, 0.0]),
        ..a
    }
}

/// `getArrowPoints`: the two barbs `radians` either side of the route at
/// the end, `size` long, and the end between them.
fn arrow_points(anchor: &Point, end: Endpoint, size: f64, radians: f64) -> [V; 3] {
    let unit = mul(anchor.tangent, -1.0);
    let angle = if end == Endpoint::Front { PI } else { 0.0 };
    [
        add(mul(rot(unit, angle + radians), size), anchor.at),
        anchor.at,
        add(mul(rot(unit, angle - radians), size), anchor.at),
    ]
}

/// An endpoint mark (`renderEndpoint`): plain, or hand-drawn from the seed
/// with a solid fill (`getRcOptions`).
#[allow(clippy::too_many_arguments)]
fn endpoint(
    p: &Props,
    routed: &Routed,
    end: Endpoint,
    style: &str,
    stroke_width: f64,
    colour: Option<Color>,
    rough: bool,
    matrix: Matrix,
    tolerance: f32,
) -> Result<Vec<display::Item>, Refusal> {
    let bezier = gfx::bezier_of(&routed.path);
    let anchor = with_tangent(routed, end, &bezier);
    let half = stroke_width / 2.0;
    let rough_options = || -> Result<generator::Options, Refusal> {
        let mut o = rough::options(p, p.number("roughness", 1.4)?, stroke_width)?;
        o.fill = Some(FillStyle::Solid);
        Ok(o)
    };
    let rough_paint = |drawable: &generator::Drawable| {
        rough::paint(
            drawable,
            &Paint {
                stroke: colour,
                fill: colour,
                stroke_width,
                dash: None,
                transform: matrix,
            },
        )
    };
    // `renderRoundedPolygon`: the points joined (closed when filled), filled
    // then stroked round.
    let polygon = |points: &[V], fill: bool| -> Vec<display::Item> {
        let Some(color) = colour else {
            return Vec::new();
        };
        // A canvas skips a point that is not finite; a line with no
        // subpath starts one.
        let mut builder = PathBuilder::new();
        let finite = points.iter().filter(|p| p.iter().all(|v| v.is_finite()));
        for (i, &[x, y]) in finite.enumerate() {
            if i == 0 {
                builder.move_to(x as f32, y as f32);
            } else {
                builder.line_to(x as f32, y as f32);
            }
        }
        if fill {
            builder.close();
        }
        let Some(path) = builder.finish() else {
            return Vec::new();
        };
        let transform = matrix.transform();
        let mut out = Vec::new();
        if fill {
            out.push(display::Item::Fill {
                path: path.clone(),
                color,
                rule: FillRule::Winding,
                transform,
            });
        }
        out.push(display::Item::Stroke {
            path,
            color,
            stroke: round_stroke(stroke_width),
            dash: None,
            transform,
        });
        out
    };
    Ok(match style {
        "Arrow" => {
            let points = arrow_points(&anchor, end, ARROW_SIZE * half, PI / 4.0);
            if rough {
                rough_paint(&generator::linear_path(&points, &mut rough_options()?))
            } else {
                polygon(&points, false)
            }
        }
        "Triangle" => {
            let points = arrow_points(&anchor, end, ARROW_SIZE * half, PI / 6.0);
            if rough {
                rough_paint(&generator::polygon(&points, &mut rough_options()?))
            } else {
                polygon(&points, true)
            }
        }
        "Diamond" => {
            let size = 10.0 * half;
            let unit = mul(anchor.tangent, -1.0);
            let angle = if end == Endpoint::Front { PI } else { 0.0 };
            let points = [
                add(mul(rot(unit, angle + PI * 0.25), size), anchor.at),
                anchor.at,
                add(mul(rot(unit, angle - PI * 0.25), size), anchor.at),
                add(mul(rot(unit, angle), size * 2f64.sqrt()), anchor.at),
            ];
            if rough {
                rough_paint(&generator::polygon(&points, &mut rough_options()?))
            } else {
                polygon(&points, true)
            }
        }
        "Circle" => {
            let radius = 5.0 * half;
            let unit = mul(anchor.tangent, -1.0);
            let angle = if end == Endpoint::Front { PI } else { 0.0 };
            let [cx, cy] = add(mul(rot(unit, angle), radius), anchor.at);
            if rough {
                // Two more so the line does not cross into it.
                let d = radius + 2.0;
                rough_paint(&generator::ellipse(
                    cx,
                    cy,
                    d,
                    d,
                    &mut rough_options()?,
                    true,
                ))
            } else if radius < 0.0 {
                // `ellipse` throws on a negative radius.
                return Err(Refusal::Board(format!(
                    "connector {}: a circle end of negative size",
                    p.0.id
                )));
            } else {
                circle(cx, cy, radius, stroke_width, colour, matrix, tolerance)
            }
        }
        "None" => Vec::new(),
        other => {
            return Err(Refusal::Board(format!(
                "connector {}: endpoint style {other}",
                p.0.id
            )));
        }
    })
}

/// `renderCircle` without `rough`: `ellipse` (four quarter conics from the
/// right, as Skia adds an oval), filled then stroked.
fn circle(
    cx: f64,
    cy: f64,
    r: f64,
    stroke_width: f64,
    colour: Option<Color>,
    matrix: Matrix,
    tolerance: f32,
) -> Vec<display::Item> {
    let Some(color) = colour else {
        return Vec::new();
    };
    if ![cx, cy, r].iter().all(|v| v.is_finite()) {
        return Vec::new();
    }
    let weight = (PI / 4.0).cos() as f32;
    let point = |x: f64, y: f64| SkPoint::from_xy((cx + x) as f32, (cy + y) as f32);
    let mut builder = PathBuilder::new();
    let mut from = point(r, 0.0);
    builder.move_to(from.x, from.y);
    for [(kx, ky), (ex, ey)] in [
        [(r, r), (0.0, r)],
        [(-r, r), (-r, 0.0)],
        [(-r, -r), (0.0, -r)],
        [(r, -r), (r, 0.0)],
    ] {
        let to = point(ex, ey);
        conic_to(&mut builder, from, point(kx, ky), to, weight, tolerance);
        from = to;
    }
    builder.close();
    let Some(path) = builder.finish() else {
        return Vec::new();
    };
    let transform = matrix.transform();
    vec![
        display::Item::Fill {
            path: path.clone(),
            color,
            rule: FillRule::Winding,
            transform,
        },
        display::Item::Stroke {
            path,
            color,
            stroke: round_stroke(stroke_width),
            dash: None,
            transform,
        },
    ]
}

/// The line and marks clipped to `outer` less `hole` (both in the
/// connector's frame), as `clip(path, 'evenodd')` of the two rectangles:
/// the outer traced one way and the hole the other, so the winding clip
/// keeps what the even-odd one keeps.
fn clip_out(
    items: Vec<display::Item>,
    matrix: Matrix,
    outer: [f64; 4],
    hole: [f64; 4],
) -> Vec<display::Item> {
    let corners = |[x, y, w, h]: [f64; 4]| {
        let (x0, y0) = matrix.apply(x, y);
        let (x1, y1) = matrix.apply(x + w, y + h);
        let (l, t, r, b) = (x0.min(x1), y0.min(y1), x0.max(x1), y0.max(y1));
        [[l, t], [r, t], [r, b], [l, b]].map(|[x, y]| (x as f32, y as f32))
    };
    let mut builder = PathBuilder::new();
    for (ring, reverse) in [(corners(outer), false), (corners(hole), true)] {
        let order: [usize; 4] = if reverse { [0, 3, 2, 1] } else { [0, 1, 2, 3] };
        builder.move_to(ring[order[0]].0, ring[order[0]].1);
        for &i in &order[1..] {
            builder.line_to(ring[i].0, ring[i].1);
        }
        builder.close();
    }
    // A path with no area clips everything away.
    let Some(path) = builder.finish() else {
        return Vec::new();
    };
    vec![display::Item::ClipPath { path, items }]
}

/// Chrome's middle baseline (`TextMetrics::GetFontBaseline`): half the
/// difference of the ascent and descent normalised to the em
/// (`NormalizedTypoAscentAndDescent`), each to a 64th of a pixel.
fn middle(font: &Font) -> Result<f64, Refusal> {
    let metrics = font.fonts.metrics(font.face.id)?;
    let (typo_ascent, typo_descent) = (
        f32::from(metrics.os2_typo_ascender),
        f32::from(metrics.os2_typo_descender),
    );
    let (ascent, height) = if typo_ascent != 0.0 || typo_descent != 0.0 {
        (typo_ascent, typo_ascent - typo_descent)
    } else {
        let vertical = font.metrics()?;
        (
            vertical.ascent as f32,
            (vertical.ascent + vertical.descent) as f32,
        )
    };
    if height <= 0.0 || ascent < 0.0 || ascent > height {
        return Ok(0.0);
    }
    let em = font.size as f32;
    let layout = |value: f32| (value * 64.0).round() / 64.0;
    let normalized_ascent = layout(em * (ascent / height));
    let normalized_descent = layout(em) - normalized_ascent;
    Ok(f64::from((normalized_ascent - normalized_descent) / 2.0))
}

/// `renderLabel`: the text wrapped to the label's width, each line's runs
/// set from the same x on the middle baseline, the lines centred on the
/// box's middle.
fn label_text(label: &Label, ctx: &Ctx, matrix: Matrix) -> Result<Vec<display::Item>, Refusal> {
    let wrong = |key: &str| Refusal::Board(format!("connector labelStyle: {key}"));
    let string = |key: &str| match label.style.get(key) {
        Some(Any::String(value)) => Ok(value.as_ref()),
        _ => Err(wrong(key)),
    };
    let size = match label.style.get("fontSize") {
        Some(Any::Number(n)) => *n,
        Some(Any::BigInt(n)) => *n as f64,
        _ => return Err(wrong("fontSize")),
    };
    let font = Font::new(
        ctx.fonts,
        string("fontFamily")?,
        string("fontWeight")?,
        string("fontStyle")? == "italic",
        size,
    )?;
    let text_align = string("textAlign")?;
    let colour = colour::resolve(
        label
            .style
            .get("color")
            .map(|c| Value::Plain(c.clone()))
            .as_ref(),
        LABEL_COLOUR,
    )?;
    let [_, _, w, h] = label.stored;
    let (cx, cy) = (w / 2.0, h / 2.0);
    let lines = wrapped_lines(&font, label.runs, w)?;
    let line_height = font.metrics()?.line_height;
    let text_height = (lines.len() as f64 - 1.0) * line_height * 0.5;
    let max_width = if text_align == "center" {
        0.0
    } else {
        let mut widest = f64::NEG_INFINITY;
        for run in lines.iter().flatten() {
            widest = widest.max(font.text_width(run)?);
        }
        widest
    };
    let x = max_width
        * match text_align {
            "center" => 1.0,
            "right" => 0.5,
            _ => -0.5,
        };
    let middle = middle(&font)?;
    let align = Align::of(text_align);
    let mut out = Vec::new();
    for (index, line) in lines.iter().enumerate() {
        for run in line {
            let y = index as f64 * line_height - text_height + cy;
            out.extend(fill_text(
                &font,
                run,
                x + cx,
                y + middle,
                align,
                colour,
                matrix,
            )?);
        }
    }
    Ok(out)
}
