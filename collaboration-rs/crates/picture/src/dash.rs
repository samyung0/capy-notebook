//! A dashed stroke's path as Skia's dasher takes it (`SkDashPath.cpp`
//! `InternalFilter`): before measuring, a line or a rect (`SkPath::isRect`)
//! is rebuilt from its sides, each clipped to the canvas (its clip's bounds
//! in the path's units, outset by the stroke) in phase with the dashes
//! (`cull_path`, `clip_line`). A zero-length side is lengthened by a 4096th
//! (`adjust_zero_length_line`), so the side after it starts at another
//! point and so a contour of its own, whose dashes start over. BlockSuite's
//! `drawRect` with no radius draws such sides (its `arcTo`s of radius 0 are
//! lines to where the path already is): each side of a dashed rectangle
//! starts with a whole dash. When the pattern ends inside a dash at a closed
//! rectangle's first corner, Skia adds a tiny right angle there so the
//! corner is joined.

use tiny_skia::{Path, PathBuilder, PathSegment, Point, Rect, Stroke, Transform};

/// A path's verbs as Skia's rect and line checks read them; a curve's
/// points are left out (a path with one is neither).
#[derive(Clone, Copy, Debug, PartialEq)]
enum PathVerb {
    Move,
    Line,
    Curve,
    Close,
}

fn verbs_of(path: &Path) -> (Vec<PathVerb>, Vec<Point>) {
    let (mut verbs, mut points) = (Vec::new(), Vec::new());
    for segment in path.segments() {
        verbs.push(match segment {
            PathSegment::MoveTo(p) => {
                points.push(p);
                PathVerb::Move
            }
            PathSegment::LineTo(p) => {
                points.push(p);
                PathVerb::Line
            }
            PathSegment::QuadTo(..) | PathSegment::CubicTo(..) => PathVerb::Curve,
            PathSegment::Close => PathVerb::Close,
        });
    }
    (verbs, points)
}

/// A canvas's `setLineDash` and `lineDashOffset`, in the path's units.
#[derive(Clone, Debug, PartialEq)]
pub struct Dash {
    pub intervals: Vec<f32>,
    pub phase: f32,
}

impl Dash {
    pub fn new(intervals: Vec<f32>) -> Dash {
        Dash {
            intervals,
            phase: 0.0,
        }
    }

    /// tiny-skia's dash, which `stroke_path` applies per contour as Skia
    /// does; none for a pattern a canvas draws solid.
    pub fn stroke_dash(&self) -> Option<tiny_skia::StrokeDash> {
        tiny_skia::StrokeDash::new(self.intervals.clone(), self.phase)
    }

    fn length(&self) -> f32 {
        self.intervals.iter().sum()
    }
}

/// `SK_ScalarNearlyZero`.
const NEARLY_ZERO: f32 = 1.0 / 4096.0;

/// The path the dasher measures for `path` stroked with `stroke` under
/// `transform` on a `size` canvas, or None when Skia dashes it as it is.
pub fn culled(
    path: &Path,
    dash: &Dash,
    stroke: &Stroke,
    transform: Transform,
    size: (u32, u32),
) -> Option<Path> {
    let interval = dash.length();
    if !(interval > 0.0 && interval.is_finite()) {
        return None;
    }
    let bounds = cull_bounds(stroke, transform, size)?;
    let (verbs, points) = verbs_of(path);
    let (verbs, points) = (verbs.as_slice(), points.as_slice());
    let mut builder = PathBuilder::new();
    if let ([PathVerb::Move, PathVerb::Line], [a, b]) = (verbs, points) {
        let mut line = [*a, *b];
        if !clip_line(&mut line, bounds, interval, 0.0) {
            return None;
        }
        builder.move_to(line[0].x, line[0].y);
        builder.line_to(line[1].x, line[1].y);
        return builder.finish();
    }
    if !is_rect(verbs, points) {
        return None;
    }
    // Sum of the unclipped sides, keeping the phase.
    let mut accum = 0.0f64;
    let mut last: Option<Point> = None;
    for [from, to] in sides(verbs, points) {
        let mut line = [from, to];
        if clip_line(
            &mut line,
            bounds,
            interval,
            (accum % f64::from(interval)) as f32,
        ) {
            if last != Some(line[0]) {
                builder.move_to(line[0].x, line[0].y);
            }
            builder.line_to(line[1].x, line[1].y);
            last = Some(line[1]);
        }
        accum += f64::from(((to.x - from.x) + (to.y - from.y)).abs());
    }
    if verbs.last() == Some(&PathVerb::Close) {
        corner_join(&mut builder, points, dash, first_length(verbs, points));
    }
    builder.finish()
}

/// `computeConservativeLocalClipBounds` (the canvas, outset by a pixel,
/// in the path's units) outset for the stroke (`outset_for_stroke`).
fn cull_bounds(stroke: &Stroke, transform: Transform, (w, h): (u32, u32)) -> Option<Rect> {
    let device = Rect::from_ltrb(-1.0, -1.0, w as f32 + 1.0, h as f32 + 1.0)?;
    let local = PathBuilder::from_rect(device)
        .transform(transform.invert()?)?
        .bounds();
    let mut radius = if stroke.width == 0.0 {
        1.0
    } else {
        stroke.width / 2.0
    };
    if stroke.line_join == tiny_skia::LineJoin::Miter {
        radius *= stroke.miter_limit;
    }
    Rect::from_ltrb(
        local.left() - radius,
        local.top() - radius,
        local.right() + radius,
        local.bottom() + radius,
    )
}

/// The rect's sides as `SkPath::Iter(path, false)` gives them: its lines,
/// and a line back to the start where a close doesn't end there; up to the
/// first close.
fn sides(verbs: &[PathVerb], points: &[Point]) -> Vec<[Point; 2]> {
    let mut out = Vec::new();
    let (mut at, mut start, mut i) = (Point::zero(), Point::zero(), 0);
    for verb in verbs {
        match verb {
            PathVerb::Move => {
                if !out.is_empty() {
                    break;
                }
                (at, start) = (points[i], points[i]);
                i += 1;
            }
            PathVerb::Line => {
                out.push([at, points[i]]);
                at = points[i];
                i += 1;
            }
            PathVerb::Close => {
                if at != start {
                    out.push([at, start]);
                }
                break;
            }
            PathVerb::Curve => break,
        }
    }
    out
}

/// `clip_line`: a horizontal or vertical line cut to `bounds` along its
/// axis, each cut end moved back to the dash phase it had; false for a
/// diagonal line or one outside.
fn clip_line(line: &mut [Point; 2], bounds: Rect, interval: f32, prior: f32) -> bool {
    let (dx, dy) = (line[1].x - line[0].x, line[1].y - line[0].y);
    if dx != 0.0 && dy != 0.0 {
        return false;
    }
    let vertical = dy != 0.0;
    let along = |p: &Point| if vertical { p.y } else { p.x };
    let (mut min, mut max) = (along(&line[0]), along(&line[1]));
    let swapped = max < min;
    if swapped {
        std::mem::swap(&mut min, &mut max);
    }
    let (low, high) = if vertical {
        (bounds.top(), bounds.bottom())
    } else {
        (bounds.left(), bounds.right())
    };
    if max < low || min > high {
        return false;
    }
    if min < low {
        min = low - (low - min) % interval;
        if !swapped {
            min -= prior;
        }
    }
    if max > high {
        max = high + (max - high) % interval;
        if swapped {
            max += prior;
        }
    }
    if swapped {
        std::mem::swap(&mut min, &mut max);
    }
    let set = |p: &mut Point, v: f32| {
        if vertical {
            p.y = v;
        } else {
            p.x = v;
        }
    };
    set(&mut line[0], min);
    set(&mut line[1], max);
    if min == max {
        // adjust_zero_length_line.
        line[1].x += line[1].x.max(1.001) * NEARLY_ZERO;
    }
    true
}

/// The first contour's length (`SkPathMeasure(src).getLength()`), its
/// closing line included.
fn first_length(verbs: &[PathVerb], points: &[Point]) -> f32 {
    sides(verbs, points)
        .iter()
        .map(|[a, b]| a.distance(*b))
        .sum()
}

/// "If rect is closed, starts in a dash, and ends in a dash, add the
/// initial join": a tiny right angle at the first point.
fn corner_join(builder: &mut PathBuilder, points: &[Point], dash: &Dash, length: f32) {
    let interval = dash.length();
    let mut end = (length + dash.phase) % interval;
    let mut index = 0;
    while end > dash.intervals[index] {
        end -= dash.intervals[index];
        index += 1;
        if index == dash.intervals.len() {
            end = 0.0;
            break;
        }
    }
    if (index % 2 == 0) != (end > 0.0) {
        return;
    }
    let mid = points[0];
    let Some(last) = points.iter().rev().find(|p| **p != mid) else {
        return;
    };
    let Some(next) = points.iter().skip(1).find(|p| **p != mid) else {
        return;
    };
    let tiny = |p: &Point| {
        Point::from_xy(
            mid.x - (mid.x - p.x) * NEARLY_ZERO,
            mid.y - (mid.y - p.y) * NEARLY_ZERO,
        )
    };
    let (start, finish) = (tiny(last), tiny(next));
    builder.move_to(start.x, start.y);
    builder.line_to(mid.x, mid.y);
    builder.line_to(finish.x, finish.y);
}

/// `rect_make_dir`: 0 up, 1 left, 2 down, 3 right.
fn direction(dx: f32, dy: f32) -> i8 {
    i8::from(dx != 0.0) | (i8::from(dx > 0.0 || dy > 0.0) << 1)
}

/// `SkPath::isRect` (`SkPathPriv::IsRectContour`, not partial): lines only,
/// each horizontal or vertical, turning three or four times about a
/// rectangle, single points and runs along a side allowed, closing (or
/// able to close) without a diagonal.
fn is_rect(verbs: &[PathVerb], points: &[Point]) -> bool {
    if points.len() < 4 || verbs.len() < 4 || verbs.contains(&PathVerb::Curve) {
        return false;
    }
    let mut corners = 0;
    let mut line_start = Point::zero();
    let (mut first, mut last): (Option<usize>, Option<usize>) = (None, None);
    let mut directions = [-1i8; 5];
    let (mut closed_or_moved, mut auto_close) = (false, false);
    let mut i = 0;
    for verb in verbs {
        match verb {
            PathVerb::Line | PathVerb::Close => {
                let close = *verb == PathVerb::Close;
                if close {
                    auto_close = true;
                }
                let line_end = if close {
                    match first {
                        Some(first) => points[first],
                        None => return false,
                    }
                } else {
                    last = Some(i);
                    i += 1;
                    points[i - 1]
                };
                let (dx, dy) = (line_end.x - line_start.x, line_end.y - line_start.y);
                if dx != 0.0 && dy != 0.0 {
                    return false;
                }
                if !(dx.is_finite() && dy.is_finite()) {
                    return false;
                }
                if line_start == line_end {
                    continue;
                }
                let next = direction(dx, dy);
                if corners == 0 {
                    directions[0] = next;
                    corners = 1;
                    closed_or_moved = false;
                    line_start = line_end;
                    continue;
                }
                if closed_or_moved {
                    return false;
                }
                if auto_close && next == directions[0] {
                    continue;
                }
                closed_or_moved = auto_close;
                if directions[corners - 1] == next {
                    line_start = line_end;
                    continue;
                }
                directions[corners] = next;
                corners += 1;
                match corners {
                    2 => {}
                    3 if (directions[0] ^ directions[2]) != 2 => return false,
                    3 => {}
                    4 if (directions[1] ^ directions[3]) != 2 => return false,
                    4 => {}
                    _ => return false,
                }
                line_start = line_end;
            }
            PathVerb::Move => {
                if corners == 0 {
                    first = Some(i);
                } else if let (Some(first), Some(last)) = (first, last) {
                    let (dx, dy) = (
                        points[first].x - points[last].x,
                        points[first].y - points[last].y,
                    );
                    if dx != 0.0 && dy != 0.0 {
                        return false;
                    }
                }
                line_start = points[i];
                i += 1;
                closed_or_moved = true;
            }
            PathVerb::Curve => return false,
        }
    }
    if !(3..=4).contains(&corners) {
        return false;
    }
    match (first, last) {
        (Some(first), Some(last)) => {
            let (dx, dy) = (
                points[first].x - points[last].x,
                points[first].y - points[last].y,
            );
            !(dx != 0.0 && dy != 0.0)
        }
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `drawRect` with radius 0, as BlockSuite builds it: each `arcTo` a
    /// line to where the path is.
    fn block_rect(w: f32, h: f32) -> Path {
        let mut pb = PathBuilder::new();
        pb.move_to(0.0, 0.0);
        for (x, y) in [(w, 0.0), (w, h), (0.0, h), (0.0, 0.0)] {
            pb.line_to(x, y);
            pb.line_to(x, y);
        }
        pb.close();
        pb.finish().unwrap()
    }

    fn contours(path: &Path) -> Vec<Vec<(f32, f32)>> {
        let mut out: Vec<Vec<(f32, f32)>> = Vec::new();
        for segment in path.segments() {
            match segment {
                PathSegment::MoveTo(p) => out.push(vec![(p.x, p.y)]),
                PathSegment::LineTo(p) => out.last_mut().unwrap().push((p.x, p.y)),
                other => panic!("{other:?}"),
            }
        }
        out
    }

    fn rect_check(path: &Path) -> bool {
        let (verbs, points) = verbs_of(path);
        is_rect(&verbs, &points)
    }

    fn stroke() -> Stroke {
        Stroke {
            width: 4.0,
            ..Stroke::default()
        }
    }

    /// The marks fixture's dashed rectangle: each zero-length side makes
    /// the next side a contour of its own, so every side's dashes start
    /// at its first corner, as Chrome draws them.
    #[test]
    fn a_dashed_rects_sides_start_their_own_dashes() {
        let path = block_rect(316.0, 196.0);
        assert!(rect_check(&path));
        let dash = Dash::new(vec![12.0, 12.0]);
        let culled = culled(
            &path,
            &dash,
            &stroke(),
            Transform::from_scale(0.8, 0.8),
            (1568, 980),
        )
        .unwrap();
        let sides = contours(&culled);
        assert_eq!(sides.len(), 4);
        assert_eq!(sides[1][0], (316.0, 0.0));
        assert_eq!(sides[1][1], (316.0, 196.0));
        assert_eq!(sides[3][1], (0.0, 0.0));
        // Each side ends a 4096th further on.
        assert!((sides[0][2].0 - 316.0 * (1.0 + NEARLY_ZERO)).abs() < 1e-3);
        assert!((sides[3][2].0 - 1.001 * NEARLY_ZERO).abs() < 1e-6);
    }

    /// A rectangle whose pattern ends inside a dash gets the tiny corner at
    /// its start; one that ends in a gap (the fixture's 1024, 16 into 24)
    /// does not.
    #[test]
    fn a_closed_rect_ending_in_a_dash_joins_its_first_corner() {
        let dash = Dash::new(vec![12.0, 12.0]);
        let size = (1000, 1000);
        let ending_off = culled(
            &block_rect(316.0, 196.0),
            &dash,
            &stroke(),
            Transform::identity(),
            size,
        );
        assert_eq!(contours(&ending_off.unwrap()).len(), 4);
        // 2 × (100 + 98) = 396, 12 into 24: at the start of a gap, which
        // joins.
        let joined = culled(
            &block_rect(100.0, 98.0),
            &dash,
            &stroke(),
            Transform::identity(),
            size,
        );
        let joined = contours(&joined.unwrap());
        assert_eq!(joined.len(), 5);
        assert_eq!(joined[4][1], (0.0, 0.0));
    }

    /// A rectangle reaching past the canvas keeps its dashes where they
    /// were: a side is cut back by whole patterns, less the phase it starts
    /// at.
    #[test]
    fn a_side_past_the_canvas_is_cut_in_phase() {
        let mut line = [Point::from_xy(-100.0, 5.0), Point::from_xy(50.0, 5.0)];
        let bounds = Rect::from_ltrb(0.0, 0.0, 40.0, 40.0).unwrap();
        assert!(clip_line(&mut line, bounds, 24.0, 6.0));
        assert_eq!(line[0].x, -4.0 - 6.0);
        assert_eq!(line[1].x, 40.0 + 10.0);
    }

    /// Rounded corners, diagonals and curves are dashed as they are.
    #[test]
    fn only_lines_and_rects_are_rebuilt() {
        let mut pb = PathBuilder::new();
        pb.move_to(0.0, 0.0);
        pb.line_to(10.0, 0.0);
        pb.line_to(5.0, 8.0);
        pb.close();
        let triangle = pb.finish().unwrap();
        assert!(!rect_check(&triangle));
        let mut pb = PathBuilder::new();
        pb.push_rect(Rect::from_xywh(0.0, 0.0, 10.0, 5.0).unwrap());
        let plain = pb.finish().unwrap();
        assert!(rect_check(&plain));
    }
}
