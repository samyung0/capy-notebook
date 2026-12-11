//! Numbers as the cards print them: JavaScript's `Number#toString`,
//! `toFixed` and `toPrecision` (ECMA-262 §6.1.6.1.20, §21.1.3.3, .5), and
//! `Intl.NumberFormat('en-US')` as `axisNumber` uses it (ICU: the shortest
//! digits of the double, rounded half away from zero).

/// A finite number's decimal digits (no leading zeros) and the power of ten
/// of the first: `value = 0.d1d2… × 10^point`. `sig` digits, rounded as Rust
/// rounds (to nearest, the exact binary value), or the shortest that reads
/// back with `None`.
fn digits(value: f64, sig: Option<usize>) -> (Vec<u8>, i32) {
    let text = match sig {
        Some(sig) => format!("{:.*e}", sig.saturating_sub(1), value.abs()),
        None => format!("{:e}", value.abs()),
    };
    let (mantissa, exponent) = text.split_once('e').unwrap_or((&text, "0"));
    let exponent: i32 = exponent.parse().unwrap_or(0);
    let digits: Vec<u8> = mantissa
        .bytes()
        .filter(u8::is_ascii_digit)
        .map(|b| b - b'0')
        .collect();
    (digits, exponent + 1)
}

/// Keeps the first `keep` digits, rounding half away from zero on the rest;
/// a carry past the first digit raises `point`. None left when nothing
/// rounds up to a digit.
fn round_half_up(digits: &mut Vec<u8>, point: &mut i32, keep: i32) {
    if keep < 0 {
        digits.clear();
        return;
    }
    let keep = keep as usize;
    if digits.len() <= keep {
        return;
    }
    let up = digits[keep] >= 5;
    digits.truncate(keep);
    if up {
        let mut at = keep;
        loop {
            if at == 0 {
                digits.insert(0, 1);
                *point += 1;
                break;
            }
            at -= 1;
            if digits[at] == 9 {
                digits[at] = 0;
            } else {
                digits[at] += 1;
                break;
            }
        }
    }
    while digits.last() == Some(&0) {
        digits.pop();
    }
}

/// Digits laid out as a plain decimal: `point` digits before the dot.
fn plain(digits: &[u8], point: i32) -> String {
    let text = |ds: &[u8]| ds.iter().map(|d| char::from(b'0' + d)).collect::<String>();
    if digits.is_empty() {
        return "0".to_owned();
    }
    let k = digits.len() as i32;
    if point <= 0 {
        format!("0.{}{}", "0".repeat((-point) as usize), text(digits))
    } else if point >= k {
        format!("{}{}", text(digits), "0".repeat((point - k) as usize))
    } else {
        let (whole, fraction) = digits.split_at(point as usize);
        format!("{}.{}", text(whole), text(fraction))
    }
}

/// `Number#toString()`.
pub fn js_string(value: f64) -> String {
    if value.is_nan() {
        return "NaN".to_owned();
    }
    if value == 0.0 {
        return "0".to_owned();
    }
    if value.is_infinite() {
        return if value > 0.0 { "Infinity" } else { "-Infinity" }.to_owned();
    }
    let sign = if value < 0.0 { "-" } else { "" };
    let (ds, n) = digits(value, None);
    let k = ds.len() as i32;
    let text = |ds: &[u8]| ds.iter().map(|d| char::from(b'0' + d)).collect::<String>();
    let body = if n > -6 && n <= 21 {
        plain(&ds, n)
    } else {
        let exponent = n - 1;
        let sign = if exponent < 0 { '-' } else { '+' };
        let mantissa = if k == 1 {
            text(&ds)
        } else {
            format!("{}.{}", text(&ds[..1]), text(&ds[1..]))
        };
        format!("{mantissa}e{sign}{}", exponent.abs())
    };
    format!("{sign}{body}")
}

/// Guard digits past the ones kept, so a tie is read off the exact value.
const GUARD: usize = 40;

/// `Number(value.toFixed(fraction))`: rounded half away from zero on the
/// exact value.
pub fn fixed(value: f64, fraction: usize) -> f64 {
    if !value.is_finite() || value.abs() >= 1e21 {
        return value;
    }
    let (mut ds, mut point) = digits(value, Some(GUARD + 17));
    let keep = point + fraction as i32;
    round_half_up(&mut ds, &mut point, keep);
    let magnitude: f64 = plain(&ds, point).parse().unwrap_or(0.0);
    if value < 0.0 { -magnitude } else { magnitude }
}

/// `Number(value.toPrecision(precision))`.
pub fn precision(value: f64, precision: usize) -> f64 {
    if !value.is_finite() || value == 0.0 {
        return value;
    }
    let (mut ds, mut point) = digits(value, Some(GUARD + precision));
    round_half_up(&mut ds, &mut point, precision as i32);
    let magnitude: f64 = plain(&ds, point).parse().unwrap_or(0.0);
    if value < 0.0 { -magnitude } else { magnitude }
}

/// `new Intl.NumberFormat('en-US', {maximumFractionDigits, useGrouping:
/// false, notation?: 'scientific'}).format(value)`.
pub fn intl(value: f64, fraction: usize, scientific: bool) -> String {
    let sign = if value.is_sign_negative() { "-" } else { "" };
    if value == 0.0 {
        return if scientific {
            format!("{sign}0E0")
        } else {
            format!("{sign}0")
        };
    }
    let (mut ds, mut point) = digits(value, None);
    if scientific {
        round_half_up(&mut ds, &mut point, 1 + fraction as i32);
        let exponent = point - 1;
        format!("{sign}{}E{exponent}", plain(&ds, 1))
    } else {
        let keep = point + fraction as i32;
        round_half_up(&mut ds, &mut point, keep);
        format!("{sign}{}", plain(&ds, point))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prints_as_javascript() {
        // node -p 'String(…)'
        assert_eq!(js_string(0.1 + 0.2), "0.30000000000000004");
        assert_eq!(js_string(1e21), "1e+21");
        assert_eq!(js_string(123456789012345680000.0), "123456789012345680000");
        assert_eq!(js_string(1e-7), "1e-7");
        assert_eq!(js_string(0.000001), "0.000001");
        assert_eq!(js_string(-2.5e-7), "-2.5e-7");
        assert_eq!(js_string(-0.0), "0");
        assert_eq!(js_string(60.0), "60");
    }

    #[test]
    fn rounds_as_to_fixed_and_to_precision() {
        // (0.125).toFixed(2) is '0.13': an exact tie goes up.
        assert_eq!(fixed(0.125, 2), 0.13);
        // (1.005).toFixed(2) is '1.00': 1.005 is below the tie.
        assert_eq!(fixed(1.005, 2), 1.0);
        assert_eq!(fixed(-37.45, 1), -37.5);
        assert_eq!(fixed(3.605551275463989, 2), 3.61);
        assert_eq!(precision(0.30000000000000004, 10), 0.3);
        assert_eq!(precision(123456789.56, 10), 123456789.6);
        // A bar chart's numbers, `${Number(v.toPrecision(10))}` (vitest).
        assert_eq!(js_string(precision(0.1 * 3.0, 10)), "0.3");
        assert_eq!(js_string(precision(1e9, 10)), "1000000000");
        assert_eq!(js_string(precision(123456.7891234, 10)), "123456.7891");
    }

    #[test]
    fn formats_as_intl() {
        assert_eq!(intl(2010.0, 2, false), "2010");
        assert_eq!(intl(-0.25, 2, false), "-0.25");
        assert_eq!(intl(0.30000000000000004, 2, false), "0.3");
        assert_eq!(intl(5e8, 2, true), "5E8");
        assert_eq!(intl(-1.5e-6, 6, true), "-1.5E-6");
        assert_eq!(intl(9.996e8, 2, true), "1E9");
        assert_eq!(intl(0.995, 2, false), "1");
    }
}
