//! KaTeX's stretched signs as the browser draws them: the SVG path data of a
//! root, a tall bracket, a brace or an arrow, fitted to its box as the SVG
//! picture `layOut` makes of it is (`svg.ts` `SvgRecorder.drawImage`, which
//! writes the same fit).

use tiny_skia::{Path, PathBuilder};

use crate::geometry::Matrix;

/// `preserveAspectRatio`: how a viewBox fits its box.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Aspect {
    /// `none`: each axis stretched on its own.
    pub stretch: bool,
    /// Where the viewBox sits in the spare room, 0, 0.5 or 1 of it per axis.
    pub share: [f64; 2],
    /// `slice`: the viewBox covers the box (and is cut), else it fits in it.
    pub slice: bool,
}

impl Aspect {
    /// The attribute's value; SVG's own default (`xMidYMid meet`) without one.
    pub fn parse(value: Option<&str>) -> Aspect {
        let mut parts = value.unwrap_or("xMidYMid meet").split_whitespace();
        let align = parts.next().unwrap_or("xMidYMid");
        let share = |axis: &str| {
            if align.contains(&format!("{axis}Mid")) {
                0.5
            } else if align.contains(&format!("{axis}Max")) {
                1.0
            } else {
                0.0
            }
        };
        Aspect {
            stretch: align == "none",
            share: [share("x"), share("y")],
            slice: parts.next() == Some("slice"),
        }
    }
}

/// `drawImage`'s fit in `svg.ts`: the matrix from viewBox units to the box
/// `[x, y, w, h]`.
pub fn fit(view_box: [f64; 4], aspect: Aspect, [x, y, w, h]: [f64; 4]) -> Option<Matrix> {
    let [vx, vy, vw, vh] = view_box;
    if !(vw > 0.0 && vh > 0.0) {
        return None;
    }
    let (kx, ky) = if aspect.stretch {
        (w / vw, h / vh)
    } else {
        let uniform = if aspect.slice {
            (w / vw).max(h / vh)
        } else {
            (w / vw).min(h / vh)
        };
        (uniform, uniform)
    };
    let e = x + (w - vw * kx) * aspect.share[0] - vx * kx;
    let f = y + (h - vh * ky) * aspect.share[1] - vy * ky;
    Some(Matrix {
        a: kx,
        b: 0.0,
        c: 0.0,
        d: ky,
        e,
        f,
    })
}

/// A viewBox attribute's four numbers.
pub fn view_box(value: &str) -> Option<[f64; 4]> {
    let numbers: Vec<f64> = value
        .split(|c: char| c.is_whitespace() || c == ',')
        .filter(|part| !part.is_empty())
        .map(str::parse)
        .collect::<Result<_, _>>()
        .ok()?;
    let numbers: [f64; 4] = numbers.try_into().ok()?;
    numbers.iter().all(|n| n.is_finite()).then_some(numbers)
}

/// SVG path data (`M`, `L`, `H`, `V`, `C`, `S`, `Q`, `T`, `Z`, absolute or
/// relative, as KaTeX writes its paths) as a path in viewBox units. None for
/// data it can't read (arcs among them; KaTeX draws none).
pub fn path(data: &str) -> Option<Path> {
    let mut tokens = Tokens { rest: data };
    let mut builder = PathBuilder::new();
    let (mut x, mut y) = (0f64, 0f64);
    let (mut start_x, mut start_y) = (0f64, 0f64);
    // The last control point of a cubic or quadratic, for S and T.
    let mut cubic: Option<(f64, f64)> = None;
    let mut quad: Option<(f64, f64)> = None;
    let mut command = tokens.command()?;
    loop {
        let relative = command.is_ascii_lowercase();
        let (dx, dy) = if relative { (x, y) } else { (0.0, 0.0) };
        let (mut next_cubic, mut next_quad) = (None, None);
        match command.to_ascii_uppercase() {
            'M' => {
                (x, y) = (tokens.number()? + dx, tokens.number()? + dy);
                (start_x, start_y) = (x, y);
                builder.move_to(x as f32, y as f32);
                // Pairs after a move are lines.
                command = if relative { 'l' } else { 'L' };
                cubic = None;
                quad = None;
                if !tokens.more_numbers() {
                    command = tokens.command()?;
                }
                continue;
            }
            'L' => {
                (x, y) = (tokens.number()? + dx, tokens.number()? + dy);
                builder.line_to(x as f32, y as f32);
            }
            'H' => {
                x = tokens.number()? + dx;
                builder.line_to(x as f32, y as f32);
            }
            'V' => {
                y = tokens.number()? + dy;
                builder.line_to(x as f32, y as f32);
            }
            'C' => {
                let c1 = (tokens.number()? + dx, tokens.number()? + dy);
                let c2 = (tokens.number()? + dx, tokens.number()? + dy);
                (x, y) = (tokens.number()? + dx, tokens.number()? + dy);
                builder.cubic_to(
                    c1.0 as f32,
                    c1.1 as f32,
                    c2.0 as f32,
                    c2.1 as f32,
                    x as f32,
                    y as f32,
                );
                next_cubic = Some(c2);
            }
            'S' => {
                let c1 = cubic.map_or((x, y), |(cx, cy)| (2.0 * x - cx, 2.0 * y - cy));
                let c2 = (tokens.number()? + dx, tokens.number()? + dy);
                (x, y) = (tokens.number()? + dx, tokens.number()? + dy);
                builder.cubic_to(
                    c1.0 as f32,
                    c1.1 as f32,
                    c2.0 as f32,
                    c2.1 as f32,
                    x as f32,
                    y as f32,
                );
                next_cubic = Some(c2);
            }
            'Q' => {
                let c = (tokens.number()? + dx, tokens.number()? + dy);
                (x, y) = (tokens.number()? + dx, tokens.number()? + dy);
                builder.quad_to(c.0 as f32, c.1 as f32, x as f32, y as f32);
                next_quad = Some(c);
            }
            'T' => {
                let c = quad.map_or((x, y), |(cx, cy)| (2.0 * x - cx, 2.0 * y - cy));
                (x, y) = (tokens.number()? + dx, tokens.number()? + dy);
                builder.quad_to(c.0 as f32, c.1 as f32, x as f32, y as f32);
                next_quad = Some(c);
            }
            'Z' => {
                builder.close();
                (x, y) = (start_x, start_y);
                cubic = None;
                quad = None;
                match tokens.command() {
                    Some(next) => {
                        command = next;
                        continue;
                    }
                    None if tokens.done() => break,
                    None => return None,
                }
            }
            _ => return None,
        }
        cubic = next_cubic;
        quad = next_quad;
        if tokens.more_numbers() {
            continue;
        }
        if tokens.done() {
            break;
        }
        command = tokens.command()?;
    }
    builder.finish()
}

/// The path data's commands and numbers.
struct Tokens<'a> {
    rest: &'a str,
}

impl Tokens<'_> {
    fn skip(&mut self) {
        self.rest = self
            .rest
            .trim_start_matches(|c: char| c.is_whitespace() || c == ',');
    }

    fn done(&mut self) -> bool {
        self.skip();
        self.rest.is_empty()
    }

    fn command(&mut self) -> Option<char> {
        self.skip();
        let c = self.rest.chars().next()?;
        if !c.is_ascii_alphabetic() || c == 'e' || c == 'E' {
            return None;
        }
        self.rest = &self.rest[1..];
        Some(c)
    }

    fn more_numbers(&mut self) -> bool {
        self.skip();
        self.rest
            .starts_with(|c: char| c.is_ascii_digit() || matches!(c, '-' | '+' | '.'))
    }

    /// One number: a sign, digits with at most one point, an exponent.
    fn number(&mut self) -> Option<f64> {
        self.skip();
        let bytes = self.rest.as_bytes();
        let mut end = 0;
        if matches!(bytes.first(), Some(b'-' | b'+')) {
            end += 1;
        }
        let mut point = false;
        while let Some(&b) = bytes.get(end) {
            if b.is_ascii_digit() {
                end += 1;
            } else if b == b'.' && !point {
                point = true;
                end += 1;
            } else {
                break;
            }
        }
        if matches!(bytes.get(end), Some(b'e' | b'E'))
            && bytes
                .get(end + 1)
                .is_some_and(|b| b.is_ascii_digit() || matches!(b, b'-' | b'+'))
        {
            end += 2;
            while bytes.get(end).is_some_and(u8::is_ascii_digit) {
                end += 1;
            }
        }
        let value: f64 = self.rest[..end].parse().ok()?;
        self.rest = &self.rest[end..];
        value.is_finite().then_some(value)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_katex_path_data() {
        // The start of KaTeX's root sign: implicit pairs, signs as separators,
        // relative commands and a smooth curve.
        let root = path(
            "M95,702c-2.7,0,-7.17,-2.7,-13.5,-8s173,378,173,378l0 -0H400v40zM834 80h400v40h-400z",
        )
        .unwrap();
        let bounds = root.bounds();
        // The smooth curve's first control point mirrors the last one's.
        assert!((bounds.left() - (2.0 * 81.5 - 87.83)).abs() < 1e-3);
        assert_eq!(bounds.right(), 834.0 + 400.0);
        assert!(path("M0 0A1 1 0 0 1 2 2").is_none());
        assert_eq!(
            view_box("0 0 400000 1080"),
            Some([0.0, 0.0, 400000.0, 1080.0])
        );
    }

    #[test]
    fn fits_as_preserve_aspect_ratio_does() {
        let slice = Aspect::parse(Some("xMinYMin slice"));
        let m = fit(
            [0.0, 0.0, 400000.0, 1080.0],
            slice,
            [10.0, 5.0, 100.0, 10.8],
        )
        .unwrap();
        assert!((m.a - 0.01).abs() < 1e-12 && m.e == 10.0 && m.f == 5.0);
        let meet = Aspect::parse(None);
        let m = fit([0.0, 0.0, 100.0, 100.0], meet, [0.0, 0.0, 200.0, 100.0]).unwrap();
        assert_eq!((m.a, m.e), (1.0, 50.0));
        let none = Aspect::parse(Some("none"));
        let m = fit([0.0, 0.0, 10.0, 10.0], none, [0.0, 0.0, 20.0, 5.0]).unwrap();
        assert_eq!((m.a, m.d), (2.0, 0.5));
    }
}
