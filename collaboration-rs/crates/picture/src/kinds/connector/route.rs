//! The connector's route, computed as the editor computes it on load
//! (`ConnectorPathGenerator._generateConnectorPath`,
//! `affine/gfx/connector/src/connector-manager.ts`): straight and curved
//! from the ends' anchors, elbowed through the A* over candidate points.
//! The route is `@local` in the editor, so it is never saved; it comes out
//! the same from the same ends.
//!
//! An end's element is read through [Joined]: its box and turn
//! (`kinds::joined_bound`) and the outline its model meets a line on
//! (`getLineIntersections`, `getRelativePointLocation` of each model).

use super::astar::AStar;
use crate::Refusal;
use crate::geometry::turned_bound;
use crate::gfx::{
    self, Bound, Point, V, add, almost_equal, dist, is_vec_zero, line_intersects, mul, per, pry,
    rot, sign, sub, to_radian, uni,
};
use crate::kinds::js;

/// `ConnectorMode`.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Mode {
    Straight,
    Orthogonal,
    Curve,
}

/// The outline an end's model meets lines on.
#[derive(Clone, Debug, PartialEq)]
pub enum Outline {
    /// Corners as shares of the box, in the model's order. `dom`: turned by
    /// DOMMatrix (`getPointsFromBoundWithRotation`, elements) rather than by
    /// JS's `rotatePoints` (blocks).
    Polygon { corners: Vec<V>, dom: bool },
    /// A shape `ellipse`.
    Ellipse,
}

/// The corners of a box (`Bound.points`).
pub const BOX: [V; 4] = [[0.0, 0.0], [1.0, 0.0], [1.0, 1.0], [0.0, 1.0]];

/// An end's element as the router reads it.
#[derive(Clone, Debug, PartialEq)]
pub struct Joined {
    pub bound: Bound,
    pub rotate: f64,
    pub outline: Outline,
}

impl Joined {
    fn corners_on(&self, corners: &[V]) -> Vec<V> {
        let b = self.bound;
        corners
            .iter()
            .map(|[fx, fy]| [b.x + fx * b.w, b.y + fy * b.h])
            .collect()
    }

    /// `getLineIntersections`.
    fn line_intersections(&self, start: V, end: V) -> Option<Vec<Point>> {
        let b = self.bound;
        match &self.outline {
            Outline::Ellipse => gfx::line_ellipse_intersects(
                start,
                end,
                b.center(),
                b.w / 2.0,
                b.h / 2.0,
                to_radian(self.rotate),
            ),
            Outline::Polygon { corners, dom } => {
                let points = self.corners_on(corners);
                let points: Vec<V> = if *dom {
                    points
                        .into_iter()
                        .map(|p| gfx::point_turned_with(b, self.rotate, p))
                        .collect()
                } else {
                    gfx::rotate_points(&points, b.center(), self.rotate)
                };
                gfx::line_polygon_intersects(start, end, &points)
            }
        }
    }

    /// `getRelativePointLocation`: a point given as shares of the box,
    /// turned with it, and the outline's direction there.
    fn relative_location(&self, position: V) -> Point {
        let b = self.bound;
        let point = b.relative_point(position);
        match &self.outline {
            Outline::Polygon { corners, .. } => {
                let mut points = self.corners_on(corners);
                points.push(point);
                let mut points = gfx::rotate_points(&points, b.center(), self.rotate);
                let turned = points.pop().unwrap_or(point);
                Point {
                    at: turned,
                    tangent: gfx::polygon_point_tangent(&points, turned),
                    ..Point::default()
                }
            }
            Outline::Ellipse => {
                let (x, y, w, h, center) = (b.x, b.y, b.w, b.h, b.center());
                let mut points = gfx::rotate_points(
                    &[
                        [x, y],
                        [x + w / 2.0, y],
                        [x + w, y],
                        [x + w, y + h / 2.0],
                        [x + w, y + h],
                        [x + w / 2.0, y + h],
                        [x, y + h],
                        [x, y + h / 2.0],
                        point,
                    ],
                    center,
                    self.rotate,
                );
                let turned = points.pop().unwrap_or(point);
                let mut tangent = [0.0, 0.5];
                let len = points.len();
                for i in 0..len {
                    let (p0, p1) = (points[i], points[(i + 1) % len]);
                    let bounds = Bound::from_points(&[p0, p1, center]);
                    let [px, py] = turned;
                    if bounds.x <= px
                        && px <= bounds.max_x()
                        && bounds.y <= py
                        && py <= bounds.max_y()
                    {
                        tangent = uni(sub(p1, p0));
                        break;
                    }
                }
                Point {
                    at: turned,
                    tangent,
                    ..Point::default()
                }
            }
        }
    }

    /// `getAnchors`: where lines from the middle out past each side's
    /// middle (turned with the element) meet its outline.
    fn anchors(&self) -> Vec<Point> {
        let b = self.bound;
        let offset = 10.0;
        let [cx, cy] = b.center();
        [
            [cx, b.y - offset],
            [cx, b.max_y() + offset],
            [b.x - offset, cy],
            [b.max_x() + offset, cy],
        ]
        .into_iter()
        .filter_map(|vec| {
            let vec = gfx::point_turned_with(b, self.rotate, vec);
            self.line_intersections(b.center(), vec)
                .map(|found| found[0])
        })
        .collect()
    }

    /// `getNearestConnectableAnchor`: the anchor nearest `point`, the first
    /// of equals.
    fn nearest_anchor(&self, point: V) -> Option<Point> {
        let mut best: Option<(Point, f64)> = None;
        for anchor in self.anchors() {
            let d = dist(anchor.at, point);
            if best.is_none_or(|(_, least)| d < least) {
                best = Some((anchor, d));
            }
        }
        best.map(|(anchor, _)| anchor)
    }

    /// `getConnectableRelativePosition`: a side's middle takes the side's
    /// direction.
    fn relative_position(&self, position: V) -> Point {
        let mut location = self.relative_location(position);
        let r = to_radian(self.rotate);
        for (at, direction) in [
            ([0.0, 0.5], [0.0, -1.0]),
            ([1.0, 0.5], [0.0, 1.0]),
            ([0.5, 0.0], [1.0, 0.0]),
            ([0.5, 1.0], [-1.0, 0.0]),
        ] {
            if is_vec_zero(sub(position, at)) {
                location.tangent = rot(direction, r);
                break;
            }
        }
        location
    }

    /// `rBound` through `getBoundWithRotation`: the turned box's bound.
    fn turned(&self) -> Bound {
        Bound::of(turned_bound(self.bound.xywh(), self.rotate))
    }
}

/// A connector end: the element it hangs on (when it names one the board
/// holds) and its stored position (shares of that element's box, or a
/// point on the board for a free end).
#[derive(Clone, Debug)]
pub struct End {
    pub joined: Option<Joined>,
    pub id: bool,
    pub position: Option<V>,
}

/// A route the editor would throw on.
fn failed(why: &str) -> Refusal {
    Refusal::Unsupported(format!("a connector whose route fails ({why})"))
}

/// `_generateConnectorPath`.
pub fn route(mode: Mode, source: &End, target: &End) -> Result<Vec<Point>, Refusal> {
    match mode {
        Mode::Straight => Ok(straight(source, target)),
        Mode::Curve => Ok(curve(source, target)),
        Mode::Orthogonal => {
            let Some((start, end)) = start_end(source, target) else {
                return Err(failed("an end has no point"));
            };
            let start_bound = source.joined.as_ref().map(Joined::turned);
            let end_bound = target.joined.as_ref().map(Joined::turned);
            Ok(orthogonal(start, end, start_bound, end_bound)?
                .into_iter()
                .map(Point::new)
                .collect())
        }
    }
}

/// Both ends on elements, neither with a position.
fn both_joined<'a>(source: &'a End, target: &'a End) -> Option<(&'a Joined, &'a Joined)> {
    if source.id && source.position.is_none() && target.id && target.position.is_none() {
        Some((source.joined.as_ref()?, target.joined.as_ref()?))
    } else {
        None
    }
}

/// `_getConnectionPoint`.
fn connection_point(end: &End, other: &End) -> Option<Point> {
    match (&end.joined, end.position) {
        (None, Some(position)) => Some(Point::new(position)),
        (None, None) => None,
        (Some(joined), Some(position)) => Some(joined.relative_position(position)),
        (Some(joined), None) => {
            let other_point = connection_point(other, end)?;
            joined.nearest_anchor(other_point.at)
        }
    }
}

/// `_generateStraightConnectorPath`.
fn straight(source: &End, target: &End) -> Vec<Point> {
    let (start, end) = if let Some((start, end)) = both_joined(source, target) {
        (
            start.nearest_anchor(end.bound.center()),
            end.nearest_anchor(start.bound.center()),
        )
    } else {
        let end = connection_point(target, source);
        (connection_point(source, target), end)
    };
    match (start, end) {
        (Some(start), Some(end)) => vec![start, end],
        _ => Vec::new(),
    }
}

/// A curve end's handle along the outline's normal (`Vec.rot(tangent,
/// -π/2)`), at least 100 long, or across the chord when it has no tangent.
fn handle(at: &Point, toward: &Point) -> V {
    let vertical = rot(at.tangent, -std::f64::consts::PI / 2.0);
    if is_vec_zero(vertical) {
        mul(per(uni(sub(at.at, toward.at))), 20.0)
    } else {
        mul(
            vertical,
            js::max(100.0, pry(sub(toward.at, at.at), vertical).abs() / 3.0),
        )
    }
}

/// `_generateCurveConnectorPath`.
fn curve(source: &End, target: &End) -> Vec<Point> {
    if source.id || target.id {
        let (start, end) = if source.position.is_none() && target.position.is_none() {
            match (&source.joined, &target.joined) {
                (Some(start), Some(end)) => (
                    start.nearest_anchor(end.bound.center()),
                    end.nearest_anchor(start.bound.center()),
                ),
                _ => (None, None),
            }
        } else {
            (
                connection_point(source, target),
                connection_point(target, source),
            )
        };
        let (Some(mut start), Some(mut end)) = (start, end) else {
            return Vec::new();
        };
        if source.id {
            start.out = handle(&start, &end);
        }
        if target.id {
            end.r#in = handle(&end, &start);
        }
        vec![start, end]
    } else {
        let (Some(mut start), Some(mut end)) = (
            connection_point(source, target),
            connection_point(target, source),
        ) else {
            return Vec::new();
        };
        let (dx, dy) = (end.at[0] - start.at[0], end.at[1] - start.at[1]);
        if dx.abs() > dy.abs() {
            start.out = [mul(sub(end.at, start.at), 2.0 / 3.0)[0], 0.0];
            end.r#in = [mul(sub(start.at, end.at), 2.0 / 3.0)[0], 0.0];
        } else {
            start.out = [0.0, mul(sub(end.at, start.at), 2.0 / 3.0)[1]];
            end.r#in = [0.0, mul(sub(start.at, end.at), 2.0 / 3.0)[1]];
        }
        vec![start, end]
    }
}

/// `_computeStartEndPoint`: the nearest pair of anchors when both ends hang
/// on elements without positions.
fn start_end(source: &End, target: &End) -> Option<(Point, Point)> {
    if let Some((start, end)) = both_joined(source, target) {
        let mut min = f64::INFINITY;
        let (mut best_start, mut best_end) = (Point::default(), Point::default());
        let ends = end.anchors();
        for sa in start.anchors() {
            for ea in &ends {
                let d = dist(sa.at, ea.at);
                if d + 0.1 < min {
                    min = d;
                    best_start = sa;
                    best_end = *ea;
                }
            }
        }
        return Some((best_start, best_end));
    }
    Some((
        connection_point(source, target)?,
        connection_point(target, source)?,
    ))
}

/// A candidate point and its priority (`IVec3`).
pub type V3 = [f64; 3];

/// `downscalePrecision`: to two decimals, the priority kept.
fn downscale(point: V, priority: f64) -> V3 {
    [js::fixed2(point[0]), js::fixed2(point[1]), priority]
}

/// `computeOffset`: 20 on every side, less where the two boxes face each
/// other closer than 40.
fn compute_offset(start: Option<Bound>, end: Option<Bound>) -> ([f64; 4], [f64; 4]) {
    let mut so = [20.0; 4];
    let mut eo = [20.0; 4];
    let (Some(s), Some(e)) = (start, end) else {
        return (so, eo);
    };
    if gfx::is_overlap(s.upper_line(), e.lower_line(), 0, false)
        && s.upper_line()[0][1] > e.lower_line()[0][1]
    {
        let d = gfx::distance_to_line(s.upper_line()[0], s.upper_line()[1], e.lower_line()[0]);
        so[1] = js::max(js::min(d / 2.0, so[1]), 0.0);
    }
    if gfx::is_overlap(s.right_line(), e.left_line(), 1, false)
        && s.right_line()[0][0] < e.left_line()[0][0]
    {
        let d = gfx::distance_to_line(s.right_line()[0], s.right_line()[1], e.left_line()[0]);
        so[2] = js::max(js::min(d / 2.0, so[2]), 0.0);
    }
    if gfx::is_overlap(s.lower_line(), e.upper_line(), 0, false)
        && s.lower_line()[0][1] < e.upper_line()[0][1]
    {
        let d = gfx::distance_to_line(s.lower_line()[0], s.lower_line()[1], e.upper_line()[0]);
        so[3] = js::max(js::min(d / 2.0, so[3]), 0.0);
    }
    let pick = |a: f64, b: f64| {
        let least = js::min(a, b);
        if least == 0.0 { 20.0 } else { least }
    };
    let v = pick(so[0], eo[2]);
    so[0] = v;
    eo[2] = v;
    let v = pick(so[1], eo[3]);
    so[1] = v;
    eo[3] = v;
    let v = pick(so[2], eo[0]);
    so[2] = v;
    eo[0] = v;
    let v = pick(so[3], eo[1]);
    so[3] = v;
    eo[1] = v;
    (so, eo)
}

/// `getNextPoint`: a step out of the box from where the end leaves it.
fn next_point(bound: Bound, point: &Point, offsets: [f64; 4]) -> Result<V, Refusal> {
    let [ox, oy, ow, oh] = offsets;
    let mut result = point.at;
    let eq = |a: f64, b: f64| almost_equal(a, b, 0.0001);
    if eq(bound.x, result[0]) {
        result[0] -= ox;
    } else if eq(bound.y, result[1]) {
        result[1] -= oy;
    } else if eq(bound.max_x(), result[0]) {
        result[0] += ow;
    } else if eq(bound.max_y(), result[1]) {
        result[1] += oh;
    } else {
        let direction = uni(sub(result, bound.center()));
        let x_direction = if direction[0] > 0.0 { 1.0 } else { -1.0 };
        let y_direction = if direction[1] > 0.0 { 1.0 } else { -1.0 };
        let slope = if point.tangent[0].abs() < point.tangent[1].abs() {
            0
        } else {
            1
        };
        let missing = || failed("no side to leave by");
        if slope == 0 {
            if x_direction > 0.0 {
                let [a, b] = bound.right_line();
                let at = line_intersects(a, b, result, [bound.max_x() + 10.0, result[1]], false)
                    .ok_or_else(missing)?;
                result[0] = at[0] + ox;
            } else {
                let [a, b] = bound.left_line();
                let at = line_intersects(a, b, result, [bound.x - 10.0, result[1]], false)
                    .ok_or_else(missing)?;
                result[0] = at[0] - ox;
            }
        } else if y_direction > 0.0 {
            let [a, b] = bound.lower_line();
            let at = line_intersects(a, b, result, [result[0], bound.max_y() + 10.0], false)
                .ok_or_else(missing)?;
            result[1] = at[1] + oy;
        } else {
            let [a, b] = bound.upper_line();
            let at = line_intersects(a, b, result, [result[0], bound.y - 10.0], false)
                .ok_or_else(missing)?;
            result[1] = at[1] - oy;
        }
    }
    Ok(result)
}

/// `getDirectPath`.
fn direct(start: V, end: V) -> Vec<V> {
    if almost_equal(start[0], end[0], 0.02) || almost_equal(start[1], end[1], 0.02) {
        vec![start, end]
    } else {
        let v = sub(end, start);
        vec![start, [start[0], start[1] + v[1]], end]
    }
}

/// `generateOrthogonalConnectorPath`.
fn orthogonal(
    start: Point,
    end: Point,
    start_bound: Option<Bound>,
    end_bound: Option<Bound>,
) -> Result<Vec<V>, Refusal> {
    let (so, eo) = compute_offset(start_bound, end_bound);
    let next_start = match start_bound {
        Some(bound) => next_point(bound, &start, so)?,
        None => start.at,
    };
    let last_end = match end_bound {
        Some(bound) => next_point(bound, &end, eo)?,
        None => end.at,
    };
    let expand_start = start_bound.map(|b| b.expand(so[0], so[1], so[2], so[3]));
    let expand_end = end_bound.map(|b| b.expand(eo[0], eo[1], eo[2], eo[3]));
    let blocks: Vec<Bound> = start_bound.into_iter().chain(end_bound).collect();
    let expand_blocks: Vec<Bound> = expand_start.into_iter().chain(expand_end).collect();

    if let (Some(sb), Some(eb)) = (start_bound, end_bound)
        && sb.holds(end.at, 0.01)
        && eb.holds(start.at, 0.01)
    {
        return Ok(direct(start.at, end.at));
    }
    if start_bound.is_some() && expand_start.is_some_and(|b| b.holds(end.at, 0.0)) {
        return Ok(direct(start.at, end.at));
    }
    if end_bound.is_some() && expand_end.is_some_and(|b| b.holds(start.at, 0.0)) {
        return Ok(direct(start.at, end.at));
    }

    // `computePoints`.
    let start3 = downscale(start.at, 0.0);
    let end3 = downscale(end.at, 0.0);
    let next_start3 = downscale(next_start, 0.0);
    let last_end3 = downscale(last_end, 0.0);
    let (points, next_index, last_index) = connectable_points(
        start3,
        end3,
        next_start3,
        last_end3,
        start_bound,
        end_bound,
        expand_start,
        expand_end,
    )?;
    let outside = |bound: Option<Bound>, point: &V3| {
        bound.is_none_or(|b| !b.expand_all(-1.0).holds([point[0], point[1]], 0.01))
    };
    let finals: Vec<usize> = (0..points.len())
        .filter(|&i| outside(expand_start, &points[i]) && outside(expand_end, &points[i]))
        .collect();

    // `adjustStartEndPoint`: a free end steps 20 back along the main axis.
    let (mut start3, mut end3) = (start3, end3);
    let longer_x = |s: &V3, e: &V3| (e[0] - s[0]).abs() > (e[1] - s[1]).abs();
    if end_bound.is_none() {
        if longer_x(&start3, &end3) {
            end3[0] += sign(end3[0] - start3[0]) * 20.0;
        } else {
            end3[1] += sign(end3[1] - start3[1]) * 20.0;
        }
    }
    if start_bound.is_none() {
        if longer_x(&start3, &end3) {
            start3[0] -= sign(end3[0] - start3[0]) * 20.0;
        } else {
            start3[1] -= sign(end3[1] - start3[1]) * 20.0;
        }
    }

    let mut path = AStar::run(
        points,
        &finals,
        next_index,
        last_index,
        start3,
        end3,
        &blocks,
        &expand_blocks,
    )?;
    if end_bound.is_none() {
        path.pop();
    }
    if start_bound.is_none() && !path.is_empty() {
        path.remove(0);
    }
    Ok(merge_path(&path))
}

/// `pushLineIntersectsToPoints`.
fn push_crossing(points: &mut Vec<V3>, a: [V; 2], b: [V; 2], priority: f64) {
    if let Some(at) = line_intersects(a[0], a[1], b[0], b[1], true) {
        points.push([at[0], at[1], priority]);
    }
}

fn push_all(points: &mut Vec<V3>, vecs: &[V], priority: f64) {
    points.extend(vecs.iter().map(|v| [v[0], v[1], priority]));
}

/// `pushOuterPoints`.
fn push_outer(points: &mut Vec<V3>, es: Bound, ee: Bound, outer: Bound) {
    push_all(points, &outer.vertices_and_midpoints(), 0.0);
    push_all(points, &[outer.center()], 2.0);
    for line in [
        es.upper_line(),
        es.horizontal_line(),
        es.lower_line(),
        ee.upper_line(),
        ee.horizontal_line(),
        ee.lower_line(),
    ] {
        push_crossing(points, line, outer.left_line(), 0.0);
        push_crossing(points, line, outer.right_line(), 0.0);
    }
    for line in [
        es.left_line(),
        es.vertical_line(),
        es.right_line(),
        ee.left_line(),
        ee.vertical_line(),
        ee.right_line(),
    ] {
        push_crossing(points, line, outer.upper_line(), 0.0);
        push_crossing(points, line, outer.lower_line(), 0.0);
    }
}

/// `pushBoundMidPoint`.
fn push_bound_mid(points: &mut Vec<V3>, b1: Bound, b2: Bound, e1: Bound, e2: Bound) {
    if b1.max_x() < b2.x {
        let mid_x = (b1.max_x() + b2.x) / 2.0;
        for (index, line) in [
            e1.horizontal_line(),
            e2.horizontal_line(),
            e1.upper_line(),
            e1.lower_line(),
            e2.upper_line(),
            e2.lower_line(),
        ]
        .into_iter()
        .enumerate()
        {
            let priority = if index < 2 { 6.0 } else { 3.0 };
            push_crossing(points, line, [[mid_x, 0.0], [mid_x, 1.0]], priority);
        }
    }
    if b1.max_y() < b2.y {
        let mid_y = (b1.max_y() + b2.y) / 2.0;
        for (index, line) in [
            e1.vertical_line(),
            e2.vertical_line(),
            e1.left_line(),
            e1.right_line(),
            e2.left_line(),
            e2.right_line(),
        ]
        .into_iter()
        .enumerate()
        {
            let priority = if index < 2 { 6.0 } else { 3.0 };
            push_crossing(points, line, [[0.0, mid_y], [1.0, mid_y]], priority);
        }
    }
}

/// `pushGapMidPoint`: between the two boxes' sides across from the end. The
/// editor throws when fewer than three sides cross (a box of no width).
fn push_gap_mid(
    points: &mut Vec<V3>,
    point: V3,
    b: Bound,
    b2: Bound,
    e: Bound,
    e2: Bound,
) -> Result<(), Refusal> {
    let p = [point[0], point[1]];
    if almost_equal(point[1], b.y, 0.02) || almost_equal(point[1], b.max_y(), 0.02) {
        let mut found: Vec<V> = [
            b.upper_line(),
            b.lower_line(),
            b2.upper_line(),
            b2.lower_line(),
        ]
        .into_iter()
        .filter_map(|line| line_intersects(p, [p[0], p[1] + 1.0], line[0], line[1], true))
        .collect();
        found.sort_by(|a, c| js::order(a[1] - c[1]));
        let (Some(&r1), Some(&r2)) = (found.get(1), found.get(2)) else {
            return Err(failed("a box of no size"));
        };
        let mid = gfx::lrp(r1, r2, 0.5);
        points.push([mid[0], mid[1], 6.0]);
        for line in [
            e.left_line(),
            e.right_line(),
            e2.left_line(),
            e2.right_line(),
        ] {
            push_crossing(points, [mid, [mid[0] + 1.0, mid[1]]], line, 0.0);
        }
    } else {
        let mut found: Vec<V> = [
            b.left_line(),
            b.right_line(),
            b2.left_line(),
            b2.right_line(),
        ]
        .into_iter()
        .filter_map(|line| line_intersects(p, [p[0] + 1.0, p[1]], line[0], line[1], true))
        .collect();
        found.sort_by(|a, c| js::order(a[0] - c[0]));
        let (Some(&r1), Some(&r2)) = (found.get(1), found.get(2)) else {
            return Err(failed("a box of no size"));
        };
        let mid = gfx::lrp(r1, r2, 0.5);
        points.push([mid[0], mid[1], 6.0]);
        for line in [
            e.upper_line(),
            e.lower_line(),
            e2.upper_line(),
            e2.lower_line(),
        ] {
            push_crossing(points, [mid, [mid[0], mid[1] + 1.0]], line, 0.0);
        }
    }
    Ok(())
}

/// `removeDulicatePoints`: to two decimals, near coordinates snapped
/// together, near points merged keeping the lower priority.
fn remove_duplicates(points: Vec<V3>) -> Vec<V3> {
    let mut points: Vec<V3> = points
        .into_iter()
        .map(|p| downscale([p[0], p[1]], p[2]))
        .collect();
    points.sort_by(|a, b| js::order(a[0] - b[0]));
    for i in 1..points.len().saturating_sub(1) {
        if almost_equal(points[i][0], points[i - 1][0], 0.02) {
            points[i][0] = points[i - 1][0];
        }
    }
    points.sort_by(|a, b| js::order(a[1] - b[1]));
    for i in 1..points.len().saturating_sub(1) {
        if almost_equal(points[i][1], points[i - 1][1], 0.02) {
            points[i][1] = points[i - 1][1];
        }
    }
    points.sort_by(|a, b| {
        a[0].partial_cmp(&b[0])
            .filter(|o| o.is_ne())
            .or_else(|| a[1].partial_cmp(&b[1]))
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    let mut i = 1;
    while i < points.len() {
        let (cur, last) = (points[i], points[i - 1]);
        if almost_equal(cur[0], last[0], 0.02) && almost_equal(cur[1], last[1], 0.02) {
            if cur[2] <= last[2] {
                points.remove(i);
            } else {
                points.remove(i - 1);
            }
            continue;
        }
        i += 1;
    }
    points
}

/// `getConnectablePoints`: the candidates, and where the start's and the
/// end's steps out landed among them.
#[allow(clippy::too_many_arguments)]
fn connectable_points(
    start: V3,
    end: V3,
    next_start: V3,
    last_end: V3,
    start_bound: Option<Bound>,
    end_bound: Option<Bound>,
    expand_start: Option<Bound>,
    expand_end: Option<Bound>,
) -> Result<(Vec<V3>, usize, usize), Refusal> {
    let line_bound = Bound::from_points(&[[start[0], start[1]], [end[0], end[1]]]);
    let outer = match (expand_start, expand_end) {
        (Some(es), Some(ee)) => Some(es.unite(ee)),
        _ => None,
    };
    let mut points = vec![next_start, last_end];
    push_all(&mut points, &line_bound.vertices_and_midpoints(), 0.0);
    if start_bound.is_none() || end_bound.is_none() {
        push_all(&mut points, &[line_bound.center()], 3.0);
    }
    if let (Some(outer), Some(es), Some(ee)) = (outer, expand_start, expand_end) {
        push_outer(&mut points, es, ee, outer);
    }
    if let (Some(sb), Some(eb), Some(es), Some(ee)) =
        (start_bound, end_bound, expand_start, expand_end)
    {
        push_gap_mid(&mut points, start, sb, eb, es, ee)?;
        push_gap_mid(&mut points, end, eb, sb, ee, es)?;
        push_bound_mid(&mut points, sb, eb, es, ee);
        push_bound_mid(&mut points, eb, sb, ee, es);
    }
    if let Some(es) = expand_start {
        push_all(&mut points, &es.vertices_and_midpoints(), 0.0);
        push_all(
            &mut points,
            &es.include([last_end[0], last_end[1]]).points(),
            0.0,
        );
    }
    if let Some(ee) = expand_end {
        push_all(&mut points, &ee.vertices_and_midpoints(), 0.0);
        push_all(
            &mut points,
            &ee.include([next_start[0], next_start[1]]).points(),
            0.0,
        );
    }
    let points = remove_duplicates(points);
    // The editor throws on two points at the same place.
    for (i, a) in points.iter().enumerate() {
        if points[i + 1..].iter().any(|b| a[0] == b[0] && a[1] == b[1]) {
            return Err(failed("duplicate point"));
        }
    }
    let find = |point: V3| {
        points.iter().position(|item| {
            almost_equal(item[0], point[0], 0.02) && almost_equal(item[1], point[1], 0.02)
        })
    };
    match (find(next_start), find(last_end)) {
        (Some(next), Some(last)) => Ok((points, next, last)),
        _ => Err(failed("its steps out are not among its points")),
    }
}

/// `mergePath`: straight runs joined.
fn merge_path(points: &[V3]) -> Vec<V> {
    let Some(first) = points.first() else {
        return Vec::new();
    };
    let mut result = vec![[first[0], first[1]]];
    for i in 1..points.len().saturating_sub(1) {
        let (cur, last, next) = (points[i], points[i - 1], points[i + 1]);
        if almost_equal(last[0], cur[0], 0.02) && almost_equal(cur[0], next[0], 0.02) {
            continue;
        }
        if almost_equal(last[1], cur[1], 0.02) && almost_equal(cur[1], next[1], 0.02) {
            continue;
        }
        result.push([cur[0], cur[1]]);
    }
    let last = points[points.len() - 1];
    result.push([last[0], last[1]]);
    result
}

/// The bound a route takes (`updatePath`): a curve's bulge, else its
/// points'.
pub fn route_bound(mode: Mode, points: &[Point]) -> Bound {
    if mode == Mode::Curve {
        gfx::bezier_bound(&gfx::bezier_of(points))
    } else {
        Bound::from_points(&points.iter().map(|p| p.at).collect::<Vec<_>>())
    }
}

/// `getPointByOffsetDistance` on the route as the board places it.
pub fn point_at(mode: Mode, path: &[Point], distance: f64, bound: Bound) -> V {
    let center = bound.center();
    match mode {
        Mode::Straight => gfx::lrp(path[0].at, path[path.len() - 1].at, distance),
        Mode::Orthogonal => {
            let points: Vec<V> = path.iter().map(|p| p.at).collect();
            gfx::polyline_point_at(&points, distance).unwrap_or(center)
        }
        Mode::Curve => gfx::bezier_point(&gfx::bezier_of(path), distance).unwrap_or(center),
    }
}

/// The relative route the renderer draws and the absolute one the label
/// sits on (`path`, `absolutePath`), as the model derives them.
pub fn placed(points: &[Point], bound: Bound) -> (Vec<Point>, Vec<Point>) {
    let origin = [bound.x, bound.y];
    let relative: Vec<Point> = points
        .iter()
        .map(|p| Point {
            at: sub(p.at, origin),
            ..*p
        })
        .collect();
    let absolute = relative
        .iter()
        .map(|p| Point {
            at: add(p.at, origin),
            ..*p
        })
        .collect();
    (relative, absolute)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn element(x: f64, y: f64, w: f64, h: f64, rotate: f64, outline: Outline) -> Joined {
        Joined {
            bound: Bound::new(x, y, w, h),
            rotate,
            outline,
        }
    }

    fn rect(x: f64, y: f64, w: f64, h: f64, rotate: f64) -> Joined {
        let corners = BOX.to_vec();
        element(x, y, w, h, rotate, Outline::Polygon { corners, dom: true })
    }

    fn on(joined: &Joined, position: Option<V>) -> End {
        End {
            joined: Some(joined.clone()),
            id: true,
            position,
        }
    }

    fn free_end(at: V) -> End {
        End {
            joined: None,
            id: false,
            position: Some(at),
        }
    }

    /// Routes, bounds and curve handles the vendored router gives for the
    /// same ends (`connector-manager.ts` bundled and run in node).
    #[test]
    fn routes_match_the_editors() {
        let a = rect(100.0, 100.0, 200.0, 100.0, 0.0);
        let b = rect(500.0, 300.0, 100.0, 100.0, 0.0);
        let c = rect(300.0, 500.0, 160.0, 80.0, 30.0);
        let d = element(700.0, 80.0, 160.0, 100.0, 0.0, Outline::Ellipse);
        let e = rect(120.0, 400.0, 100.0, 60.0, 0.0);
        let f = rect(160.0, 160.0, 120.0, 60.0, 0.0);
        type Case = (Mode, End, End, [f64; 4], &'static [V]);
        let cases: Vec<(&str, Case)> = vec![
            (
                "straight joined",
                (
                    Mode::Straight,
                    on(&a, None),
                    on(&b, None),
                    [300.0, 150.0, 200.0, 200.0],
                    &[[300.0, 150.0], [500.0, 350.0]],
                ),
            ),
            (
                "straight free",
                (
                    Mode::Straight,
                    free_end([0.0, 0.0]),
                    free_end([10.0, 20.0]),
                    [0.0, 0.0, 10.0, 20.0],
                    &[[0.0, 0.0], [10.0, 20.0]],
                ),
            ),
            (
                "straight positions",
                (
                    Mode::Straight,
                    on(&a, Some([1.0, 0.5])),
                    on(&c, Some([0.5, 0.0])),
                    [300.0, 150.0, 100.0, 355.3589838486225],
                    &[[300.0, 150.0], [400.0, 505.3589838486225]],
                ),
            ),
            (
                "curve free",
                (
                    Mode::Curve,
                    free_end([0.0, 0.0]),
                    free_end([300.0, 100.0]),
                    [0.0, 0.0, 300.0, 100.0],
                    &[[0.0, 0.0], [300.0, 100.0]],
                ),
            ),
            (
                "curve joined",
                (
                    Mode::Curve,
                    on(&a, None),
                    on(&d, None),
                    [300.0, 130.0, 400.0, 20.0],
                    &[[300.0, 150.0], [700.0, 130.0]],
                ),
            ),
            (
                "curve turned",
                (
                    Mode::Curve,
                    on(&c, Some([1.0, 0.5])),
                    on(&b, None),
                    [
                        449.2820323027551,
                        400.0,
                        100.71796769724489,
                        191.06140773432094,
                    ],
                    &[[449.2820323027551, 580.0], [550.0, 400.0]],
                ),
            ),
            (
                "elbow joined",
                (
                    Mode::Orthogonal,
                    on(&a, None),
                    on(&b, None),
                    [300.0, 150.0, 200.0, 200.0],
                    &[
                        [300.0, 150.0],
                        [400.0, 150.0],
                        [400.0, 350.0],
                        [500.0, 350.0],
                    ],
                ),
            ),
            (
                "elbow turned",
                (
                    Mode::Orthogonal,
                    on(&c, None),
                    on(&d, None),
                    [400.0, 130.0, 300.0, 375.36],
                    &[[400.0, 505.36], [400.0, 130.0], [700.0, 130.0]],
                ),
            ),
            (
                "elbow half free",
                (
                    Mode::Orthogonal,
                    on(&e, Some([0.5, 0.0])),
                    free_end([700.0, 600.0]),
                    [170.0, 380.0, 530.0, 220.0],
                    &[
                        [170.0, 400.0],
                        [170.0, 380.0],
                        [700.0, 380.0],
                        [700.0, 600.0],
                    ],
                ),
            ),
            (
                "elbow free",
                (
                    Mode::Orthogonal,
                    free_end([100.0, 700.0]),
                    free_end([400.0, 650.0]),
                    [100.0, 650.0, 300.0, 50.0],
                    &[
                        [100.0, 700.0],
                        [250.0, 700.0],
                        [250.0, 650.0],
                        [400.0, 650.0],
                    ],
                ),
            ),
            (
                "elbow below",
                (
                    Mode::Orthogonal,
                    on(&a, Some([0.5, 1.0])),
                    on(&e, Some([0.5, 0.0])),
                    [170.0, 200.0, 30.0, 200.0],
                    &[
                        [200.0, 200.0],
                        [200.0, 300.0],
                        [170.0, 300.0],
                        [170.0, 400.0],
                    ],
                ),
            ),
            (
                "elbow overlapping",
                (
                    Mode::Orthogonal,
                    on(&a, None),
                    on(&f, None),
                    [200.0, 200.0, 20.0, 20.0],
                    &[[200.0, 200.0], [200.0, 220.0], [220.0, 220.0]],
                ),
            ),
        ];
        for (name, (mode, source, target, xywh, points)) in cases {
            let path = route(mode, &source, &target).unwrap();
            let bound = route_bound(mode, &path);
            let close = |a: f64, b: f64| (a - b).abs() <= 1e-9 * b.abs().max(1.0);
            assert!(
                bound.xywh().iter().zip(xywh).all(|(a, b)| close(*a, b)),
                "{name}: {:?}",
                bound.xywh()
            );
            let ats: Vec<V> = path.iter().map(|p| p.at).collect();
            assert!(
                ats.len() == points.len()
                    && ats
                        .iter()
                        .zip(points)
                        .all(|(a, b)| close(a[0], b[0]) && close(a[1], b[1])),
                "{name}: {ats:?}"
            );
        }
        let path = route(Mode::Curve, &on(&a, None), &on(&d, None)).unwrap();
        assert_eq!(path[0].out, [133.33333333333334, 8.164311994315689e-15]);
        assert_eq!(path[1].r#in, [-133.33333333333334, -8.164311994315689e-15]);
        let path = route(Mode::Curve, &on(&c, Some([1.0, 0.5])), &on(&b, None)).unwrap();
        assert!(
            (path[0].out[0] - 86.60254037844388).abs() < 1e-9
                && (path[0].out[1] - 50.0).abs() < 1e-9
        );
    }

    /// Where a label sits along each kind of route, against
    /// `getPointByOffsetDistance`'s helpers in node.
    #[test]
    fn labels_sit_where_the_editor_puts_them() {
        let close = |a: V, b: V| (a[0] - b[0]).abs() < 1e-9 && (a[1] - b[1]).abs() < 1e-9;
        let elbow =
            |points: &[V]| -> Vec<Point> { points.iter().map(|&at| Point::new(at)).collect() };
        let path = elbow(&[[400.0, 505.36], [400.0, 130.0], [700.0, 130.0]]);
        let bound = route_bound(Mode::Orthogonal, &path);
        assert!(close(
            point_at(Mode::Orthogonal, &path, 0.5, bound),
            [400.0, 167.68]
        ));
        let path = elbow(&[
            [300.0, 150.0],
            [400.0, 150.0],
            [400.0, 350.0],
            [500.0, 350.0],
        ]);
        assert!(close(
            point_at(Mode::Orthogonal, &path, 0.3, bound),
            [400.0, 170.0]
        ));
        let free = route(
            Mode::Curve,
            &free_end([0.0, 0.0]),
            &free_end([300.0, 100.0]),
        )
        .unwrap();
        let bound = route_bound(Mode::Curve, &free);
        assert!(close(
            point_at(Mode::Curve, &free, 0.3, bound),
            [115.19999999999999, 21.599999999999998]
        ));
        let b = rect(500.0, 300.0, 100.0, 100.0, 0.0);
        let c = rect(300.0, 500.0, 160.0, 80.0, 30.0);
        let turned = route(Mode::Curve, &on(&c, Some([1.0, 0.5])), &on(&b, None)).unwrap();
        let bound = route_bound(Mode::Curve, &turned);
        let at = point_at(Mode::Curve, &turned, 0.5, bound);
        assert!((at[0] - 532.1169687932941).abs() < 1e-9 && (at[1] - 546.25).abs() < 1e-9);
    }
}
