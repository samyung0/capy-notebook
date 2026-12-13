//! The plane geometry the connectors and pen strokes read
//! (`framework/global/src/gfx`: `model/vec.ts`, `model/bound.ts`,
//! `model/point-location.ts`, `math.ts`, `curve.ts`, `polyline.ts`,
//! `bound.ts`; perfect-freehand's `vec.ts` holds the same vector functions),
//! ported function for function in f64 with V8's `Math.hypot`.

use crate::geometry::Matrix;
use crate::kinds::js;

pub type V = [f64; 2];

pub const EPSILON: f64 = 1e-12;
const MACHINE_EPSILON: f64 = 1.12e-16;
const CURVETIME_EPSILON: f64 = 1e-8;

pub fn add(a: V, b: V) -> V {
    [a[0] + b[0], a[1] + b[1]]
}

pub fn sub(a: V, b: V) -> V {
    [a[0] - b[0], a[1] - b[1]]
}

pub fn mul(a: V, n: f64) -> V {
    [a[0] * n, a[1] * n]
}

/// `Vec.dist`: `Math.hypot(dy, dx)`.
pub fn dist(a: V, b: V) -> f64 {
    js::hypot(a[1] - b[1], a[0] - b[0])
}

/// `Vec.len`.
pub fn len(a: V) -> f64 {
    js::hypot(a[0], a[1])
}

/// `Vec.uni`: NaN for the zero vector, as JS divides.
pub fn uni(a: V) -> V {
    let l = len(a);
    [a[0] / l, a[1] / l]
}

/// `Vec.cpr`.
pub fn cpr(a: V, b: V) -> f64 {
    a[0] * b[1] - b[0] * a[1]
}

/// `Vec.dpr`.
pub fn dpr(a: V, b: V) -> f64 {
    a[0] * b[0] + a[1] * b[1]
}

/// `Vec.pry`: A projected on B.
pub fn pry(a: V, b: V) -> f64 {
    dpr(a, b) / len(b)
}

/// `Vec.per`.
pub fn per(a: V) -> V {
    [a[1], -a[0]]
}

/// `Vec.rot`, radians.
pub fn rot(a: V, r: f64) -> V {
    [
        a[0] * r.cos() - a[1] * r.sin(),
        a[0] * r.sin() + a[1] * r.cos(),
    ]
}

/// `Vec.rotWith`: about `c`, radians.
pub fn rot_with(a: V, c: V, r: f64) -> V {
    if r == 0.0 {
        return a;
    }
    let (s, co) = (r.sin(), r.cos());
    let (px, py) = (a[0] - c[0], a[1] - c[1]);
    [px * co - py * s + c[0], px * s + py * co + c[1]]
}

/// `Vec.lrp`.
pub fn lrp(a: V, b: V, t: f64) -> V {
    add(a, mul(sub(b, a), t))
}

/// `Vec.tangent`: the unit vector from B to A.
pub fn tangent(a: V, b: V) -> V {
    uni(sub(a, b))
}

/// `Vec.distanceToLineSegment(a, b, p, false)`: to the line's nearest point.
pub fn distance_to_line(a: V, b: V, p: V) -> f64 {
    let u = uni(sub(b, a));
    dist(p, add(a, mul(u, pry(sub(p, a), u))))
}

pub fn almost_equal(a: f64, b: f64, epsilon: f64) -> bool {
    (a - b).abs() < epsilon
}

pub fn is_zero(x: f64) -> bool {
    (-EPSILON..=EPSILON).contains(&x)
}

pub fn is_vec_zero(v: V) -> bool {
    is_zero(v[0]) && is_zero(v[1])
}

/// `sign`: 1 above zero, else -1.
pub fn sign(n: f64) -> f64 {
    if n > 0.0 { 1.0 } else { -1.0 }
}

/// `toRadian`.
pub fn to_radian(degrees: f64) -> f64 {
    (degrees * std::f64::consts::PI) / 180.0
}

/// `rotatePoints` (`math.ts`): each about `center` by `degrees`, with JS's
/// trigonometry.
pub fn rotate_points(points: &[V], center: V, degrees: f64) -> Vec<V> {
    let rad = to_radian(degrees);
    points.iter().map(|&p| rot_with(p, center, rad)).collect()
}

/// `clamp`.
pub fn clamp(n: f64, min: f64, max: f64) -> f64 {
    js::max(min, js::min(n, max))
}

/// `lineIntersects`: where two segments (or lines) cross, within EPSILON of
/// their ends.
pub fn line_intersects(sp: V, ep: V, sp2: V, ep2: V, infinite: bool) -> Option<V> {
    let v1 = sub(ep, sp);
    let v2 = sub(ep2, sp2);
    let cross = cpr(v1, v2);
    if almost_equal(cross, 0.0, MACHINE_EPSILON) {
        return None;
    }
    let d = sub(sp, sp2);
    let mut u1 = cpr(v2, d) / cross;
    let u2 = cpr(v1, d) / cross;
    let (u_min, u_max) = (-EPSILON, 1.0 + EPSILON);
    if infinite || (u_min < u1 && u1 < u_max && u_min < u2 && u2 < u_max) {
        if !infinite {
            u1 = clamp(u1, 0.0, 1.0);
        }
        return Some(lrp(sp, ep, u1));
    }
    None
}

/// `isOverlap`: whether two segments' spans on an axis meet.
pub fn is_overlap(line1: [V; 2], line2: [V; 2], axis: usize, strict: bool) -> bool {
    let less = |a: f64, b: f64| if strict { a < b } else { a <= b };
    !(less(
        js::max(line1[0][axis], line1[1][axis]),
        js::min(line2[0][axis], line2[1][axis]),
    ) || less(
        js::max(line2[0][axis], line2[1][axis]),
        js::min(line1[0][axis], line1[1][axis]),
    ))
}

/// `PointLocation`: a point with its tangent and, on a curve, its in and
/// out handles (relative to it).
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Point {
    pub at: V,
    pub tangent: V,
    pub r#in: V,
    pub out: V,
}

impl Point {
    pub fn new(at: V) -> Point {
        Point {
            at,
            ..Point::default()
        }
    }

    pub fn abs_in(&self) -> V {
        add(self.at, self.r#in)
    }

    pub fn abs_out(&self) -> V {
        add(self.at, self.out)
    }
}

/// `linePolygonIntersects`: every crossing with the closed polygon, each
/// with its edge's direction.
pub fn line_polygon_intersects(sp: V, ep: V, points: &[V]) -> Option<Vec<Point>> {
    let len = points.len();
    let mut result = Vec::new();
    for i in 0..len {
        let (p, p2) = (points[i], points[(i + 1) % len]);
        if let Some(at) = line_intersects(sp, ep, p, p2, false) {
            result.push(Point {
                at,
                tangent: uni(sub(p2, p)),
                ..Point::default()
            });
        }
    }
    (!result.is_empty()).then_some(result)
}

/// `lineEllipseIntersects`, its tangent as BlockSuite computes it (the radii
/// squared twice).
pub fn line_ellipse_intersects(a: V, b: V, c: V, rx: f64, ry: f64, rad: f64) -> Option<Vec<Point>> {
    let a = rot(sub(a, c), -rad);
    let b = rot(sub(b, c), -rad);
    let (rx, ry) = (rx * rx, ry * ry);
    let mut found = Vec::new();
    let v = sub(b, a);
    let qa = rx * v[1] * v[1] + ry * v[0] * v[0];
    let qb = 2.0 * (rx * a[1] * v[1] + ry * a[0] * v[0]);
    let qc = rx * a[1] * a[1] + ry * a[0] * a[0] - rx * ry;
    let d = qb * qb - 4.0 * qa * qc;
    if d >= 0.0 {
        let root = d.sqrt();
        let t1 = (-qb + root) / (2.0 * qa);
        let t2 = (-qb - root) / (2.0 * qa);
        if (0.0..=1.0).contains(&t1) {
            found.push(add(rot(add(mul(v, t1), a), rad), c));
        }
        if (0.0..=1.0).contains(&t2) && (t1 - t2).abs() > 1e-16 {
            found.push(add(rot(add(mul(v, t2), a), rad), c));
        }
    }
    if found.is_empty() {
        return None;
    }
    Some(
        found
            .into_iter()
            .map(|at| {
                let d = sub(at, c);
                let normal = uni([d[0] / (rx * rx), d[1] / (ry * ry)]);
                Point {
                    at,
                    tangent: [-normal[1], normal[0]],
                    ..Point::default()
                }
            })
            .collect(),
    )
}

/// `isPointOnLineSegment`.
fn on_segment(point: V, sp: V, ep: V) -> bool {
    let v1 = sub(point, sp);
    let v2 = sub(point, ep);
    almost_equal(cpr(v1, v2), 0.0, 0.01) && dpr(v1, v2) <= 0.0
}

/// `polygonGetPointTangent`: the direction of the first edge the point lies
/// on, else zero.
pub fn polygon_point_tangent(points: &[V], point: V) -> V {
    let len = points.len();
    for i in 0..len {
        let (p, p2) = (points[i], points[(i + 1) % len]);
        if on_segment(point, p, p2) {
            return uni(sub(p2, p));
        }
    }
    [0.0, 0.0]
}

/// `getPointFromBoundsWithRotation`: a point turned with a box about its
/// middle by DOMMatrix.
pub fn point_turned_with(bound: Bound, rotate: f64, point: V) -> V {
    if rotate == 0.0 || rotate.is_nan() {
        return point;
    }
    let (cx, cy) = (bound.x + bound.w / 2.0, bound.y + bound.h / 2.0);
    let m = Matrix::IDENTITY
        .translate(cx, cy)
        .rotate(rotate)
        .translate(-cx, -cy);
    let (x, y) = m.apply(point[0], point[1]);
    [x, y]
}

/// A box with Bound's getters.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Bound {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

impl Bound {
    pub fn new(x: f64, y: f64, w: f64, h: f64) -> Bound {
        Bound { x, y, w, h }
    }

    pub fn of([x, y, w, h]: [f64; 4]) -> Bound {
        Bound { x, y, w, h }
    }

    pub fn xywh(&self) -> [f64; 4] {
        [self.x, self.y, self.w, self.h]
    }

    pub fn max_x(&self) -> f64 {
        self.x + self.w
    }

    pub fn max_y(&self) -> f64 {
        self.y + self.h
    }

    pub fn center(&self) -> V {
        [self.x + self.w / 2.0, self.y + self.h / 2.0]
    }

    pub fn points(&self) -> [V; 4] {
        [
            [self.x, self.y],
            [self.x + self.w, self.y],
            [self.x + self.w, self.y + self.h],
            [self.x, self.y + self.h],
        ]
    }

    pub fn mid_points(&self) -> [V; 4] {
        [
            [self.x + self.w / 2.0, self.y],
            [self.x + self.w, self.y + self.h / 2.0],
            [self.x + self.w / 2.0, self.y + self.h],
            [self.x, self.y + self.h / 2.0],
        ]
    }

    pub fn vertices_and_midpoints(&self) -> Vec<V> {
        let mut out = self.points().to_vec();
        out.extend(self.mid_points());
        out
    }

    pub fn upper_line(&self) -> [V; 2] {
        [[self.x, self.y], [self.x + self.w, self.y]]
    }

    pub fn lower_line(&self) -> [V; 2] {
        [
            [self.x, self.y + self.h],
            [self.x + self.w, self.y + self.h],
        ]
    }

    pub fn left_line(&self) -> [V; 2] {
        [[self.x, self.y], [self.x, self.y + self.h]]
    }

    pub fn right_line(&self) -> [V; 2] {
        [
            [self.x + self.w, self.y],
            [self.x + self.w, self.y + self.h],
        ]
    }

    pub fn horizontal_line(&self) -> [V; 2] {
        [
            [self.x, self.y + self.h / 2.0],
            [self.x + self.w, self.y + self.h / 2.0],
        ]
    }

    pub fn vertical_line(&self) -> [V; 2] {
        [
            [self.x + self.w / 2.0, self.y],
            [self.x + self.w / 2.0, self.y + self.h],
        ]
    }

    /// `expand(left, top, right, bottom)`.
    pub fn expand(&self, left: f64, top: f64, right: f64, bottom: f64) -> Bound {
        Bound::new(
            self.x - left,
            self.y - top,
            self.w + left + right,
            self.h + top + bottom,
        )
    }

    pub fn expand_all(&self, margin: f64) -> Bound {
        self.expand(margin, margin, margin, margin)
    }

    pub fn unite(&self, other: Bound) -> Bound {
        let x1 = js::min(self.x, other.x);
        let y1 = js::min(self.y, other.y);
        let x2 = js::max(self.max_x(), other.max_x());
        let y2 = js::max(self.max_y(), other.max_y());
        Bound::new(x1, y1, x2 - x1, y2 - y1)
    }

    pub fn include(&self, point: V) -> Bound {
        let x1 = js::min(self.x, point[0]);
        let y1 = js::min(self.y, point[1]);
        let x2 = js::max(self.max_x(), point[0]);
        let y2 = js::max(self.max_y(), point[1]);
        Bound::new(x1, y1, x2 - x1, y2 - y1)
    }

    /// `isPointInBound`: strictly inside by `tolerance`.
    pub fn holds(&self, [x, y]: V, tolerance: f64) -> bool {
        x > self.x + tolerance
            && x < self.max_x() - tolerance
            && y > self.y + tolerance
            && y < self.max_y() - tolerance
    }

    pub fn relative_point(&self, [x, y]: V) -> V {
        [self.x + x * self.w, self.y + y * self.h]
    }

    /// `Bound.fromPoints` (`getIBoundFromPoints`): `[0, 0, 1, 1]` for none.
    pub fn from_points(points: &[V]) -> Bound {
        if points.is_empty() {
            return Bound::new(0.0, 0.0, 1.0, 1.0);
        }
        let (mut min_x, mut min_y) = (f64::INFINITY, f64::INFINITY);
        let (mut max_x, mut max_y) = (f64::NEG_INFINITY, f64::NEG_INFINITY);
        for &[x, y] in points {
            min_x = js::min(x, min_x);
            min_y = js::min(y, min_y);
            max_x = js::max(x, max_x);
            max_y = js::max(y, max_y);
        }
        Bound::new(min_x, min_y, max_x - min_x, max_y - min_y)
    }
}

/// `BezierCurveParameters`: start, two controls, end.
pub type Bezier = [V; 4];

/// `getBezierParameters`.
pub fn bezier_of(points: &[Point]) -> Bezier {
    match points {
        [] => [[0.0, 0.0]; 4],
        [p] => [p.at; 4],
        [p0, p1, ..] => [p0.at, p0.abs_out(), p1.abs_in(), p1.at],
    }
}

/// `evaluate` for `getBezierPoint` (`tangent` false) and the normalised
/// `getBezierTangent`: None outside `[0, 1]`.
fn evaluate(v: &Bezier, t: f64, tangent: bool) -> Option<V> {
    if !(0.0..=1.0).contains(&t) {
        return None;
    }
    let ([x0, y0], [x3, y3]) = (v[0], v[3]);
    let ([mut x1, mut y1], [mut x2, mut y2]) = (v[1], v[2]);
    if is_zero(x1 - x0) && is_zero(y1 - y0) {
        x1 = x0;
        y1 = y0;
    }
    if is_zero(x2 - x3) && is_zero(y2 - y3) {
        x2 = x3;
        y2 = y3;
    }
    let cx = 3.0 * (x1 - x0);
    let bx = 3.0 * (x2 - x1) - cx;
    let ax = x3 - x0 - cx - bx;
    let cy = 3.0 * (y1 - y0);
    let by = 3.0 * (y2 - y1) - cy;
    let ay = y3 - y0 - cy - by;
    if !tangent {
        let x = if t == 0.0 {
            x0
        } else if t == 1.0 {
            x3
        } else {
            ((ax * t + bx) * t + cx) * t + x0
        };
        let y = if t == 0.0 {
            y0
        } else if t == 1.0 {
            y3
        } else {
            ((ay * t + by) * t + cy) * t + y0
        };
        return Some([x, y]);
    }
    let (t_min, t_max) = (CURVETIME_EPSILON, 1.0 - CURVETIME_EPSILON);
    let (mut x, mut y) = if t < t_min {
        (cx, cy)
    } else if t > t_max {
        (3.0 * (x3 - x2), 3.0 * (y3 - y2))
    } else {
        (
            (3.0 * ax * t + 2.0 * bx) * t + cx,
            (3.0 * ay * t + 2.0 * by) * t + cy,
        )
    };
    if x == 0.0 && y == 0.0 && (t < t_min || t > t_max) {
        x = x2 - x1;
        y = y2 - y1;
    }
    let len = (x * x + y * y).sqrt();
    if len != 0.0 && !len.is_nan() {
        x /= len;
        y /= len;
    }
    Some([x, y])
}

pub fn bezier_point(v: &Bezier, t: f64) -> Option<V> {
    evaluate(v, t, false)
}

pub fn bezier_tangent(v: &Bezier, t: f64) -> Option<V> {
    evaluate(v, t, true)
}

/// `getBezierCurveBoundingBox`.
pub fn bezier_bound(v: &Bezier) -> Bound {
    let ([x0, y0], [x1, y1], [x2, y2], [x3, y3]) = (v[0], v[1], v[2], v[3]);
    let mut tvalues = Vec::new();
    for i in 0..2 {
        let (b, a, c) = if i == 0 {
            (
                6.0 * x0 - 12.0 * x1 + 6.0 * x2,
                -3.0 * x0 + 9.0 * x1 - 9.0 * x2 + 3.0 * x3,
                3.0 * x1 - 3.0 * x0,
            )
        } else {
            (
                6.0 * y0 - 12.0 * y1 + 6.0 * y2,
                -3.0 * y0 + 9.0 * y1 - 9.0 * y2 + 3.0 * y3,
                3.0 * y1 - 3.0 * y0,
            )
        };
        if a.abs() < 1e-12 {
            if b.abs() < 1e-12 {
                continue;
            }
            let t = -c / b;
            if t > 0.0 && t < 1.0 {
                tvalues.push(t);
            }
            continue;
        }
        let b2ac = b * b - 4.0 * c * a;
        let root = b2ac.sqrt();
        if b2ac < 0.0 {
            continue;
        }
        let t1 = (-b + root) / (2.0 * a);
        if t1 > 0.0 && t1 < 1.0 {
            tvalues.push(t1);
        }
        let t2 = (-b - root) / (2.0 * a);
        if t2 > 0.0 && t2 < 1.0 {
            tvalues.push(t2);
        }
    }
    let mut xs: Vec<f64> = Vec::with_capacity(tvalues.len() + 2);
    let mut ys: Vec<f64> = Vec::with_capacity(tvalues.len() + 2);
    for &t in &tvalues {
        let mt = 1.0 - t;
        xs.push(
            mt * mt * mt * x0 + 3.0 * mt * mt * t * x1 + 3.0 * mt * t * t * x2 + t * t * t * x3,
        );
        ys.push(
            mt * mt * mt * y0 + 3.0 * mt * mt * t * y1 + 3.0 * mt * t * t * y2 + t * t * t * y3,
        );
    }
    xs.extend([x0, x3]);
    ys.extend([y0, y3]);
    let fold = |values: &[f64], f: fn(f64, f64) -> f64, start: f64| {
        values.iter().fold(start, |acc, &v| f(acc, v))
    };
    let left = fold(&xs, js::min, f64::INFINITY);
    let top = fold(&ys, js::min, f64::INFINITY);
    let right = fold(&xs, js::max, f64::NEG_INFINITY);
    let bottom = fold(&ys, js::max, f64::NEG_INFINITY);
    Bound::new(left, top, right - left, bottom - top)
}

/// `Polyline.len`.
fn polyline_len(points: &[V]) -> f64 {
    points.windows(2).map(|pair| dist(pair[0], pair[1])).sum()
}

/// `Polyline.pointAt`: the point at a share of the length.
pub fn polyline_point_at(points: &[V], ratio: f64) -> Option<V> {
    match points.len() {
        0 => return None,
        1 => return Some(points[0]),
        _ => {}
    }
    if ratio <= 0.0 {
        return Some(points[0]);
    }
    if ratio >= 1.0 {
        return points.last().copied();
    }
    let len = polyline_len(points) * ratio;
    let mut tmp = 0.0;
    for pair in points.windows(2) {
        let d = dist(pair[0], pair[1]);
        if len <= tmp + d {
            let t = (len - tmp) / d;
            return Some(lrp(pair[0], pair[1], t));
        }
        tmp += d;
    }
    points.last().copied()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn segments_cross_where_lines_do() {
        let at = line_intersects([0.0, 0.0], [2.0, 2.0], [0.0, 2.0], [2.0, 0.0], false);
        assert_eq!(at, Some([1.0, 1.0]));
        assert_eq!(
            line_intersects([0.0, 0.0], [2.0, 2.0], [0.0, 1.0], [2.0, 3.0], true),
            None
        );
    }

    #[test]
    fn a_curve_bound_reaches_its_bulge() {
        let b = bezier_bound(&[[0.0, 0.0], [0.0, 100.0], [100.0, 100.0], [100.0, 0.0]]);
        assert_eq!((b.x, b.y, b.w), (0.0, 0.0, 100.0));
        assert!((b.h - 75.0).abs() < 1e-9);
    }
}
