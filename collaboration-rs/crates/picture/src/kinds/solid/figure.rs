//! A solid card's drawing (`solid/figure.ts`): its parts at the stored turn
//! in parallel projection, fitted to the card by the outline as turned
//! (`'box'`, the card's fit; the editor's `'ball'` is not ported). Faces face
//! the viewer by their outward normals; a sharp edge is hidden only when
//! every face beside it faces away, a smooth one (a round side's) is drawn
//! only where it is the outline. Then the corners' names and the marks.

use std::collections::HashMap;
use std::f64::consts::PI;

use super::super::js;
use super::form::{
    At, Body, LengthAt, Mark, Measure, Part, Placed, Ref, Side, Style, placed_marks,
};
use super::measurement::Reading;
use super::mesh::{
    EPS, Flat, Shared, Solid, V2, V3, add, centre_of, cross, dot, edge_key, flat_of, length3, mul,
    place_on, plane_of, point_of, runs_inside, same_place, shared_surface, side_normal, sub, unit,
};

/// `Turn`: about the upright axis, then towards or away from the viewer, in
/// degrees.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Turn {
    pub depth: [f64; 2],
    pub pitch: f64,
    pub yaw: f64,
}

/// `HiddenEdges`: how edges behind the solid show.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Look {
    Dashed,
    Hidden,
    Shown,
}

const D: f64 = PI / 180.0;

/// `turned`: a point of the solid as the viewer sees it: x right, y up, z
/// towards them.
pub fn turned(
    p: V3,
    Turn {
        pitch,
        yaw,
        depth: [a, b],
    }: Turn,
) -> V3 {
    let cy = (yaw * D).cos();
    let sy = (yaw * D).sin();
    let x = p[0] * cy + p[2] * sy;
    let z = -p[0] * sy + p[2] * cy;
    let y = p[1];
    let cp = (pitch * D).cos();
    let sp = (pitch * D).sin();
    let (up, front) = (y * cp - z * sp, y * sp + z * cp);
    if a == 0.0 && b == 0.0 {
        return [x, up, front];
    }
    [
        x - a * front,
        up - b * front,
        (a * x + b * up + front) / (1.0 + a * a + b * b).sqrt(),
    ]
}

/// `unturned`: `turned` undone.
fn unturned(
    p: V3,
    Turn {
        pitch,
        yaw,
        depth: [a, b],
    }: Turn,
) -> V3 {
    let cp = (pitch * D).cos();
    let sp = (pitch * D).sin();
    let p = if a == 0.0 && b == 0.0 {
        p
    } else {
        let den = 1.0 + a * a + b * b;
        let z = (p[2] * den.sqrt() - a * p[0] - b * p[1]) / den;
        [p[0] + a * z, p[1] + b * z, z]
    };
    let y = p[1] * cp + p[2] * sp;
    let z = -p[1] * sp + p[2] * cp;
    let cy = (yaw * D).cos();
    let sy = (yaw * D).sin();
    [p[0] * cy - z * sy, y, p[0] * sy + z * cy]
}

/// Steps round a sphere's equator and over a dome's outline.
const EQUATOR: usize = 72;
const OUTLINE: usize = 48;

/// `outline(c, r, turn, true)`: a ball's outline as the viewer sees it, the
/// half over its middle's level (a hemisphere's dome).
fn outline(c: V3, r: f64, turn: Turn, half: bool) -> Vec<V3> {
    let right = unturned([1.0, 0.0, 0.0], turn);
    let (across, up) = if turn.depth == [0.0, 0.0] {
        (right, unturned([0.0, 1.0, 0.0], turn))
    } else {
        let across = unit(right);
        (across, cross(unturned([0.0, 0.0, 1.0], turn), across))
    };
    let (from, span, n) = if half {
        (up[1].atan2(across[1]) - PI / 2.0, PI, OUTLINE)
    } else {
        (0.0, 2.0 * PI, EQUATOR)
    };
    (0..=n)
        .map(|i| {
            let t = from + (span * i as f64) / n as f64;
            add(c, add(mul(across, r * t.cos()), mul(up, r * t.sin())))
        })
        .collect()
}

/// `||` on a number: `or` for zero or NaN.
fn or(value: f64, or: f64) -> f64 {
    if value == 0.0 || value.is_nan() {
        or
    } else {
        value
    }
}

/// `Projection`: the solid on the screen.
pub struct Projection<'s> {
    pub solid: &'s Solid,
    frame: [f64; 4],
    pub turn: Turn,
    pub centre: V2,
    pub points: Vec<V2>,
    /// Screen pixels per unit of size.
    pub scale: f64,
    /// Whether each mesh face faces the viewer (a face inside never does).
    pub shown: Vec<bool>,
    middle: V2,
    cx: f64,
    cy: f64,
}

impl Projection<'_> {
    fn to_screen(&self, [x, y, _]: V3) -> V2 {
        [
            self.cx + self.scale * (x - self.middle[0]),
            self.cy - self.scale * (y - self.middle[1]),
        ]
    }

    /// `onScreen`: a point of the solid, unturned, on the screen.
    pub fn on_screen(&self, p: V3) -> V2 {
        self.to_screen(turned(p, self.turn))
    }
}

/// `project` with the `'box'` fit: the solid fitted in `frame` (x, y, w, h)
/// by its outline as turned, `pad` left round it for names and lengths.
pub fn project(solid: &Solid, turn: Turn, [fx, fy, fw, fh]: [f64; 4], pad: f64) -> Projection<'_> {
    let seen: Vec<V3> = solid.vertices.iter().map(|&p| turned(p, turn)).collect();
    let room_w = fw - 2.0 * pad;
    let room_h = fh - 2.0 * pad;
    let mut reach = seen.clone();
    for shape in &solid.parts {
        if let Some(ball) = shape.ball {
            let [x, y, _] = seen[ball.centre];
            let [rx, ry] = turn.depth.map(|a| ball.r * a.hypot(1.0));
            reach.push([x - rx, y - ry, 0.0]);
            reach.push([x + rx, y + ry, 0.0]);
        }
        if let Some(dome) = shape.dome {
            for p in outline(solid.vertices[dome.centre], dome.r, turn, true) {
                reach.push(turned(p, turn));
            }
        }
    }
    let low = |k: usize| reach.iter().map(|p| p[k]).fold(f64::INFINITY, js::min);
    let high = |k: usize| reach.iter().map(|p| p[k]).fold(f64::NEG_INFINITY, js::max);
    let (x0, x1, y0, y1) = (low(0), high(0), low(1), high(1));
    let scale = js::min(room_w / or(x1 - x0, 1.0), room_h / or(y1 - y0, 1.0));
    let middle = [(x0 + x1) / 2.0, (y0 + y1) / 2.0];
    let scale = js::max(scale, 0.0);
    let mut projection = Projection {
        frame: [fx, fy, fw, fh],
        solid,
        turn,
        centre: [0.0; 2],
        points: Vec::new(),
        scale,
        shown: solid
            .faces
            .iter()
            .map(|face| !face.internal && turned(face.normal, turn)[2] > 1e-9)
            .collect(),
        middle,
        cx: fx + fw / 2.0,
        cy: fy + fh / 2.0,
    };
    projection.centre = projection.to_screen([0.0; 3]);
    projection.points = seen.iter().map(|&p| projection.to_screen(p)).collect();
    projection
}

/// `chain`: edges joined end to end, so a dashed rim of many short pieces
/// dashes as one line.
pub fn chain(pairs: &[[usize; 2]]) -> Vec<Vec<usize>> {
    let mut ends: HashMap<usize, Vec<usize>> = HashMap::new();
    for (k, pair) in pairs.iter().enumerate() {
        for v in pair {
            ends.entry(*v).or_default().push(k);
        }
    }
    let mut used = vec![false; pairs.len()];
    let mut runs = Vec::new();
    for (k, &[a, b]) in pairs.iter().enumerate() {
        if used[k] {
            continue;
        }
        used[k] = true;
        let mut run = vec![a, b];
        for last in [true, false] {
            let mut at = if last { run[run.len() - 1] } else { run[0] };
            while let Some(next) = ends
                .get(&at)
                .and_then(|list| list.iter().copied().find(|&j| !used[j]))
            {
                used[next] = true;
                let [p, q] = pairs[next];
                let other = if p == at { q } else { p };
                if last {
                    run.push(other);
                } else {
                    run.insert(0, other);
                }
                at = other;
            }
        }
        runs.push(run);
    }
    runs
}

/// `lineLook`: lying in a face it dashes while every such face faces away
/// (as do hidden edges), and so up a round side. Through the inside, or in a
/// face two parts share, it dashes with hidden edges dashed and is drawn
/// whole with them shown or hidden; out through the air beside a stacked
/// part it is drawn whole.
fn line_look(p: &Projection, look: Look, a: V3, b: V3) -> Option<Style> {
    let inside = || {
        if look == Look::Dashed && runs_inside(p.solid, a, b) {
            Some(Style::Dashed)
        } else {
            Some(Style::Solid)
        }
    };
    let away = match shared_surface(p.solid, a, b) {
        None => return inside(),
        Some(Shared::Side { angle, part }) => p.solid.parts[part]
            .side
            .is_some_and(|side| turned(side_normal(side, angle), p.turn)[2] <= 1e-9),
        Some(Shared::Flats(flats)) => {
            let outer: Vec<usize> = flats
                .iter()
                .map(|&index| p.solid.flats[index].face)
                .filter(|&face| !p.solid.faces[face].internal)
                .collect();
            if outer.is_empty() {
                return inside();
            }
            !outer.iter().any(|&face| p.shown[face])
        }
    };
    if !away || look == Look::Shown {
        Some(Style::Solid)
    } else if look == Look::Hidden {
        None
    } else {
        Some(Style::Dashed)
    }
}

/// A round part's outline line up its side, with its side of the screen
/// and the side's axis there.
struct Outline {
    line: [V2; 2],
    axis: V2,
    side: Side,
}

/// `sideOutlines`: a round part's outline lines up its side as the viewer
/// sees it, where the strips beside them face opposite ways; the leftmost
/// and the rightmost, as a stable sort by their x leaves them.
fn side_outlines(p: &Projection, part: Option<usize>) -> Vec<Outline> {
    let Some(shape) = part.and_then(|part| p.solid.parts.get(part)) else {
        return Vec::new();
    };
    let Some(side) = shape.side else {
        return Vec::new();
    };
    let lines: Vec<[V2; 2]> = shape
        .generators
        .iter()
        .filter(|&&[a, b]| {
            p.solid.edge(a, b).is_some_and(|edge| {
                edge.faces.len() == 2 && p.shown[edge.faces[0]] != p.shown[edge.faces[1]]
            })
        })
        .map(|&[a, b]| [p.points[a], p.points[b]])
        .collect();
    if lines.len() < 2 {
        return Vec::new();
    }
    let across = |line: &[V2; 2]| line[0][0] + line[1][0];
    let mut left = 0;
    let mut right = 0;
    for (i, line) in lines.iter().enumerate() {
        if across(line) < across(&lines[left]) {
            left = i;
        }
        if across(line) >= across(&lines[right]) {
            right = i;
        }
    }
    let axis = p.on_screen([0.0, (side.y0 + side.y1) / 2.0, 0.0]);
    vec![
        Outline {
            line: lines[left],
            axis,
            side: Side::Left,
        },
        Outline {
            line: lines[right],
            axis,
            side: Side::Right,
        },
    ]
}

/// `away`: `by` pixels out from `from` (the solid's middle on the screen);
/// straight down and right from a point on it.
fn away(from: V2, [x, y]: V2, by: f64) -> V2 {
    let dx = x - from[0];
    let dy = y - from[1];
    let m = js::hypot(dx, dy);
    if m < 1.0 {
        return [x + by * 0.7, y + by * 0.7];
    }
    [x + (dx / m) * by, y + (dy / m) * by]
}

/// `besideLine`: `by` pixels off a line's middle, on the side away from
/// `from`.
fn beside_line([a, b]: [V2; 2], from: V2, by: f64) -> V2 {
    let middle = [(a[0] + b[0]) / 2.0, (a[1] + b[1]) / 2.0];
    let length = js::hypot(b[0] - a[0], b[1] - a[1]);
    if length < 1.0 {
        return away(from, middle, by);
    }
    let mut normal = [-(b[1] - a[1]) / length, (b[0] - a[0]) / length];
    if normal[0] * (middle[0] - from[0]) + normal[1] * (middle[1] - from[1]) < 0.0 {
        normal = [-normal[0], -normal[1]];
    }
    [middle[0] + normal[0] * by, middle[1] + normal[1] * by]
}

const NAME_OUT: f64 = 15.0;
const LENGTH_OUT: f64 = 30.0;
const SEGMENT_OUT: f64 = 14.0;
const SIDE_OUT: f64 = 24.0;
/// A right angle's square, in pixels a side.
const SQUARE: f64 = 9.0;
/// An angle's arc, as a share of its shorter arm, and its label's distance.
const ARC_SHARE: f64 = 0.125;
const ANGLE_LABEL_OUT: f64 = 1.9;
const ARC_STEPS: usize = 16;

/// The projected span and plain label position for an edge.
fn length_edge(p: &Projection, part: Option<usize>, edge: [f64; 2]) -> Option<([V2; 2], V2, V2)> {
    let [a, b] = edge.map(|corner| {
        point_of(
            p.solid,
            &Ref {
                part,
                at: At::Corner(corner),
            },
        )
    });
    let (a, b) = (a?, b?);
    Some((
        [p.on_screen(a), p.on_screen(b)],
        p.centre,
        away(p.centre, p.on_screen(mul(add(a, b), 0.5)), LENGTH_OUT),
    ))
}

/// `planeBend`: perpendiculars in ABC and ABD from a common foot on AB, each
/// on its own point's side of the line.
fn plane_bend(a: V3, b: V3, c: V3, d: V3) -> Option<[V3; 3]> {
    let axis = sub(b, a);
    let span = length3(axis);
    if span < EPS {
        return None;
    }
    let project = |point| {
        let t = dot(sub(point, a), axis) / (span * span);
        let arm = sub(point, add(a, mul(axis, t)));
        (length3(arm) >= EPS).then_some((arm, t))
    };
    let (u, tu) = project(c)?;
    let (v, tv) = project(d)?;
    if length3(cross(unit(u), unit(v))) < EPS {
        return None;
    }
    let t = if (tu - tv).abs() < EPS && (0.0..=1.0).contains(&tu) && (0.0..=1.0).contains(&tv) {
        (tu + tv) / 2.0
    } else {
        0.5
    };
    let middle = add(a, mul(axis, t));
    let clip = |arm, foot: f64| {
        let scale = if (foot - t).abs() < EPS {
            1.0
        } else if foot > t {
            t / foot
        } else {
            (1.0 - t) / (1.0 - foot)
        };
        mul(arm, scale)
    };
    let first = clip(u, tu);
    let second = clip(v, tv);
    if length3(first) < EPS || length3(second) < EPS {
        return None;
    }
    Some([add(middle, first), middle, add(middle, second)])
}

/// `angleArc`: an angle at `v` between the arms to `a` and `b`, its arc and
/// its label's place.
fn angle_arc(
    p: &Projection,
    arc_scale: f64,
    label_distance: f64,
    v: V3,
    a: V3,
    b: V3,
) -> Option<(Vec<V2>, V2)> {
    let arm_a = sub(a, v);
    let arm_b = sub(b, v);
    if length3(arm_a) < EPS || length3(arm_b) < EPS {
        return None;
    }
    let u = unit(arm_a);
    let w = unit(arm_b);
    if length3(add(u, w)) < 1e-6 {
        return None;
    }
    let rho = arc_scale * ARC_SHARE * js::min(length3(arm_a), length3(arm_b));
    let arc = (0..=ARC_STEPS)
        .map(|i| {
            let t = i as f64 / ARC_STEPS as f64;
            p.on_screen(add(v, mul(unit(add(mul(u, 1.0 - t), mul(w, t))), rho)))
        })
        .collect();
    let at = p.on_screen(add(
        v,
        mul(unit(add(u, w)), rho * ANGLE_LABEL_OUT * label_distance),
    ));
    Some((arc, at))
}

/// `squareAt`: a right angle's square at `corner`, along the screen lines to
/// `a` and `b`.
fn square_at(corner: V2, a: V2, b: V2) -> Option<Vec<V2>> {
    let along = |to: V2| {
        let m = js::hypot(to[0] - corner[0], to[1] - corner[1]);
        if m < 1.0 {
            None
        } else {
            Some([(to[0] - corner[0]) / m, (to[1] - corner[1]) / m])
        }
    };
    let (u, w) = (along(a)?, along(b)?);
    Some(vec![
        [corner[0] + u[0] * SQUARE, corner[1] + u[1] * SQUARE],
        [
            corner[0] + (u[0] + w[0]) * SQUARE,
            corner[1] + (u[1] + w[1]) * SQUARE,
        ],
        [corner[0] + w[0] * SQUARE, corner[1] + w[1] * SQUARE],
    ])
}

/// `lineOnFace`: the line and face an angle stands on: the end on the
/// face's plane, the other end, and that end's foot dropped onto the plane
/// (near, far, foot).
fn line_on_face(solid: &Solid, [a, b]: [V3; 2], flat: &Flat) -> Option<(V3, V3, V3)> {
    let (normal, point) = plane_of(solid, flat);
    let (d0, d1) = (dot(sub(a, point), normal), dot(sub(b, point), normal));
    let on = (d0.abs() < EPS, d1.abs() < EPS);
    if on.0 == on.1 {
        return None;
    }
    let (near, far) = if on.0 { (a, b) } else { (b, a) };
    let foot = sub(far, mul(normal, if on.0 { d1 } else { d0 }));
    if same_place(foot, near) || place_on(solid, flat, foot).is_none() {
        return None;
    }
    Some((near, far, foot))
}

/// `sharedEdge`: two polygon faces' shared edge, by their vertices.
fn shared_edge(solid: &Solid, a: usize, b: usize) -> Option<[usize; 2]> {
    let (fa, fb) = (&solid.flats[a], &solid.flats[b]);
    if fa.radius.is_some() || fb.radius.is_some() || a == b {
        return None;
    }
    let n = fb.corners.len();
    for (i, &x) in fa.corners.iter().enumerate() {
        let y = fa.corners[(i + 1) % fa.corners.len()];
        let Some(j) = fb.corners.iter().position(|&c| c == x) else {
            continue;
        };
        if fb.corners[(j + 1) % n] == y || fb.corners[(j + n - 1) % n] == y {
            return Some([x, y]);
        }
    }
    None
}

/// `facesBend`: the angle between two faces along their shared edge: from
/// its middle, a line in each face square to the edge, as far as the face
/// reaches that way (arms, middle).
fn faces_bend(solid: &Solid, a: usize, b: usize) -> Option<([V3; 2], V3)> {
    let edge = shared_edge(solid, a, b);
    let [na, nb] = [a, b].map(|flat| solid.faces[solid.flats[flat].face].normal);
    let edge = edge?;
    if length3(cross(na, nb)) < EPS {
        return None;
    }
    let [p, q] = edge.map(|id| solid.vertices[id]);
    let middle = mul(add(p, q), 0.5);
    let along = unit(sub(q, p));
    let arm = |flat: &Flat| {
        let normal = solid.faces[flat.face].normal;
        let mut into = unit(cross(normal, along));
        let centre = solid.vertices[flat.centre];
        if dot(sub(centre, middle), into) < 0.0 {
            into = mul(into, -1.0);
        }
        // It leaves the face where it first crosses another of its sides.
        let n = flat.corners.len();
        let reach = (0..n)
            .filter_map(|k| {
                let [x, y] = [flat.corners[k], flat.corners[(k + 1) % n]]
                    .map(|corner| sub(solid.vertices[corner], middle));
                let (sx, sy) = (dot(x, along), dot(y, along));
                if sx * sy > 0.0 || sx == sy {
                    return None;
                }
                let far = dot(x, into) + (sx / (sx - sy)) * dot(sub(y, x), into);
                (far > EPS).then_some(far)
            })
            .fold(f64::INFINITY, js::min);
        add(middle, mul(into, reach))
    };
    Some(([arm(&solid.flats[a]), arm(&solid.flats[b])], middle))
}

/// Keep ticks centred and move chevrons along the canonical direction so
/// reversing the two endpoints leaves both sets of marks in the same place.
fn segment_marks([[x, y], [a, b]]: [V2; 2], parallel: u8, ticks: u8) -> Vec<Vec<V2>> {
    let dx = a - x;
    let dy = b - y;
    let length = dx.hypot(dy);
    if length < EPS {
        return Vec::new();
    }
    let by = if dx < 0.0 || (dx == 0.0 && dy < 0.0) {
        -length
    } else {
        length
    };
    let (u, v) = (dx / by, dy / by);
    let at = |along: f64, across: f64| {
        [
            (x + a) / 2.0 + along * u - across * v,
            (y + b) / 2.0 + along * v + across * u,
        ]
    };
    let mut marks = Vec::new();
    let room = (12.0 + 6.0 * f64::from(parallel)) * if ticks > 0 { 2.0 } else { 1.0 };
    if length >= room {
        let offset = if ticks > 0 { 0.15 * length } else { 0.0 };
        for i in 0..parallel {
            let shift = offset + 6.0 * (f64::from(i) - f64::from(parallel - 1) / 2.0);
            marks.push(vec![
                at(shift - 3.0, -5.0),
                at(shift + 3.0, 0.0),
                at(shift - 3.0, 5.0),
            ]);
        }
    }
    if length >= 6.0 + 5.0 * f64::from(ticks) {
        for i in 0..ticks {
            let shift = 5.0 * (f64::from(i) - f64::from(ticks - 1) / 2.0);
            marks.push(vec![at(shift, -5.0), at(shift, 5.0)]);
        }
    }
    marks
}

/// `trimEdges`: split a mesh run only at overlaps with a styled segment,
/// including partial overlaps and edges that coincide after projection.
fn trim_edges(runs: Vec<Vec<V2>>, cuts: &[[V2; 2]]) -> Vec<Vec<V2>> {
    if cuts.is_empty() {
        return runs;
    }
    let mut pieces = Vec::new();
    let mut gaps = Vec::new();
    for run in runs {
        let mut piece = vec![run[0]];
        for pair in run.windows(2) {
            let [x, y] = pair[0];
            let (dx, dy) = (pair[1][0] - x, pair[1][1] - y);
            let length = dx.hypot(dy);
            if length < EPS {
                continue;
            }
            let (u, v) = (dx / length, dy / length);
            gaps.clear();
            for &[[a, b], [c, d]] in cuts {
                if ((a - x) * v - (b - y) * u).abs() > EPS
                    || ((c - x) * v - (d - y) * u).abs() > EPS
                {
                    continue;
                }
                let (s, t) = ((a - x) * u + (b - y) * v, (c - x) * u + (d - y) * v);
                let (start, end) = (s.min(t).max(0.0), s.max(t).min(length));
                if end - start > EPS {
                    gaps.push((start, end));
                }
            }
            gaps.sort_unstable_by(|a, b| a.0.total_cmp(&b.0));
            let at = |distance: f64| [x + distance * u, y + distance * v];
            let mut cursor = 0.0;
            for &(start, end) in &gaps {
                if end <= cursor {
                    continue;
                }
                if start > cursor + EPS {
                    piece.push(at(start));
                }
                if piece.len() > 1 {
                    pieces.push(piece);
                }
                piece = vec![at(end)];
                cursor = end;
            }
            if cursor < length - EPS {
                piece.push(pair[1]);
            }
        }
        if piece.len() > 1 {
            pieces.push(piece);
        }
    }
    pieces
}

/// `FigureLine`.
#[derive(Clone, Debug, PartialEq)]
pub struct FigureLine {
    pub style: Style,
    pub weight: u8,
    pub line: Vec<V2>,
}

/// A label's place and text.
#[derive(Clone, Debug, PartialEq)]
pub struct Label {
    pub size: Option<f64>,
    pub at: V2,
    pub text: String,
}

/// A drawn mark's kind, for its label's font.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MarkKind {
    Name,
    Section,
    SectionLabel,
    Text,
    Shade,
    Point,
    Segment,
    Angle,
    LineFace,
    FaceAngle,
    Length,
}

/// `FigureMark`.
#[derive(Clone, Debug, PartialEq)]
pub struct FigureMark {
    pub shade: Vec<V2>,
    pub arc: Option<Vec<V2>>,
    pub dot: Option<V2>,
    pub id: String,
    pub label: Option<Label>,
    pub lines: Vec<FigureLine>,
    pub squares: Vec<Vec<V2>>,
    pub chevrons: Vec<Vec<V2>>,
    pub kind: MarkKind,
}

impl FigureMark {
    fn new(id: &str, kind: MarkKind) -> FigureMark {
        FigureMark {
            shade: Vec::new(),
            arc: None,
            dot: None,
            id: id.to_owned(),
            label: None,
            lines: Vec::new(),
            squares: Vec::new(),
            chevrons: Vec::new(),
            kind,
        }
    }
}

/// `Figure`: what is drawn, on the screen.
#[derive(Clone, Debug, PartialEq)]
pub struct Figure {
    pub circle: Option<(V2, f64)>,
    pub dots: Vec<V2>,
    pub discarded: Vec<Vec<V2>>,
    pub edges: Vec<Vec<V2>>,
    pub hidden: Vec<Vec<V2>>,
    pub marks: Vec<FigureMark>,
    pub names: Vec<Label>,
}

/// `pointsOf`: each point a mark stands on.
fn points_of(body: &Body<Ref<Option<usize>>>) -> Vec<&Ref<Option<usize>>> {
    match body {
        Body::Point { at, .. } => vec![at],
        Body::Segment { from, to, .. } => vec![from, to],
        Body::PlaneAngle { at, .. } => at.iter().collect(),
        Body::Angle { at, .. } => at.iter().collect(),
        Body::LineFace { line, .. } => line.iter().collect(),
        _ => Vec::new(),
    }
}

/// `isCentre`: whether a point is a flat face's ready-made centre.
fn is_centre(solid: &Solid, r: &Ref<Option<usize>>) -> bool {
    let At::Spot(face, u, v) = r.at else {
        return false;
    };
    let Some(flat) = flat_of(solid, r.part, face) else {
        return false;
    };
    let (cu, cv) = centre_of(&solid.flats[flat]);
    (u - cu).abs() < EPS && (v - cv).abs() < EPS
}

/// A label's text when it has one (`mark.text` truthy).
fn shown_text(text: &Option<String>) -> Option<&String> {
    text.as_ref().filter(|text| !text.is_empty())
}

fn clear_of_edges<'a>(runs: impl Iterator<Item = &'a [V2]>, [x, y]: V2, w: f64, h: f64) -> bool {
    for run in runs {
        for pair in run.windows(2) {
            let [ax, ay] = pair[0];
            let [bx, by] = pair[1];
            if ax.min(bx) > x + w || ax.max(bx) < x - w || ay.min(by) > y + h || ay.max(by) < y - h
            {
                continue;
            }
            let dx = bx - ax;
            let dy = by - ay;
            if ((x - ax) * dy - (y - ay) * dx).abs() <= w * dy.abs() + h * dx.abs() {
                return false;
            }
        }
    }

    true
}

// Same candidates and UTF-16 width estimate as namePlace.
fn name_place(
    names: &[Label],
    runs: [&[Vec<V2>]; 2],
    at: V2,
    anchor: V2,
    text: &str,
    size: f64,
) -> Option<V2> {
    let ratio = size / 14.0;
    let w = 2.0 + 5.0 * text.encode_utf16().count() as f64 * ratio;
    let free = |[x, y]: V2| {
        if !clear_of_edges(
            runs.into_iter().flatten().map(Vec::as_slice),
            [x, y],
            w,
            2.0 + size / 2.0,
        ) {
            return false;
        }
        names.iter().all(|other| {
            let other_size = other.size.unwrap_or(14.0);
            (y - other.at[1]).abs() >= 2.0 + (size + other_size) / 2.0
                || (x - other.at[0]).abs()
                    >= w + 2.0
                        + 5.0 * other.text.encode_utf16().count() as f64 * (other_size / 14.0)
        })
    };
    if free(at) {
        return Some(at);
    }
    for (dx, dy) in [
        (1, -1),
        (-1, -1),
        (1, 1),
        (-1, 1),
        (0, -1),
        (0, 1),
        (1, 0),
        (-1, 0),
    ] {
        let next = [
            anchor[0] + f64::from(dx) * NAME_OUT * ratio,
            anchor[1] + f64::from(dy) * NAME_OUT * ratio,
        ];
        if free(next) {
            return Some(next);
        }
    }
    None
}

fn within_card([fx, fy, fw, fh]: [f64; 4], [x, y]: V2, w: f64, ratio: f64) -> V2 {
    let within = |value: f64, origin: f64, size: f64, pad: f64| {
        if size < 2.0 * pad {
            origin + size / 2.0
        } else {
            value.clamp(origin + pad, origin + size - pad)
        }
    };
    [within(x, fx, fw, w), within(y, fy, fh, 11.0 * ratio)]
}

fn half_width(text: &str, ratio: f64) -> f64 {
    2.0 + 4.0 * text.encode_utf16().count() as f64 * ratio
}

fn manual_position(frame: [f64; 4], [x, y]: V2, [dx, dy]: V2, text: &str, size: f64) -> V2 {
    let ratio = size / 13.0;
    within_card(frame, [x + dx, y + dy], half_width(text, ratio), ratio)
}

/// End the leader just outside the caption, including after a resize.
fn leader_line(anchor: V2, [x, y]: V2, text: &str, ratio: f64) -> Option<FigureLine> {
    let (dx, dy) = (x - anchor[0], y - anchor[1]);
    let f = ((half_width(text, ratio) + 1.0) / dx.abs()).min(10.0 * ratio / dy.abs());
    (f < 1.0).then(|| FigureLine {
        line: vec![anchor, [x - dx * f, y - dy * f]],
        style: Style::Solid,
        weight: 1,
    })
}

struct LabelSpace<'a> {
    offset: Option<V2>,
    size: Option<f64>,
    p: &'a Projection<'a>,
    runs: [&'a [Vec<V2>]; 3],
    names: &'a [Label],
    previous: &'a [FigureMark],
}

impl LabelSpace<'_> {
    fn position(&self, anchor: V2, text: &str, base: f64) -> V2 {
        self.offset.map_or(anchor, |d| {
            manual_position(self.p.frame, anchor, d, text, self.size.unwrap_or(base))
        })
    }
    fn annotate(
        &self,
        mark: &mut FigureMark,
        reading: Reading,
        custom: Option<&str>,
        outline: Option<&[V2]>,
    ) {
        let p = self.p;
        let text = custom.map_or_else(|| reading.text(), str::to_owned);
        let mut span = reading.line;
        if matches!(reading.kind, Measure::Radius | Measure::Diameter) {
            let axis = cross(reading.normal, unturned([0., 0., 1.], p.turn));
            let mut axis = if length3(axis) < EPS {
                unit(unturned([1., 0., 0.], p.turn))
            } else {
                unit(axis)
            };
            if turned(axis, p.turn)[0] < 0.0 {
                axis = mul(axis, -1.0);
            }
            let (start, delta) = if reading.kind == Measure::Radius {
                (reading.centre, mul(axis, reading.value))
            } else {
                let delta = mul(axis, reading.value / 2.0);
                (sub(reading.centre, delta), delta)
            };
            span = Some([start, add(reading.centre, delta)]);
        }
        let anchor = if let Some(span) = span {
            let [a, b] = span.map(|q| p.on_screen(q));
            mark.lines.push(FigureLine {
                line: vec![a, b],
                style: if reading.kind == Measure::Distance {
                    Style::Dashed
                } else {
                    Style::Solid
                },
                weight: 1,
            });
            [(a[0] + b[0]) / 2.0, (a[1] + b[1]) / 2.0]
        } else {
            p.on_screen(reading.centre)
        };
        self.place(mark, anchor, text, span.is_some(), outline);
    }

    fn place(
        &self,
        mark: &mut FigureMark,
        anchor: V2,
        text: String,
        has_span: bool,
        outline: Option<&[V2]>,
    ) {
        let ratio = self.size.unwrap_or(13.0) / 13.0;
        let w = half_width(&text, ratio);
        let candidate = |dx: f64, dy: f64| {
            within_card(self.p.frame, [anchor[0] + dx, anchor[1] + dy], w, ratio)
        };
        let free = |&at: &V2| {
            let others = self
                .previous
                .iter()
                .filter(|m| {
                    matches!(
                        m.kind,
                        MarkKind::Section | MarkKind::SectionLabel | MarkKind::Text
                    )
                })
                .filter_map(|m| m.label.as_ref());
            self.names.iter().chain(others).all(|other| {
                let factor = other.size.unwrap_or(13.0) / 13.0;
                (at[1] - other.at[1]).abs() >= 8.0 * (ratio + factor)
                    || (at[0] - other.at[0]).abs() >= w + half_width(&other.text, factor)
            }) && clear_of_edges(
                self.runs
                    .into_iter()
                    .flatten()
                    .map(Vec::as_slice)
                    .chain(outline)
                    .chain(mark.lines.iter().map(|line| line.line.as_slice())),
                at,
                w,
                9.0 * ratio,
            )
        };
        let positions = [15.0, 30.0, 45.0, 60.0, 75.0, 90.0]
            .into_iter()
            .flat_map(|d| {
                let x = w + d;
                [
                    (0.0, -d),
                    (0.0, d),
                    (x, 0.0),
                    (-x, 0.0),
                    (x, -d),
                    (-x, -d),
                    (x, d),
                    (-x, d),
                ]
            });
        let at = if let Some([dx, dy]) = self.offset {
            candidate(dx, dy)
        } else {
            std::iter::once((0.0, 0.0))
                .chain(positions)
                .map(|(dx, dy)| candidate(dx, dy))
                .find(free)
                .unwrap_or_else(|| candidate(0.0, if has_span { -15.0 } else { 0.0 }))
        };
        if js::hypot(at[0] - anchor[0], at[1] - anchor[1]) > 28.0 {
            mark.lines.extend(leader_line(anchor, at, &text, ratio));
        }
        mark.label = Some(Label {
            at,
            text,
            size: self.size,
        });
    }
}

/// `figureOf`: the solid and the marks made on its parts as they are.
fn figure_of(p: &Projection, form: &[Part], look: Look, marks: Vec<Placed>) -> Figure {
    let solid = p.solid;
    let mut edges: Vec<Vec<V2>> = Vec::new();
    let mut hidden: Vec<Vec<V2>> = Vec::new();
    let mut circle = None;
    let mut dots: Vec<V2> = Vec::new();

    let masks = (form[0].kind == super::form::Kind::Surface && look != Look::Shown)
        .then(|| super::surface::occluders(solid, unturned([0.0, 0.0, 1.0], p.turn)));
    let split = |a, b, weight| {
        let at = |t| p.on_screen(super::mesh::lerp(a, b, t));
        super::surface::spans(masks.as_deref().unwrap_or_default(), a, b)
            .into_iter()
            .filter_map(|(lo, hi, back)| {
                if back && look == Look::Hidden {
                    return None;
                }
                Some(FigureLine {
                    line: vec![at(lo), at(hi)],
                    style: if back { Style::Dashed } else { Style::Solid },
                    weight,
                })
            })
            .collect::<Vec<_>>()
    };
    // A marked line: split by the faces in front of it on a custom solid,
    // else one stroke by the faces it lies in.
    let strokes = |a: V3, b: V3| {
        if masks.is_some() {
            return split(a, b, 2);
        }
        line_look(p, look, a, b)
            .map(|style| FigureLine {
                style,
                weight: 2,
                line: vec![p.on_screen(a), p.on_screen(b)],
            })
            .into_iter()
            .collect()
    };
    let mut ahead: Vec<[usize; 2]> = Vec::new();
    let mut behind: Vec<[usize; 2]> = Vec::new();
    let net = form[0].surface.as_ref().and_then(|s| s.net.as_ref());
    for edge in &solid.edges {
        if net.is_some_and(|n| n.flat) && edge.faces.len() == 2 {
            hidden.push(vec![p.points[edge.a], p.points[edge.b]]);
            continue;
        }
        if edge.faces.is_empty() {
            continue;
        }
        if masks.is_some() {
            for part in split(solid.vertices[edge.a], solid.vertices[edge.b], 2) {
                if part.style == Style::Dashed {
                    hidden.push(part.line)
                } else {
                    edges.push(part.line)
                }
            }
            continue;
        }
        if solid.smooth.contains(&edge_key(edge.a, edge.b)) {
            if edge.faces.len() == 2 && p.shown[edge.faces[0]] != p.shown[edge.faces[1]] {
                ahead.push([edge.a, edge.b]);
            }
            continue;
        }
        if edge.faces.iter().any(|&f| p.shown[f]) || look == Look::Shown {
            ahead.push([edge.a, edge.b]);
        } else if look == Look::Dashed {
            behind.push([edge.a, edge.b]);
        }
    }
    let lines = |pairs: &[[usize; 2]]| -> Vec<Vec<V2>> {
        chain(pairs)
            .into_iter()
            .map(|run| run.into_iter().map(|i| p.points[i]).collect())
            .collect()
    };
    edges.extend(lines(&ahead));
    hidden.extend(lines(&behind));

    for shape in &solid.parts {
        // A dome's centre shows a dot only when a mark uses it.
        if let Some(dome) = shape.dome {
            edges.push(
                outline(solid.vertices[dome.centre], dome.r, p.turn, true)
                    .into_iter()
                    .map(|q| p.on_screen(q))
                    .collect(),
            );
        }
        let Some(ball) = shape.ball else { continue };
        let c = solid.vertices[ball.centre];
        if p.turn.depth == [0.0, 0.0] {
            circle = Some((p.on_screen(c), ball.r * p.scale));
        } else {
            edges.push(
                outline(c, ball.r, p.turn, false)
                    .into_iter()
                    .map(|q| p.on_screen(q))
                    .collect(),
            );
        }
        // The equator in runs on either side, each one line so its dashes
        // run on.
        let mut run: Vec<V2> = Vec::new();
        let mut front: Option<bool> = None;
        let mut close = |run: Vec<V2>, front: Option<bool>| {
            if run.len() < 2 {
                return;
            }
            if front == Some(true) {
                edges.push(run);
            } else if look == Look::Dashed {
                hidden.push(run);
            }
        };
        let at = |i: usize| -> V3 {
            let t = (i as f64 / EQUATOR as f64) * PI * 2.0;
            add(c, [ball.r * t.cos(), 0.0, ball.r * t.sin()])
        };
        for i in 0..EQUATOR {
            let (a, b) = (at(i), at(i + 1));
            let facing = turned(sub(a, c), p.turn)[2] + turned(sub(b, c), p.turn)[2] >= 0.0
                || look == Look::Shown;
            if Some(facing) != front {
                close(std::mem::take(&mut run), front);
                run = vec![p.on_screen(a)];
                front = Some(facing);
            }
            run.push(p.on_screen(b));
        }
        close(run, front);
    }

    // A corner's latest name mark, of those its parts keep.
    let mut drawn: Vec<FigureMark> = Vec::new();
    let mut names: Vec<Label> = Vec::new();
    let mut net_anchors = Vec::<V2>::new();
    for corner in &solid.corners {
        let renamed = marks.iter().rev().find_map(|mark| match &mark.body {
            Body::Name {
                at:
                    Ref {
                        part,
                        at: At::Corner(at),
                    },
                text,
                leader,
            } if *part == Some(corner.part) && *at == corner.corner as f64 => {
                Some((text, mark, *leader))
            }
            _ => None,
        });
        let size = renamed.and_then(|(_, m, _)| m.size);
        let text = match renamed.map(|(text, _, _)| text) {
            Some(Some(text)) => text.clone(),
            _ => net.and_then(|n| n.labels.as_ref()).map_or_else(
                || corner.letter.to_owned(),
                |labels| labels[corner.corner].to_string(),
            ),
        };
        if text.is_empty() {
            continue;
        }
        let [x, y] = p.points[corner.vertex];
        let at = if solid.parts[corner.part].kind == super::form::Kind::Sphere {
            [x + 12.0, y - 10.0]
        } else {
            away(p.centre, [x, y], NAME_OUT)
        };
        if net.is_some()
            && renamed.is_none()
            && net_anchors
                .iter()
                .any(|&[a, b]| (x - a).hypot(y - b) < 16.0)
        {
            continue;
        }
        let position = if let Some(d) = renamed.and_then(|(_, m, _)| m.label_offset) {
            Some(manual_position(
                p.frame,
                [x, y],
                d,
                &text,
                size.unwrap_or(14.0),
            ))
        } else {
            name_place(
                &names,
                [&edges, &hidden],
                at,
                [x, y],
                &text,
                size.unwrap_or(14.0),
            )
        };
        if net.is_some() {
            if renamed.is_none() && position.is_none() {
                continue;
            }
            net_anchors.push([x, y]);
        }
        let at = position.unwrap_or(at);
        if let Some((_, mark, true)) = renamed
            && let Some(line) = leader_line([x, y], at, &text, size.unwrap_or(14.0) / 13.0)
        {
            drawn.push(FigureMark {
                lines: vec![line],
                ..FigureMark::new(&mark.id, MarkKind::Name)
            });
        }
        names.push(Label { at, size, text });
    }

    // Ready-made centres the marks stand on, as dots (a placed point has
    // its own).
    let mut placed: Vec<Option<V3>> = marks
        .iter()
        .filter_map(|mark| match &mark.body {
            Body::Point { at, .. } => Some(point_of(solid, at)),
            _ => None,
        })
        .collect();
    for mark in &marks {
        if matches!(mark.body, Body::Point { .. }) {
            continue;
        }
        for r in points_of(&mark.body) {
            if !is_centre(solid, r) {
                continue;
            }
            let Some(at) = point_of(solid, r) else {
                continue;
            };
            if !placed.iter().flatten().any(|&one| same_place(one, at)) {
                placed.push(Some(at));
                dots.push(p.on_screen(at));
            }
        }
    }

    let mut cuts = Vec::new();
    let mut drawn_segments: Vec<(&str, [V3; 2])> = Vec::new();
    for mark in &marks {
        if let Body::Segment { from, to, .. } = &mark.body
            && let (Some(from), Some(to)) = (point_of(solid, from), point_of(solid, to))
            && !same_place(from, to)
        {
            match drawn_segments.iter_mut().find(|(id, _)| *id == mark.id) {
                Some(held) => held.1 = [from, to],
                None => drawn_segments.push((&mark.id, [from, to])),
            }
        }
    }
    let segment = |id: &str| {
        drawn_segments
            .iter()
            .find(|(held, _)| *held == id)
            .map(|(_, line)| *line)
    };

    // Keep strokes already supplied by an edge or explicit segment.
    let angle_arm = |v: V3, end: V3| {
        let covers = |a: V3, b: V3| {
            let along = sub(b, a);
            let size = length3(along);
            let on = |q| {
                length3(cross(along, sub(q, a))) <= EPS * size && dot(sub(q, a), sub(q, b)) <= EPS
            };
            size > EPS && on(v) && on(end)
        };
        if drawn_segments.iter().any(|(_, [a, b])| covers(*a, *b))
            || solid.edges.iter().any(|edge| {
                !edge.faces.is_empty() && covers(solid.vertices[edge.a], solid.vertices[edge.b])
            })
        {
            return Vec::new();
        }
        strokes(v, end)
    };

    // A segment's right angles: at an end where it stands square on a face
    // it does not lie in, against another segment from there lying in that
    // face, or (a height through the inside, at its last end) against the
    // face's line best seen.
    let right_angles = |id: &str, [from, to]: [V3; 2]| {
        let mut squares = Vec::new();
        let inside = shared_surface(solid, from, to).is_none();
        for (last, (end, other)) in [(from, to), (to, from)].into_iter().enumerate() {
            let along = unit(sub(other, end));
            for flat in &solid.flats {
                if solid.faces[flat.face].internal || place_on(solid, flat, end).is_none() {
                    continue;
                }
                let (normal, _) = plane_of(solid, flat);
                if dot(along, normal).abs() < 1.0 - 1e-6 {
                    continue;
                }
                let mut arm: Option<V3> = None;
                for (held, [a, b]) in &drawn_segments {
                    if *held == id {
                        continue;
                    }
                    let far = if same_place(*a, end) {
                        Some(*b)
                    } else if same_place(*b, end) {
                        Some(*a)
                    } else {
                        None
                    };
                    if let Some(far) = far
                        && place_on(solid, flat, far).is_some()
                    {
                        arm = Some(far);
                    }
                }
                if arm.is_none() && inside && last == 1 {
                    arm = Some(best_seen(p, flat, end, other));
                }
                if let Some(square) = arm.and_then(|arm| {
                    square_at(p.on_screen(end), p.on_screen(other), p.on_screen(arm))
                }) {
                    squares.push(square);
                }
            }
        }
        squares
    };

    // The sphere outline is a separate circle, outside both edge lists.
    // Approximate it only for the label collision test.
    let rim = circle
        .filter(|_| {
            marks.iter().any(|m| {
                matches!(
                    m.body,
                    Body::Section {
                        measure: Some(_),
                        ..
                    } | Body::Text { .. }
                )
            })
        })
        .map(|([x, y], r)| {
            (0..=EQUATOR)
                .map(|i| {
                    let a = 2.0 * PI * (i as f64) / EQUATOR as f64;
                    [x + r * a.cos(), y + r * a.sin()]
                })
                .collect::<Vec<_>>()
        });
    let corner_count = names.len();
    for Placed {
        id,
        body,
        size,
        label_offset,
        arc_scale,
        label_distance,
    } in &marks
    {
        let size = *size;
        let space = LabelSpace {
            offset: *label_offset,
            size,
            p,
            runs: [&edges, &hidden, rim.as_slice()],
            names: &names[..corner_count],
            previous: &drawn,
        };
        match body {
            Body::Text { at, text } => {
                let mut mark = FigureMark::new(id, MarkKind::Text);
                if let At::Free([x, y]) = at.at {
                    let [fx, fy, fw, fh] = p.frame;
                    let ratio = size.unwrap_or(13.0) / 13.0;
                    let at = within_card(
                        p.frame,
                        [fx + fw * x, fy + fh * y],
                        half_width(text, ratio),
                        ratio,
                    );
                    mark.label = Some(Label {
                        size,
                        at,
                        text: text.clone(),
                    });
                } else if let Some(q) = point_of(solid, at) {
                    space.place(&mut mark, p.on_screen(q), text.clone(), false, None);
                } else {
                    continue;
                }
                drawn.push(mark);
            }
            Body::Section {
                at,
                shaded,
                measure,
                text,
            } => {
                let (Some(part), At::Section { t, tilt, bearing }) = (at.part, at.at.clone())
                else {
                    continue;
                };
                let (points, reading) =
                    super::round_section::section(solid, part, t, tilt, bearing, *measure);
                if points.len() < 3 {
                    continue;
                }
                let mut line = Vec::with_capacity(points.len() + 1);
                line.extend(points.into_iter().map(|q| p.on_screen(q)));
                let mut mark = FigureMark::new(id, MarkKind::Section);
                if *shaded {
                    mark.shade = line.clone();
                }
                line.push(line[0]);
                mark.lines.push(FigureLine {
                    line,
                    style: Style::Solid,
                    weight: 3,
                });
                if let Some(reading) = reading {
                    space.annotate(&mut mark, reading, text.as_deref(), None);
                }
                drawn.push(mark);
            }
            Body::SectionLabel { at, base, text } => {
                let Some(points) = at
                    .iter()
                    .map(|r| point_of(solid, r))
                    .collect::<Option<Vec<_>>>()
                else {
                    continue;
                };
                let face = if let Some(base) = base {
                    let Some(i) = flat_of(solid, at[0].part, *base) else {
                        continue;
                    };
                    Some(
                        solid.flats[i]
                            .corners
                            .iter()
                            .map(|&k| solid.vertices[k])
                            .collect::<Vec<_>>(),
                    )
                } else {
                    None
                };
                let Some(reading) = super::measurement::polygon(&points, face.as_deref()) else {
                    continue;
                };
                let mut mark = FigureMark::new(id, MarkKind::SectionLabel);
                let outline: Vec<_> = points
                    .iter()
                    .chain(&points[..1])
                    .map(|&q| p.on_screen(q))
                    .collect();
                space.annotate(&mut mark, reading, text.as_deref(), Some(&outline));
                drawn.push(mark);
            }
            Body::Shade { at } => {
                if let Some(points) = at
                    .iter()
                    .map(|r| point_of(solid, r))
                    .collect::<Option<Vec<_>>>()
                    && super::surface::convex(&points)
                {
                    let mut mark = FigureMark::new(id, MarkKind::Shade);
                    mark.shade = points.into_iter().map(|q| p.on_screen(q)).collect();
                    drawn.push(mark);
                }
            }
            Body::Point { at, text, leader } => {
                let Some(at) = point_of(solid, at) else {
                    continue;
                };
                let screen = p.on_screen(at);
                let mut mark = FigureMark::new(id, MarkKind::Point);
                mark.dot = Some(screen);
                if let Some(text) = shown_text(text) {
                    let label = away(p.centre, screen, NAME_OUT);
                    let at = if label_offset.is_some() {
                        space.position(screen, text, 14.0)
                    } else {
                        name_place(
                            &names,
                            [&edges, &hidden],
                            label,
                            screen,
                            text,
                            size.unwrap_or(14.0),
                        )
                        .unwrap_or(label)
                    };
                    if *leader {
                        mark.lines.extend(leader_line(
                            screen,
                            at,
                            text,
                            size.unwrap_or(14.0) / 13.0,
                        ));
                    }
                    names.push(Label {
                        size,
                        at,
                        text: text.clone(),
                    });
                }
                drawn.push(mark);
            }
            Body::Segment { pen, .. } => {
                let Some(line) = segment(id) else { continue };
                let screen = line.map(|q| p.on_screen(q));
                let lines = if masks.is_some() && pen.style.is_none() {
                    split(line[0], line[1], pen.weight)
                } else {
                    pen.style
                        .or_else(|| line_look(p, look, line[0], line[1]))
                        .into_iter()
                        .map(|style| FigureLine {
                            style,
                            weight: pen.weight,
                            line: screen.to_vec(),
                        })
                        .collect()
                };
                let visible = !lines.is_empty();
                if visible && (pen.style.is_some() || pen.weight != 2) {
                    cuts.push(screen);
                }
                let mut span = None;
                let mut longest = 0.0;
                if pen.parallel > 0 || pen.ticks > 0 {
                    for piece in &lines {
                        if masks.is_some() && pen.style.is_none() && piece.style != Style::Solid {
                            continue;
                        }
                        let [[x, y], [u, v]] = [piece.line[0], piece.line[1]];
                        let size = (x - u).powi(2) + (y - v).powi(2);
                        if size > longest + EPS {
                            longest = size;
                            span = Some([piece.line[0], piece.line[1]]);
                        }
                    }
                }
                drawn.push(FigureMark {
                    lines,
                    chevrons: span
                        .map(|line| segment_marks(line, pen.parallel, pen.ticks))
                        .unwrap_or_default(),
                    squares: right_angles(id, line),
                    ..FigureMark::new(id, MarkKind::Segment)
                });
            }
            Body::Angle { text, .. } | Body::PlaneAngle { text, .. } => {
                let mut lines = Vec::new();
                let [a, v, b] = match body {
                    Body::PlaneAngle { at, .. } => {
                        let [Some(a), Some(b), Some(c), Some(d)] =
                            at.each_ref().map(|r| point_of(solid, r))
                        else {
                            continue;
                        };
                        let Some(bend) = plane_bend(a, b, c, d) else {
                            continue;
                        };
                        lines = angle_arm(a, b);
                        bend
                    }
                    Body::Angle { at, .. } => {
                        let [Some(a), Some(v), Some(b)] = at.each_ref().map(|r| point_of(solid, r))
                        else {
                            continue;
                        };
                        [a, v, b]
                    }
                    _ => unreachable!(),
                };
                lines.extend(angle_arm(v, a));
                lines.extend(angle_arm(v, b));
                let Some((arc, label)) = angle_arc(p, *arc_scale, *label_distance, v, a, b) else {
                    continue;
                };
                drawn.push(FigureMark {
                    arc: Some(arc),
                    label: shown_text(text).map(|text| Label {
                        size,
                        at: space.position(label, text, 17.0),
                        text: text.clone(),
                    }),
                    lines,
                    ..FigureMark::new(id, MarkKind::Angle)
                });
            }
            Body::LineFace { face, line, text } => {
                let ends = line.each_ref().map(|r| point_of(solid, r));
                let flat = match face.at {
                    At::Face(index) => flat_of(solid, face.part, index),
                    _ => None,
                };
                let ([Some(a), Some(b)], Some(flat)) = (ends, flat) else {
                    continue;
                };
                let Some((near, far, foot)) = line_on_face(solid, [a, b], &solid.flats[flat])
                else {
                    continue;
                };
                let arc = angle_arc(p, *arc_scale, *label_distance, near, far, foot);
                let mut lines = strokes(near, foot);
                lines.extend(strokes(far, foot));
                let square = square_at(p.on_screen(foot), p.on_screen(near), p.on_screen(far));
                drawn.push(FigureMark {
                    label: arc
                        .as_ref()
                        .zip(shown_text(text))
                        .map(|((_, at), text)| Label {
                            size,
                            at: space.position(*at, text, 17.0),
                            text: text.clone(),
                        }),
                    arc: arc.map(|(arc, _)| arc),
                    lines,
                    squares: square.into_iter().collect(),
                    ..FigureMark::new(id, MarkKind::LineFace)
                });
            }
            Body::FaceAngle { faces, text } => {
                let [a, b] = faces.each_ref().map(|face| match face.at {
                    At::Face(index) => flat_of(solid, face.part, index),
                    _ => None,
                });
                let Some((arms, middle)) = a.zip(b).and_then(|(a, b)| faces_bend(solid, a, b))
                else {
                    continue;
                };
                let arc = angle_arc(p, *arc_scale, *label_distance, middle, arms[0], arms[1]);
                let lines = arms
                    .into_iter()
                    .flat_map(|arm| strokes(middle, arm))
                    .collect();
                drawn.push(FigureMark {
                    label: arc
                        .as_ref()
                        .zip(shown_text(text))
                        .map(|((_, at), text)| Label {
                            size,
                            at: space.position(*at, text, 17.0),
                            text: text.clone(),
                        }),
                    arc: arc.map(|(arc, _)| arc),
                    lines,
                    ..FigureMark::new(id, MarkKind::FaceAngle)
                });
            }
            Body::Length {
                at,
                text,
                dimension,
            } => {
                let Some(text) = shown_text(text) else {
                    continue;
                };
                let place = match at {
                    LengthAt::Segment(segment_id) => segment(segment_id).map(|line| {
                        let span = line.map(|q| p.on_screen(q));
                        (span, p.centre, beside_line(span, p.centre, SEGMENT_OUT))
                    }),
                    LengthAt::On(Ref {
                        part,
                        at: At::LengthEdge(edge),
                    }) => length_edge(p, *part, *edge),
                    LengthAt::On(Ref {
                        part,
                        at: At::Side(side),
                    }) => side_outlines(p, *part)
                        .into_iter()
                        .find(|outline| outline.side == *side)
                        .map(|outline| {
                            (
                                outline.line,
                                outline.axis,
                                beside_line(outline.line, outline.axis, SIDE_OUT),
                            )
                        }),
                    LengthAt::On(_) => None,
                };
                if let Some((line, axis, label)) = place {
                    let mut mark = FigureMark::new(id, MarkKind::Length);
                    let at = dimension
                        .and_then(|level| {
                            dimension_arrow(&mut mark, line, axis, text, level, &space)
                        })
                        .unwrap_or_else(|| space.position(label, text, 13.0));
                    mark.label = Some(Label {
                        size,
                        at,
                        text: text.clone(),
                    });
                    drawn.push(mark);
                }
            }
            Body::Name { .. } => {}
        }
    }
    Figure {
        circle,
        dots,
        discarded: solid
            .discarded
            .iter()
            .map(|&[a, b]| vec![p.points[a], p.points[b]])
            .collect(),
        edges: trim_edges(edges, &cuts),
        hidden: trim_edges(hidden, &cuts),
        marks: drawn,
        names,
    }
}

fn spacing(level: f64) -> f64 {
    12.0 + 12.0 * level.abs()
}

/// Keep the text horizontal through the arrow or beside a short projection.
fn dimension_arrow(
    mark: &mut FigureMark,
    [[x, y], [u, v]]: [V2; 2],
    axis: V2,
    text: &str,
    level: f64,
    space: &LabelSpace,
) -> Option<V2> {
    let span = js::hypot(u - x, v - y);
    if span < 1.0 {
        return None;
    }
    let (dx, dy) = ((u - x) / span, (v - y) / span);
    let sign = level.signum()
        * if dy * ((x + u) / 2.0 - axis[0]) > dx * ((y + v) / 2.0 - axis[1]) {
            -1.0
        } else {
            1.0
        };
    let distance = spacing(level);
    let at = |along: f64, out: f64| {
        [
            x + along * dx - sign * out * dy,
            y + along * dy + sign * out * dx,
        ]
    };
    let mut stroke = |a, b| {
        mark.lines.push(FigureLine {
            line: vec![a, b],
            style: Style::Solid,
            weight: 1,
        })
    };
    for t in [0.0, span] {
        stroke(at(t, 18.0), at(t, distance + 4.0));
    }
    let half = span / 2.0;
    let ratio = space.size.unwrap_or(13.0) / 13.0;
    let w = 4.0 + 5.0 * text.encode_utf16().count() as f64 * ratio;
    let gap = dx.abs() * w + dy.abs() * 10.0 * ratio;
    let inline = half >= gap + 9.0;
    let offset = if inline {
        0.0
    } else {
        dy.abs() * w + dx.abs() * 11.0 * ratio
    };
    let label = space.position(at(half, distance + offset), text, 13.0);
    let mid = at(half, distance);
    let (du, dv) = (label[0] - mid[0], label[1] - mid[1]);
    let centre = half + dx * du + dy * dv;
    if (dx * dv - dy * du).abs() < dy.abs() * w + dx.abs() * 10.0 * ratio
        && (inline || space.offset.is_some())
    {
        if centre > gap {
            stroke(at(0.0, distance), at(span.min(centre - gap), distance));
        }
        if centre + gap < span {
            stroke(at(0.0_f64.max(centre + gap), distance), at(span, distance));
        }
    } else {
        stroke(at(0.0, distance), at(span, distance));
    }
    let tip = (span / 3.0).min(7.0);
    for (t, tail) in [(0.0, tip), (span, span - tip)] {
        mark.chevrons.push(vec![
            at(tail, distance - tip / 2.0),
            at(t, distance),
            at(tail, distance + tip / 2.0),
        ]);
    }
    Some(label)
}

/// `bestSeen`: the line in a face from `at` best seen beside the line to
/// `other`: of every direction round it, the one standing most square to
/// it on the screen.
fn best_seen(p: &Projection, flat: &Flat, at: V3, other: V3) -> V3 {
    let solid = p.solid;
    let (normal, _) = plane_of(solid, flat);
    let first = match flat.radius {
        None => unit(sub(
            solid.vertices[flat.corners[1]],
            solid.vertices[flat.corners[0]],
        )),
        Some(_) => [1.0, 0.0, 0.0],
    };
    let second = cross(normal, first);
    let corner = p.on_screen(at);
    let o = p.on_screen(other);
    let to_other = [o[0] - corner[0], o[1] - corner[1]];
    let mut best = add(at, first);
    let mut most = -1.0;
    // Opposite arms project to equal areas. Sample a half-turn and pick the clockwise arm.
    for step in 0..12 {
        let t = (step as f64 / 24.0) * PI * 2.0;
        let arm = add(mul(first, t.cos()), mul(second, t.sin()));
        let to = add(at, arm);
        let s = p.on_screen(to);
        let (dx, dy) = (s[0] - corner[0], s[1] - corner[1]);
        let turn = to_other[0] * dy - to_other[1] * dx;
        if turn.abs() > most {
            most = turn.abs();
            best = if turn < 0.0 { sub(at, arm) } else { to };
        }
    }
    best
}

/// `cardPad`: room a card leaves round its solid for names and lengths:
/// the mock's 36 px, less on a small card.
fn card_pad(w: f64, h: f64, form: &[Part], marks: &[Mark]) -> f64 {
    let side = js::min(w, h);
    let mut pad = js::min(36.0, 0.18 * side);
    if marks.iter().any(|m| {
        matches!(
            m.body,
            Body::Length {
                dimension: Some(_),
                ..
            }
        )
    }) {
        for m in placed_marks(form, marks) {
            if let Body::Length {
                dimension: Some(level),
                text,
                ..
            } = m.body
                && let Some(label) = shown_text(&text)
            {
                let width = 4.0
                    + 5.0 * label.encode_utf16().count() as f64 * (m.size.unwrap_or(13.0) / 13.0);
                pad = pad.max((side * 0.28).min(spacing(level) + width.max(12.0)));
            }
        }
    }
    pad
}

/// `cardFigure`: a solid drawn to fill a card of `w` by `h`.
pub fn card_figure(
    mut solid: Solid,
    form: &[Part],
    turn: Turn,
    look: Look,
    marks: &[Mark],
    w: f64,
    h: f64,
) -> Figure {
    let placed = placed_marks(form, marks);
    super::mesh::bind_segments(&mut solid, &placed);
    let p = project(&solid, turn, [0.0, 0.0, w, h], card_pad(w, h, form, marks));
    figure_of(&p, form, look, placed)
}

#[cfg(test)]
mod tests {
    use yrs::Any;

    use super::*;
    use crate::kinds::solid::form::{read_form, read_mark};
    use crate::kinds::solid::mesh::build;

    // Expected values are `cardFigure`'s (`solid/figure.ts` bundled with bun
    // and run in node) for the same form, turn, look, marks and card.

    const DEFAULT: Turn = Turn {
        depth: [0.0, 0.0],
        pitch: 24.0,
        yaw: -34.0,
    };

    fn drawn(form: &str, marks: &str, turn: Turn, look: Look, [w, h]: [f64; 2]) -> Figure {
        let form = read_form(Some(&Any::from_json(form).unwrap()), "solid").unwrap();
        let Any::Array(stored) = Any::from_json(marks).unwrap() else {
            panic!("marks are a list")
        };
        let marks: Vec<Mark> = stored
            .iter()
            .map(|mark| match mark {
                Any::Map(mark) => read_mark(mark, "mark").unwrap(),
                _ => panic!("a mark is a map"),
            })
            .collect();
        card_figure(build(&form), &form, turn, look, &marks, w, h)
    }

    fn near(a: V2, b: V2) -> bool {
        (a[0] - b[0]).abs() < 1e-9 && (a[1] - b[1]).abs() < 1e-9
    }

    fn all_near(a: &[V2], b: &[V2]) -> bool {
        a.len() == b.len() && a.iter().zip(b).all(|(a, b)| near(*a, *b))
    }

    fn pieces(lines: &[Vec<V2>]) -> usize {
        lines.iter().map(|line| line.len() - 1).sum()
    }

    fn mark<'f>(figure: &'f Figure, id: &str) -> &'f FigureMark {
        figure.marks.iter().find(|mark| mark.id == id).unwrap()
    }

    const CUBOID: &str = r#"[{"id":"b0","kind":"cuboid","w":6,"d":4,"h":3}]"#;
    const CARD: [f64; 2] = [300.0, 250.0];

    #[test]
    fn oblique_constructions_resolve_out_of_order() {
        let t = Turn {
            pitch: 0.,
            yaw: 0.,
            depth: [0.3, 0.4],
        };
        assert!(near(
            [turned([0., 0., -1.], t)[0], turned([0., 0., -1.], t)[1]],
            [0.3, 0.4]
        ));
        let marks = r#"[
          {"type":"point","id":"N","on":[{"id":"b0","kind":"cuboid"}],"at":{"part":0,"segment":"CM","t":0.5},"text":"N"},
          {"type":"point","id":"F","on":[{"id":"b0","kind":"cuboid"}],"at":{"part":0,"segment":"CM","plane":1},"text":"F"},
          {"type":"segment","id":"CM","on":[{"id":"b0","kind":"cuboid"}],"from":{"part":0,"corner":2},"to":{"part":0,"segment":"AG","other":"BH"}},
          {"type":"segment","id":"AG","on":[{"id":"b0","kind":"cuboid"}],"from":{"part":0,"corner":0},"to":{"part":0,"corner":6}},
          {"type":"segment","id":"BH","on":[{"id":"b0","kind":"cuboid"}],"from":{"part":0,"corner":1},"to":{"part":0,"corner":7}}
        ]"#;
        let f = drawn(CUBOID, marks, t, Look::Dashed, CARD);
        let form = read_form(Some(&Any::from_json(CUBOID).unwrap()), "solid").unwrap();
        let solid = build(&form);
        let p = project(&solid, t, [0., 0., 300., 250.], 36.);
        let c = solid.vertices[solid.parts[0].corners[2]];
        assert!(near(mark(&f, "N").dot.unwrap(), p.on_screen(mul(c, 0.5))));
        assert!(near(mark(&f, "F").dot.unwrap(), p.on_screen(mul(c, -1.))));
        let broken = drawn(
            CUBOID,
            &marks.replace(r#""corner":7"#, r#""corner":3"#),
            t,
            Look::Dashed,
            CARD,
        );
        assert!(broken.marks.iter().all(|m| m.id != "N" && m.id != "F"));
    }

    #[test]
    fn manual_positions_follow_a_vertex_and_an_edge_through_rotation() {
        let marks = r#"[
          {"type":"name","on":[{"id":"b0","kind":"cuboid"}],"id":"name-b0-cuboid-0","at":{"part":0,"corner":0},"text":"P","labelOffset":[12,-20]},
          {"type":"text","on":[{"id":"b0","kind":"cuboid"}],"id":"edge","at":{"part":0,"edge":[0,1],"t":0.25},"text":"Base","labelOffset":[-10,30]}
        ]"#;
        let form = read_form(Some(&Any::from_json(CUBOID).unwrap()), "solid").unwrap();
        let solid = build(&form);
        for turn in [
            DEFAULT,
            Turn {
                depth: [0.0, 0.0],
                pitch: 0.0,
                yaw: 0.0,
            },
        ] {
            let f = drawn(CUBOID, marks, turn, Look::Dashed, CARD);
            let p = project(&solid, turn, [0., 0., 300., 250.], 36.);
            let [x, y] = p.points[0];
            let [u, v] = p.points[1];
            assert!(near(f.names[0].at, [x + 12., y - 20.]));
            let edge = mark(&f, "edge");
            assert!(near(
                edge.label.as_ref().unwrap().at,
                [x * 0.75 + u * 0.25 - 10., y * 0.75 + v * 0.25 + 30.]
            ));
            assert_eq!(edge.lines.len(), 1);
        }
    }

    #[test]
    fn free_text_stays_in_frame_while_attached_text_follows_the_solid() {
        let marks = r#"[
          {"type":"text","on":[{"id":"b0","kind":"cuboid"}],"id":"note","at":{"part":0,"x":0.25,"y":0.775},"text":"Note"},
          {"type":"text","on":[{"id":"b0","kind":"cuboid"}],"id":"edge","at":{"part":0,"edge":[0,1],"t":0.25},"text":"Base"},
          {"type":"text","on":[{"id":"b0","kind":"cuboid"}],"id":"face","at":{"part":0,"face":1,"u":0.5,"v":0.5},"text":"Top"},
          {"type":"text","on":[{"id":"b0","kind":"cuboid"}],"id":"margin","at":{"part":0,"x":1,"y":0.01},"text":"β"}
        ]"#;
        let oblique = drawn(CUBOID, marks, DEFAULT, Look::Dashed, CARD);
        let front = drawn(
            CUBOID,
            marks,
            Turn {
                depth: [0.0, 0.0],
                pitch: 0.0,
                yaw: 0.0,
            },
            Look::Dashed,
            CARD,
        );
        let at = |f: &Figure, id: &str| mark(f, id).label.as_ref().unwrap().at;
        for f in [&oblique, &front] {
            assert!(f.dots.is_empty());
            assert_eq!(at(f, "note"), [75.0, 193.75]);
            assert_eq!(at(f, "margin"), [294.0, 11.0]);
        }
        assert!(near(at(&front, "edge"), [93.0, 167.0]));
        assert!(near(at(&front, "face"), [150.0, 53.0]));
        assert!(near(
            at(&oblique, "edge"),
            [108.31922976514866, 163.86353561059116]
        ));
        assert!(near(at(&oblique, "face"), [150.0, 81.67276738826877]));
        assert!(all_near(
            &mark(&oblique, "edge").lines[0].line,
            &[
                [75.31922976514866, 178.86353561059116],
                [89.31922976514866, 172.49989924695478]
            ]
        ));
    }

    #[test]
    fn round_sections_follow_their_owner_and_close_across_caps() {
        let dome = drawn(
            r#"[{"id":"b","kind":"cylinder","h":5,"r":3},{"id":"c","kind":"hemisphere"}]"#,
            r#"[{"id":"s","type":"section","on":[{"id":"c","kind":"hemisphere"}],"at":{"part":0,"t":0.4,"tilt":47,"bearing":24},"shaded":true}]"#,
            DEFAULT,
            Look::Dashed,
            CARD,
        );
        let cut = mark(&dome, "s");
        let [rim] = cut.lines.as_slice() else {
            panic!("one outline")
        };
        assert_eq!((rim.style, rim.weight), (Style::Solid, 3));
        assert_eq!(rim.line.len(), 130);
        assert_eq!(rim.line.first(), rim.line.last());
        assert_eq!(cut.shade, rim.line[..129]);
        assert!(near(rim.line[32], [93.65925812365359, 80.42547195172594]));
        assert!(all_near(
            &rim.line[64..66],
            &[
                [96.81824993105046, 108.75034570491664],
                [199.7631559879142, 82.58615018736289],
            ]
        ));

        let frustum = drawn(
            r#"[{"id":"c","kind":"frustum","r":4,"h":5,"t":2}]"#,
            r#"[{"id":"s","type":"section","on":[{"id":"c","kind":"frustum"}],"at":{"part":0,"t":0.38,"tilt":55,"bearing":-35},"shaded":false}]"#,
            DEFAULT,
            Look::Dashed,
            CARD,
        );
        let cut = mark(&frustum, "s");
        assert!(cut.shade.is_empty());
        assert!(all_near(
            &cut.lines[0].line[64..66],
            &[
                [141.86528966418882, 213.9445371512699],
                [138.33366656458097, 131.65091463822307],
            ]
        ));
    }

    #[test]
    fn section_measurements_match_browser_card_labels_and_leaders() {
        let frustum = drawn(
            r#"[{"id":"a","kind":"frustum","h":5,"r":3,"t":1.5}]"#,
            r#"[{"id":"s","type":"section","on":[{"id":"a","kind":"frustum"}],"at":{"part":0,"t":0.41,"tilt":55,"bearing":-35},"shaded":true,"measure":"area"}]"#,
            DEFAULT,
            Look::Dashed,
            CARD,
        );
        let area = mark(&frustum, "s");
        let label = area.label.as_ref().unwrap();
        assert_eq!(label.text, "A = 17.39 cm²");
        assert!(near(label.at, [125.84700542996536, 228.56838182950733]));
        assert!(all_near(
            &area.lines[1].line,
            &[
                [125.84700542996536, 138.56838182950733],
                [125.84700542996536, 218.56838182950733]
            ]
        ));

        let midplane = r#"[{"id":"s","type":"sectionLabel","on":[{"id":"b0","kind":"cuboid"}],"at":[{"part":0,"edge":[0,4],"t":0.5},{"part":0,"edge":[1,5],"t":0.5},{"part":0,"edge":[2,6],"t":0.5},{"part":0,"edge":[3,7],"t":0.5}],"measure":"distance","base":0}]"#;
        let cuboid = drawn(CUBOID, midplane, DEFAULT, Look::Dashed, CARD);
        let height = mark(&cuboid, "s");
        let label = height.label.as_ref().unwrap();
        assert_eq!(label.text, "h = 1.5 cm");
        assert!(near(label.at, [48.0, 206.66361630586562]));
        assert_eq!(height.lines[0].style, Style::Dashed);
        assert!(all_near(
            &height.lines[0].line,
            &[[150.0, 168.32723261173123], [150.0, 125.0]]
        ));
        let area = drawn(
            CUBOID,
            &midplane.replace(r#""distance","base":0"#, r#""area""#),
            DEFAULT,
            Look::Dashed,
            CARD,
        );
        assert_eq!(mark(&area, "s").label.as_ref().unwrap().text, "A = 24 cm²");
    }

    #[test]
    fn section_labels_clear_the_separately_painted_sphere_outline() {
        let sphere = drawn(
            r#"[{"id":"a","kind":"sphere","r":3}]"#,
            r#"[{"id":"s","type":"section","on":[{"id":"a","kind":"sphere"}],"at":{"part":0,"t":0.8,"tilt":40,"bearing":-25},"shaded":true,"measure":"area"}]"#,
            DEFAULT,
            Look::Dashed,
            CARD,
        );
        let label = mark(&sphere, "s").label.as_ref().unwrap();
        assert_eq!(label.text, "A = 18.1 cm²");
        assert!(near(label.at, [250.0, 29.813812458109638]));
    }

    #[test]
    fn horizontal_cone_measurements_choose_the_visible_diameter_and_allow_custom_text() {
        let model = r#"[{"id":"a","kind":"cone","h":5,"r":3}]"#;
        for (measure, text, at) in [
            (
                "radius",
                "r = 1.5 cm",
                [245.07428546889355, 76.26469559485453],
            ),
            ("diameter", "d = 3 cm", [150.0, 151.26469559485452]),
            (
                "slant",
                "l = 2.92 cm",
                [146.3883488407207, 157.14138366218225],
            ),
            ("distance", "h = 2.5 cm", [150.0, 186.3970433922818]),
        ] {
            let marks=r#"[{"id":"s","type":"section","on":[{"id":"a","kind":"cone"}],"at":{"part":0,"t":0.5,"tilt":0,"bearing":0},"shaded":true,"measure":"MEASURE"}]"#.replace("MEASURE",measure);
            let cone = drawn(model, &marks, DEFAULT, Look::Dashed, CARD);
            let label = mark(&cone, "s").label.as_ref().unwrap();
            assert_eq!(label.text, text);
            assert!(near(label.at, at));
            let custom = drawn(
                model,
                &marks.replace(r#""shaded":true"#, r#""shaded":true,"text":"x""#),
                DEFAULT,
                Look::Dashed,
                CARD,
            );
            assert_eq!(mark(&custom, "s").label.as_ref().unwrap().text, "x");
        }
    }

    #[test]
    fn net_corner_names_follow_the_original_faces_and_hide_when_crowded() {
        let sheet = r#"[{"id":"n","kind":"surface","vertices":[[0,0,0],[2,0,0],[2,2,0],[0,2,0],[1,-2,0],[4,1,0],[1,4,0],[-2,1,0]],"faces":[[0,1,2,3],[0,1,4],[1,2,5],[2,3,6],[3,0,7]],"net":{"labels":["A","B","C","D","V"],"showLabels":true,"vertices":[[0,0,0],[2,0,0],[2,2,0],[0,2,0],[1,1,1.7320508076]],"faces":[[0,1,2,3],[0,1,4],[1,2,4],[2,3,4],[3,0,4]],"parents":[0,0,0,0,0],"open":100}}]"#;
        let front = Turn {
            depth: [0.0, 0.0],
            pitch: 0.0,
            yaw: 0.0,
        };
        let labels = |net: &str, side| {
            drawn(net, "[]", front, Look::Shown, [side, side])
                .names
                .into_iter()
                .map(|label| label.text)
                .collect::<String>()
        };
        assert_eq!(labels(sheet, 400.0), "ABCDVVVV");
        assert_eq!(labels(&sheet.replace("true", "false"), 400.0), "ABCDEFGH");
        assert!(labels(sheet, 55.0).len() < 8);
        for bad in [
            sheet.replace(r#""V""#, r#""VB""#),
            sheet.replace("true", "1"),
            sheet.replace("[1,2,4],[2,3,4]", "[2,1,4],[2,3,4]"),
        ] {
            assert!(read_form(Some(&Any::from_json(&bad).unwrap()), "solid").is_err());
        }
    }

    #[test]
    fn dimension_arrows_clear_the_text_and_flip_across_the_edge() {
        let marks = r#"[{"id":"width","type":"length","on":[{"id":"b0","kind":"cuboid"}],"at":{"part":0,"edge":[0,1]},"text":"6 cm","dimension":2}]"#;
        let front = Turn {
            depth: [0.0, 0.0],
            pitch: 0.0,
            yaw: 0.0,
        };
        let fig = drawn(CUBOID, marks, front, Look::Shown, CARD);
        let edge = mark(&fig, "width");
        assert!(near(edge.label.as_ref().unwrap().at, [150.0, 206.0]));
        assert!(near(edge.lines[2].line[1], [126.0, 206.0]));
        assert!(near(edge.lines[3].line[0], [174.0, 206.0]));
        assert_eq!(edge.chevrons.len(), 2);
        let flipped = drawn(
            CUBOID,
            &marks.replace(":2}", ":-2}"),
            front,
            Look::Shown,
            CARD,
        );
        assert!(near(
            mark(&flipped, "width").label.as_ref().unwrap().at,
            [150.0, 134.0]
        ));
    }

    #[test]
    fn custom_face_shares_follow_the_centred_sheet() {
        let raw=Any::from_json(r#"[{"kind":"surface","id":"s","vertices":[[-4,0,2],[0,0,2],[0,0,-2],[-4,0,-2],[-2,3,2],[-2,3,-2]],"faces":[[0,1,2,3],[1,2,5,4]]}]"#).unwrap();
        let form = read_form(Some(&raw), "solid").unwrap();
        let s = build(&form);
        let base = &s.flats[0];
        let m = crate::kinds::solid::mesh::on_flat(&s, base, 0.5, 0.5).unwrap();
        assert_eq!(m[1], -1.5);
        assert_eq!(place_on(&s, base, m), Some((0.5, 0.5)));
    }
    #[test]
    fn custom_sheet_hides_only_the_covered_span() {
        let form = r#"[{"kind":"surface","id":"p","vertices":[[-3,0,0],[3,0,0],[0,-3,0],[-1,-1,1],[1,-1,1],[1,1,1],[-1,1,1]],"faces":[[0,1,2],[3,4,5,6]]}]"#;
        let front = drawn(
            form,
            "[]",
            Turn {
                depth: [0.0, 0.0],
                yaw: 0.0,
                pitch: 0.0,
            },
            Look::Dashed,
            [600.0, 400.0],
        );
        assert_eq!(front.hidden.len(), 1);
        let [a, b] = front.hidden[0][..] else {
            panic!("split edge")
        };
        assert!((b[0] - a[0] - 164.0).abs() < 0.001);
        assert_eq!(pieces(&front.edges), 8);
        let marked = drawn(
            form,
            r#"[{"type":"segment","id":"m","on":[{"id":"p","kind":"surface"}],"from":{"part":0,"corner":0},"to":{"part":0,"corner":1},"parallel":2}]"#,
            Turn {
                depth: [0.0, 0.0],
                yaw: 0.0,
                pitch: 0.0,
            },
            Look::Hidden,
            [600.0, 400.0],
        );
        let arrows = &mark(&marked, "m").chevrons;
        assert_eq!(arrows.len(), 2);
        assert!(arrows.iter().flatten().all(|p| p[0] < a[0] || p[0] > b[0]));
        let back = drawn(
            form,
            "[]",
            Turn {
                depth: [0.0, 0.0],
                yaw: 180.0,
                pitch: 0.0,
            },
            Look::Dashed,
            [600.0, 400.0],
        );
        assert_eq!(back.hidden.len(), 3);
    }

    #[test]
    fn edges_join_end_to_end_into_runs() {
        assert_eq!(
            chain(&[[0, 1], [3, 4], [1, 2], [2, 5]]),
            vec![vec![0, 1, 2, 5], vec![3, 4]]
        );
    }

    #[test]
    fn pyramids_turn_with_their_height_attached_to_the_base_centroid() {
        let front = Turn {
            depth: [0.0, 0.0],
            pitch: 0.0,
            yaw: 0.0,
        };
        let side = Turn {
            depth: [0.0, 0.0],
            pitch: 0.0,
            yaw: -90.0,
        };
        for (kind, apex, letters, share, x) in [
            ("triangularPyramid", 3, "ABCV", 1.0 / 3.0, 112.0),
            ("rectangularPyramid", 4, "ABCDV", 0.5, 150.0),
        ] {
            let form = format!(r#"[{{"id":"p","kind":"{kind}","w":8,"d":6,"h":4}}]"#);
            let marks = format!(
                r#"[{{"id":"h","type":"segment","on":[{{"id":"p","kind":"{kind}"}}],
                "from":{{"part":0,"corner":{apex}}},"to":{{"part":0,"face":0,"u":{share},"v":{share}}}}}]"#
            );
            let figure = drawn(&form, "[]", front, Look::Dashed, CARD);
            assert_eq!(
                figure
                    .names
                    .iter()
                    .map(|name| name.text.as_str())
                    .collect::<String>(),
                letters
            );
            assert_eq!(
                (pieces(&figure.edges), pieces(&figure.hidden)),
                (3, 2 * apex - 3)
            );
            let turned = drawn(&form, &marks, side, Look::Dashed, CARD);
            let height = &mark(&turned, "h").lines[0];
            assert_eq!(height.style, Style::Dashed);
            assert!(all_near(&height.line, &[[x, 49.0], [x, 201.0]]));
        }
    }

    #[test]
    fn a_cuboid_projects_and_dashes_as_the_editor() {
        let figure = drawn(CUBOID, "[]", DEFAULT, Look::Dashed, CARD);
        assert_eq!((pieces(&figure.edges), pieces(&figure.hidden)), (9, 3));
        // The three edges behind meet at the corner out of sight.
        assert!(all_near(
            &figure.hidden[0],
            &[
                [264.0, 168.57805531134827],
                [106.72308093940538, 125.42955251744048],
                [36.0, 168.07640991211423]
            ]
        ));
        assert!(all_near(
            &figure.hidden[1],
            &[
                [106.72308093940538, 38.77508729397799],
                [106.72308093940538, 125.42955251744048]
            ]
        ));
        let names: String = figure.names.iter().map(|name| name.text.as_str()).collect();
        assert_eq!(names, "ABCDEFGH");
        assert!(near(
            figure.names[0].at,
            [21.968315100924734, 173.37846789869485]
        ));
        assert!(near(
            figure.names[7].at,
            [99.99442840535808, 25.368923223817617]
        ));
        let counts = |look, form, turn| {
            let figure = drawn(form, "[]", turn, look, CARD);
            (pieces(&figure.edges), pieces(&figure.hidden))
        };
        assert_eq!(counts(Look::Hidden, CUBOID, DEFAULT), (9, 0));
        assert_eq!(counts(Look::Shown, CUBOID, DEFAULT), (12, 0));
        let front = Turn {
            depth: [0.0, 0.0],
            pitch: 0.0,
            yaw: 0.0,
        };
        let cube = r#"[{"id":"q0","kind":"cube","a":4}]"#;
        assert_eq!(counts(Look::Dashed, cube, front), (4, 8));
    }

    #[test]
    fn inset_rim_and_pyramid_draw_without_panel_joins() {
        let inset = r#"[{"id":"p","kind":"surface","vertices":[[-3,0,3],[3,0,3],[3,0,-3],[-3,0,-3],[-1,0,1],[1,0,1],[1,0,-1],[-1,0,-1],[0,3,0]],"faces":[[0,1,5,4],[1,2,6,5],[2,3,7,6],[3,0,4,7],[4,5,8],[5,6,8],[6,7,8],[7,4,8]]}]"#;
        let figure = drawn(inset, "[]", DEFAULT, Look::Shown, CARD);
        assert_eq!(pieces(&figure.edges), 12);
    }

    #[test]
    fn angles_supply_missing_arms_only() {
        let angle = r#"{"id":"a","type":"angle","on":[{"id":"b0","kind":"cuboid"}],"at":[{"part":0,"corner":2},{"part":0,"corner":0},{"part":0,"corner":5}],"text":"θ"}"#;
        let figure = drawn(CUBOID, &format!("[{angle}]"), DEFAULT, Look::Shown, CARD);
        assert_eq!(mark(&figure, "a").lines.len(), 2);
        let segment = r#"{"id":"s","type":"segment","on":[{"id":"b0","kind":"cuboid"}],"from":{"part":0,"corner":0},"to":{"part":0,"corner":5},"style":"dotted"}"#;
        let figure = drawn(
            CUBOID,
            &format!("[{angle},{segment}]"),
            DEFAULT,
            Look::Shown,
            CARD,
        );
        assert_eq!(mark(&figure, "a").lines.len(), 1);
        assert_eq!(mark(&figure, "s").lines[0].style, Style::Dotted);
    }

    #[test]
    fn ticks_stay_centred_when_combined_with_parallel_marks() {
        let line = [[0.0, 0.0], [100.0, 0.0]];
        let marks = segment_marks(line, 1, 2);
        assert_eq!(marks, segment_marks([line[1], line[0]], 1, 2));
        assert_eq!(marks[0][1], [68.0, 0.0]);
        assert_eq!(marks[1], [[47.5, -5.0], [47.5, 5.0]]);
        assert_eq!(marks[2], [[52.5, -5.0], [52.5, 5.0]]);
        assert_eq!(segment_marks([[0.0, 0.0], [0.0, 16.0]], 1, 2).len(), 2);
        let ticks = r#"[{"id":"x","type":"segment","on":[{"id":"b0","kind":"cuboid"}],"from":{"part":0,"corner":0},"to":{"part":0,"corner":1},"ticks":3}]"#;
        let f = drawn(CUBOID, ticks, DEFAULT, Look::Shown, CARD);
        assert_eq!(mark(&f, "x").chevrons.len(), 3);
    }

    #[test]
    fn leaders_join_vertices_and_points_and_stop_outside_the_label() {
        let marks = r#"[
            {"id":"name-b0-cuboid-0","type":"name","on":[{"id":"b0","kind":"cuboid"}],"at":{"part":0,"corner":0},"leader":true,"labelOffset":[32,0],"size":26,"text":"P"},
            {"id":"m","type":"point","on":[{"id":"b0","kind":"cuboid"}],"at":{"part":0,"edge":[0,1],"t":0.4},"leader":true,"labelOffset":[0,-32],"size":13,"text":"M"}
        ]"#;
        let f = drawn(CUBOID, marks, DEFAULT, Look::Shown, CARD);
        let leader = &mark(&f, "name-b0-cuboid-0").lines[0];
        assert_eq!(leader.weight, 1);
        let [x, y] = f.names[0].at;
        assert!(near(leader.line[0], [x - 32.0, y]));
        assert!(near(leader.line[1], [x - 11.0, y]));
        let point = mark(&f, "m");
        let [x, y] = point.dot.unwrap();
        assert!(near(point.lines[0].line[0], [x, y]));
        assert!(near(point.lines[0].line[1], [x, y - 22.0]));
        assert!(leader_line([x, y], [x + 2.0, y], "M", 1.0).is_none());
    }

    #[test]
    fn a_styled_edge_replaces_the_mesh_beneath_it() {
        let marks = r#"[{"id":"s","type":"segment","on":[{"id":"b0","kind":"cuboid"}],"from":{"part":0,"corner":0},"to":{"part":0,"corner":1},"style":"dotted","weight":3,"parallel":2}]"#;
        let figure = drawn(CUBOID, marks, DEFAULT, Look::Shown, CARD);
        assert_eq!(pieces(&figure.edges), 11);
        let s = mark(&figure, "s");
        assert_eq!(s.lines[0].style, Style::Dotted);
        assert_eq!(s.lines[0].weight, 3);
        assert_eq!(s.chevrons.len(), 2);
        let row = vec![[0.0, 0.0], [100.0, 0.0], [100.0, 10.0]];
        let cuts = [[[80.0, 0.0], [50.0, 0.0]], [[25.0, 0.0], [60.0, 0.0]]];
        assert_eq!(
            trim_edges(vec![row], &cuts),
            vec![
                vec![[0.0, 0.0], [25.0, 0.0]],
                vec![[80.0, 0.0], [100.0, 0.0], [100.0, 10.0]]
            ]
        );
    }

    #[test]
    fn round_parts_draw_their_outlines() {
        let on = r#"[{"id":"c0","kind":"cylinder"}]"#;
        let cylinder = drawn(
            r#"[{"id":"c0","kind":"cylinder","r":2.5,"h":6}]"#,
            &format!(
                r#"[{{"id":"ls","on":{on},"type":"length","at":{{"part":0,"side":"left"}},"text":"6"}},
                    {{"id":"rs","on":{on},"type":"length","at":{{"part":0,"side":"right"}},"text":"h"}},
                    {{"id":"up1","on":{on},"type":"segment","from":{{"part":0,"face":0,"u":0,"v":1}},"to":{{"part":0,"face":1,"u":0,"v":1}}}},
                    {{"id":"up2","on":{on},"type":"segment","from":{{"part":0,"face":0,"u":0,"v":-1}},"to":{{"part":0,"face":1,"u":0,"v":-1}}}},
                    {{"id":"rad","on":{on},"type":"segment","from":{{"part":0,"face":0,"u":0,"v":0}},"to":{{"part":0,"face":0,"u":1,"v":0}}}}]"#
            ),
            DEFAULT,
            Look::Dashed,
            CARD,
        );
        // Both rims and the two outline lines up the side in front, the back
        // half of the bottom rim behind.
        let runs = |lines: &[Vec<V2>]| lines.iter().map(Vec::len).collect::<Vec<_>>();
        assert_eq!(runs(&cylinder.edges), [51, 25]);
        assert_eq!(runs(&cylinder.hidden), [25]);
        let label = |id| mark(&cylinder, id).label.as_ref().unwrap().at;
        assert!(near(label("ls"), [66.86534919553935, 126.47109736797526]));
        assert!(near(label("rs"), [233.13465080446065, 123.52890263202474]));
        // Up the side in front whole, behind dashed; a radius on the bottom
        // dashed.
        let dashed = |id| mark(&cylinder, id).lines[0].style == Style::Dashed;
        assert_eq!(
            [dashed("up1"), dashed("up2"), dashed("rad")],
            [false, true, true]
        );

        let sphere = drawn(
            r#"[{"id":"s0","kind":"sphere","r":3}]"#,
            r#"[{"id":"name-s0-sphere-0","on":[{"id":"s0","kind":"sphere"}],"type":"name","at":{"part":0,"corner":0},"text":"C"}]"#,
            Turn {
                depth: [0.0, 0.0],
                pitch: 10.0,
                yaw: 0.0,
            },
            Look::Dashed,
            CARD,
        );
        assert_eq!(sphere.circle, Some(([150.0, 125.0], 89.0)));
        assert_eq!(
            (runs(&sphere.edges), runs(&sphere.hidden)),
            (vec![37], vec![37])
        );
        assert_eq!(
            sphere.names,
            [Label {
                size: None,
                at: [165.0, 125.0],
                text: "C".into()
            }]
        );

        let dome = drawn(
            r#"[{"id":"h0","kind":"hemisphere","r":3}]"#,
            "[]",
            DEFAULT,
            Look::Dashed,
            CARD,
        );
        let outline = &dome.edges[1];
        assert_eq!(outline.len(), 49);
        assert!(near(outline[0], [264.0, 158.85925415690673]));
        assert!(near(outline[48], [36.0, 158.8592541569067]));
    }

    #[test]
    fn plane_angles_follow_their_shared_line() {
        let [a, m, b] = plane_bend([0., 0., 0.], [1., 0., 0.], [0., 1., 0.], [0., 1., 1.]).unwrap();
        assert_eq!(m, [0., 0., 0.]);
        assert!(
            (dot(unit(sub(a, m)), unit(sub(b, m))) - std::f64::consts::FRAC_1_SQRT_2).abs() < EPS
        );
        assert!(plane_bend([0., 0., 0.], [1., 0., 0.], [0., 1., 0.], [1., 1., 0.]).is_none());
        let marks = r#"[{"id":"p","type":"planeAngle","on":[{"id":"b0","kind":"cuboid"}],"at":[{"part":0,"corner":0},{"part":0,"corner":2},{"part":0,"corner":1},{"part":0,"corner":4}],"text":"β"}]"#;
        let figure = drawn(CUBOID, marks, DEFAULT, Look::Shown, CARD);
        let angle = mark(&figure, "p");
        assert_eq!(angle.lines.len(), 3);
        assert!(angle.arc.is_some());
        assert_eq!(angle.label.as_ref().unwrap().text, "β");
        let larger = marks.replace(
            r#""text":"β""#,
            r#""text":"β","arcScale":2,"labelDistance":0.5"#,
        );
        let resized = drawn(CUBOID, &larger, DEFAULT, Look::Shown, CARD);
        assert_eq!(mark(&resized, "p").label, angle.label);
        assert_ne!(mark(&resized, "p").arc, angle.arc);
    }

    #[test]
    fn dotted_cut_edges_survive_projection_without_becoming_faces() {
        let form = r#"[{"id":"s","kind":"surface","vertices":[[0,0,0],[3,0,0],[0,0,3]],"faces":[[0,1,2]],"discarded":[[[0,0,0],[0,5,0]],[[3,0,0],[0,5,0]],[[0,0,3],[0,5,0]]]}]"#;
        let figure = drawn(form, "[]", DEFAULT, Look::Shown, CARD);
        assert_eq!(figure.discarded.len(), 3);
        assert_eq!(figure.names.len(), 3);
    }

    #[test]
    fn marks_draw_as_the_editor() {
        let p = r#"[{"id":"p0","kind":"pyramid"}]"#;
        let c = |corner: u8| format!(r#"{{"part":0,"corner":{corner}}}"#);
        let marks = format!(
            r#"[{{"id":"s1","on":{p},"type":"segment","from":{apex},"to":{{"part":0,"face":0,"u":0.5,"v":0.5}}}},
                {{"id":"l1","on":{p},"type":"length","at":{{"segment":"s1"}},"text":"h"}},
                {{"id":"l2","on":{p},"type":"length","at":{{"part":0,"edge":[0,1]}},"text":"5 cm"}},
                {{"id":"a1","on":{p},"type":"angle","at":[{apex},{c0},{c1}],"text":"θ"}},
                {{"id":"pt","on":{p},"type":"point","at":{{"part":0,"face":2,"u":0.3,"v":0.3}},"text":"P"}},
                {{"id":"lf","on":{p},"type":"lineFace","face":{{"part":0,"face":0}},"line":[{apex},{c2}],"text":"α"}},
                {{"id":"fa","on":{p},"type":"faceAngle","faces":[{{"part":0,"face":0}},{{"part":0,"face":1}}],"text":"β"}},
                {{"id":"name-p0-pyramid-0","on":{p},"type":"name","at":{c0},"text":"Q"}},
                {{"id":"name-p0-pyramid-1","on":{p},"type":"name","at":{c1},"text":""}},
                {{"id":"gone","on":[{{"id":"p0","kind":"cube"}}],"type":"point","at":{c0},"text":"Z"}}]"#,
            apex = c(4),
            c0 = c(0),
            c1 = c(1),
            c2 = c(2),
        );
        let figure = drawn(
            r#"[{"id":"p0","kind":"pyramid","w":5,"h":6}]"#,
            &marks,
            DEFAULT,
            Look::Dashed,
            CARD,
        );
        // The height through the inside dashes, square on the base.
        let height = mark(&figure, "s1");
        assert_eq!(
            height.lines,
            [FigureLine {
                style: Style::Dashed,
                weight: 2,
                line: vec![[150.0, 36.0], [150.0, 177.5469423572323]]
            }]
        );
        assert!(all_near(
            &height.squares[0],
            &[
                [150.0, 168.5469423572323],
                [158.9963619959242, 168.80281505661785],
                [158.9963619959242, 177.80281505661785]
            ]
        ));
        let label = |id| mark(&figure, id).label.as_ref().unwrap().at;
        assert!(near(label("l1"), [136.0, 106.77347117861615]));
        assert!(near(label("l2"), [102.99605164155878, 227.26502475441896]));
        assert!(near(label("a1"), [85.06712860392949, 173.4904434274572]));
        let arc = mark(&figure, "a1").arc.as_ref().unwrap();
        assert_eq!(arc.len(), 17);
        assert!(near(arc[0], [68.41997287435088, 171.2936916129117]));
        assert!(near(arc[16], [73.75728523938152, 188.30361159949248]));
        assert!(near(
            mark(&figure, "pt").dot.unwrap(),
            [183.8553709696389, 147.53835572308483]
        ));
        let slope = mark(&figure, "lf");
        assert!(near(label("lf"), [221.14235513392816, 162.09398602725497]));
        assert_eq!(slope.lines.len(), 2);
        assert!(all_near(
            &slope.squares[0],
            &[
                [158.97200287312089, 176.8376015049541],
                [158.97200287312089, 167.8376015049541],
                [150.0, 168.5469423572323]
            ]
        ));
        // Along the base, behind, it dashes; up the face in front it doesn't.
        let bend = mark(&figure, "fa");
        assert_eq!(
            bend.lines
                .iter()
                .map(|line| line.style == Style::Dashed)
                .collect::<Vec<_>>(),
            [true, false]
        );
        assert!(near(label("fa"), [128.16690186939326, 175.1729116243511]));
        // Renamed Q, B named nothing, P placed; the cube's mark waits.
        let names: Vec<&str> = figure.names.iter().map(|name| name.text.as_str()).collect();
        assert_eq!(names, ["Q", "C", "D", "V", "P"]);
        assert!(near(
            figure.names[0].at,
            [49.05304247955295, 194.47005254197705]
        ));
        assert!(near(
            figure.names[4].at,
            [198.8553709696389, 132.53835572308483]
        ));
        assert!(figure.marks.iter().all(|mark| mark.id != "gone"));
        // The base's centre the height stands on.
        assert!(all_near(&figure.dots, &[[150.0, 177.5469423572323]]));
    }

    #[test]
    fn stacked_parts_share_their_faces() {
        let cone = r#"[{"id":"k1","kind":"cone"}]"#;
        let both = r#"[{"id":"c0","kind":"cylinder"},{"id":"k1","kind":"cone"}]"#;
        let figure = drawn(
            r#"[{"id":"c0","kind":"cylinder","r":2.5,"h":6},{"id":"k1","kind":"cone","h":4}]"#,
            &format!(
                r#"[{{"id":"ch","on":{cone},"type":"segment","from":{{"part":0,"corner":0}},"to":{{"part":0,"face":0,"u":0,"v":0}}}},
                    {{"id":"cb","on":{both},"type":"segment","from":{{"part":0,"face":0,"u":0,"v":0}},"to":{{"part":1,"corner":0}}}},
                    {{"id":"cx","on":[{{"id":"k1","kind":"hemisphere"}}],"type":"point","at":{{"part":0,"face":0,"u":0,"v":0}},"text":"X"}}]"#
            ),
            DEFAULT,
            Look::Dashed,
            CARD,
        );
        // The cone's bottom centre is the cylinder's top centre, inside.
        assert_eq!(
            mark(&figure, "ch").lines,
            [FigureLine {
                style: Style::Dashed,
                weight: 2,
                line: vec![[150.0, 36.0], [150.0, 100.0806661240375]]
            }]
        );
        assert!(mark(&figure, "cb").lines[0].style == Style::Dashed);
        assert!(all_near(
            &figure.dots,
            &[[150.0, 100.0806661240375], [150.0, 196.2016653100938]]
        ));
        assert!(figure.marks.iter().all(|mark| mark.id != "cx"));

        // A name on the pyramid's bottom corner names the cuboid's top one.
        let stack = drawn(
            r#"[{"id":"b0","kind":"cuboid","w":6,"d":4,"h":3},{"id":"t1","kind":"pyramid","h":4}]"#,
            r#"[{"id":"name-t1-pyramid-0","on":[{"id":"t1","kind":"pyramid"}],"type":"name","at":{"part":0,"corner":0},"text":"E′"}]"#,
            Turn {
                depth: [0.0, 0.0],
                pitch: 20.0,
                yaw: 30.0,
            },
            Look::Dashed,
            CARD,
        );
        let names: String = stack.names.iter().map(|name| name.text.as_str()).collect();
        assert_eq!(names, "ABCDE′FGHV");
        assert!(near(
            stack.names[4].at,
            [97.97704142243565, 163.68984633929728]
        ));
    }

    #[test]
    fn refs_off_their_part_read_as_missing() {
        let p = r#"[{"id":"p0","kind":"pyramid"}]"#;
        let figure = drawn(
            r#"[{"id":"p0","kind":"pyramid","w":5,"h":6}]"#,
            &format!(
                r#"[{{"id":"o1","on":{p},"type":"point","at":{{"part":0,"corner":9}},"text":"N"}},
                    {{"id":"o2","on":{p},"type":"point","at":{{"part":0,"corner":1.5}},"text":"N"}},
                    {{"id":"o3","on":{p},"type":"point","at":{{"part":3,"face":1,"u":0.2,"v":0.2}},"text":"N"}},
                    {{"id":"o5","on":{p},"type":"segment","from":{{"part":0,"edge":[0,2],"t":0.5}},"to":{{"part":0,"corner":4}}}},
                    {{"id":"o6","on":{p},"type":"segment","from":{{"part":0,"edge":[1,0],"t":0.25}},"to":{{"part":0,"corner":4}}}},
                    {{"id":"ob","on":{p},"type":"length","at":{{"segment":"nothing"}},"text":"q"}},
                    {{"id":"oc","on":{p},"type":"length","at":{{"part":0,"side":"left"}},"text":"q"}}]"#
            ),
            DEFAULT,
            Look::Dashed,
            CARD,
        );
        // Only the segment from a real edge (either way round) is drawn.
        let ids: Vec<&str> = figure.marks.iter().map(|mark| mark.id.as_str()).collect();
        assert_eq!(ids, ["o6"]);
    }
}
