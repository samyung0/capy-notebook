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
use super::graph::{Arrow, Element, Kind, LABEL_SIZE, Screen, ShapeLine, Vec2, arial, halo_text};
use super::number::{fixed, js_string};
use super::{curves, expression};
use crate::Refusal;
use crate::geometry::Matrix;

/// A point's dot, in screen pixels.
pub const DOT_RADIUS: f64 = 4.5;
/// An arrowhead, in screen pixels.
pub(super) const ARROW_LENGTH: f64 = 12.0;
const ARROW_SPREAD: f64 = PI / 7.0;
/// How far from 90° an angle still draws its square, in radians.
const RIGHT_SLACK: f64 = 1e-3;
/// An angle's arc and right-angle square, and the gap between arcs.
const ANGLE_RADIUS: f64 = 24.0;
const ARC_GAP: f64 = 4.0;
/// A segment's label, off its middle.
const SEGMENT_LABEL_GAP: f64 = 14.0;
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
            elements,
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
pub(super) fn stroke_line(canvas: &mut Canvas, points: &[Vec2], arrow: Arrow) {
    let mut start = points[0];
    let mut head = ARROW_LENGTH;
    let mut rest = points[1..].to_vec();
    let tip = rest.last().copied();
    let from = if rest.len() >= 2 {
        rest[rest.len() - 2]
    } else {
        points[0]
    };
    if let Some(tip) = tip.filter(|_| arrow != Arrow::None) {
        let length = (tip[0] - from[0]).hypot(tip[1] - from[1]);
        if arrow == Arrow::Both {
            head = head.min(length * 0.4);
        }
        let back = length.min(head * ARROW_SPREAD.cos() / 2.0);
        if length != 0.0 {
            let last = rest.len() - 1;
            let dx = (tip[0] - from[0]) / length * back;
            let dy = (tip[1] - from[1]) / length * back;
            rest[last] = [tip[0] - dx, tip[1] - dy];
            if arrow == Arrow::Both {
                start = [from[0] + dx, from[1] + dy];
            }
        }
    }
    canvas.begin_path();
    canvas.move_to(start[0], start[1]);
    for [x, y] in &rest {
        canvas.line_to(*x, *y);
    }
    canvas.stroke();
    let Some(tip) = tip.filter(|_| arrow != Arrow::None && head > 0.0) else {
        return;
    };
    canvas.set_line_dash(&[]);
    arrow_head(canvas, from, tip, head);
    if arrow == Arrow::Both {
        arrow_head(canvas, tip, from, head);
    }
}

fn arrow_head(canvas: &mut Canvas, from: Vec2, tip: Vec2, head: f64) {
    let turn = (tip[1] - from[1]).atan2(tip[0] - from[0]);
    canvas.begin_path();
    canvas.move_to(tip[0], tip[1]);
    for side in [-1.0, 1.0] {
        canvas.line_to(
            tip[0] - head * (turn + side * ARROW_SPREAD).cos(),
            tip[1] - head * (turn + side * ARROW_SPREAD).sin(),
        );
    }
    canvas.close_path();
    canvas.fill();
}

/// The interior alone. A curved region has no stroke of its own.
fn fill_region(canvas: &mut Canvas, at: &Screen, hatch: bool) {
    if hatch {
        canvas.hatch_style(
            at.frame,
            at.paper.dense_hatch,
            at.paper.dark_hatch,
            at.paper.thick_hatch,
        );
    } else {
        canvas.pen.alpha = SHADE;
        canvas.fill();
        canvas.pen.alpha = 1.0;
    }
}

/// Parallel segments carry matching chevrons, always pointing the same
/// way even if their endpoints were entered in opposite orders.
fn chevrons(canvas: &mut Canvas, a: Vec2, b: Vec2, count: u32, ticks: bool) {
    let (a, b) = if a[0] > b[0] || (a[0] == b[0] && a[1] > b[1]) {
        (b, a)
    } else {
        (a, b)
    };
    let (dx, dy) = (b[0] - a[0], b[1] - a[1]);
    let length = dx.hypot(dy);
    let needed = 12.0 + f64::from(count) * 6.0;
    if length < if ticks { 2.0 * needed } else { needed } {
        return;
    }
    let (ux, uy) = (dx / length, dy / length);
    let centre = if ticks { 0.65 } else { 0.5 };
    canvas.set_line_dash(&[]);
    canvas.set_line_width(1.5);
    canvas.begin_path();
    for i in 0..count {
        let step = (f64::from(i) - (f64::from(count) - 1.0) / 2.0) * 6.0;
        let along = centre * length + step;
        let x = a[0] + along * ux;
        let y = a[1] + along * uy;
        canvas.move_to(x - 3.0 * ux - 5.0 * uy, y - 3.0 * uy + 5.0 * ux);
        canvas.line_to(x + 3.0 * ux, y + 3.0 * uy);
        canvas.line_to(x - 3.0 * ux + 5.0 * uy, y - 3.0 * uy - 5.0 * ux);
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

/// Each arc is traced counterclockwise by arc_sweep. Keep its actual
/// start and end IDs so a second arc can close the region in reverse.
struct Arc<'a> {
    start: &'a str,
    end: &'a str,
    center: Vec2,
    sweep: (f64, f64, f64),
    radial_error: f64,
}

impl<'a> Arc<'a> {
    fn of(kind: &'a Kind, at: &HashMap<&str, Vec2>) -> Option<Self> {
        let (center, [a, b], clockwise) = match kind {
            Kind::Arc {
                center,
                points,
                clockwise,
                ..
            }
            | Kind::Sector {
                center,
                points,
                clockwise,
                ..
            } => (center, points, *clockwise),
            _ => return None,
        };
        let center = *at.get(center.as_str())?;
        let from = *at.get(a.as_str())?;
        let to = *at.get(b.as_str())?;
        let sweep = arc_sweep(center, from, to, clockwise);
        let other_radius = (to[0] - center[0]).hypot(to[1] - center[1]);
        let (start, end) = if clockwise { (b, a) } else { (a, b) };
        Some(Self {
            start,
            end,
            center,
            sweep,
            radial_error: (other_radius - sweep.2).abs(),
        })
    }

    fn connects(&self, at: &Screen) -> bool {
        self.start != self.end
            && self.sweep.2 > 0.0
            && self.radial_error * at.view.ppu_x.max(at.view.ppu_y) <= 0.5
    }

    fn append(&self, canvas: &mut Canvas, at: &Screen, reverse: bool) -> Result<(), Refusal> {
        let [x, y] = at.s(self.center);
        let (start, end, r) = self.sweep;
        let (start, end) = if reverse { (end, start) } else { (start, end) };
        canvas.ellipse(
            x,
            y,
            r * at.view.ppu_x,
            r * at.view.ppu_y,
            -start,
            -end,
            !reverse,
        )
    }
}

/// Trace the other sides from the second named endpoint back to the first.
/// As in regions.ts, a clockwise primary arc reverses the walk. Each edge is
/// geometry only, so another fill cannot recurse. Discard an incomplete path.
fn arc_region(
    canvas: &mut Canvas,
    at: &Screen,
    element: &Element,
    first: &Arc<'_>,
    elements: &[Element],
    points: &HashMap<&str, Vec2>,
) -> Result<(), Refusal> {
    let Kind::Arc {
        fill_to, clockwise, ..
    } = &element.kind
    else {
        return Ok(());
    };
    if fill_to.is_empty() || !first.connects(at) {
        return Ok(());
    }
    canvas.begin_path();
    first.append(canvas, at, false)?;
    let mut current = first.end;
    let mut seen = Vec::with_capacity(fill_to.len());
    for i in 0..fill_to.len() {
        let id = &fill_to[if *clockwise { fill_to.len() - 1 - i } else { i }];
        if id == &element.id || current == first.start || seen.contains(&current) {
            return Ok(());
        }
        seen.push(current);
        let Some(edge) = elements.iter().find(|e| e.id == *id && !e.hidden) else {
            return Ok(());
        };
        match &edge.kind {
            Kind::Segment { points: [a, b], .. } => {
                current = if current == a {
                    b
                } else if current == b {
                    a
                } else {
                    return Ok(());
                };
                let Some(p) = points.get(current) else {
                    return Ok(());
                };
                let [x, y] = at.s(*p);
                canvas.line_to(x, y);
            }
            Kind::Arc { .. } => {
                let Some(arc) = Arc::of(&edge.kind, points) else {
                    return Ok(());
                };
                if !arc.connects(at) || (current != arc.start && current != arc.end) {
                    return Ok(());
                }
                let reverse = current == arc.end;
                arc.append(canvas, at, reverse)?;
                current = if reverse { arc.start } else { arc.end };
            }
            _ => return Ok(()),
        }
    }
    if current == first.start {
        canvas.close_path();
        fill_region(canvas, at, element.hatch);
    }
    Ok(())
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
    elements: &[Element],
    points: &HashMap<&str, Vec2>,
    middle: Vec2,
    labels: &mut Vec<Label>,
    ink: Option<Color>,
    width: f64,
) -> Result<(), Refusal> {
    let point_at = |id: &str| points.get(id).map(|p| at.s(*p));
    canvas.pen.stroke = ink;
    canvas.pen.fill = ink;
    canvas.set_line_width(width * element.weight / 2.0);
    canvas.set_line_dash(element.dash);
    let [offset_x, offset_y] = element.label_offset;
    match &element.kind {
        Kind::Expression {
            latex,
            fill_range,
            fill_to,
        } => {
            // `markExpression`: a row that doesn't read draws nothing.
            let Ok(mut read) = expression::read(latex) else {
                return Ok(());
            };
            if let Some(range) = fill_range {
                let mut partner = fill_to.as_ref().and_then(|id| {
                    let other = elements
                        .iter()
                        .find(|e| e.id == *id && e.id != element.id && !e.hidden)?;
                    let Kind::Expression { latex, .. } = &other.kind else {
                        return None;
                    };
                    expression::read(latex).ok()
                });
                if fill_to.is_none() || partner.is_some() {
                    let [_, top, _, h] = at.frame;
                    let y = |v| at.y(v).clamp(top - 1.0, top + h + 1.0);
                    canvas.begin_path();
                    for run in curves::fill_runs(&mut read, partner.as_mut(), *range, at) {
                        canvas.move_to(at.x(run[0][0]), y(run[0][1]));
                        for &[x, value] in &run[1..] {
                            canvas.line_to(at.x(x), y(value));
                        }
                        canvas.close_path();
                    }
                    fill_region(canvas, at, element.hatch);
                }
            }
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
                stroke_line(canvas, &span, Arrow::None);
            }
        }
        Kind::Segment {
            points: [a_id, b_id],
            ticks,
            parallel,
            arrow,
            leader,
            label,
            measure,
        } => {
            let (Some(a), Some(b)) = (point_at(a_id), point_at(b_id)) else {
                return Ok(());
            };
            stroke_line(canvas, &[a, b], *arrow);
            if *parallel > 0 {
                chevrons(canvas, a, b, *parallel, *ticks > 0);
            }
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
            let x = mx + uy * SEGMENT_LABEL_GAP * side + offset_x;
            let y = my - ux * SEGMENT_LABEL_GAP * side + offset_y;
            if *leader && element.label_offset != [0.0, 0.0] {
                let w = arial(canvas, LABEL_SIZE)?.width(&text)?;
                let scale = ((x - mx).abs() / (w / 2.0 + 3.0))
                    .max((y - my).abs() / (LABEL_SIZE / 2.0 + 3.0));
                if scale > 1.0 {
                    canvas.set_line_dash(&[]);
                    canvas.set_line_width(1.0);
                    canvas.begin_path();
                    canvas.move_to(mx, my);
                    canvas.line_to(x - (x - mx) / scale, y - (y - my) / scale);
                    canvas.stroke();
                }
            }
            labels.push(Label {
                align: Align::Center,
                baseline: Baseline::Middle,
                size: None,
                text,
                x,
                y,
            });
        }
        Kind::Polyline { coords, arrow } => {
            if coords.len() > 1 {
                let screen: Vec<Vec2> = coords.iter().map(|p| at.s(*p)).collect();
                stroke_line(
                    canvas,
                    &screen,
                    if *arrow { Arrow::End } else { Arrow::None },
                );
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
        Kind::Arc { .. } => {
            let Some(arc) = Arc::of(&element.kind, points) else {
                return Ok(());
            };
            arc_region(canvas, at, element, &arc, elements, points)?;
            canvas.begin_path();
            arc.append(canvas, at, false)?;
            canvas.stroke();
        }
        Kind::Sector { shade, .. } => {
            let Some(arc) = Arc::of(&element.kind, points) else {
                return Ok(());
            };
            let [cx, cy] = at.s(arc.center);
            canvas.begin_path();
            canvas.move_to(cx, cy);
            arc.append(canvas, at, false)?;
            canvas.close_path();
            if *shade || element.hatch {
                fill_region(canvas, at, element.hatch);
            }
            canvas.stroke();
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
            if *shade || element.hatch {
                fill_region(canvas, at, element.hatch);
            }
            canvas.stroke();
        }
        Kind::Angle {
            points: [first, vertex, second],
            label,
            measure,
            arcs,
            arc_scale,
            label_distance,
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
            let radius = ANGLE_RADIUS * arc_scale;
            let square = !reflex
                && *arcs == 1.0
                && (turn.min(PI * 2.0 - turn) - PI / 2.0).abs() < RIGHT_SLACK;
            canvas.set_line_dash(&[]);
            canvas.set_line_width(1.5);
            canvas.begin_path();
            if square {
                let side = radius * 0.7;
                canvas.move_to(v[0] + u1[0] * side, v[1] + u1[1] * side);
                canvas.line_to(v[0] + (u1[0] + u2[0]) * side, v[1] + (u1[1] + u2[1]) * side);
                canvas.line_to(v[0] + u2[0] * side, v[1] + u2[1] * side);
            } else {
                let (a1, sweep) = angle_sweep(u1, u2, *reflex);
                let mut k = 0.0;
                while k < *arcs {
                    let r = radius + k * ARC_GAP;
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
            let outer = radius + (arcs - 1.0) * ARC_GAP;
            let distance = label_distance
                * if *reflex {
                    outer * 1.6
                } else {
                    (outer * 1.6)
                        .max(15.0 / half.max(0.05).tan())
                        .min(70.0_f64.max(outer * 1.6))
                };
            if *reflex {
                [mx, my] = [-mx, -my];
            }
            labels.push(Label {
                align: Align::Center,
                baseline: Baseline::Middle,
                size: None,
                text,
                x: v[0] + mx * distance + offset_x,
                y: v[1] + my * distance + offset_y,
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
    let shown: Vec<_> = elements
        .iter()
        .filter(|element| !element.hidden)
        .filter_map(|element| match &element.kind {
            Kind::Point {
                coords,
                name,
                dotless,
            } => Some((
                *coords,
                name.as_deref().filter(|n| !n.is_empty()),
                *dotless,
                element.label_offset,
            )),
            _ => None,
        })
        .collect();
    let named: Vec<Vec2> = shown
        .iter()
        .filter(|(_, name, ..)| name.is_some())
        .map(|(coords, ..)| *coords)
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
    for (coords, name, dotless, [offset_x, offset_y]) in shown {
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
        let (x, y) = (x + offset_x, y + offset_y);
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
    use super::super::graph::{View, element, export_paper};
    use super::*;
    use crate::{Fonts, display::Item};
    use serde_json::{Value, json};
    use yrs::Any;

    fn paint(rows: &Value) -> Vec<Item> {
        let Any::Array(entries) = Any::from_json(&rows.to_string()).unwrap() else {
            panic!("array")
        };
        let elements: Vec<_> = entries
            .iter()
            .map(|entry| {
                let Any::Map(map) = entry else { panic!("row") };
                element(map, "test").unwrap()
            })
            .collect();
        let fonts = Fonts::load().unwrap();
        let mut canvas = Canvas::new(&fonts, Matrix::IDENTITY);
        let at = Screen {
            view: View {
                left: -2.0,
                top: 3.0,
                ppu_x: 40.0,
                ppu_y: 20.0,
            },
            frame: [0., 0., 160., 120.],
            paper: export_paper(),
        };
        draw(&mut canvas, &at, &elements, None).unwrap();
        canvas.items
    }

    #[test]
    fn dimension_heads_and_leader_stop_before_the_label() {
        let items = paint(&json!([
            {"id":"a","type":"point","coords":[0,0],"hidden":true},
            {"id":"b","type":"point","coords":[2,0],"hidden":true},
            {"id":"s","type":"segment","points":["a","b"],"arrow":"both",
             "label":"14 cm","labelOffset":[0,-20],"leader":true}
        ]));
        let [
            Item::Stroke { .. },
            Item::Fill { path: end, .. },
            Item::Fill { path: start, .. },
            Item::Stroke { path: leader, .. },
            ..,
        ] = items.as_slice()
        else {
            panic!("shaft, two arrowheads and leader")
        };
        assert_eq!(end.points()[0].x, 160.);
        assert_eq!(start.points()[0].x, 80.);
        let path: Vec<_> = leader.points().iter().map(|p| [p.x, p.y]).collect();
        assert_eq!(path, [[120., 60.], [120., 36.5]]);
    }

    #[test]
    fn dotted_segment_and_parallel_chevrons_use_separate_pens() {
        let items = paint(&json!([
            {"id":"a","type":"point","coords":[0,0],"hidden":true},
            {"id":"b","type":"point","coords":[2,0],"hidden":true},
            {"id":"s","type":"segment","points":["b","a"],"parallel":2,"weight":3,"dash":"dotted"}
        ]));
        let [
            Item::Stroke {
                stroke,
                dash: Some(dash),
                ..
            },
            Item::Stroke {
                path,
                stroke: marks,
                dash: None,
                ..
            },
        ] = items.as_slice()
        else {
            panic!("stroke and marks")
        };
        assert_eq!(stroke.width, 3.);
        assert_eq!(stroke.line_cap, LineCap::Round);
        assert_eq!(dash.intervals, [1., 5.]);
        assert_eq!(marks.width, 1.5);
        let points: Vec<_> = path.points().iter().map(|p| [p.x, p.y]).collect();
        assert_eq!(
            points,
            [
                [114., 65.],
                [120., 60.],
                [114., 55.],
                [120., 65.],
                [126., 60.],
                [120., 55.]
            ]
        );
    }

    #[test]
    fn labels_move_in_pixels_after_projection() {
        let mut rows = json!([
            {"id":"a","type":"point","coords":[0,0],"name":"A"},
            {"id":"b","type":"point","coords":[2,0]},
            {"id":"c","type":"point","coords":[0,2]},
            {"id":"s","type":"segment","points":["a","b"],"label":"s"},
            {"id":"v","type":"angle","points":["b","a","c"],"measure":true}
        ]);
        let origins = |rows: &Value| {
            paint(rows)
                .into_iter()
                .filter_map(|item| match item {
                    Item::Glyphs(run) => Some([run.glyphs[0].x, run.glyphs[0].y]),
                    _ => None,
                })
                .collect::<Vec<_>>()
        };
        let before = origins(&rows);
        for i in [0, 3, 4] {
            rows[i]["labelOffset"] = json!([12, -6]);
        }
        let after = origins(&rows);
        assert_eq!((before.len(), after.len()), (3, 3));
        for ([x, y], [u, v]) in before.into_iter().zip(after) {
            assert!((u - x - 12.).abs() < 1e-4 && (v - y + 6.).abs() < 1e-4);
        }
    }

    #[test]
    fn hatch_clips_the_lines_and_keeps_the_outline() {
        let items = paint(&json!([
            {"id":"p","type":"point","coords":[0,0],"hidden":true},
            {"id":"q","type":"point","coords":[1,0],"hidden":true},
            {"id":"r","type":"point","coords":[0,1],"hidden":true},
            {"id":"v","type":"polygon","points":["p","q","r"],"shade":true,"hatch":true,"dash":true}
        ]));
        let [
            Item::ClipPath {
                path,
                items: inside,
            },
            Item::Stroke {
                path: edge,
                dash: Some(_),
                ..
            },
        ] = items.as_slice()
        else {
            panic!("clip and outline")
        };
        assert_eq!(path.points(), edge.points());
        let [
            Item::Stroke {
                path: lines,
                color,
                stroke,
                dash: None,
                ..
            },
        ] = inside.as_slice()
        else {
            panic!("hatch")
        };
        assert_eq!(stroke.width, 1.);
        assert_eq!(color.alpha(), 0.65);
        assert_eq!(lines.points().len(), 29 * 2);
    }

    #[test]
    fn annular_sector_closes_through_reversed_edges_only_while_connected() {
        let mut rows = json!([
            {"id":"a","type":"point","coords":[1,0],"hidden":true},
            {"id":"b","type":"point","coords":[0,1],"hidden":true},
            {"id":"c","type":"point","coords":[0,0.5],"hidden":true},
            {"id":"d","type":"point","coords":[0.5,0],"hidden":true},
            {"id":"o","type":"point","coords":[0,0],"hidden":true},
            {"id":"outer","type":"arc","center":"o","points":["b","a"],"clockwise":true,"fillTo":["da","inner","cb"]},
            {"id":"inner","type":"arc","center":"o","points":["d","c"]},
            {"id":"da","type":"segment","points":["d","a"]},
            {"id":"cb","type":"segment","points":["c","b"]}
        ]);
        assert!(matches!(paint(&rows).first(), Some(Item::Fill { .. })));
        rows[7]["hidden"] = json!(true);
        assert!(
            !paint(&rows)
                .iter()
                .any(|item| matches!(item, Item::Fill { .. }))
        );
    }

    #[test]
    fn lens_uses_the_two_arcs_and_validates_both_radii() {
        let mut rows = json!([
            {"id":"a","type":"point","coords":[-1,0],"hidden":true},
            {"id":"b","type":"point","coords":[1,0],"hidden":true},
            {"id":"u","type":"point","coords":[0,1],"hidden":true},
            {"id":"v","type":"point","coords":[0,-1],"hidden":true},
            {"id":"first","type":"arc","center":"u","points":["a","b"],"fillTo":"second"},
            {"id":"second","type":"arc","center":"v","points":["b","a"]}
        ]);
        let items = paint(&rows);
        let [
            Item::Fill { path, .. },
            Item::Stroke { .. },
            Item::Stroke { .. },
        ] = items.as_slice()
        else {
            panic!("lens and outlines")
        };
        let bounds = path.bounds();
        assert!((bounds.width() - 80.).abs() < 1e-3);
        assert!(bounds.top() < 52. && bounds.bottom() > 68.);
        rows[5]["points"] = json!(["a", "b"]);
        for clockwise in [true, false] {
            rows[5]["clockwise"] = json!(clockwise);
            let items = paint(&rows);
            let Some(Item::Fill { path, .. }) = items.first() else {
                panic!("region between the arcs")
            };
            // The second arc must finish at the first arc's start, without a closing chord.
            let points = path.points();
            assert!((points[0].x - points.last().unwrap().x).abs() < 1e-3);
        }
        rows[3]["coords"] = json!([1, -1]);
        assert!(matches!(
            paint(&rows).as_slice(),
            [Item::Stroke { .. }, Item::Stroke { .. }]
        ));
    }

    #[test]
    fn function_fill_stops_at_the_x_axis_or_the_other_row() {
        let mut rows = json!([
            {"id":"f","type":"expression","latex":"y=2x","fillRange":[0,1]},
            {"id":"g","type":"expression","latex":"y=-x"}
        ]);
        let bottom = |rows: &Value| {
            paint(rows).iter().find_map(|item| match item {
                Item::Fill { path, .. } => Some(path.bounds().bottom()),
                _ => None,
            })
        };
        assert_eq!(bottom(&rows), Some(60.));
        rows[0]["fillTo"] = json!("g");
        assert_eq!(bottom(&rows), Some(80.));
        rows[1]["hidden"] = json!(true);
        assert_eq!(bottom(&rows), None);
    }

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
