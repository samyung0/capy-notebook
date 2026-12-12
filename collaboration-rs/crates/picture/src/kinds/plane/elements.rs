//! A graph's elements as `graph/draw.ts` draws them (`drawElements`,
//! `drawElement`, `drawPoints`), with the labels `graph/measure.ts` reads:
//! strokes and fills in order, then points over them, then names and labels
//! over everything. Formulas are drawn as KaTeX lays them out
//! (`super::super::formula`); formula rows as `super::expression` reads
//! them and `super::curves` samples them.

use std::cmp::Ordering;
use std::collections::HashMap;
use std::f64::consts::PI;

use tiny_skia::{Color, LineCap, LineJoin};

use super::super::{Align, formula};
use super::canvas::{Baseline, Canvas};
use super::graph::{Element, Kind, LABEL_SIZE, Screen, ShapeLine, Vec2, arial, halo_text};
use super::number::{fixed, js_string};
use super::{curves, expression};
use crate::Refusal;
use crate::geometry::Matrix;

/// A point's dot, in screen pixels.
pub const DOT_RADIUS: f64 = 4.5;
/// An arrowhead, in screen pixels.
const ARROW_LENGTH: f64 = 12.0;
const ARROW_SPREAD: f64 = PI / 7.0;
/// How far from 90° an angle still draws its square, in radians.
const RIGHT_SLACK: f64 = 1e-3;
/// An angle's arc and right-angle square, and the gap between arcs.
const ANGLE_RADIUS: f64 = 24.0;
const ARC_GAP: f64 = 4.0;
/// A segment's label, off its middle.
const SEGMENT_LABEL_GAP: f64 = 14.0;
const DASH: [f64; 2] = [7.0, 5.0];
const SHADE: f32 = 0.15;
/// Label text wraps at this width in pixels.
const LABEL_WIDTH: f64 = 200.0;

struct Label {
    align: Align,
    baseline: Baseline,
    size: Option<f64>,
    text: String,
    x: f64,
    y: f64,
}

fn unit([x, y]: Vec2) -> Vec2 {
    let length = x.hypot(y);
    let length = if length == 0.0 { 1.0 } else { length };
    [x / length, y / length]
}

/// `drawElements`.
pub fn draw(
    canvas: &mut Canvas,
    at: &Screen,
    elements: &[Element],
    shapes: Option<ShapeLine>,
) -> Result<(), Refusal> {
    let paper = &at.paper;
    let points: HashMap<&str, Vec2> = elements
        .iter()
        .filter_map(|element| match &element.kind {
            Kind::Point { coords, .. } => Some((element.id.as_str(), *coords)),
            _ => None,
        })
        .collect();
    let middle = middle_of(elements);
    let mut labels = Vec::new();
    canvas.pen.cap = LineCap::Round;
    canvas.pen.join = LineJoin::Round;
    canvas.pen.fill = paper.ink;
    for element in elements {
        if element.hidden || matches!(element.kind, Kind::Point { .. }) {
            continue;
        }
        let own = shapes.filter(|_| {
            matches!(
                element.kind,
                Kind::Polygon { .. }
                    | Kind::Circle { .. }
                    | Kind::Polyline { .. }
                    | Kind::Ellipse { .. }
            )
        });
        let (ink, width) = match own {
            Some(line) => (line.ink, line.width),
            None => (paper.ink, 2.0),
        };
        draw_element(
            canvas,
            at,
            element,
            &points,
            middle,
            &mut labels,
            ink,
            width,
        )?;
    }
    draw_points(canvas, at, elements, &mut labels);
    canvas.pen.fill = Some(paper.text);
    for label in labels {
        let font = arial(canvas, label.size.unwrap_or(LABEL_SIZE))?;
        halo_text(
            canvas,
            paper,
            &font,
            &label.text,
            label.x,
            label.y,
            label.align,
            label.baseline,
        )?;
    }
    Ok(())
}

/// `middleOf`: the middle of every point in the map, hidden ones too, in
/// plane units.
fn middle_of(elements: &[Element]) -> Vec2 {
    // `pointsById` keeps the last point of an id, as a Map does.
    let mut seen: HashMap<&str, Vec2> = HashMap::new();
    let mut order: Vec<&str> = Vec::new();
    for element in elements {
        if let Kind::Point { coords, .. } = &element.kind
            && seen.insert(element.id.as_str(), *coords).is_none()
        {
            order.push(element.id.as_str());
        }
    }
    if order.is_empty() {
        return [0.0, 0.0];
    }
    let (mut x, mut y) = (0.0, 0.0);
    for id in &order {
        x += seen[id][0];
        y += seen[id][1];
    }
    [x / order.len() as f64, y / order.len() as f64]
}

/// `lineInFrame`: the part of the line through a and b inside the frame
/// (a pixel out), or None when it misses it.
fn line_in_frame(a: Vec2, b: Vec2, [fx, fy, fw, fh]: [f64; 4]) -> Option<[Vec2; 2]> {
    let d = [b[0] - a[0], b[1] - a[1]];
    if d[0] == 0.0 && d[1] == 0.0 {
        return None;
    }
    let (mut low, mut high) = (f64::NEG_INFINITY, f64::INFINITY);
    let edges = [
        (d[0], a[0], fx - 1.0),
        (-d[0], -a[0], -(fx + fw + 1.0)),
        (d[1], a[1], fy - 1.0),
        (-d[1], -a[1], -(fy + fh + 1.0)),
    ];
    for (dk, ak, edge) in edges {
        if dk == 0.0 {
            if ak < edge {
                return None;
            }
            continue;
        }
        let t = (edge - ak) / dk;
        if dk > 0.0 {
            low = low.max(t);
        } else {
            high = high.min(t);
        }
    }
    // NaN bounds miss too.
    if !matches!(
        low.partial_cmp(&high),
        Some(Ordering::Less | Ordering::Equal)
    ) {
        return None;
    }
    Some([
        [a[0] + d[0] * low, a[1] + d[1] * low],
        [a[0] + d[0] * high, a[1] + d[1] * high],
    ])
}

/// `strokeLine`: a stroke through screen points; with `arrow` it stops
/// halfway into the head at its end, and the head is filled there.
fn stroke_line(canvas: &mut Canvas, points: &[Vec2], arrow: bool) {
    let mut rest = points[1..].to_vec();
    let tip = rest.last().copied();
    let from = if rest.len() >= 2 {
        rest[rest.len() - 2]
    } else {
        points[0]
    };
    if let (true, Some(tip)) = (arrow, tip) {
        let length = (tip[0] - from[0]).hypot(tip[1] - from[1]);
        let back = length.min(ARROW_LENGTH * ARROW_SPREAD.cos() / 2.0);
        if length != 0.0 {
            let last = rest.len() - 1;
            rest[last] = [
                tip[0] - (tip[0] - from[0]) / length * back,
                tip[1] - (tip[1] - from[1]) / length * back,
            ];
        }
    }
    canvas.begin_path();
    canvas.move_to(points[0][0], points[0][1]);
    for [x, y] in &rest {
        canvas.line_to(*x, *y);
    }
    canvas.stroke();
    let (true, Some(tip)) = (arrow, tip) else {
        return;
    };
    let turn = (tip[1] - from[1]).atan2(tip[0] - from[0]);
    canvas.set_line_dash(&[]);
    canvas.begin_path();
    canvas.move_to(tip[0], tip[1]);
    for side in [-1.0, 1.0] {
        canvas.line_to(
            tip[0] - ARROW_LENGTH * (turn + side * ARROW_SPREAD).cos(),
            tip[1] - ARROW_LENGTH * (turn + side * ARROW_SPREAD).sin(),
        );
    }
    canvas.close_path();
    canvas.fill();
}

/// `shadeAndStroke`: the path filled lightly with the ink, then stroked.
fn shade_and_stroke(canvas: &mut Canvas, shade: bool) {
    if shade {
        canvas.pen.alpha = SHADE;
        canvas.fill();
        canvas.pen.alpha = 1.0;
    }
    canvas.stroke();
}

/// `hatch`: equal sides carry the same number of short marks.
fn hatch(canvas: &mut Canvas, a: Vec2, b: Vec2, count: u32) {
    let [ux, uy] = unit([b[0] - a[0], b[1] - a[1]]);
    let [mx, my] = [(a[0] + b[0]) / 2.0, (a[1] + b[1]) / 2.0];
    canvas.set_line_dash(&[]);
    canvas.set_line_width(1.5);
    canvas.begin_path();
    for k in 0..count {
        let along = (f64::from(k) - (f64::from(count) - 1.0) / 2.0) * 5.0;
        let [cx, cy] = [mx + ux * along, my + uy * along];
        canvas.move_to(cx + uy * 5.0, cy - ux * 5.0);
        canvas.line_to(cx - uy * 5.0, cy + ux * 5.0);
    }
    canvas.stroke();
}

/// `angleDegrees`: the angle at `vertex` in degrees, under 180° or the rest
/// of the turn when `reflex`.
fn angle_degrees(first: Vec2, vertex: Vec2, second: Vec2, reflex: bool) -> f64 {
    let a = [first[0] - vertex[0], first[1] - vertex[1]];
    let b = [second[0] - vertex[0], second[1] - vertex[1]];
    let turn = (a[0] * b[1] - a[1] * b[0])
        .atan2(a[0] * b[0] + a[1] * b[1])
        .abs();
    let degrees = turn * 180.0 / PI;
    if reflex { 360.0 - degrees } else { degrees }
}

/// `arcSweep`: an arc's radius and its counterclockwise sweep in radians.
fn arc_sweep(center: Vec2, from: Vec2, to: Vec2, clockwise: bool) -> (f64, f64, f64) {
    let r = (from[0] - center[0]).hypot(from[1] - center[1]);
    let angle = |[x, y]: Vec2| (y - center[1]).atan2(x - center[0]);
    let start = angle(if clockwise { to } else { from });
    let mut end = angle(if clockwise { from } else { to });
    if end <= start {
        end += PI * 2.0;
    }
    (start, end, r)
}

/// `angleSweep`: from the first arm's screen direction, the turn to the
/// second, under 180° or the rest when `reflex`.
fn angle_sweep(u1: Vec2, u2: Vec2, reflex: bool) -> (f64, f64) {
    let a1 = u1[1].atan2(u1[0]);
    let mut sweep = u2[1].atan2(u2[0]) - a1;
    if sweep > PI {
        sweep -= PI * 2.0;
    }
    if sweep < -PI {
        sweep += PI * 2.0;
    }
    if reflex {
        let sign = if sweep == 0.0 { 1.0 } else { sweep.signum() };
        sweep -= sign * PI * 2.0;
    }
    (a1, sweep)
}

/// `degreesText`: to a tenth, without a trailing `.0`.
pub fn degrees_text(degrees: f64) -> String {
    format!("{}°", js_string(fixed(degrees, 1)))
}

/// `lengthText`: to a hundredth, without trailing zeros.
pub fn length_text(length: f64) -> String {
    js_string(fixed(length, 2))
}

/// JS `String#trim` and `trimEnd`'s white space and line terminators, the
/// characters `\s` matches.
pub(super) fn js_space(c: char) -> bool {
    matches!(
        c,
        '\t' | '\n' | '\x0B' | '\x0C' | '\r' | ' ' | '\u{A0}' | '\u{1680}' | '\u{2000}'
            ..='\u{200A}'
                | '\u{2028}'
                | '\u{2029}'
                | '\u{202F}'
                | '\u{205F}'
                | '\u{3000}'
                | '\u{FEFF}'
    )
}

/// `wrapLabel`: greedy lines of at most LABEL_WIDTH pixels; a word wider
/// than that breaks between characters.
pub fn wrap_label(
    text: &str,
    mut measure: impl FnMut(&str) -> Result<f64, Refusal>,
) -> Result<Vec<String>, Refusal> {
    // `split(/(?<=\s)/)`: words keep the white space after them.
    let mut words: Vec<&str> = Vec::new();
    let mut start = 0;
    for (i, c) in text.char_indices() {
        if js_space(c) {
            let end = i + c.len_utf8();
            words.push(&text[start..end]);
            start = end;
        }
    }
    if start < text.len() || words.is_empty() {
        words.push(&text[start..]);
    }
    let mut lines = Vec::new();
    let mut line = String::new();
    for word in words {
        let joined = format!("{line}{word}");
        if measure(joined.trim_end_matches(js_space))? <= LABEL_WIDTH {
            line = joined;
            continue;
        }
        if !line.trim_matches(js_space).is_empty() {
            lines.push(line.trim_end_matches(js_space).to_owned());
        }
        line.clear();
        for c in word.chars() {
            if !line.is_empty() && measure(&format!("{line}{c}"))? > LABEL_WIDTH {
                lines.push(std::mem::take(&mut line));
            }
            line.push(c);
        }
    }
    if !line.trim_matches(js_space).is_empty() {
        lines.push(line.trim_end_matches(js_space).to_owned());
    }
    Ok(lines)
}

/// `drawElement`: one element in `ink`, its strokes `width` pixels wide; its
/// text goes on `labels`.
#[allow(clippy::too_many_arguments)]
fn draw_element(
    canvas: &mut Canvas,
    at: &Screen,
    element: &Element,
    points: &HashMap<&str, Vec2>,
    middle: Vec2,
    labels: &mut Vec<Label>,
    ink: Option<Color>,
    width: f64,
) -> Result<(), Refusal> {
    let point_at = |id: &str| points.get(id).map(|p| at.s(*p));
    canvas.pen.stroke = ink;
    canvas.pen.fill = ink;
    canvas.set_line_width(width);
    canvas.set_line_dash(if element.dash { &DASH } else { &[] });
    match &element.kind {
        Kind::Expression { latex } => {
            // `markExpression`: a row that doesn't read draws nothing.
            let Ok(mut read) = expression::read(latex) else {
                return Ok(());
            };
            let [_, _, w, h] = at.frame;
            canvas.begin_path();
            for run in curves::expression_runs(&mut read, [w, h], &at.view) {
                let mut drawing = false;
                for point in run {
                    let [x, y] = at.s(point);
                    // Past a float's range at an extreme zoom: the run breaks.
                    if !(x.is_finite() && y.is_finite()) {
                        drawing = false;
                    } else if drawing {
                        canvas.line_to(x, y);
                    } else {
                        canvas.move_to(x, y);
                        drawing = true;
                    }
                }
            }
            canvas.stroke();
        }
        Kind::Formula {
            latex,
            coords,
            size,
        } => {
            // `formulaBox`, then the formula's steps at its scale.
            let drawn = formula::drawing(latex, canvas.fonts, &format!("formula {}", element.id))?;
            let [x, y] = at.s(*coords);
            let (left, top, scale) =
                formula::formula_box(&drawn, x, y, size.unwrap_or(formula::FORMULA_SIZE));
            let matrix = canvas
                .matrix
                .translate(left, top)
                .multiply(Matrix::scale(scale));
            let items = formula::replay(&drawn, matrix, canvas.fonts)?;
            canvas.items.extend(items);
        }
        Kind::Point { .. } => {}
        Kind::Line { points: [a, b] } => {
            if let (Some(a), Some(b)) = (point_at(a), point_at(b))
                && let Some(span) = line_in_frame(a, b, at.frame)
            {
                stroke_line(canvas, &span, false);
            }
        }
        Kind::Segment {
            points: [a_id, b_id],
            ticks,
            arrow,
            label,
            measure,
        } => {
            let (Some(a), Some(b)) = (point_at(a_id), point_at(b_id)) else {
                return Ok(());
            };
            stroke_line(canvas, &[a, b], *arrow);
            if *ticks > 0 {
                hatch(canvas, a, b, *ticks);
            }
            // `segmentLabel`: its length, its typed text, or none.
            let text = if *measure {
                match (points.get(a_id.as_str()), points.get(b_id.as_str())) {
                    (Some(pa), Some(pb)) => length_text((pb[0] - pa[0]).hypot(pb[1] - pa[1])),
                    _ => String::new(),
                }
            } else {
                label.clone().unwrap_or_default()
            };
            if text.is_empty() {
                return Ok(());
            }
            // Across its middle, on the side away from the points' middle.
            let [ux, uy] = unit([b[0] - a[0], b[1] - a[1]]);
            let [mx, my] = [(a[0] + b[0]) / 2.0, (a[1] + b[1]) / 2.0];
            let centre = at.s(middle);
            let side = if uy * (mx - centre[0]) - ux * (my - centre[1]) >= 0.0 {
                1.0
            } else {
                -1.0
            };
            labels.push(Label {
                align: Align::Center,
                baseline: Baseline::Middle,
                size: None,
                text,
                x: mx + uy * SEGMENT_LABEL_GAP * side,
                y: my - ux * SEGMENT_LABEL_GAP * side,
            });
        }
        Kind::Polyline { coords, arrow } => {
            if coords.len() > 1 {
                let screen: Vec<Vec2> = coords.iter().map(|p| at.s(*p)).collect();
                stroke_line(canvas, &screen, *arrow);
            }
        }
        Kind::Curve { coords, handles } => {
            if coords.len() < 2 {
                return Ok(());
            }
            canvas.begin_path();
            let [x, y] = at.s(coords[0]);
            canvas.move_to(x, y);
            for [_, c1, c2, to] in curve_segments(coords, handles.as_deref()) {
                canvas.bezier_curve_to(at.s(c1), at.s(c2), at.s(to));
            }
            canvas.stroke();
        }
        Kind::Ellipse { center, radii } => {
            let [cx, cy] = at.s(*center);
            canvas.begin_path();
            canvas.ellipse(
                cx,
                cy,
                (radii[0] * at.view.ppu_x).abs(),
                (radii[1] * at.view.ppu_y).abs(),
                0.0,
                PI * 2.0,
                false,
            )?;
            canvas.stroke();
        }
        Kind::Circle { center, radius } => {
            let Some([cx, cy]) = point_at(center) else {
                return Ok(());
            };
            canvas.begin_path();
            canvas.ellipse(
                cx,
                cy,
                radius * at.view.ppu_x,
                radius * at.view.ppu_y,
                0.0,
                PI * 2.0,
                false,
            )?;
            canvas.stroke();
        }
        Kind::Arc {
            center,
            points: [from, to],
            clockwise,
        }
        | Kind::Sector {
            center,
            points: [from, to],
            clockwise,
            ..
        } => {
            let (Some(center), Some(from), Some(to)) = (
                points.get(center.as_str()),
                points.get(from.as_str()),
                points.get(to.as_str()),
            ) else {
                return Ok(());
            };
            let (start, end, r) = arc_sweep(*center, *from, *to, *clockwise);
            let [cx, cy] = at.s(*center);
            let sector = match &element.kind {
                Kind::Sector { shade, .. } => Some(*shade),
                _ => None,
            };
            canvas.begin_path();
            if sector.is_some() {
                canvas.move_to(cx, cy);
            }
            canvas.ellipse(
                cx,
                cy,
                r * at.view.ppu_x,
                r * at.view.ppu_y,
                -start,
                -end,
                true,
            )?;
            match sector {
                Some(shade) => {
                    canvas.close_path();
                    shade_and_stroke(canvas, shade);
                }
                None => canvas.stroke(),
            }
        }
        Kind::Polygon { points: ids, shade } => {
            let corners: Option<Vec<Vec2>> = ids.iter().map(|id| point_at(id)).collect();
            let Some(corners) = corners else {
                return Ok(());
            };
            canvas.begin_path();
            for [x, y] in corners {
                canvas.line_to(x, y);
            }
            canvas.close_path();
            shade_and_stroke(canvas, *shade);
        }
        Kind::Angle {
            points: [first, vertex, second],
            label,
            measure,
            arcs,
            reflex,
        } => {
            let (Some(first), Some(vertex), Some(second)) = (
                points.get(first.as_str()),
                points.get(vertex.as_str()),
                points.get(second.as_str()),
            ) else {
                return Ok(());
            };
            let v = at.s(*vertex);
            let u1 = unit([at.x(first[0]) - v[0], at.y(first[1]) - v[1]]);
            let u2 = unit([at.x(second[0]) - v[0], at.y(second[1]) - v[1]]);
            // Square at 90° on the plane, whatever the axes' scales.
            let turn = ((second[1] - vertex[1]).atan2(second[0] - vertex[0])
                - (first[1] - vertex[1]).atan2(first[0] - vertex[0]))
            .abs();
            let square = !reflex
                && *arcs == 1.0
                && (turn.min(PI * 2.0 - turn) - PI / 2.0).abs() < RIGHT_SLACK;
            canvas.set_line_dash(&[]);
            canvas.set_line_width(1.5);
            canvas.begin_path();
            if square {
                let side = ANGLE_RADIUS * 0.7;
                canvas.move_to(v[0] + u1[0] * side, v[1] + u1[1] * side);
                canvas.line_to(v[0] + (u1[0] + u2[0]) * side, v[1] + (u1[1] + u2[1]) * side);
                canvas.line_to(v[0] + u2[0] * side, v[1] + u2[1] * side);
            } else {
                let (a1, sweep) = angle_sweep(u1, u2, *reflex);
                let mut k = 0.0;
                while k < *arcs {
                    let r = ANGLE_RADIUS + k * ARC_GAP;
                    canvas.move_to(v[0] + a1.cos() * r, v[1] + a1.sin() * r);
                    canvas.arc(v[0], v[1], r, a1, a1 + sweep, sweep < 0.0)?;
                    k += 1.0;
                }
            }
            canvas.stroke();
            // `angleLabel`: its size, its typed text, or none.
            let text = if *measure {
                degrees_text(angle_degrees(*first, *vertex, *second, *reflex))
            } else {
                label.clone().unwrap_or_default()
            };
            if text.is_empty() {
                return Ok(());
            }
            // On the bisector just beyond the arcs, inside the angle; narrow
            // angles push it out, up to 70px; a reflex angle's goes the other
            // way.
            let [mut mx, mut my] = [u1[0] + u2[0], u1[1] + u2[1]];
            if mx.hypot(my) < 1e-6 {
                [mx, my] = [u1[1], -u1[0]];
            }
            [mx, my] = unit([mx, my]);
            let half = (u1[0] * u2[0] + u1[1] * u2[1]).clamp(-1.0, 1.0).acos() / 2.0;
            let outer = ANGLE_RADIUS + (arcs - 1.0) * ARC_GAP;
            let distance = if *reflex {
                outer * 1.6
            } else {
                (outer * 1.6).max(15.0 / half.max(0.05).tan()).min(70.0)
            };
            if *reflex {
                [mx, my] = [-mx, -my];
            }
            labels.push(Label {
                align: Align::Center,
                baseline: Baseline::Middle,
                size: None,
                text,
                x: v[0] + mx * distance,
                y: v[1] + my * distance,
            });
        }
        Kind::Text { coords, text, size } => {
            let size = size.unwrap_or(LABEL_SIZE);
            let [x, y] = at.s(*coords);
            let font = arial(canvas, size)?;
            let lines = wrap_label(text, |line| font.width(line))?;
            let count = lines.len() as f64;
            for (i, line) in lines.into_iter().enumerate() {
                labels.push(Label {
                    align: Align::Center,
                    baseline: Baseline::Middle,
                    size: Some(size),
                    text: line,
                    x,
                    y: y + (i as f64 - (count - 1.0) / 2.0) * size * 1.2,
                });
            }
        }
    }
    Ok(())
}

/// `curveSegments`: a curve's cubic pieces, from its handles or bent
/// smoothly through its points (`curvePieces`, Catmull-Rom).
fn curve_segments(points: &[Vec2], handles: Option<&[[Vec2; 2]]>) -> Vec<[Vec2; 4]> {
    let n = points.len();
    if let Some(handles) = handles {
        return (0..n - 1)
            .map(|i| [points[i], handles[i][1], handles[i + 1][0], points[i + 1]])
            .collect();
    }
    let first = points[0];
    let end = points[n - 1];
    let looped = n > 3 && end == first;
    (0..n - 1)
        .map(|i| {
            let p1 = points[i];
            let p2 = points[i + 1];
            let p0 = if i > 0 {
                points[i - 1]
            } else if looped {
                points[n - 2]
            } else {
                p1
            };
            let p3 = if i + 2 < n {
                points[i + 2]
            } else if looped {
                points[1]
            } else {
                p2
            };
            [
                p1,
                [p1[0] + (p2[0] - p0[0]) / 6.0, p1[1] + (p2[1] - p0[1]) / 6.0],
                [p2[0] - (p3[0] - p1[0]) / 6.0, p2[1] - (p3[1] - p1[1]) / 6.0],
                p2,
            ]
        })
        .collect()
}

/// `drawPoints`: dots, and each named point's name on the side facing away
/// from the named points' middle.
fn draw_points(canvas: &mut Canvas, at: &Screen, elements: &[Element], labels: &mut Vec<Label>) {
    let shown: Vec<(Vec2, Option<&str>, bool)> = elements
        .iter()
        .filter(|element| !element.hidden)
        .filter_map(|element| match &element.kind {
            Kind::Point {
                coords,
                name,
                dotless,
            } => Some((*coords, name.as_deref().filter(|n| !n.is_empty()), *dotless)),
            _ => None,
        })
        .collect();
    let named: Vec<Vec2> = shown
        .iter()
        .filter(|(_, name, _)| name.is_some())
        .map(|(coords, _, _)| *coords)
        .collect();
    let centre = if named.is_empty() {
        [0.0, 0.0]
    } else {
        let (x, y) = named
            .iter()
            .fold((0.0, 0.0), |(x, y), p| (x + p[0], y + p[1]));
        [x / named.len() as f64, y / named.len() as f64]
    };
    canvas.pen.fill = at.paper.ink;
    for (coords, name, dotless) in shown {
        let [x, y] = at.s(coords);
        if !dotless {
            canvas.begin_path();
            // A dot's arc never fails: its radius is positive.
            let _ = canvas.arc(x, y, DOT_RADIUS, 0.0, PI * 2.0, false);
            canvas.fill();
        }
        let Some(name) = name else {
            continue;
        };
        let dx = (coords[0] - centre[0]) * at.view.ppu_x;
        let dy = (coords[1] - centre[1]) * at.view.ppu_y;
        let length = dx.hypot(dy);
        labels.push(if named.len() < 3 || length < 1.0 {
            Label {
                align: Align::Left,
                baseline: Baseline::Bottom,
                size: None,
                text: name.to_owned(),
                x: x + 6.0,
                y: y - 4.0,
            }
        } else {
            Label {
                align: if dx >= 0.0 { Align::Left } else { Align::Right },
                baseline: if dy >= 0.0 {
                    Baseline::Bottom
                } else {
                    Baseline::Top
                },
                size: None,
                text: name.to_owned(),
                x: x + dx / length * 8.0,
                y: y - dy / length * 8.0,
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn labels_read_as_the_app() {
        // graph/measure.ts: degreesText(60) '60°', (37.5) '37.5°';
        // lengthText(5) '5', (Math.hypot(2, 3)) '3.61'.
        assert_eq!(degrees_text(60.0), "60°");
        assert_eq!(degrees_text(37.5), "37.5°");
        assert_eq!(
            degrees_text(angle_degrees([1.0, 0.0], [0.0, 0.0], [0.0, 2.0], false)),
            "90°"
        );
        assert_eq!(
            degrees_text(angle_degrees([1.0, 0.0], [0.0, 0.0], [0.0, 2.0], true)),
            "270°"
        );
        assert_eq!(length_text(5.0), "5");
        assert_eq!(length_text(2f64.hypot(3.0)), "3.61");
    }

    #[test]
    fn wraps_labels_greedily() {
        // One pixel a character: words join to 200, a longer word breaks.
        let measure = |line: &str| Ok(line.chars().count() as f64);
        let long = "a".repeat(250);
        assert_eq!(wrap_label("ab cd", measure).unwrap(), vec!["ab cd"]);
        let lines = wrap_label(&format!("x {long}"), measure).unwrap();
        assert_eq!(lines, vec!["x".to_owned(), "a".repeat(200), "a".repeat(50)]);
    }

    #[test]
    fn a_line_is_cut_to_the_frame() {
        let span = line_in_frame([0.0, 50.0], [10.0, 50.0], [0.0, 0.0, 100.0, 100.0]).unwrap();
        assert_eq!(span, [[-1.0, 50.0], [101.0, 50.0]]);
        assert!(line_in_frame([0.0, 200.0], [10.0, 200.0], [0.0, 0.0, 100.0, 100.0]).is_none());
    }

    #[test]
    fn sweeps_as_measure_ts() {
        // arcSweep([0,0],[1,0],[0,1]): start 0, end π/2, r 1; clockwise the
        // other way round, π/2 to 2π.
        assert_eq!(
            arc_sweep([0.0, 0.0], [1.0, 0.0], [0.0, 1.0], false),
            (0.0, PI / 2.0, 1.0)
        );
        assert_eq!(
            arc_sweep([0.0, 0.0], [1.0, 0.0], [0.0, 1.0], true),
            (PI / 2.0, PI * 2.0, 1.0)
        );
        let (a1, sweep) = angle_sweep([1.0, 0.0], [0.0, -1.0], false);
        assert_eq!((a1, sweep), (0.0, -PI / 2.0));
        assert_eq!(angle_sweep([1.0, 0.0], [0.0, -1.0], true).1, PI * 1.5);
    }
}
