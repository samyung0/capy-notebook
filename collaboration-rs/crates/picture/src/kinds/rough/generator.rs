//! The vendored rough.js generator (`affine/blocks/surface/src/utils/rough`:
//! `math.ts`, `generator.ts`, `renderer.ts`, `fillers/hachure-filler.ts`,
//! `fillers/scan-line-hachure.ts`, `geometry.ts`), ported operation for
//! operation: every random draw in the same order from the same seeded
//! sequence, every expression in the same association, so a seed gives the
//! editor's strokes.

use super::path::{Segment, points_on_path};
use crate::kinds::js;

pub type P = [f64; 2];

/// `Random`: Park–Miller's generator as rough.js runs it. A seed whose
/// 32-bit integer is 0 falls back to `Math.random` there, so it is refused
/// before a sequence starts ([seeded]).
#[derive(Clone, Debug)]
pub struct Random {
    seed: i32,
}

/// Whether rough.js would draw `seed` from its own sequence: a truthy seed
/// whose ToInt32 is not 0 (`new Random(seed || 0)`; `Math.imul` of 0 is 0).
pub fn seeded(seed: f64) -> bool {
    js::to_int32(seed) != 0
}

impl Random {
    pub fn new(seed: f64) -> Random {
        Random {
            seed: js::to_int32(seed),
        }
    }

    /// `next`: `(2^31 - 1 & (seed = Math.imul(48271, seed))) / 2^31`.
    pub fn next(&mut self) -> f64 {
        self.seed = js::imul(48271.0, f64::from(self.seed));
        f64::from(0x7fff_ffff & self.seed) / 2_147_483_648.0
    }
}

/// How a closed figure is filled (`fillStyle`): rough.js's default
/// `hachure`, or `solid`.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum FillStyle {
    Hachure,
    Solid,
}

/// `ResolvedOptions`: the defaults with the caller's options over them, and
/// the sequence `random` draws from (fresh for each drawable, as `_o` copies
/// the options).
#[derive(Clone, Debug)]
pub struct Options {
    pub max_randomness_offset: f64,
    pub roughness: f64,
    pub bowing: f64,
    pub stroke_width: f64,
    pub curve_fitting: f64,
    pub curve_tightness: f64,
    pub curve_step_count: f64,
    /// `fill`: set, and how; None when the caller passed none.
    pub fill: Option<FillStyle>,
    /// `fill` is the word `transparent` or `none`, which `path` skips.
    pub fill_skipped_by_path: bool,
    /// `stroke !== 'none'`.
    pub stroke: bool,
    pub hachure_angle: f64,
    pub hachure_gap: f64,
    pub disable_multi_stroke: bool,
    pub disable_multi_stroke_fill: bool,
    random: Random,
}

impl Options {
    /// The defaults (`RoughGenerator.defaultOptions`) with a seed,
    /// roughness and stroke width.
    pub fn new(seed: f64, roughness: f64, stroke_width: f64) -> Options {
        Options {
            max_randomness_offset: 2.0,
            roughness,
            bowing: 1.0,
            stroke_width,
            curve_fitting: 0.95,
            curve_tightness: 0.0,
            curve_step_count: 9.0,
            fill: None,
            fill_skipped_by_path: false,
            stroke: true,
            hachure_angle: -41.0,
            hachure_gap: -1.0,
            disable_multi_stroke: false,
            disable_multi_stroke_fill: false,
            random: Random::new(seed),
        }
    }

    fn random(&mut self) -> f64 {
        self.random.next()
    }

    /// `_offset`.
    fn offset(&mut self, min: f64, max: f64, gain: f64) -> f64 {
        let k = self.roughness * gain;
        k * (self.random() * (max - min) + min)
    }

    /// `_offsetOpt`.
    fn offset_opt(&mut self, x: f64, gain: f64) -> f64 {
        self.offset(-x, x, gain)
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Op {
    Move(P),
    Curve([f64; 6]),
    Line(P),
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum SetKind {
    /// Stroked with the stroke colour.
    Path,
    /// Filled with the fill colour.
    FillPath,
    /// Stroked with the fill colour at half the stroke width (hachures).
    FillSketch,
}

#[derive(Clone, Debug, PartialEq)]
pub struct OpSet {
    pub kind: SetKind,
    pub ops: Vec<Op>,
}

/// What a drawable is, for the fill rule `RoughCanvas.draw` picks.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Shape {
    Ellipse,
    Circle,
    LinearPath,
    Path,
    Polygon,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Drawable {
    pub shape: Shape,
    pub sets: Vec<OpSet>,
}

/// `_line`: one wobbly stroke from (x1, y1) to (x2, y2).
fn line_ops(x1: f64, y1: f64, x2: f64, y2: f64, o: &mut Options, overlay: bool) -> [Op; 2] {
    let length_sq = (x1 - x2) * (x1 - x2) + (y1 - y2) * (y1 - y2);
    let length = length_sq.sqrt();
    let gain = if length < 200.0 {
        1.0
    } else if length > 500.0 {
        0.4
    } else {
        -0.0016668 * length + 1.233334
    };
    let mut offset = o.max_randomness_offset;
    if offset * offset * 100.0 > length_sq {
        offset = length / 10.0;
    }
    let half = offset / 2.0;
    let diverge = 0.2 + o.random() * 0.2;
    let mid_x = (o.bowing * o.max_randomness_offset * (y2 - y1)) / 200.0;
    let mid_y = (o.bowing * o.max_randomness_offset * (x1 - x2)) / 200.0;
    let mid_x = o.offset_opt(mid_x, gain);
    let mid_y = o.offset_opt(mid_y, gain);
    let spread = if overlay { half } else { offset };
    let mx = x1 + o.offset_opt(spread, gain);
    let my = y1 + o.offset_opt(spread, gain);
    let mut r = || o.offset_opt(spread, gain);
    let c1x = mid_x + x1 + (x2 - x1) * diverge + r();
    let c1y = mid_y + y1 + (y2 - y1) * diverge + r();
    let c2x = mid_x + x1 + 2.0 * (x2 - x1) * diverge + r();
    let c2y = mid_y + y1 + 2.0 * (y2 - y1) * diverge + r();
    let ex = x2 + r();
    let ey = y2 + r();
    [Op::Move([mx, my]), Op::Curve([c1x, c1y, c2x, c2y, ex, ey])]
}

/// `_doubleLine`: the stroke and its overlay (one for a filling's hachure
/// under `disableMultiStrokeFill`).
fn double_line(x1: f64, y1: f64, x2: f64, y2: f64, o: &mut Options, filling: bool) -> Vec<Op> {
    let single = if filling {
        o.disable_multi_stroke_fill
    } else {
        o.disable_multi_stroke
    };
    let mut ops = line_ops(x1, y1, x2, y2, o, false).to_vec();
    if !single {
        ops.extend(line_ops(x1, y1, x2, y2, o, true));
    }
    ops
}

/// `linearPath`.
fn linear_path_set(points: &[P], close: bool, o: &mut Options) -> OpSet {
    let len = points.len();
    let mut ops = Vec::new();
    if len > 2 {
        for i in 0..len - 1 {
            let (a, b) = (points[i], points[i + 1]);
            ops.extend(double_line(a[0], a[1], b[0], b[1], o, false));
        }
        if close {
            let (a, b) = (points[len - 1], points[0]);
            ops.extend(double_line(a[0], a[1], b[0], b[1], o, false));
        }
    } else if len == 2 {
        let (a, b) = (points[0], points[1]);
        ops = double_line(a[0], a[1], b[0], b[1], o, false);
    }
    OpSet {
        kind: SetKind::Path,
        ops,
    }
}

/// `_curve`: a Catmull–Rom spline through the points as Béziers.
fn curve_ops(points: &[P], o: &mut Options) -> Vec<Op> {
    let len = points.len();
    let mut ops = Vec::new();
    if len > 3 {
        let s = 1.0 - o.curve_tightness;
        ops.push(Op::Move(points[1]));
        let mut i = 1;
        while i + 2 < len {
            let v = points[i];
            let b1 = [
                v[0] + (s * points[i + 1][0] - s * points[i - 1][0]) / 6.0,
                v[1] + (s * points[i + 1][1] - s * points[i - 1][1]) / 6.0,
            ];
            let b2 = [
                points[i + 1][0] + (s * points[i][0] - s * points[i + 2][0]) / 6.0,
                points[i + 1][1] + (s * points[i][1] - s * points[i + 2][1]) / 6.0,
            ];
            let b3 = points[i + 1];
            ops.push(Op::Curve([b1[0], b1[1], b2[0], b2[1], b3[0], b3[1]]));
            i += 1;
        }
    } else if len == 3 {
        ops.push(Op::Move(points[1]));
        ops.push(Op::Curve([
            points[1][0],
            points[1][1],
            points[2][0],
            points[2][1],
            points[2][0],
            points[2][1],
        ]));
    } else if len == 2 {
        ops.extend(double_line(
            points[0][0],
            points[0][1],
            points[1][0],
            points[1][1],
            o,
            false,
        ));
    }
    ops
}

/// `EllipseParams`.
struct EllipseParams {
    rx: f64,
    ry: f64,
    increment: f64,
}

/// `generateEllipseParams`.
fn ellipse_params(width: f64, height: f64, o: &mut Options) -> EllipseParams {
    let psq = (std::f64::consts::PI
        * 2.0
        * (((width / 2.0) * (width / 2.0) + (height / 2.0) * (height / 2.0)) / 2.0).sqrt())
    .sqrt();
    let step_count = js::max(
        o.curve_step_count,
        (o.curve_step_count / 200f64.sqrt()) * psq,
    )
    .ceil();
    let increment = (std::f64::consts::PI * 2.0) / step_count;
    let mut rx = (width / 2.0).abs();
    let mut ry = (height / 2.0).abs();
    let fit = 1.0 - o.curve_fitting;
    rx += o.offset_opt(rx * fit, 1.0);
    ry += o.offset_opt(ry * fit, 1.0);
    EllipseParams { rx, ry, increment }
}

/// `_computeEllipsePoints`: the points the curve passes and the estimated
/// outline (hachures fill it).
#[allow(clippy::too_many_arguments)]
fn ellipse_points(
    increment: f64,
    cx: f64,
    cy: f64,
    rx: f64,
    ry: f64,
    offset: f64,
    overlap: f64,
    o: &mut Options,
) -> (Vec<P>, Vec<P>) {
    use std::f64::consts::PI;
    let mut core = Vec::new();
    let mut all = Vec::new();
    if o.roughness == 0.0 {
        let increment = increment / 4.0;
        all.push([cx + rx * (-increment).cos(), cy + ry * (-increment).sin()]);
        let mut angle = 0.0;
        while angle <= PI * 2.0 {
            let p = [cx + rx * angle.cos(), cy + ry * angle.sin()];
            core.push(p);
            all.push(p);
            angle += increment;
        }
        all.push([cx + rx * 0f64.cos(), cy + ry * 0f64.sin()]);
        all.push([cx + rx * increment.cos(), cy + ry * increment.sin()]);
    } else {
        let rad_offset = o.offset_opt(0.5, 1.0) - PI / 2.0;
        let x = o.offset_opt(offset, 1.0) + cx + 0.9 * rx * (rad_offset - increment).cos();
        let y = o.offset_opt(offset, 1.0) + cy + 0.9 * ry * (rad_offset - increment).sin();
        all.push([x, y]);
        let end_angle = PI * 2.0 + rad_offset - 0.01;
        let mut angle = rad_offset;
        while angle < end_angle {
            let x = o.offset_opt(offset, 1.0) + cx + rx * angle.cos();
            let y = o.offset_opt(offset, 1.0) + cy + ry * angle.sin();
            core.push([x, y]);
            all.push([x, y]);
            angle += increment;
        }
        let a = rad_offset + PI * 2.0 + overlap * 0.5;
        let x = o.offset_opt(offset, 1.0) + cx + rx * a.cos();
        let y = o.offset_opt(offset, 1.0) + cy + ry * a.sin();
        all.push([x, y]);
        let a = rad_offset + overlap;
        let x = o.offset_opt(offset, 1.0) + cx + 0.98 * rx * a.cos();
        let y = o.offset_opt(offset, 1.0) + cy + 0.98 * ry * a.sin();
        all.push([x, y]);
        let a = rad_offset + overlap * 0.5;
        let x = o.offset_opt(offset, 1.0) + cx + 0.9 * rx * a.cos();
        let y = o.offset_opt(offset, 1.0) + cy + 0.9 * ry * a.sin();
        all.push([x, y]);
    }
    (all, core)
}

/// `ellipseWithParams`: the outline's ops and its estimated points.
fn ellipse_with_params(x: f64, y: f64, o: &mut Options, params: &EllipseParams) -> (OpSet, Vec<P>) {
    let inner = o.offset(0.4, 1.0, 1.0);
    let overlap = params.increment * o.offset(0.1, inner, 1.0);
    let (ap1, cp1) = ellipse_points(
        params.increment,
        x,
        y,
        params.rx,
        params.ry,
        1.0,
        overlap,
        o,
    );
    let mut ops = curve_ops(&ap1, o);
    if !o.disable_multi_stroke && o.roughness != 0.0 {
        let (ap2, _) = ellipse_points(params.increment, x, y, params.rx, params.ry, 1.5, 0.0, o);
        ops.extend(curve_ops(&ap2, o));
    }
    (
        OpSet {
            kind: SetKind::Path,
            ops,
        },
        cp1,
    )
}

/// `solidFillPolygon`.
fn solid_fill(polygons: &[Vec<P>], o: &mut Options) -> OpSet {
    let mut ops = Vec::new();
    for points in polygons {
        let offset = o.max_randomness_offset;
        if points.len() > 2 {
            let x = points[0][0] + o.offset_opt(offset, 1.0);
            let y = points[0][1] + o.offset_opt(offset, 1.0);
            ops.push(Op::Move([x, y]));
            for p in &points[1..] {
                let x = p[0] + o.offset_opt(offset, 1.0);
                let y = p[1] + o.offset_opt(offset, 1.0);
                ops.push(Op::Line([x, y]));
            }
        }
    }
    OpSet {
        kind: SetKind::FillPath,
        ops,
    }
}

/// `geometry.ts` `rotatePoints`: in place, `(π / 180) · degrees`.
fn rotate_points(points: &mut [P], center: P, degrees: f64) {
    let angle = (std::f64::consts::PI / 180.0) * degrees;
    let (cos, sin) = (angle.cos(), angle.sin());
    for p in points {
        let [x, y] = *p;
        p[0] = (x - center[0]) * cos - (y - center[1]) * sin + center[0];
        p[1] = (x - center[0]) * sin + (y - center[1]) * cos + center[1];
    }
}

/// An edge of the scan (`EdgeEntry`).
#[derive(Clone, Copy, Debug)]
struct Edge {
    ymin: f64,
    ymax: f64,
    x: f64,
    islope: f64,
}

/// `straightHachureLines`: horizontal lines `gap` apart across the
/// polygons, from a scan of their edges.
fn straight_hachure_lines(polygons: &[Vec<P>], gap: f64) -> Vec<[P; 2]> {
    let mut vertex_array: Vec<Vec<P>> = Vec::new();
    for polygon in polygons {
        let mut vertices = polygon.clone();
        let (Some(first), Some(last)) = (vertices.first().copied(), vertices.last().copied())
        else {
            continue;
        };
        if first != last {
            vertices.push(first);
        }
        if vertices.len() > 2 {
            vertex_array.push(vertices);
        }
    }
    let mut lines = Vec::new();
    let gap = js::max(gap, 0.1);
    let mut edges: Vec<Edge> = Vec::new();
    for vertices in &vertex_array {
        for pair in vertices.windows(2) {
            let (p1, p2) = (pair[0], pair[1]);
            if p1[1] != p2[1] {
                let ymin = js::min(p1[1], p2[1]);
                edges.push(Edge {
                    ymin,
                    ymax: js::max(p1[1], p2[1]),
                    x: if ymin == p1[1] { p1[0] } else { p2[0] },
                    islope: (p2[0] - p1[0]) / (p2[1] - p1[1]),
                });
            }
        }
    }
    edges.sort_by(|e1, e2| {
        use std::cmp::Ordering;
        if e1.ymin < e2.ymin {
            return Ordering::Less;
        }
        if e1.ymin > e2.ymin {
            return Ordering::Greater;
        }
        if e1.x < e2.x {
            return Ordering::Less;
        }
        if e1.x > e2.x {
            return Ordering::Greater;
        }
        if e1.ymax == e2.ymax {
            return Ordering::Equal;
        }
        js::order((e1.ymax - e2.ymax) / (e1.ymax - e2.ymax).abs())
    });
    if edges.is_empty() {
        return lines;
    }
    let mut active: Vec<Edge> = Vec::new();
    let mut y = edges[0].ymin;
    while !active.is_empty() || !edges.is_empty() {
        if !edges.is_empty() {
            let taken = edges.iter().take_while(|edge| edge.ymin <= y).count();
            active.extend(edges.drain(..taken));
        }
        active.retain(|edge| edge.ymax > y);
        active.sort_by(|a, b| {
            if a.x == b.x {
                std::cmp::Ordering::Equal
            } else {
                js::order((a.x - b.x) / (a.x - b.x).abs())
            }
        });
        if active.len() > 1 {
            let mut i = 0;
            while i + 1 < active.len() {
                let (ce, ne) = (active[i], active[i + 1]);
                lines.push([[js::round(ce.x), y], [js::round(ne.x), y]]);
                i += 2;
            }
        }
        y += gap;
        for edge in &mut active {
            edge.x += gap * edge.islope;
        }
    }
    lines
}

/// `polygonHachureLines`: the scan turned to the hachure angle.
fn polygon_hachure_lines(polygons: &mut [Vec<P>], o: &Options) -> Vec<[P; 2]> {
    let angle = o.hachure_angle + 90.0;
    let mut gap = o.hachure_gap;
    if gap < 0.0 {
        gap = o.stroke_width * 4.0;
    }
    gap = js::max(gap, 0.1);
    let center = [0.0, 0.0];
    if angle != 0.0 {
        for polygon in polygons.iter_mut() {
            rotate_points(polygon, center, angle);
        }
    }
    let mut lines = straight_hachure_lines(polygons, gap);
    if angle != 0.0 {
        for polygon in polygons.iter_mut() {
            rotate_points(polygon, center, -angle);
        }
        let mut points: Vec<P> = lines.iter().flatten().copied().collect();
        rotate_points(&mut points, center, -angle);
        for (line, pair) in lines.iter_mut().zip(points.chunks(2)) {
            *line = [pair[0], pair[1]];
        }
    }
    lines
}

/// `HachureFiller.fillPolygons`.
fn hachure_fill(polygons: &mut [Vec<P>], o: &mut Options) -> OpSet {
    let lines = polygon_hachure_lines(polygons, o);
    let mut ops = Vec::new();
    for [a, b] in lines {
        ops.extend(double_line(a[0], a[1], b[0], b[1], o, true));
    }
    OpSet {
        kind: SetKind::FillSketch,
        ops,
    }
}

/// `patternFillPolygons` (hachure) or `solidFillPolygon`.
fn fill_polygons(polygons: &mut [Vec<P>], style: FillStyle, o: &mut Options) -> OpSet {
    match style {
        FillStyle::Solid => solid_fill(polygons, o),
        FillStyle::Hachure => hachure_fill(polygons, o),
    }
}

/// `_bezierTo`: a Bézier drawn twice, its ends and controls jittered.
fn bezier_to(c: [f64; 6], current: P, o: &mut Options) -> Vec<Op> {
    let [x1, y1, x2, y2, x, y] = c;
    let mut ops = Vec::new();
    let ros = [o.max_randomness_offset, o.max_randomness_offset + 0.3];
    let iterations = if o.disable_multi_stroke { 1 } else { 2 };
    for (i, ro) in ros.iter().copied().enumerate().take(iterations) {
        if i == 0 {
            ops.push(Op::Move(current));
        } else {
            let mx = current[0] + o.offset_opt(ros[0], 1.0);
            let my = current[1] + o.offset_opt(ros[0], 1.0);
            ops.push(Op::Move([mx, my]));
        }
        let f = [x + o.offset_opt(ro, 1.0), y + o.offset_opt(ro, 1.0)];
        let c1x = x1 + o.offset_opt(ro, 1.0);
        let c1y = y1 + o.offset_opt(ro, 1.0);
        let c2x = x2 + o.offset_opt(ro, 1.0);
        let c2y = y2 + o.offset_opt(ro, 1.0);
        ops.push(Op::Curve([c1x, c1y, c2x, c2y, f[0], f[1]]));
    }
    ops
}

/// `svgPath`: absolute M, L, C and Z segments drawn rough.
fn svg_path(segments: &[Segment], o: &mut Options) -> OpSet {
    let mut ops = Vec::new();
    let mut first = [0.0, 0.0];
    let mut current = [0.0, 0.0];
    for segment in segments {
        match *segment {
            Segment::M(p) => {
                let ro = o.max_randomness_offset;
                let x = p[0] + o.offset_opt(ro, 1.0);
                let y = p[1] + o.offset_opt(ro, 1.0);
                ops.push(Op::Move([x, y]));
                current = p;
                first = p;
            }
            Segment::L(p) => {
                ops.extend(double_line(current[0], current[1], p[0], p[1], o, false));
                current = p;
            }
            Segment::C(c) => {
                ops.extend(bezier_to(c, current, o));
                current = [c[4], c[5]];
            }
            Segment::Z => {
                ops.extend(double_line(
                    current[0], current[1], first[0], first[1], o, false,
                ));
                current = first;
            }
        }
    }
    OpSet {
        kind: SetKind::Path,
        ops,
    }
}

/// `RoughGenerator.linearPath`.
pub fn linear_path(points: &[P], o: &mut Options) -> Drawable {
    Drawable {
        shape: Shape::LinearPath,
        sets: vec![linear_path_set(points, false, o)],
    }
}

/// `RoughGenerator.polygon`: the outline is drawn (and draws its numbers)
/// before the fill, then laid over it.
pub fn polygon(points: &[P], o: &mut Options) -> Drawable {
    let outline = linear_path_set(points, true, o);
    let mut sets = Vec::new();
    if let Some(style) = o.fill {
        sets.push(fill_polygons(&mut [points.to_vec()], style, o));
    }
    if o.stroke {
        sets.push(outline);
    }
    Drawable {
        shape: Shape::Polygon,
        sets,
    }
}

/// `RoughGenerator.ellipse` (and `circle`, its diameter both ways).
pub fn ellipse(x: f64, y: f64, width: f64, height: f64, o: &mut Options, circle: bool) -> Drawable {
    let params = ellipse_params(width, height, o);
    let (outline, estimated) = ellipse_with_params(x, y, o, &params);
    let mut sets = Vec::new();
    if let Some(style) = o.fill {
        match style {
            FillStyle::Solid => {
                let (mut shape, _) = ellipse_with_params(x, y, o, &params);
                shape.kind = SetKind::FillPath;
                sets.push(shape);
            }
            FillStyle::Hachure => sets.push(fill_polygons(&mut [estimated], style, o)),
        }
    }
    if o.stroke {
        sets.push(outline);
    }
    Drawable {
        shape: if circle {
            Shape::Circle
        } else {
            Shape::Ellipse
        },
        sets,
    }
}

/// `RoughGenerator.path` over parsed segments: the fill from the points on
/// the path, then the outline.
pub fn path(segments: &[Segment], o: &mut Options) -> Drawable {
    let mut sets = Vec::new();
    let has_fill = o.fill.is_some() && !o.fill_skipped_by_path;
    let distance = (1.0 + o.roughness) / 2.0;
    let mut points = points_on_path(segments, 1.0, distance);
    if has_fill && let Some(style) = o.fill {
        sets.push(fill_polygons(&mut points, style, o));
    }
    if o.stroke {
        sets.push(svg_path(segments, o));
    }
    Drawable {
        shape: Shape::Path,
        sets,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// rough.js's own numbers for seed 1001 (the vendored code in node).
    #[test]
    fn the_sequence_is_park_miller_through_imul() {
        let mut random = Random::new(1001.0);
        let drawn: Vec<f64> = (0..4).map(|_| random.next()).collect();
        assert_eq!(
            drawn,
            vec![
                0.022500413935631514,
                0.11748108686879277,
                0.9295442434959114,
                0.030177791137248278
            ]
        );
        assert!(!seeded(0.0) && !seeded(4_294_967_296.0) && seeded(1.0));
    }

    fn data(op: &Op) -> Vec<f64> {
        match *op {
            Op::Move(p) | Op::Line(p) => p.to_vec(),
            Op::Curve(c) => c.to_vec(),
        }
    }

    /// Each set's kind, op count, first op and last op against the vendored
    /// generator's in node.
    fn check(name: &str, drawable: &Drawable, expected: &[(SetKind, usize, [f64; 2], &[f64])]) {
        assert_eq!(drawable.sets.len(), expected.len(), "{name}");
        for (set, (kind, count, first, last)) in drawable.sets.iter().zip(expected) {
            assert_eq!((set.kind, set.ops.len()), (*kind, *count), "{name}");
            let close = |a: &[f64], b: &[f64]| {
                a.len() == b.len()
                    && a.iter()
                        .zip(b)
                        .all(|(x, y)| (x - y).abs() <= 1e-9 * y.abs().max(1.0))
            };
            assert!(
                close(&data(&set.ops[0])[..2], first),
                "{name}: {:?}",
                set.ops[0]
            );
            let tail = data(set.ops.last().unwrap());
            assert!(close(&tail, last), "{name}: {tail:?}");
        }
    }

    fn options(seed: f64, fill: Option<FillStyle>) -> Options {
        let mut o = Options::new(seed, 1.4, 4.0);
        o.fill = fill;
        o
    }

    #[test]
    fn outlines_match_rough_js() {
        let mut o = options(1003.0, Some(FillStyle::Hachure));
        o.curve_fitting = 1.0;
        check(
            "ellipse",
            &ellipse(98.0, 58.0, 196.0, 116.0, &mut o, false),
            &[
                (
                    SetKind::FillSketch,
                    44,
                    [3.3315582923903655, 39.99644325360333],
                    &[
                        169.59921854508087,
                        90.9528948600851,
                        183.70335378015162,
                        76.48601995632767,
                        196.7025490806012,
                        61.88784037708636,
                    ],
                ),
                (
                    SetKind::Path,
                    34,
                    [56.0386789049165, 5.6892209894078505],
                    &[
                        55.05376510905817,
                        3.0552383840930126,
                        49.588422186143205,
                        6.0454898415908085,
                        50.867754902570276,
                        6.773269533935213,
                    ],
                ),
            ],
        );
        let diamond = [[78.0, 0.0], [156.0, 78.0], [78.0, 156.0], [0.0, 78.0]];
        check(
            "polygon",
            &polygon(&diamond, &mut options(1004.0, Some(FillStyle::Hachure))),
            &[
                (
                    SetKind::FillSketch,
                    32,
                    [-0.08702802951868449, 78.10011429570099],
                    &[
                        95.32030125900148,
                        135.881434030243,
                        115.5382253264714,
                        115.90157396703432,
                        153.16061303124792,
                        74.26182122202955,
                    ],
                ),
                (
                    SetKind::Path,
                    16,
                    [76.16950211077929, 2.436389426887035],
                    &[
                        16.71288804142177,
                        61.556846568420525,
                        34.08697527749837,
                        44.94001831977069,
                        77.30494448170066,
                        1.3750761725008487,
                    ],
                ),
            ],
        );
        let (rw, rh) = (196.0f64, 116.0f64);
        let r = (rw * 0.1).min(rh * 0.1);
        let k = (1.0 - 0.5522847498) * r;
        let rect = [
            Segment::M([r, 0.0]),
            Segment::L([rw - r, 0.0]),
            Segment::C([rw - k, 0.0, rw, k, rw, r]),
            Segment::L([rw, rh - r]),
            Segment::C([rw, rh - k, rw - k, rh, rw - r, rh]),
            Segment::L([r, rh]),
            Segment::C([k, rh, 0.0, rh - k, 0.0, rh - r]),
            Segment::L([0.0, r]),
            Segment::C([0.0, k, k, 0.0, r, 0.0]),
            Segment::Z,
        ];
        check(
            "rect",
            &path(&rect, &mut options(1001.0, Some(FillStyle::Hachure))),
            &[
                (
                    SetKind::FillSketch,
                    56,
                    [3.617453495255834, 3.1446043480928507],
                    &[
                        183.91006720536222,
                        111.91308602066641,
                        188.59888993996637,
                        108.12845252010864,
                        201.38178224227502,
                        91.27299680414717,
                    ],
                ),
                (
                    SetKind::Path,
                    37,
                    [9.729725152626635, -2.4371575597673654],
                    &[
                        11.600000000000001,
                        0.0,
                        11.600000000000001,
                        0.0,
                        11.600000000000001,
                        0.0,
                    ],
                ),
            ],
        );
        let points = [[0.0, 0.0], [300.0, 40.0], [300.0, 200.0]];
        check(
            "line",
            &linear_path(&points, &mut options(77.0, None)),
            &[(
                SetKind::Path,
                8,
                [-2.031357537629312, -1.8172339493547718],
                &[
                    301.42670505229387,
                    82.31502669658512,
                    299.76339716497813,
                    125.41569706704468,
                    299.06132402215155,
                    198.77187327649443,
                ],
            )],
        );
        let curve = [
            Segment::M([0.0, 0.0]),
            Segment::C([100.0, 0.0, 200.0, 100.0, 300.0, 100.0]),
        ];
        check(
            "curve",
            &path(&curve, &mut options(77.0, None)),
            &[(
                SetKind::Path,
                5,
                [-2.7903075139969586, 0.2659918528050184],
                &[
                    101.35889870947227,
                    -2.4403950641117986,
                    200.1698602593504,
                    101.2045791026391,
                    297.11783223634586,
                    98.19988065088168,
                ],
            )],
        );
        check(
            "circle",
            &ellipse(
                10.0,
                20.0,
                12.0,
                12.0,
                &mut options(5.0, Some(FillStyle::Solid)),
                true,
            ),
            &[
                (
                    SetKind::FillPath,
                    22,
                    [8.257213012662735, 15.314105739430357],
                    &[
                        11.711900609319281,
                        13.846664276468818,
                        12.708959975074816,
                        16.291721214335496,
                        12.863941216007726,
                        16.897477130024498,
                    ],
                ),
                (
                    SetKind::Path,
                    22,
                    [12.418079566017665, 13.849791611438837],
                    &[
                        9.335848250187468,
                        15.274660290088907,
                        9.858723308232126,
                        14.053146280771248,
                        10.12165551399497,
                        14.138929344490718,
                    ],
                ),
            ],
        );
        let triangle = [[0.0, 0.0], [20.0, 10.0], [0.0, 20.0]];
        check(
            "triangle",
            &polygon(&triangle, &mut options(5.0, Some(FillStyle::Solid))),
            &[
                (
                    SetKind::FillPath,
                    3,
                    [-1.8466955255717037, -1.0397148717194795],
                    &[-1.9702756237238643, 17.62536722533405],
                ),
                (
                    SetKind::Path,
                    12,
                    [0.4008441340178251, 1.1471931744366883],
                    &[
                        -0.8432075886428356,
                        13.455473104305565,
                        -0.25663387462496756,
                        8.763964164070785,
                        0.9726480269804596,
                        0.2929103737697005,
                    ],
                ),
            ],
        );
    }
}
