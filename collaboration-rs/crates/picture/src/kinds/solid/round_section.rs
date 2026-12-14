//! Plane sections of round solids, matching `solid/roundSection.ts`.
use super::mesh::{Solid, V3};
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

pub(super) fn section(solid: &Solid, part: usize, t: f64, tilt: f64, bearing: f64) -> Vec<V3> {
    let Some(shape) = solid.parts.get(part) else {
        return vec![];
    };
    let (s, c) = tilt.to_radians().sin_cos();
    let (v, u) = bearing.to_radians().sin_cos();
    // In a vertical plane through the axis, q runs along the cut at
    // distance d from the origin. Mirror each sample across that plane.
    let sample = |d: f64, q: Range<f64>, width_squared: &dyn Fn(f64) -> f64| {
        let span = q.end - q.start;
        if span <= 0.0 || !span.is_finite() {
            return vec![];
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
        front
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
        sample(d, q, &|q| {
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
            return vec![];
        }
        let radius = squared.sqrt();
        let mut q = mid - radius..mid + radius;
        if shape.dome.is_some() {
            clip(&mut q, c * d - y, -s);
        }
        sample(d, q, &|q| squared - (q - mid).powi(2))
    } else {
        vec![]
    }
}
