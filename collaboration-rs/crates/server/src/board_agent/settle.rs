//! Points kept where they were caught (`graph/rules.ts`, Epo 2026-12-07 Q2
//! A): a point's rule names what it stands on (`on` a side, line, circle or
//! arc; at a `cross`ing; where a tangent from a point `touch`es; as far from
//! a point as a side is long, `equal`; turned as an `angle` is), and its
//! stored coordinates are where the rule puts it. The editor settles every
//! write it makes; an agent's write of a plane's elements or a shape's marks
//! is settled here the same way before the board's rules check it, so a
//! reader drawing stored coordinates draws them where the rule says.
//!
//! The arithmetic is JavaScript's, step for step: the same operations in the
//! same order, `Math.round` half up, `Math.hypot` as V8 sums it, so the
//! numbers stored match the editor's (`fixtures/settle-cases.json`, checked
//! by both sides). Sines and cosines come from the platform; a last-bit
//! difference from V8's never survives the rounding to 1e-4.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::Arc;

use serde_json::{Value, json};
use yrs::Any;

use super::records::{self, Held, number_json};
use super::shape_marks::{self, Place, ShapeFrame, Vec2, vec2};

const DEGREE: f64 = std::f64::consts::PI / 180.0;

/// JavaScript's `Math.round`: half up, as V8 rounds (ceiling, less one when
/// that is more than a half above).
pub fn js_round(x: f64) -> f64 {
    let up = x.ceil();
    if up - 0.5 <= x { up } else { up - 1.0 }
}

/// `Math.round(value * scale) / scale || 0`: no negative zero, NaN as 0.
fn rounded(value: f64, scale: f64) -> f64 {
    let out = js_round(value * scale) / scale;
    if out == 0.0 || out.is_nan() { 0.0 } else { out }
}

/// To a ten-thousandth, as a ruled point is stored (`round`).
pub fn round(value: f64) -> f64 {
    rounded(value, 1e4)
}

/// To a millionth, as a shape's places are stored (`tidy`).
pub fn tidy(value: f64) -> f64 {
    rounded(value, 1e6)
}

/// V8's `Math.hypot` of two: each over the larger, squared and summed with
/// Kahan's compensation, its root times the larger.
pub fn hypot(x: f64, y: f64) -> f64 {
    let (x, y) = (x.abs(), y.abs());
    if x == f64::INFINITY || y == f64::INFINITY {
        return f64::INFINITY;
    }
    if x.is_nan() || y.is_nan() {
        return f64::NAN;
    }
    let max = if y > x { y } else { x };
    if max == 0.0 {
        return 0.0;
    }
    let (mut sum, mut compensation) = (0.0_f64, 0.0_f64);
    for value in [x, y] {
        let n = value / max;
        let summand = n * n - compensation;
        let preliminary = sum + summand;
        compensation = (preliminary - sum) - summand;
        sum = preliminary;
    }
    sum.sqrt() * max
}

fn round_vec([x, y]: Vec2) -> Vec2 {
    [round(x), round(y)]
}

fn same(a: Vec2, b: Vec2) -> bool {
    (a[0] - b[0]).abs() < 1e-9 && (a[1] - b[1]).abs() < 1e-9
}

/// Degrees kept within 0 … 360.
fn turn_of(degrees: f64) -> f64 {
    ((degrees % 360.0) + 360.0) % 360.0
}

/* ------------------------------------------------------------ measure */

/// The angle at `vertex` from `first` to `second` in degrees: under 180°, or
/// round the other way when `reflex` (`measure.ts` `angleDegrees`).
fn angle_degrees(first: Vec2, vertex: Vec2, second: Vec2, reflex: bool) -> f64 {
    let a = [first[0] - vertex[0], first[1] - vertex[1]];
    let b = [second[0] - vertex[0], second[1] - vertex[1]];
    let turn = (a[0] * b[1] - a[1] * b[0])
        .atan2(a[0] * b[0] + a[1] * b[1])
        .abs();
    let degrees = (turn * 180.0) / std::f64::consts::PI;
    if reflex { 360.0 - degrees } else { degrees }
}

/// An arc's circle and sweep in radians, counterclockwise from `start` to
/// `end` (`measure.ts` `arcSweep`).
fn arc_sweep(center: Vec2, from: Vec2, to: Vec2, clockwise: bool) -> (f64, f64, f64) {
    let r = hypot(from[0] - center[0], from[1] - center[1]);
    let angle = |[x, y]: Vec2| (y - center[1]).atan2(x - center[0]);
    let start = angle(if clockwise { to } else { from });
    let mut end = angle(if clockwise { from } else { to });
    if end <= start {
        end += std::f64::consts::PI * 2.0;
    }
    (end, r, start)
}

/* ------------------------------------------------------------- tracks */

/// A graph element as far as rules read it.
struct Figure {
    kind: String,
    points: Vec<String>,
    center: Option<String>,
    radius: Option<f64>,
    clockwise: bool,
    reflex: bool,
}

impl Figure {
    fn of(element: &Value) -> Figure {
        let ids = |key: &str| {
            element
                .get(key)
                .and_then(Value::as_array)
                .map(|ids| {
                    ids.iter()
                        .map(|id| id.as_str().unwrap_or_default().to_owned())
                        .collect()
                })
                .unwrap_or_default()
        };
        let truthy = |key: &str| element.get(key).and_then(Value::as_bool) == Some(true);
        Figure {
            kind: element
                .get("type")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned(),
            points: ids("points"),
            center: element
                .get("center")
                .and_then(Value::as_str)
                .map(str::to_owned),
            radius: element.get("radius").and_then(Value::as_f64),
            clockwise: truthy("clockwise"),
            reflex: truthy("reflex"),
        }
    }
}

#[derive(Clone, Copy)]
struct Span {
    start: f64,
    sweep: f64,
}

/// Something a point can stand on (`Track`): `t` runs from `a` to `b` on a
/// piece (within `lo` … `hi`), in degrees round a circle (within an arc's
/// span). A polygon's piece is a `side`.
#[derive(Clone, Copy)]
enum Track {
    Line {
        a: Vec2,
        b: Vec2,
        lo: f64,
        hi: f64,
        offset: f64,
        side: bool,
    },
    Circle {
        c: Vec2,
        r: f64,
        span: Option<Span>,
    },
}

type At = HashMap<String, Vec2>;

/// An element's straight pieces and circles, where its points are now
/// (`tracksOf`).
fn tracks_of(figure: &Figure, at: &At) -> Vec<Track> {
    let point = |id: &String| at.get(id).copied();
    match figure.kind.as_str() {
        "segment" | "line" => {
            let (Some(a), Some(b)) = (
                figure.points.first().and_then(point),
                figure.points.get(1).and_then(point),
            ) else {
                return Vec::new();
            };
            if same(a, b) {
                return Vec::new();
            }
            let unbounded = figure.kind == "line";
            vec![Track::Line {
                a,
                b,
                hi: if unbounded { f64::INFINITY } else { 1.0 },
                lo: if unbounded { f64::NEG_INFINITY } else { 0.0 },
                offset: 0.0,
                side: false,
            }]
        }
        "polygon" => {
            let Some(corners) = figure.points.iter().map(point).collect::<Option<Vec<_>>>() else {
                return Vec::new();
            };
            (0..corners.len())
                .filter_map(|i| {
                    let (a, b) = (corners[i], corners[(i + 1) % corners.len()]);
                    (!same(a, b)).then_some(Track::Line {
                        a,
                        b,
                        hi: 1.0,
                        lo: 0.0,
                        offset: i as f64,
                        side: true,
                    })
                })
                .collect()
        }
        "circle" => match (figure.center.as_ref().and_then(point), figure.radius) {
            (Some(c), Some(r)) if r > 0.0 => vec![Track::Circle { c, r, span: None }],
            _ => Vec::new(),
        },
        "arc" | "sector" => {
            let (Some(c), Some(from), Some(to)) = (
                figure.center.as_ref().and_then(point),
                figure.points.first().and_then(point),
                figure.points.get(1).and_then(point),
            ) else {
                return Vec::new();
            };
            let (end, r, start) = arc_sweep(c, from, to, figure.clockwise);
            if r > 0.0 {
                vec![Track::Circle {
                    c,
                    r,
                    span: Some(Span {
                        start: start / DEGREE,
                        sweep: (end - start) / DEGREE,
                    }),
                }]
            } else {
                Vec::new()
            }
        }
        _ => Vec::new(),
    }
}

/// The point at `t` on a track.
fn on_track(track: &Track, t: f64) -> Vec2 {
    match *track {
        Track::Line { a, b, offset, .. } => {
            let share = t - offset;
            [a[0] + (b[0] - a[0]) * share, a[1] + (b[1] - a[1]) * share]
        }
        Track::Circle { c, r, .. } => {
            [c[0] + r * (t * DEGREE).cos(), c[1] + r * (t * DEGREE).sin()]
        }
    }
}

/// Whether degrees round a circle fall within an arc's sweep.
fn within_span(span: Span, degrees: f64) -> bool {
    turn_of(degrees - span.start) <= span.sweep + 1e-9
}

/// Degrees kept within an arc's sweep: past it, the end it is nearer.
fn into_span(span: Span, degrees: f64) -> f64 {
    if within_span(span, degrees) {
        return degrees;
    }
    let end = span.start + span.sweep;
    if turn_of(span.start - degrees) <= turn_of(degrees - end) {
        span.start
    } else {
        end
    }
}

/// Where `t` is on an element: on an arc within its sweep (`pointOn`).
fn point_on(figure: &Figure, t: f64, at: &At) -> Option<Vec2> {
    let tracks = tracks_of(figure, at);
    let first = tracks.first()?;
    if let Track::Circle { span, .. } = first {
        return Some(on_track(first, span.map_or(t, |span| into_span(span, t))));
    }
    if figure.kind != "polygon" {
        return Some(on_track(first, t));
    }
    // A polygon's side by its number; a side gone flat drops out.
    let sides = figure.points.len() as f64;
    let side = ((t.floor() % sides) + sides) % sides;
    tracks
        .iter()
        .find(|track| matches!(track, Track::Line { offset, .. } if *offset == side))
        .map(|track| on_track(track, side + (t - t.floor())))
}

/// A place two tracks cross, and whether it is on both as they are.
#[derive(Clone, Copy)]
struct Crossing {
    at: Vec2,
    on: bool,
}

fn along_piece(lo: f64, hi: f64, t: f64) -> bool {
    t >= lo - 1e-9 && t <= hi + 1e-9
}

fn in_span(c: Vec2, span: Option<Span>, at: Vec2) -> bool {
    span.is_none_or(|span| within_span(span, (at[1] - c[1]).atan2(at[0] - c[0]) / DEGREE))
}

/// Where two tracks cross (`crossTracks`): on both, or past a piece's end or
/// an arc's sweep where their whole lines and circles would; past a
/// polygon's side is no crossing of its own.
fn cross_tracks(p: &Track, q: &Track) -> Vec<Crossing> {
    if matches!(p, Track::Circle { .. }) && matches!(q, Track::Line { .. }) {
        return cross_tracks(q, p);
    }
    let mut out = Vec::new();
    let past_side =
        |track: &Track, on: bool| !on && matches!(track, Track::Line { side: true, .. });
    let mut add = |at: Vec2, on_p: bool, on_q: bool| {
        if !(past_side(p, on_p) || past_side(q, on_q)) {
            out.push(Crossing {
                at,
                on: on_p && on_q,
            });
        }
    };
    match (*p, *q) {
        (
            Track::Line {
                a: pa,
                b: pb,
                lo: plo,
                hi: phi,
                offset: poffset,
                ..
            },
            Track::Line {
                a: qa,
                b: qb,
                lo: qlo,
                hi: qhi,
                ..
            },
        ) => {
            let (r, s) = (
                [pb[0] - pa[0], pb[1] - pa[1]],
                [qb[0] - qa[0], qb[1] - qa[1]],
            );
            let cross = r[0] * s[1] - r[1] * s[0];
            if cross.abs() < 1e-12 {
                return out;
            }
            let (wx, wy) = (qa[0] - pa[0], qa[1] - pa[1]);
            let t = (wx * s[1] - wy * s[0]) / cross;
            let u = (wx * r[1] - wy * r[0]) / cross;
            add(
                on_track(p, t + poffset),
                along_piece(plo, phi, t),
                along_piece(qlo, qhi, u),
            );
        }
        (
            Track::Line {
                a: pa,
                b: pb,
                lo,
                hi,
                offset,
                ..
            },
            Track::Circle { c, r, span },
        ) => {
            let (dx, dy) = (pb[0] - pa[0], pb[1] - pa[1]);
            let (fx, fy) = (pa[0] - c[0], pa[1] - c[1]);
            let a = dx * dx + dy * dy;
            let b = 2.0 * (fx * dx + fy * dy);
            let cc = fx * fx + fy * fy - r * r;
            let disc = b * b - 4.0 * a * cc;
            if disc < 0.0 {
                return out;
            }
            let root = disc.sqrt();
            let roots = [(-b - root) / (2.0 * a), (-b + root) / (2.0 * a)];
            // A truthy root: neither 0 nor NaN.
            let take = if root != 0.0 && !root.is_nan() {
                &roots[..]
            } else {
                &roots[1..]
            };
            for &t in take {
                let at = on_track(p, t + offset);
                add(at, along_piece(lo, hi, t), in_span(c, span, at));
            }
        }
        (
            Track::Circle {
                c: pc,
                r: pr,
                span: pspan,
            },
            Track::Circle {
                c: qc,
                r: qr,
                span: qspan,
            },
        ) => {
            let (dx, dy) = (qc[0] - pc[0], qc[1] - pc[1]);
            let d = hypot(dx, dy);
            if d == 0.0 || d.is_nan() || d > pr + qr || d < (pr - qr).abs() {
                return out;
            }
            let along = (pr * pr - qr * qr + d * d) / (2.0 * d);
            let h = (0.0_f64.max(pr * pr - along * along)).sqrt();
            let (mx, my) = (pc[0] + (dx * along) / d, pc[1] + (dy * along) / d);
            let both = [
                [mx - (dy * h) / d, my + (dx * h) / d],
                [mx + (dy * h) / d, my - (dx * h) / d],
            ];
            let take = if h > 1e-12 { &both[..] } else { &both[..1] };
            for &at in take {
                add(at, in_span(pc, pspan, at), in_span(qc, qspan, at));
            }
        }
        _ => {}
    }
    out
}

/// Where the two tangents from `from` touch a circle, counterclockwise one
/// first; none from inside it (`touchPoints`).
fn touch_points(circle: &Figure, from: Vec2, at: &At) -> Vec<Vec2> {
    let Some(&Track::Circle { c, r, .. }) = tracks_of(circle, at).first() else {
        return Vec::new();
    };
    let (dx, dy) = (from[0] - c[0], from[1] - c[1]);
    let d = hypot(dx, dy);
    if d <= r {
        return Vec::new();
    }
    let toward = dy.atan2(dx);
    let spread = (r / d).acos();
    [toward + spread, toward - spread]
        .iter()
        .map(|turn| [c[0] + r * turn.cos(), c[1] + r * turn.sin()])
        .collect()
}

/* -------------------------------------------------------------- rules */

#[derive(Clone, Debug)]
enum Construction {
    Parallel,
    Perpendicular,
    Foot,
    Bisector,
}

/// A point's rule as the validator takes it (`PointRule`).
#[derive(Clone, Debug)]
enum Rule {
    On {
        of: String,
        t: f64,
    },
    Cross {
        of: [String; 2],
    },
    Divide {
        of: [String; 2],
        ratio: Vec2,
    },
    Construct {
        of: [String; 2],
        from: String,
        kind: Construction,
    },
    Touch {
        of: String,
        from: String,
        pick: f64,
    },
    Equal {
        of: [String; 2],
        from: String,
        turn: f64,
    },
    Angle {
        of: String,
        at: String,
        from: String,
        far: f64,
        clockwise: bool,
    },
}

impl Rule {
    /// A rule of its kind's fields; none for anything else, which the
    /// board's rules then refuse.
    fn of(value: &Value) -> Option<Rule> {
        let text = |key: &str| value.get(key).and_then(Value::as_str).map(str::to_owned);
        let number = |key: &str| value.get(key).and_then(Value::as_f64);
        let pair = |key: &str| match value.get(key)?.as_array()?.as_slice() {
            [a, b] => Some([a.as_str()?.to_owned(), b.as_str()?.to_owned()]),
            _ => None,
        };
        Some(match value.get("kind")?.as_str()? {
            "on" => Rule::On {
                of: text("of")?,
                t: number("t")?,
            },
            "cross" => Rule::Cross { of: pair("of")? },
            "divide" => Rule::Divide {
                of: pair("of")?,
                ratio: vec2(value.get("ratio")?)?,
            },
            kind @ ("parallel" | "perpendicular" | "foot" | "bisector") => Rule::Construct {
                of: pair("of")?,
                from: text("from")?,
                kind: match kind {
                    "parallel" => Construction::Parallel,
                    "perpendicular" => Construction::Perpendicular,
                    "foot" => Construction::Foot,
                    _ => Construction::Bisector,
                },
            },
            "touch" => Rule::Touch {
                of: text("of")?,
                from: text("from")?,
                pick: number("pick")?,
            },
            "equal" => Rule::Equal {
                of: pair("of")?,
                from: text("from")?,
                turn: number("turn")?,
            },
            "angle" => Rule::Angle {
                of: text("of")?,
                at: text("at")?,
                from: text("from")?,
                far: number("far")?,
                clockwise: value.get("clockwise").and_then(Value::as_bool) == Some(true),
            },
            _ => return None,
        })
    }

    /// The ids a rule stands on (`ruleRefs`).
    fn refs(&self) -> Vec<&str> {
        match self {
            Rule::On { of, .. } => vec![of],
            Rule::Cross { of } | Rule::Divide { of, .. } => vec![&of[0], &of[1]],
            Rule::Touch { of, from, .. } => vec![of, from],
            Rule::Equal { of, from, .. } | Rule::Construct { of, from, .. } => {
                vec![&of[0], &of[1], from]
            }
            Rule::Angle { of, at, from, .. } => vec![of, at, from],
        }
    }
}

/// The size in degrees of angle mark `angle`.
fn angle_size(angle: Option<&Figure>, at: &At) -> Option<f64> {
    let angle = angle.filter(|angle| angle.kind == "angle")?;
    let point = |i: usize| angle.points.get(i).and_then(|id| at.get(id)).copied();
    Some(angle_degrees(point(0)?, point(1)?, point(2)?, angle.reflex))
}

// As in graph/rules.ts, avoid overflowing the sum of large ratio parts.
fn share(m: f64, n: f64) -> f64 {
    if m > n {
        1.0 / (1.0 + n / m)
    } else {
        (m / n) / (1.0 + m / n)
    }
}

// Shorten a shape's direction along its line before storage. Clamping
// each coordinate separately would change the slope on wide or tall shapes.
fn direction_point(p: Vec2, dx: f64, dy: f64, reach: Option<Vec2>) -> Option<Vec2> {
    let room = |position: f64, step: f64, edge: f64| {
        if step == 0.0 {
            1.0
        } else {
            (step.signum() * edge - position) / step
        }
    };
    let extent = |sign: f64| match reach {
        Some([w, h]) => 1.0_f64
            .min(room(p[0], dx * sign, w))
            .min(room(p[1], dy * sign, h)),
        None => 1.0,
    };
    let forward = extent(1.0);
    let t = if forward > 0.0 {
        forward
    } else {
        -extent(-1.0).max(0.0)
    };
    (t != 0.0).then_some([p[0] + dx * t, p[1] + dy * t])
}

/// Where a rule puts its point, which is `now` at: a crossing on the one
/// nearest it; none while it can't (`placeByRule`).
fn place_by_rule(
    rule: &Rule,
    by_id: &HashMap<String, Figure>,
    at: &At,
    now: Vec2,
    reach: Option<Vec2>,
) -> Option<Vec2> {
    match rule {
        Rule::On { of, t } => point_on(by_id.get(of)?, *t, at),
        Rule::Cross { of } => {
            let (first, second) = (by_id.get(&of[0])?, by_id.get(&of[1])?);
            let gap = |[x, y]: Vec2| hypot(x - now[0], y - now[1]);
            let mut best: Option<Crossing> = None;
            for p in tracks_of(first, at) {
                for q in tracks_of(second, at) {
                    for each in cross_tracks(&p, &q) {
                        if best.is_none_or(|best| gap(each.at) < gap(best.at)) {
                            best = Some(each);
                        }
                    }
                }
            }
            best.filter(|best| best.on).map(|best| best.at)
        }
        Rule::Divide { of, ratio } => {
            let (&a, &b) = (at.get(&of[0])?, at.get(&of[1])?);
            if same(a, b) || ratio[0] <= 0.0 || ratio[1] <= 0.0 {
                return None;
            }
            let t = share(ratio[0], ratio[1]);
            Some([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t])
        }
        Rule::Construct { of, from, kind } => {
            let (&a, &b, &p) = (at.get(&of[0])?, at.get(&of[1])?, at.get(from)?);
            if same(a, b) {
                return None;
            }
            let (dx, dy) = (b[0] - a[0], b[1] - a[1]);
            let (x, y) = (p[0] - a[0], p[1] - a[1]);
            let t = match kind {
                Construction::Parallel => return direction_point(p, dx, dy, reach),
                Construction::Perpendicular => return direction_point(p, -dy, dx, reach),
                Construction::Foot => (x * dx + y * dy) / (dx * dx + dy * dy),
                Construction::Bisector => {
                    if x * dy == y * dx {
                        return None;
                    }
                    share(hypot(x, y), hypot(p[0] - b[0], p[1] - b[1]))
                }
            };
            Some([a[0] + dx * t, a[1] + dy * t])
        }
        Rule::Touch { of, from, pick } => {
            let touches = touch_points(by_id.get(of)?, *at.get(from)?, at);
            // An index past the list, or not a whole one, has none.
            (pick.fract() == 0.0 && *pick >= 0.0)
                .then(|| touches.get(*pick as usize).copied())
                .flatten()
        }
        Rule::Equal { of, from, turn } => {
            let (a, b, from) = (at.get(&of[0])?, at.get(&of[1])?, at.get(from)?);
            let length = hypot(b[0] - a[0], b[1] - a[1]);
            Some([
                from[0] + length * (turn * DEGREE).cos(),
                from[1] + length * (turn * DEGREE).sin(),
            ])
        }
        Rule::Angle {
            of,
            at: vertex,
            from,
            far,
            clockwise,
        } => {
            let (vertex, from) = (at.get(vertex).copied(), at.get(from).copied());
            let size = angle_size(by_id.get(of), at);
            let (Some(vertex), Some(from), Some(size)) = (vertex, from, size) else {
                return None;
            };
            if same(vertex, from) {
                return None;
            }
            let turn = (from[1] - vertex[1]).atan2(from[0] - vertex[0])
                + (if *clockwise { -size } else { size }) * DEGREE;
            Some([vertex[0] + far * turn.cos(), vertex[1] + far * turn.sin()])
        }
    }
}

/// What settling did to one ruled point: its rule dropped, where it went.
#[derive(Default)]
struct Settled {
    free: bool,
    coords: Option<Vec2>,
}

fn id_of(element: &Value) -> &str {
    element
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or_default()
}

/// Every ruled point where its rule puts it, again until nothing moves
/// (`settle`). A rule whose element or point is gone is dropped and its
/// point stays where it is, free. A rule the validator would refuse is left
/// as it is, for the board's rules to refuse. None when nothing changed.
pub fn settle(elements: &[Value]) -> Option<Vec<Value>> {
    settle_with_reach(elements, None)
}
fn settle_with_reach(elements: &[Value], reach: Option<Vec2>) -> Option<Vec<Value>> {
    let is_point = |element: &&Value| element.get("type").and_then(Value::as_str) == Some("point");
    let ruled: Vec<(&str, Rule)> = elements
        .iter()
        .filter(is_point)
        .filter_map(|element| Some((id_of(element), Rule::of(element.get("rule")?)?)))
        .collect();
    if ruled.is_empty() {
        return None;
    }
    let mut by_id: HashMap<String, Figure> = HashMap::new();
    let mut at: At = HashMap::new();
    for element in elements {
        let id = id_of(element).to_owned();
        by_id.insert(id.clone(), Figure::of(element));
        if is_point(&element) {
            match element.get("coords").and_then(vec2) {
                Some(coords) => at.insert(id, coords),
                None => at.remove(&id),
            };
        }
    }
    let mut out: HashMap<&str, Settled> = HashMap::new();
    for (id, rule) in &ruled {
        if !rule.refs().iter().all(|id| by_id.contains_key(*id)) {
            out.entry(id).or_default().free = true;
        }
    }
    for _ in 0..=ruled.len() {
        let mut moving = false;
        for (id, rule) in &ruled {
            if out.get(id).is_some_and(|settled| settled.free) {
                continue;
            }
            let Some(&now) = at.get(*id) else {
                continue;
            };
            let Some(coords) = place_by_rule(rule, &by_id, &at, now, reach) else {
                continue;
            };
            let next = round_vec(coords);
            if same(now, next) {
                continue;
            }
            at.insert((*id).to_owned(), next);
            out.entry(id).or_default().coords = Some(next);
            moving = true;
        }
        if !moving {
            break;
        }
    }
    if out.is_empty() {
        return None;
    }
    Some(
        elements
            .iter()
            .map(|element| match out.get(id_of(element)) {
                Some(settled) if is_point(&element) => {
                    let mut point = element.as_object().cloned().unwrap_or_default();
                    if settled.free {
                        point.remove("rule");
                    }
                    if let Some([x, y]) = settled.coords {
                        point.insert("coords".into(), json!([number_json(x), number_json(y)]));
                    }
                    Value::Object(point)
                }
                _ => element.clone(),
            })
            .collect(),
    )
}

/* ---------------------------------------------------- stored elements */

/// A keyed list's entry with its element replaced, its order kept.
fn with_element(entry: &Held, element: &Value) -> Held {
    let mut fields = match entry {
        Held::Plain(Any::Map(fields)) => (**fields).clone(),
        _ => std::collections::HashMap::new(),
    };
    fields.insert("element".into(), notes::figure_map::json_any(element));
    Held::Plain(Any::Map(Arc::new(fields)))
}

/// A keyed list's elements in order, as JSON.
fn listed(held: &Held) -> Vec<Value> {
    records::keyed_items(held)
        .iter()
        .map(|(_, _, element)| records::any_json(element).unwrap_or(Value::Null))
        .collect()
}

/// A plane's or a marked shape's figure settled as the editor settles its
/// writes: a plane's elements in plane units; a shape's marks on its type in
/// the shape's frame, its outline among what points stand on.
///
/// What the write sends new or changed against `before` (the record as
/// stored; none for an add) is checked first: settling would drop a rule
/// from it where the editor never stores one, losing what the agent asked
/// for without a word (`rules_hold`, `marks_hold`). People's merged
/// leftovers are settled as the editor settles them: a rule whose element
/// went is dropped.
pub fn settle_element(
    kind: &str,
    stored: &mut BTreeMap<String, Held>,
    before: Option<&BTreeMap<String, Held>>,
) -> Result<(), String> {
    match kind {
        "plane" => settle_plane(stored, before),
        "shape" => settle_shape(stored, before),
        _ => Ok(()),
    }
}

/// What a write sends against the record as stored (`before`; none for an
/// add): the ids of the list's entries that are new or changed, of the points
/// whose rule is, and of what the figure held before (`was`), which tells an
/// element this write removed from one a person's merge left out.
struct Sent<'a> {
    entries: HashSet<&'a str>,
    rules: HashSet<&'a str>,
    was: HashSet<String>,
}

impl<'a> Sent<'a> {
    fn of(list: &'a [Value], before: &[Value], was: HashSet<String>) -> Sent<'a> {
        let before: HashMap<&str, &Value> =
            before.iter().map(|entry| (id_of(entry), entry)).collect();
        let mut sent = Sent {
            entries: HashSet::new(),
            rules: HashSet::new(),
            was,
        };
        for entry in list {
            let id = id_of(entry);
            let held = before.get(id);
            if held.is_none_or(|held| *held != entry) {
                sent.entries.insert(id);
            }
            if entry.get("rule").is_some()
                && held.is_none_or(|held| held.get("rule") != entry.get("rule"))
            {
                sent.rules.insert(id);
            }
        }
        sent
    }
}

/// Each rule names elements the figure holds, except one a person's merge
/// left without its element, which settling drops as the editor drops it: a
/// rule the write sends naming one it lacks is refused, and so is one whose
/// element this write removes (send the point without its rule instead).
fn rules_hold(elements: &[Value], sent: &Sent) -> Result<(), String> {
    let held: HashSet<&str> = elements.iter().map(id_of).collect();
    for element in elements {
        if element.get("type").and_then(Value::as_str) != Some("point") {
            continue;
        }
        let Some(rule) = element.get("rule").and_then(Rule::of) else {
            continue;
        };
        let id = id_of(element);
        let Some(missing) = rule.refs().into_iter().find(|name| !held.contains(name)) else {
            continue;
        };
        if sent.rules.contains(id) {
            return Err(format!(
                "point {id}: its rule names {missing}, which is not in the figure"
            ));
        }
        if sent.was.contains(missing) {
            return Err(format!(
                "point {id}: its rule names {missing}, which this write removes: send {id} without its rule, or keep {missing}"
            ));
        }
    }
    Ok(())
}

/// Each mark the write sent is on the shape's type (the editor writes no
/// other: marks of another type are kept, never written), and each point
/// stands where it is kept: a ready-made point at its own place with no rule
/// (the shape puts it there; the editor drags the corner instead), a point on
/// the outline by a number `at` with no rule of its own (the outline is its
/// rule).
fn marks_hold(
    marks: &[Value],
    shape: &str,
    ready: &[(Place, String)],
    sent: &Sent,
) -> Result<(), String> {
    let text = |mark: &Value, key: &str| mark.get(key).and_then(Value::as_str).map(str::to_owned);
    for mark in marks {
        let id = id_of(mark);
        if !sent.entries.contains(id) {
            continue;
        }
        let on = text(mark, "shape").unwrap_or_default();
        if on != shape {
            return Err(format!(
                "mark {id} is on {on}, but the shape's marks are on {shape}"
            ));
        }
        if text(mark, "type").as_deref() != Some("point") {
            continue;
        }
        let ruled = mark.get("rule").is_some_and(|rule| !rule.is_null());
        let at = mark.get("at").and_then(Place::of);
        if let Some((own, _)) = ready.iter().find(|(_, ready)| ready == id) {
            if ruled {
                return Err(format!(
                    "point {id} stands where its shape puts it and takes no rule: give the shape's corners instead"
                ));
            }
            if at != Some(*own) {
                return Err(format!(
                    "point {id} stands where its shape puts it: its at is {}",
                    own.json()
                ));
            }
        } else if ruled && matches!(at, Some(Place::Along(_))) {
            return Err(format!(
                "point {id} is on the outline by its number at and takes no other rule: give at as [sx, sy] shares"
            ));
        }
    }
    Ok(())
}

fn settle_plane(
    stored: &mut BTreeMap<String, Held>,
    before: Option<&BTreeMap<String, Held>>,
) -> Result<(), String> {
    let Some(held @ Held::Map(_)) = stored.get("elements") else {
        return Ok(());
    };
    let list = listed(held);
    let was = before
        .and_then(|before| before.get("elements"))
        .map(listed)
        .unwrap_or_default();
    let ids = was
        .iter()
        .map(|element| id_of(element).to_owned())
        .collect();
    rules_hold(&list, &Sent::of(&list, &was, ids))?;
    let Some(after) = settle(&list) else {
        return Ok(());
    };
    let Some(Held::Map(entries)) = stored.get_mut("elements") else {
        return Ok(());
    };
    for (old, new) in list.iter().zip(&after) {
        if old != new
            && let Some(entry) = entries.get_mut(id_of(new))
        {
            *entry = with_element(entry, new);
        }
    }
    Ok(())
}

fn plain<'a>(stored: &'a BTreeMap<String, Held>, key: &str) -> Option<&'a Any> {
    match stored.get(key) {
        Some(Held::Plain(value)) => Some(value),
        _ => None,
    }
}

fn plain_str<'a>(stored: &'a BTreeMap<String, Held>, key: &str) -> Option<&'a str> {
    match plain(stored, key) {
        Some(Any::String(text)) => Some(text),
        _ => None,
    }
}

/// A shape's number as its model reads it: stored, else the field's own
/// default (`board_catalog::DEFAULTS`, what `addElement` writes).
fn shape_number(stored: &BTreeMap<String, Held>, key: &str) -> Option<f64> {
    match plain(stored, key) {
        Some(Any::Number(number)) => Some(*number),
        Some(_) => None,
        None => board_catalog::DEFAULTS
            .iter()
            .find(|(kind, _)| *kind == "shape")
            .and_then(|(_, keys)| keys.iter().find(|(name, _)| *name == key))
            .and_then(|(_, text)| text.parse().ok()),
    }
}

/// A stored list of numbers (a marks frame).
fn numbers_of(stored: &BTreeMap<String, Held>, key: &str) -> Option<Vec<f64>> {
    let value = plain(stored, key).and_then(records::any_json)?;
    value.as_array()?.iter().map(Value::as_f64).collect()
}

/// A shape's figure as the editor holds it: its marks' type and its
/// outline, none for a shape short of what its outline is drawn from (its
/// type and place) or one that takes no marks.
pub(super) fn figure_of(stored: &BTreeMap<String, Held>) -> Option<(String, shape_marks::Outline)> {
    let shape_type = plain_str(stored, "shapeType")?;
    let radius = shape_number(stored, "radius")?;
    let stroke_width = shape_number(stored, "strokeWidth")?;
    let [_, _, w, h] = plain_str(stored, "xywh").and_then(super::rules::place)?;
    if !shape_marks::takes_marks(shape_type, radius) {
        return None;
    }
    let corners: Option<Vec<Vec2>> = plain(stored, "corners")
        .and_then(records::any_json)
        .and_then(|corners| corners.as_array()?.iter().map(vec2).collect());
    let marks_frame = match numbers_of(stored, "marksFrame").as_deref() {
        Some(&[x, y, fw, fh]) => Some([x, y, fw, fh]),
        _ => None,
    };
    let outline = shape_marks::outline_of(&ShapeFrame {
        shape_type,
        corners: corners.as_deref(),
        marks_frame,
        stroke_width,
        w,
        h,
    });
    let shape = shape_marks::mark_type_of(
        shape_type,
        corners.as_ref().map(Vec::len),
        plain_str(stored, "from"),
    );
    Some((shape.to_owned(), outline))
}

/// A figure's ready-made points, by its outline's corners.
fn ready_of(shape: &str, outline: &shape_marks::Outline) -> Vec<(Place, String)> {
    let corners = match &outline.rim {
        shape_marks::Rim::Polygon(corners) => corners.len(),
        shape_marks::Rim::Circle(_) => 0,
    };
    shape_marks::ready_places(shape, corners)
}

/// The shape's marks on its type as the editor holds them (`editedElements`:
/// its ready-made points not stored, then its marks as graph elements, the
/// stand-ins for ready-made points not stored giving way), settled with its
/// outline first (`tools.ts` `settled`), and each mark that moved stored
/// back as the editor stores it (`markOfGraph`). A shape whose figure can't
/// be drawn is left as it is for the board's rules to read.
fn settle_shape(
    stored: &mut BTreeMap<String, Held>,
    before: Option<&BTreeMap<String, Held>>,
) -> Result<(), String> {
    let Some(marks @ Held::Map(_)) = stored.get("marks") else {
        return Ok(());
    };
    let Some((shape, outline)) = figure_of(stored) else {
        return Ok(());
    };
    let marks = listed(marks);
    let held = before
        .and_then(|before| before.get("marks"))
        .map(listed)
        .unwrap_or_default();
    // What the figure held: its marks on its type, its ready-made points and
    // its outline.
    let mut was = HashSet::new();
    if let Some((type_before, outline_before)) = before.and_then(figure_of) {
        was.extend(
            held.iter()
                .filter(|mark| mark.get("shape").and_then(Value::as_str) == Some(&type_before))
                .map(|mark| id_of(mark).to_owned()),
        );
        was.extend(
            ready_of(&type_before, &outline_before)
                .into_iter()
                .map(|(_, id)| id),
        );
        was.insert(shape_marks::outline_id(&type_before));
    }
    let changed = settled_marks(&marks, &shape, &outline, &Sent::of(&marks, &held, was))?;
    let Some(Held::Map(entries)) = stored.get_mut("marks") else {
        return Ok(());
    };
    for mark in changed {
        if let Some(entry) = entries.get_mut(id_of(&mark)) {
            *entry = with_element(entry, &mark);
        }
    }
    Ok(())
}

/// Storage clips outlying points to the shape's reach. Reject that change
/// for a foot or any point it depends on, as in graph/tools.ts.
fn check_foot_reach(after: &[Value], reach: Vec2) -> Result<(), String> {
    let mut affected: HashSet<&str> = after
        .iter()
        .filter(|p| {
            p.get("coords")
                .and_then(vec2)
                .is_some_and(|[x, y]| x.abs() > reach[0] || y.abs() > reach[1])
        })
        .map(id_of)
        .collect();
    if affected.is_empty() {
        return Ok(());
    }
    loop {
        let before = affected.len();
        for element in after {
            let id = id_of(element);
            if !affected.contains(id) {
                let figure = Figure::of(element);
                let touches = figure
                    .points
                    .iter()
                    .chain(&figure.center)
                    .any(|p| affected.contains(p.as_str()))
                    || element
                        .get("rule")
                        .and_then(Rule::of)
                        .is_some_and(|rule| rule.refs().iter().any(|p| affected.contains(p)));
                if !touches {
                    continue;
                }
                affected.insert(id);
            }
            if element.pointer("/rule/kind").and_then(Value::as_str) == Some("foot") {
                return Err(format!(
                    "perpendicular foot {id} or a source lies outside the shape's drawing range"
                ));
            }
        }
        if affected.len() == before {
            return Ok(());
        }
    }
}

/// The marks settling rewrites, each as it is stored next.
fn settled_marks(
    marks: &[Value],
    shape: &str,
    outline: &shape_marks::Outline,
    sent: &Sent,
) -> Result<Vec<Value>, String> {
    let kept: HashSet<&str> = marks.iter().map(id_of).collect();
    let ready = ready_of(shape, outline);
    marks_hold(marks, shape, &ready, sent)?;
    let is_ready = |id: &str| ready.iter().any(|(_, own)| own == id);
    let mut elements = vec![shape_marks::outline_element(shape, outline)];
    for (place, id) in &ready {
        if kept.contains(id.as_str()) {
            continue;
        }
        // Its name is the editor's to give; settling never moves it.
        if let Some([x, y]) = shape_marks::place_at(outline, *place) {
            elements.push(
                json!({ "coords": [number_json(x), number_json(y)], "id": id, "type": "point" }),
            );
        }
    }
    elements.extend(
        shape_marks::marks_to_graph(marks, shape, outline)
            .into_iter()
            .filter(|element| kept.contains(id_of(element)) || !is_ready(id_of(element))),
    );
    rules_hold(&elements, sent)?;
    let reach = outline.span.map(|v| v * shape_marks::PLACE_REACH);
    let after = settle_with_reach(&elements, Some(reach));
    // A source can move along the perpendicular without moving its foot.
    check_foot_reach(after.as_deref().unwrap_or(&elements), reach)?;
    let Some(after) = after else {
        return Ok(Vec::new());
    };
    let stored: HashMap<&str, &Value> = marks.iter().map(|mark| (id_of(mark), mark)).collect();
    Ok(elements
        .iter()
        .zip(&after)
        .skip(1)
        .filter(|(old, new)| old != new)
        .filter_map(|(_, new)| shape_marks::mark_of_graph(new, shape, outline))
        .filter(|mark| stored.get(id_of(mark)).is_some_and(|held| *held != mark))
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn point(id: &str, coords: [f64; 2], rule: Option<Value>) -> Value {
        let mut point = json!({ "coords": [number_json(coords[0]), number_json(coords[1])], "id": id, "type": "point" });
        if let Some(rule) = rule {
            point["rule"] = rule;
        }
        point
    }

    fn coords(elements: &[Value], id: &str) -> Value {
        elements
            .iter()
            .find(|element| element["id"] == id)
            .map(|element| element["coords"].clone())
            .unwrap_or(Value::Null)
    }

    fn segment(id: &str, a: &str, b: &str) -> Value {
        json!({ "id": id, "points": [a, b], "type": "segment" })
    }

    #[test]
    fn rounds_and_measures_as_javascript() {
        assert_eq!(js_round(2.5), 3.0);
        assert_eq!(js_round(-2.5), -2.0);
        assert_eq!(js_round(0.499_999_999_999_999_94), 0.0);
        assert_eq!(round(-0.00001), 0.0);
        assert!(round(-0.00001).is_sign_positive());
        assert_eq!(round(f64::NAN), 0.0);
        assert_eq!(tidy(1.234_567_5), 1.234_568);
        assert_eq!(hypot(3.0, 4.0), 5.0);
        assert_eq!(hypot(0.0, -0.0), 0.0);
    }

    /// A point on a side follows its corner; a crossing stays where the two
    /// cross.
    #[test]
    fn on_and_cross() {
        let elements = [
            point("A", [0.0, 0.0], None),
            point("B", [8.0, 0.0], None),
            segment("AB", "A", "B"),
            json!({ "center": "A", "id": "c", "radius": 2, "type": "circle" }),
            point(
                "M",
                [2.0, 0.0],
                Some(json!({ "kind": "on", "of": "AB", "t": 0.5 })),
            ),
            point(
                "X",
                [2.0, 0.0],
                Some(json!({ "kind": "cross", "of": ["AB", "c"] })),
            ),
        ];
        let next = settle(&elements).unwrap();
        assert_eq!(coords(&next, "M"), json!([4, 0]));
        assert_eq!(coords(&next, "X"), json!([2, 0]));
    }

    /// A length kept equal to a side, and an angle kept equal to a marked
    /// one.
    #[test]
    fn equal_and_angle() {
        let elements = [
            point("A", [0.0, 0.0], None),
            point("B", [4.0, 0.0], None),
            point("C", [0.0, 3.0], None),
            segment("AB", "A", "B"),
            json!({ "id": "right", "points": ["B", "A", "C"], "type": "angle" }),
            point(
                "E",
                [0.0, 0.0],
                Some(json!({ "from": "C", "kind": "equal", "of": ["A", "B"], "turn": 0 })),
            ),
            point(
                "F",
                [0.0, 0.0],
                Some(json!({ "at": "B", "far": 2, "from": "A", "kind": "angle", "of": "right" })),
            ),
        ];
        let next = settle(&elements).unwrap();
        assert_eq!(coords(&next, "E"), json!([4, 3]));
        // 90° counterclockwise from BA (pointing left) points down.
        assert_eq!(coords(&next, "F"), json!([4, -2]));
    }

    #[test]
    fn slanted_direction_stays_perpendicular_on_a_wide_shape() {
        let elements = vec![
            point("A", [-100.0, -5.0], None),
            point("B", [100.0, 5.0], None),
            point("P", [12.0, 0.0], None),
            point(
                "X",
                [0.0, 0.0],
                Some(json!({"kind":"perpendicular","from":"P","of":["A","B"]})),
            ),
        ];
        let next = settle_with_reach(&elements, Some([400.0, 20.0])).unwrap();
        assert_eq!(coords(&next, "X"), json!([11, 20]));
    }

    #[test]
    fn constructions_follow_source_points() {
        let mut elements = vec![
            point("A", [0.0, 0.0], None),
            point("B", [4.0, 0.0], None),
            point("P", [0.0, 3.0], None),
            point(
                "R",
                [0.0, 0.0],
                Some(json!({"kind":"divide","of":["A","B"],"ratio":[1,3]})),
            ),
        ];
        for kind in ["parallel", "perpendicular", "foot", "bisector"] {
            elements.push(point(
                kind,
                [1.0, 1.0],
                Some(json!({"kind":kind,"of":["A","B"],"from":"P"})),
            ));
        }
        let next = settle(&elements).unwrap();
        assert_eq!(coords(&next, "parallel"), json!([4, 3]));
        assert_eq!(coords(&next, "perpendicular"), json!([0, 7]));
        assert_eq!(coords(&next, "R"), json!([1, 0]));
        assert_eq!(coords(&next, "bisector"), json!([1.5, 0]));
        let moved = with_moved(&next, &json!([point("P", [5.0, 3.0], None)]));
        let next = settle(&moved).unwrap();
        assert_eq!(coords(&next, "foot"), json!([5, 0]));
        assert_eq!(coords(&next, "parallel"), json!([9, 3]));
    }

    /// Where tangents from a point outside touch a circle, counterclockwise
    /// one first; none from inside.
    #[test]
    fn touch() {
        let rule =
            |pick: u8| Some(json!({ "from": "P", "kind": "touch", "of": "c", "pick": pick }));
        let elements = [
            point("A", [0.0, 0.0], None),
            json!({ "center": "A", "id": "c", "radius": 2, "type": "circle" }),
            point("P", [4.0, 0.0], None),
            point("T", [0.0, 0.0], rule(0)),
            point("U", [0.0, 0.0], rule(1)),
        ];
        let next = settle(&elements).unwrap();
        // Seen from (4, 0) the touching points sit at ±60° round the centre.
        assert_eq!(coords(&next, "T"), json!([1, 1.7321]));
        assert_eq!(coords(&next, "U"), json!([1, -1.7321]));
        let mut inside = elements.clone();
        inside[2] = point("P", [1.0, 0.0], None);
        assert_eq!(settle(&inside), None);
    }

    /// A rule whose element is gone is dropped, its point kept where it is;
    /// one the validator would refuse is left for it.
    #[test]
    fn a_rule_without_its_element_goes() {
        let next = settle(&[
            point("A", [0.0, 0.0], None),
            point(
                "M",
                [1.0, 1.0],
                Some(json!({ "kind": "on", "of": "gone", "t": 0.5 })),
            ),
        ])
        .unwrap();
        assert_eq!(next[1], point("M", [1.0, 1.0], None));
        let odd = [
            point("A", [0.0, 0.0], None),
            point(
                "M",
                [1.0, 1.0],
                Some(json!({ "kind": "near", "of": "gone" })),
            ),
        ];
        assert_eq!(settle(&odd), None);
    }

    /// A crossing keeps to its own of two as the other goes past an end; a
    /// point on an arc stays within its sweep as an end moves; a point on a
    /// side follows a ruled corner.
    #[test]
    fn ends_sweeps_and_chains() {
        let next = settle(&[
            point("A", [3.0, 0.0], None),
            point("B", [8.0, 0.0], None),
            segment("AB", "A", "B"),
            point("K", [4.0, 0.0], None),
            json!({ "center": "K", "id": "k", "radius": 2, "type": "circle" }),
            point(
                "X",
                [6.0, 0.0],
                Some(json!({ "kind": "cross", "of": ["AB", "k"] })),
            ),
            point(
                "Y",
                [2.0, 0.0],
                Some(json!({ "kind": "cross", "of": ["AB", "k"] })),
            ),
        ]);
        assert_eq!(next, None, "X stays, Y has no crossing left");

        let next = settle(&[
            point("O", [0.0, 0.0], None),
            point("S", [2.0, 0.0], None),
            point("E", [3.0_f64.sqrt(), 1.0], None),
            json!({ "center": "O", "id": "arc", "points": ["S", "E"], "type": "arc" }),
            point(
                "P",
                [1.0, 1.0],
                Some(json!({ "kind": "on", "of": "arc", "t": 45 })),
            ),
        ])
        .unwrap();
        assert_eq!(coords(&next, "P"), json!([1.7321, 1]));

        let next = settle(&[
            point("A", [0.0, 0.0], None),
            point("B", [4.0, 0.0], None),
            segment("AB", "A", "B"),
            point(
                "D",
                [0.0, 0.0],
                Some(json!({ "kind": "on", "of": "AB", "t": 1 })),
            ),
            segment("AD", "A", "D"),
            point(
                "E",
                [0.0, 0.0],
                Some(json!({ "kind": "on", "of": "AD", "t": 0.5 })),
            ),
        ])
        .unwrap();
        assert_eq!(
            (coords(&next, "D"), coords(&next, "E")),
            (json!([4, 0]), json!([2, 0]))
        );
    }

    const CASES: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/fixtures/settle-cases.json");

    /// A list with what settling changed put in by id.
    fn with_moved(list: &[Value], moved: &Value) -> Vec<Value> {
        let moved = moved.as_array().unwrap();
        list.iter()
            .map(|each| {
                moved
                    .iter()
                    .find(|other| other["id"] == each["id"])
                    .unwrap_or(each)
                    .clone()
            })
            .collect()
    }

    /// A shape as the board stores it, its marks keyed in their order.
    fn stored_shape(shape: &Value, marks: &[Value]) -> BTreeMap<String, Held> {
        let plain = |value: &Value| Held::Plain(notes::figure_map::json_any(value));
        let mut stored = BTreeMap::from([
            ("shapeType".to_owned(), plain(&shape["shapeType"])),
            ("strokeWidth".to_owned(), plain(&shape["strokeWidth"])),
            (
                "xywh".to_owned(),
                Held::Plain(Any::from(format!("[0,0,{},{}]", shape["w"], shape["h"]))),
            ),
        ]);
        for key in ["radius", "corners", "from", "marksFrame"] {
            if let Some(value) = shape.get(key) {
                stored.insert(key.to_owned(), plain(value));
            }
        }
        let ids: Vec<(&str, &str)> = marks.iter().map(|mark| (id_of(mark), "")).collect();
        let entries = marks
            .iter()
            .zip(notes::order::rising(&ids))
            .map(|(mark, order)| {
                let entry = HashMap::from([
                    ("order".to_owned(), Any::from(order.as_str())),
                    ("element".to_owned(), notes::figure_map::json_any(mark)),
                ]);
                (
                    id_of(mark).to_owned(),
                    Held::Plain(Any::Map(Arc::new(entry))),
                )
            })
            .collect();
        stored.insert("marks".into(), Held::Map(entries));
        stored
    }

    #[test]
    fn refuse_a_projected_foot_past_the_shape_on_creation_or_move() {
        let shape = json!({"shapeType":"rect","w":202,"h":12,"strokeWidth":2});
        let example = |x: f64, y: f64| {
            stored_shape(
                &shape,
                &[
                    json!({"shape":"rect","type":"point","id":"A","at":[0,0]}),
                    json!({"shape":"rect","type":"point","id":"B","at":[0.02,0.4]}),
                    json!({"shape":"rect","type":"point","id":"P","at":[x,y]}),
                    json!({"shape":"rect","type":"point","id":"H","at":[0.0875,1.75],"rule":{"kind":"foot","of":["A","B"],"from":"P"}}),
                ],
            )
        };
        let mut initial = example(0.175, 0.0);
        settle_shape(&mut initial, None).unwrap();
        // Either the foot moves outside, or it stays at (17.5,17.5)
        // but storing its source would clip P from (65,-30) to (65,-20).
        for before in [None, Some(&initial)] {
            for mut moved in [example(0.45, 0.0), example(0.325, -3.0)] {
                assert!(
                    settle_shape(&mut moved, before)
                        .unwrap_err()
                        .contains("perpendicular foot")
                );
            }
        }
    }

    /// Every case the editor's settling pinned (`settleParity.test.ts`)
    /// comes out the same here, number for number: planes as listed, shapes'
    /// marks as stored.
    #[test]
    fn settles_every_pinned_case_as_the_editor_does() {
        let cases: Value = serde_json::from_str(&std::fs::read_to_string(CASES).unwrap()).unwrap();
        let planes = cases["planes"].as_array().unwrap();
        assert!(planes.len() > 20);
        for case in planes {
            let elements = case["elements"].as_array().unwrap();
            let settled = settle(elements).unwrap_or_else(|| elements.clone());
            assert_eq!(
                settled,
                with_moved(elements, &case["moved"]),
                "{}",
                case["name"]
            );
        }
        for case in cases["shapes"].as_array().unwrap() {
            let marks = case["marks"].as_array().unwrap();
            let mut stored = stored_shape(&case["shape"], marks);
            // As the editor settles it: nothing sent, so nothing an agent's write
            // would be refused for.
            let before = stored.clone();
            settle_element("shape", &mut stored, Some(&before)).unwrap();
            assert_eq!(
                listed(&stored["marks"]),
                with_moved(marks, &case["moved"]),
                "{}",
                case["name"]
            );
        }
    }
}
