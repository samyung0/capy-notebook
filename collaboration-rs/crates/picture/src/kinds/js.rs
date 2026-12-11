//! JavaScript's number functions where V8 differs from Rust's: the editor's
//! geometry runs on them, and a route or a hand-drawn outline only comes
//! out the same when every rounding does.

/// `Math.hypot(a, b)` as V8 computes it (`MathHypot` in `math.tq`): both
/// scaled by the larger, squared and added with Kahan's compensation, the
/// root scaled back. Rust's `hypot` rounds differently in the last bit,
/// which breaks the editor's ties between equal distances.
pub fn hypot(a: f64, b: f64) -> f64 {
    hypot_of(&[a, b])
}

/// `Math.hypot(...values)` as V8 computes it, for any count (a solid's
/// lengths take three).
pub fn hypot_of(values: &[f64]) -> f64 {
    if values.iter().any(|v| v.is_infinite()) {
        return f64::INFINITY;
    }
    if values.iter().any(|v| v.is_nan()) {
        return f64::NAN;
    }
    let max = values.iter().fold(0f64, |max, v| max.max(v.abs()));
    if max == 0.0 {
        return 0.0;
    }
    let mut sum = 0.0;
    let mut compensation = 0.0;
    for value in values.iter().map(|v| v.abs()) {
        let n = value / max;
        let summand = n * n - compensation;
        let preliminary = sum + summand;
        compensation = (preliminary - sum) - summand;
        sum = preliminary;
    }
    sum.sqrt() * max
}

/// ECMAScript's ToInt32.
pub fn to_int32(value: f64) -> i32 {
    if !value.is_finite() {
        return 0;
    }
    let wrapped = value.trunc().rem_euclid(4_294_967_296.0);
    wrapped as u32 as i32
}

/// `Math.imul`.
pub fn imul(a: f64, b: f64) -> i32 {
    to_int32(a).wrapping_mul(to_int32(b))
}

/// `Math.round` as V8 computes it (`Float64Round`): the ceiling, less one
/// when that is more than a half above.
pub fn round(x: f64) -> f64 {
    let up = x.ceil();
    if up - 0.5 <= x { up } else { up - 1.0 }
}

/// `Number(x.toFixed(2))`: the exact value rounded to two decimals, a tie
/// to the larger magnitude (Rust's formatting breaks ties to even).
pub fn fixed2(x: f64) -> f64 {
    if !x.is_finite() || x.abs() >= 1e21 {
        return x;
    }
    let magnitude = x.abs();
    let text = format!("{magnitude:.2}");
    let mut hundredths: f64 = text.replace('.', "").parse().unwrap_or(f64::NAN);
    // A tie is an exact half-hundredth: |x| an odd number of eighths.
    let eighths = magnitude * 8.0;
    if eighths.fract() == 0.0 && eighths % 2.0 == 1.0 && hundredths % 2.0 == 0.0 {
        let below = (magnitude * 100.0).floor();
        if hundredths == below {
            hundredths += 1.0;
        }
    }
    let value = hundredths / 100.0;
    if x < 0.0 { -value } else { value }
}

/// `Math.min(a, b)`: NaN when either is.
pub fn min(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() {
        f64::NAN
    } else {
        a.min(b)
    }
}

/// `Math.max(a, b)`: NaN when either is.
pub fn max(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() {
        f64::NAN
    } else {
        a.max(b)
    }
}

/// A JS comparator's number as an ordering (`< 0`, `> 0`, else equal), for
/// the stable sorts the editor's code does with `Array.prototype.sort`.
pub fn order(result: f64) -> std::cmp::Ordering {
    if result < 0.0 {
        std::cmp::Ordering::Less
    } else if result > 0.0 {
        std::cmp::Ordering::Greater
    } else {
        std::cmp::Ordering::Equal
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Values node (V8) gives: `Math.hypot`, `Math.imul`, `Math.round` and
    /// `Number(x.toFixed(2))`.
    #[test]
    fn number_functions_match_v8() {
        assert_eq!(hypot(1.0, 7.0), 7.0710678118654755);
        assert_eq!(hypot(5.0, 5.0), 7.0710678118654755);
        // V8: 0.7071067811865476.
        assert_eq!(hypot(0.1, 0.7), std::f64::consts::FRAC_1_SQRT_2);
        assert_eq!(hypot(123.456, -78.9), 146.51482497003502);
        assert_eq!(imul(48271.0, 1001.0), 48319271);
        assert_eq!(imul(48271.0, 48319271.0), 252288713);
        assert_eq!(imul(48271.0, -1834637879.0), -1874380985);
        assert_eq!(round(2.5), 3.0);
        assert_eq!(round(-2.5), -2.0);
        assert_eq!(round(0.49999999999999994), 0.0);
        assert_eq!(fixed2(0.125), 0.13);
        assert_eq!(fixed2(-0.125), -0.13);
        assert_eq!(fixed2(1.005), 1.0);
        assert_eq!(fixed2(2.675), 2.67);
        assert_eq!(fixed2(10.375), 10.38);
        assert_eq!(fixed2(123.4567), 123.46);
    }
}
