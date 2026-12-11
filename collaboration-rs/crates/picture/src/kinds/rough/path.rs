//! The points a path's fill is sketched over (`utils/points-on-path`,
//! `utils/points-on-curve`), for the absolute M, L, C and Z segments the
//! board's paths hold. The editor writes its path as text and parses it
//! back; JS prints and reads numbers exactly, so the segments here carry
//! the same numbers without the text.

use super::generator::P;
use crate::kinds::js;

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Segment {
    M(P),
    L(P),
    C([f64; 6]),
    Z,
}

fn distance_sq(a: P, b: P) -> f64 {
    (a[0] - b[0]) * (a[0] - b[0]) + (a[1] - b[1]) * (a[1] - b[1])
}

fn lerp(a: P, b: P, t: f64) -> P {
    [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]
}

fn distance_to_segment_sq(p: P, v: P, w: P) -> f64 {
    let l2 = distance_sq(v, w);
    if l2 == 0.0 {
        return distance_sq(p, v);
    }
    let t = ((p[0] - v[0]) * (w[0] - v[0]) + (p[1] - v[1]) * (w[1] - v[1])) / l2;
    let t = js::max(0.0, js::min(1.0, t));
    distance_sq(p, lerp(v, w, t))
}

/// `flatness`.
fn flatness(points: &[P], offset: usize) -> f64 {
    let (p1, p2, p3, p4) = (
        points[offset],
        points[offset + 1],
        points[offset + 2],
        points[offset + 3],
    );
    let mut ux = 3.0 * p2[0] - 2.0 * p1[0] - p4[0];
    ux *= ux;
    let mut uy = 3.0 * p2[1] - 2.0 * p1[1] - p4[1];
    uy *= uy;
    let mut vx = 3.0 * p3[0] - 2.0 * p4[0] - p1[0];
    vx *= vx;
    let mut vy = 3.0 * p3[1] - 2.0 * p4[1] - p1[1];
    vy *= vy;
    if ux < vx {
        ux = vx;
    }
    if uy < vy {
        uy = vy;
    }
    ux + uy
}

/// `getPointsOnBezierCurveWithSplitting`.
fn split(points: &[P], offset: usize, tolerance: f64, out: &mut Vec<P>) {
    if flatness(points, offset) < tolerance {
        let p0 = points[offset];
        match out.last() {
            Some(&last) => {
                if distance_sq(last, p0).sqrt() > 1.0 {
                    out.push(p0);
                }
            }
            None => out.push(p0),
        }
        out.push(points[offset + 3]);
    } else {
        let t = 0.5;
        let (p1, p2, p3, p4) = (
            points[offset],
            points[offset + 1],
            points[offset + 2],
            points[offset + 3],
        );
        let q1 = lerp(p1, p2, t);
        let q2 = lerp(p2, p3, t);
        let q3 = lerp(p3, p4, t);
        let r1 = lerp(q1, q2, t);
        let r2 = lerp(q2, q3, t);
        let red = lerp(r1, r2, t);
        split(&[p1, q1, r1, red], 0, tolerance, out);
        split(&[red, r2, q3, p4], 0, tolerance, out);
    }
}

/// `simplifyPoints`: Ramer–Douglas–Peucker.
fn simplify_points(points: &[P], start: usize, end: usize, epsilon: f64, out: &mut Vec<P>) {
    let s = points[start];
    let e = points[end - 1];
    let mut max_dist_sq = 0.0;
    let mut max_index = 1;
    for (i, &point) in points.iter().enumerate().take(end - 1).skip(start + 1) {
        let d = distance_to_segment_sq(point, s, e);
        if d > max_dist_sq {
            max_dist_sq = d;
            max_index = i;
        }
    }
    if f64::sqrt(max_dist_sq) > epsilon {
        simplify_points(points, start, max_index + 1, epsilon, out);
        simplify_points(points, max_index, end, epsilon, out);
    } else {
        if out.is_empty() {
            out.push(s);
        }
        out.push(e);
    }
}

/// `pointsOnBezierCurves` (no simplification).
pub fn points_on_bezier_curves(points: &[P], tolerance: f64) -> Vec<P> {
    let mut out = Vec::new();
    let segments = (points.len().saturating_sub(1)) / 3;
    for i in 0..segments {
        split(points, i * 3, tolerance, &mut out);
    }
    out
}

/// `pointsOnPath(path, tolerance, distance)`: each subpath's points along
/// its lines and curves, simplified to `distance`.
pub fn points_on_path(segments: &[Segment], tolerance: f64, distance: f64) -> Vec<Vec<P>> {
    let mut sets: Vec<Vec<P>> = Vec::new();
    let mut current: Vec<P> = Vec::new();
    let mut start = [0.0, 0.0];
    let mut pending: Vec<P> = Vec::new();
    let append_curve = |current: &mut Vec<P>, pending: &mut Vec<P>| {
        if pending.len() >= 4 {
            current.extend(points_on_bezier_curves(pending, tolerance));
        }
        pending.clear();
    };
    for segment in segments {
        match *segment {
            Segment::M(p) => {
                append_curve(&mut current, &mut pending);
                if !current.is_empty() {
                    sets.push(std::mem::take(&mut current));
                }
                start = p;
                current.push(start);
            }
            Segment::L(p) => {
                append_curve(&mut current, &mut pending);
                current.push(p);
            }
            Segment::C(c) => {
                if pending.is_empty() {
                    let last = current.last().copied().unwrap_or(start);
                    pending.push(last);
                }
                pending.push([c[0], c[1]]);
                pending.push([c[2], c[3]]);
                pending.push([c[4], c[5]]);
            }
            Segment::Z => {
                append_curve(&mut current, &mut pending);
                current.push(start);
            }
        }
    }
    append_curve(&mut current, &mut pending);
    if !current.is_empty() {
        sets.push(current);
    }
    if distance == 0.0 || distance.is_nan() {
        return sets;
    }
    sets.iter()
        .filter(|set| !set.is_empty())
        .map(|set| {
            let mut out = Vec::new();
            simplify_points(set, 0, set.len(), distance, &mut out);
            out
        })
        .filter(|set| !set.is_empty())
        .collect()
}
