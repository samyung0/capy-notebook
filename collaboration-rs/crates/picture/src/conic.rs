//! Conics as quadratics, as Skia turns them into quads to draw them
//! (`SkConic::computeQuadPOW2`, `chopIntoQuadsPOW2`; BSD-3, from tiny-skia's
//! port, whose own conic support is private). A canvas's `arcTo` and
//! `ellipse` are conics in Skia.

use tiny_skia::{PathBuilder, Point};

/// Skia's `kMaxConicToQuadPOW2`.
const MAX_POW2: u32 = 5;

#[derive(Clone, Copy)]
struct Conic {
    p: [Point; 3],
    w: f32,
}

fn between(a: f32, b: f32, c: f32) -> bool {
    (a - b) * (c - b) <= 0.0
}

fn chop(c: &Conic) -> (Conic, Conic) {
    let scale = 1.0 / (1.0 + c.w);
    let w = (0.5 + c.w * 0.5).sqrt();
    let [p0, p1, p2] = c.p;
    let wp1 = Point::from_xy(p1.x * c.w, p1.y * c.w);
    let m = Point::from_xy(
        (p0.x + 2.0 * wp1.x + p2.x) * scale * 0.5,
        (p0.y + 2.0 * wp1.y + p2.y) * scale * 0.5,
    );
    let mut first = Conic {
        p: [
            p0,
            Point::from_xy((p0.x + wp1.x) * scale, (p0.y + wp1.y) * scale),
            m,
        ],
        w,
    };
    let mut second = Conic {
        p: [
            m,
            Point::from_xy((wp1.x + p2.x) * scale, (wp1.y + p2.y) * scale),
            p2,
        ],
        w,
    };
    // A monotonic conic's halves stay monotonic in y (the scan converter
    // needs it).
    let (start, end) = (p0.y, p2.y);
    if between(start, p1.y, end) {
        let mid = first.p[2].y;
        if !between(start, mid, end) {
            let closer = if (mid - start).abs() < (mid - end).abs() {
                start
            } else {
                end
            };
            first.p[2].y = closer;
            second.p[0].y = closer;
        }
        if !between(start, first.p[1].y, first.p[2].y) {
            first.p[1].y = start;
        }
        if !between(second.p[0].y, second.p[1].y, end) {
            second.p[1].y = end;
        }
    }
    (first, second)
}

fn subdivide(c: &Conic, level: u32, out: &mut Vec<Point>) {
    if level == 0 {
        out.push(c.p[1]);
        out.push(c.p[2]);
        return;
    }
    let (first, second) = chop(c);
    subdivide(&first, level - 1, out);
    subdivide(&second, level - 1, out);
}

/// A conic from the builder's last point `from`, through control `control`
/// to `to` with `weight`, as quads within `tolerance` (path units).
pub fn conic_to(
    path: &mut PathBuilder,
    from: Point,
    control: Point,
    to: Point,
    weight: f32,
    tolerance: f32,
) {
    let c = Conic {
        p: [from, control, to],
        w: weight,
    };
    let a = weight - 1.0;
    let k = a / (4.0 * (2.0 + a));
    let x = k * (from.x - 2.0 * control.x + to.x);
    let y = k * (from.y - 2.0 * control.y + to.y);
    let mut error = (x * x + y * y).sqrt();
    let mut pow2 = 0;
    while pow2 < MAX_POW2 && error > tolerance {
        error *= 0.25;
        pow2 += 1;
    }
    let mut points = Vec::with_capacity(2 << pow2);
    subdivide(&c, pow2, &mut points);
    if points.iter().any(|p| !p.is_finite()) {
        // Skia pins the points between the ends to the control point.
        let last = points.len() - 1;
        points[..last].fill(control);
        points[last] = to;
    }
    for [control, end] in points.as_chunks::<2>().0 {
        path.quad_to(control.x, control.y, end.x, end.y);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_quarter_circle_stays_on_its_circle() {
        let mut path = PathBuilder::new();
        path.move_to(100.0, 0.0);
        let weight = std::f32::consts::FRAC_1_SQRT_2;
        let (from, control, to) = (
            Point::from_xy(100.0, 0.0),
            Point::from_xy(100.0, 100.0),
            Point::from_xy(0.0, 100.0),
        );
        conic_to(&mut path, from, control, to, weight, 0.25);
        let path = path.finish().unwrap();
        // Every quad's end lies on the circle of radius 100.
        for point in path.points().iter().skip(2).step_by(2) {
            assert!((point.x.hypot(point.y) - 100.0).abs() < 0.01, "{point:?}");
        }
    }
}
