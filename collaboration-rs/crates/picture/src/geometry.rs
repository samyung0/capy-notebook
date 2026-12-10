//! The 2D part of DOMMatrix, in f64 as the browser keeps it, and the bounds
//! BlockSuite takes of turned boxes.

/// A 2D affine matrix with DOMMatrix's names: `x' = a x + c y + e`,
/// `y' = b x + d y + f`.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Matrix {
    pub a: f64,
    pub b: f64,
    pub c: f64,
    pub d: f64,
    pub e: f64,
    pub f: f64,
}

impl Matrix {
    pub const IDENTITY: Matrix = Matrix {
        a: 1.0,
        b: 0.0,
        c: 0.0,
        d: 1.0,
        e: 0.0,
        f: 0.0,
    };

    pub fn scale(s: f64) -> Matrix {
        Matrix {
            a: s,
            d: s,
            ..Matrix::IDENTITY
        }
    }

    /// `self × other`, as `multiplySelf` does: `other` applies first.
    pub fn multiply(self, o: Matrix) -> Matrix {
        Matrix {
            a: self.a * o.a + self.c * o.b,
            b: self.b * o.a + self.d * o.b,
            c: self.a * o.c + self.c * o.d,
            d: self.b * o.c + self.d * o.d,
            e: self.a * o.e + self.c * o.f + self.e,
            f: self.b * o.e + self.d * o.f + self.f,
        }
    }

    /// `translateSelf(x, y)`.
    pub fn translate(self, x: f64, y: f64) -> Matrix {
        self.multiply(Matrix {
            e: x,
            f: y,
            ..Matrix::IDENTITY
        })
    }

    /// `rotateSelf(degrees)`: clockwise on the page.
    pub fn rotate(self, degrees: f64) -> Matrix {
        let (sin, cos) = sin_cos_degrees(degrees);
        self.multiply(Matrix {
            a: cos,
            b: sin,
            c: -sin,
            d: cos,
            e: 0.0,
            f: 0.0,
        })
    }

    pub fn apply(self, x: f64, y: f64) -> (f64, f64) {
        (
            self.a * x + self.c * y + self.e,
            self.b * x + self.d * y + self.f,
        )
    }

    /// Whether it keeps axes as axes (no turn or skew).
    pub fn axis_aligned(self) -> bool {
        self.b == 0.0 && self.c == 0.0
    }

    pub fn transform(self) -> tiny_skia::Transform {
        tiny_skia::Transform::from_row(
            self.a as f32,
            self.b as f32,
            self.c as f32,
            self.d as f32,
            self.e as f32,
            self.f as f32,
        )
    }
}

/// Chromium's `SinCosDegrees`: exact at multiples of 90 degrees.
fn sin_cos_degrees(degrees: f64) -> (f64, f64) {
    let quarters = degrees / 90.0;
    if quarters.fract() == 0.0 && quarters.abs() < f64::from(i32::MAX) {
        const SIN: [f64; 4] = [0.0, 1.0, 0.0, -1.0];
        let n = (quarters as i64).rem_euclid(4) as usize;
        return (SIN[n], SIN[(n + 1) % 4]);
    }
    degrees.to_radians().sin_cos()
}

/// A box `[x, y, w, h]` turned `rotate` degrees about its middle, as the box
/// around its corners (`getBoundWithRotation`).
pub fn turned_bound([x, y, w, h]: [f64; 4], rotate: f64) -> [f64; 4] {
    if rotate == 0.0 {
        return [x, y, w, h];
    }
    let (cx, cy) = (x + w / 2.0, y + h / 2.0);
    let m = Matrix::IDENTITY
        .translate(cx, cy)
        .rotate(rotate)
        .translate(-cx, -cy);
    let corners = [(x, y), (x + w, y), (x + w, y + h), (x, y + h)].map(|(px, py)| m.apply(px, py));
    let (mut l, mut t, mut r, mut b) = (f64::MAX, f64::MAX, f64::MIN, f64::MIN);
    for (px, py) in corners {
        l = l.min(px);
        t = t.min(py);
        r = r.max(px);
        b = b.max(py);
    }
    [l, t, r - l, b - t]
}

/// `Bound.isOverlapWithBound` with its epsilon.
pub fn overlaps(a: [f64; 4], b: [f64; 4]) -> bool {
    const EPSILON: f64 = 1e-12;
    b[0] + b[2] > a[0] - EPSILON
        && b[1] + b[3] > a[1] - EPSILON
        && b[0] < a[0] + a[2] + EPSILON
        && b[1] < a[1] + a[3] + EPSILON
}

/// The renderer's cull (`intersects`, `global/src/gfx/math.ts`).
pub fn intersects(a: [f64; 4], b: [f64; 4]) -> bool {
    a[0] < b[0] + b[2] && a[0] + a[2] > b[0] && a[1] < b[1] + b[3] && a[1] + a[3] > b[1]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rotates_clockwise_and_exactly_at_quarters() {
        let m = Matrix::IDENTITY.rotate(90.0);
        assert_eq!(m.apply(1.0, 0.0), (0.0, 1.0));
        let m = Matrix::IDENTITY.translate(10.0, 0.0).rotate(-90.0);
        assert_eq!(m.apply(1.0, 0.0), (10.0, -1.0));
    }

    #[test]
    fn a_turned_square_takes_its_corners_box() {
        let [x, y, w, h] = turned_bound([0.0, 0.0, 10.0, 10.0], 45.0);
        let half = 50f64.sqrt();
        assert!((x - (5.0 - half)).abs() < 1e-9 && (w - 2.0 * half).abs() < 1e-9);
        assert!((y - (5.0 - half)).abs() < 1e-9 && (h - 2.0 * half).abs() < 1e-9);
    }
}
