//! Plane sections of round solids, matching `solid/roundSection.ts`.
use super::form::Measure;
use super::measurement::Reading;
use super::mesh::{Solid, V3, mul, sub};
use std::f64::consts::PI;
use std::ops::Range;

// Intersect the interval with constant + slope * q >= 0.
fn clip(q: &mut Range<f64>, constant: f64, slope: f64) {
    if slope > 0.0 {
        q.start = q.start.max(-constant / slope);
    } else if slope < 0.0 {
        q.end = q.end.min(-constant / slope);
    } else if constant < 0.0 {
        q.end = f64::NEG_INFINITY;
    }
}

// Integrate the true width, not the sampled rim. Cosine substitution
// and a split near each endpoint also handle curves cropped by the caps.
fn area(range: &Range<f64>, width_squared: &dyn Fn(f64) -> f64) -> f64 {
    let span = range.end - range.start;
    let mid = (range.start + range.end) / 2.0;
    let width = |q| width_squared(q).max(0.0).sqrt();
    let mut sum = 0.0;
    for (a, b) in [
        (0.0, PI / 32.0),
        (PI / 32.0, PI / 8.0),
        (PI / 8.0, PI / 2.0),
    ] {
        let m = (a + b) / 2.0;
        let h = (b - a) / 2.0;
        // Symmetric eight-point Gauss–Legendre rule, mirrored about the centre.
        for (x, w) in [
            (0.1834346424956498, 0.362683783378362),
            (0.525532409916329, 0.3137066458778873),
            (0.7966664774136267, 0.2223810344533745),
            (0.9602898564975363, 0.1012285362903763),
        ] {
            for theta in [m - h * x, m + h * x] {
                let delta = (span / 2.0) * theta.cos();
                sum += span * h * w * theta.sin() * (width(mid - delta) + width(mid + delta));
            }
        }
    }
    sum
}

pub(super) fn section(
    solid: &Solid,
    part: usize,
    t: f64,
    tilt: f64,
    bearing: f64,
    measure: Option<Measure>,
) -> (Vec<V3>, Option<Reading>) {
    let Some(shape) = solid.parts.get(part) else {
        return (vec![], None);
    };
    let (s, c) = tilt.to_radians().sin_cos();
    let (v, u) = bearing.to_radians().sin_cos();
    // In a vertical plane through the axis, q runs along the cut at
    // distance d from the origin. Mirror each sample across that plane.
    let sample = |d: f64,
                  distance: f64,
                  q: Range<f64>,
                  circular: bool,
                  width_squared: &dyn Fn(f64) -> f64| {
        let span = q.end - q.start;
        if span <= 0.0 || !span.is_finite() {
            return (vec![], None);
        }
        const STEPS: usize = 64;
        let mut front = Vec::with_capacity(2 * (STEPS + 1));
        let mut back = Vec::with_capacity(STEPS + 1);
        for i in 0..=STEPS {
            let q = q.start + span * (1.0 - (PI * i as f64 / STEPS as f64).cos()) / 2.0;
            let x = s * d + c * q;
            let y = c * d - s * q;
            let z = width_squared(q).max(0.0).sqrt();
            front.push([x * u - z * v, y, x * v + z * u]);
            if z > 1e-6 {
                back.push([x * u + z * v, y, x * v - z * u]);
            }
        }
        front.extend(back.into_iter().rev());
        let reading = measure.and_then(|kind| {
            let mid = (q.start + q.end) / 2.0;
            let x = s * d + c * mid;
            let centre = [x * u, c * d - s * mid, x * v];
            let normal = [s * u, c, s * v];
            let radius = span / 2.0;
            let mut line = None;
            let value = match kind {
                Measure::Radius if circular => radius,
                Measure::Diameter if circular => span,
                Measure::Area if circular => PI * radius * radius,
                Measure::Area => area(&q, width_squared),
                Measure::Distance => {
                    if tilt == 0.0 {
                        line = Some([sub(centre, mul(normal, distance)), centre]);
                    }
                    distance
                }
                Measure::Slant => {
                    let side = shape.side?;
                    line = Some([[side.r0, side.y0, 0.0], [radius, d, 0.0]]);
                    super::super::js::hypot(side.r0 - radius, d - side.y0)
                }
                _ => return None,
            };
            Some(Reading {
                kind,
                value,
                centre,
                normal,
                line,
            })
        });
        (front, reading)
    };
    if let Some(side) = shape.side {
        let super::mesh::Side { y0, y1, r0, r1 } = side;
        let lo = (c * y0 - s * r0).min(c * y1 - s * r1);
        let hi = (c * y0 + s * r0).max(c * y1 + s * r1);
        let d = lo + t * (hi - lo);
        let slope = (r1 - r0) / (y1 - y0);
        let radius = r0 + slope * (c * d - y0);
        let mut q = f64::NEG_INFINITY..f64::INFINITY;
        clip(&mut q, c * d - y0, -s);
        clip(&mut q, y1 - c * d, s);
        clip(&mut q, radius - s * d, -s * slope - c);
        clip(&mut q, radius + s * d, -s * slope + c);
        sample(d, t * (hi - lo), q, tilt == 0.0, &|q| {
            (radius - s * slope * q).powi(2) - (s * d + c * q).powi(2)
        })
    } else if let Some(round) = shape.ball.or(shape.dome) {
        let y = solid.vertices[round.centre][1];
        let below = if shape.dome.is_some() {
            s * round.r
        } else {
            round.r
        };
        let d = c * y - below + t * (below + round.r);
        let mid = -s * y;
        let squared = round.r.powi(2) - (d - c * y).powi(2);
        if squared <= 0.0 {
            return (vec![], None);
        }
        let radius = squared.sqrt();
        let mut q = mid - radius..mid + radius;
        if shape.dome.is_some() {
            clip(&mut q, c * d - y, -s);
        }
        sample(
            d,
            t * (below + round.r),
            q.clone(),
            mid + radius - q.end <= 1e-9,
            &|q| squared - (q - mid).powi(2),
        )
    } else {
        (vec![], None)
    }
}
