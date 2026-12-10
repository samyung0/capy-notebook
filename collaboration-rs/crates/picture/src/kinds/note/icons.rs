//! The list prefixes' and toggle buttons' icons (`@blocksuite/icons/lit`
//! 2.2.17: `BulletedList01Icon` to `04`, `CheckBoxUnIcon`,
//! `CheckBoxCheckSolidIcon`, `ToggleDownIcon`, `ToggleRightIcon`) and a
//! missing picture's (`BrokenImageIcon`), each on its 24 by 24 view box, and
//! the SVG path data they are written in.

use tiny_skia::{FillRule, LineCap, LineJoin, Path, PathBuilder, Stroke};

/// How an icon's one shape is painted, in its view box's units.
pub enum Paint {
    Fill(FillRule),
    /// `stroke-width` with round caps and joins.
    Stroke(f32),
}

pub struct Icon {
    pub d: &'static str,
    pub paint: Paint,
}

const fn fill(d: &'static str) -> Icon {
    Icon {
        d,
        paint: Paint::Fill(FillRule::Winding),
    }
}

const fn even_odd(d: &'static str) -> Icon {
    Icon {
        d,
        paint: Paint::Fill(FillRule::EvenOdd),
    }
}

/// `BulletIcons[depth % 4]`; the first is `<circle cx="7" cy="12" r="3">`.
pub const BULLETS: [Icon; 4] = [
    fill("M10 12a3 3 0 1 1-6 0 3 3 0 1 1 6 0z"),
    even_odd(
        "M7 14.25a2.25 2.25 0 1 0 0-4.5 2.25 2.25 0 0 0 0 4.5M7 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6",
    ),
    fill(
        "M6.408 9.245a.837.837 0 0 1 1.184 0l2.163 2.163a.837.837 0 0 1 0 1.184l-2.163 2.163a.837.837 0 0 1-1.184 0l-2.163-2.163a.837.837 0 0 1 0-1.184z",
    ),
    even_odd(
        "M9.163 12 7 9.837 4.837 12 7 14.163zM7.592 9.245a.837.837 0 0 0-1.184 0l-2.163 2.163a.837.837 0 0 0 0 1.184l2.163 2.163a.837.837 0 0 0 1.184 0l2.163-2.163a.837.837 0 0 0 0-1.184z",
    ),
];

pub const CHECK_BOX: Icon = even_odd(
    "M6 3.25A2.75 2.75 0 0 0 3.25 6v12A2.75 2.75 0 0 0 6 20.75h12A2.75 2.75 0 0 0 20.75 18V6A2.75 2.75 0 0 0 18 3.25zM4.75 6c0-.69.56-1.25 1.25-1.25h12c.69 0 1.25.56 1.25 1.25v12c0 .69-.56 1.25-1.25 1.25H6c-.69 0-1.25-.56-1.25-1.25z",
);

pub const CHECKED_BOX: Icon = even_odd(
    "M3.25 6A2.75 2.75 0 0 1 6 3.25h12A2.75 2.75 0 0 1 20.75 6v12A2.75 2.75 0 0 1 18 20.75H6A2.75 2.75 0 0 1 3.25 18zm13.28 3.53a.75.75 0 0 0-1.06-1.06l-4.97 4.97-1.47-1.47a.75.75 0 0 0-1.06 1.06l2 2a.75.75 0 0 0 1.06 0z",
);

pub const TOGGLE_DOWN: Icon = Icon {
    d: "M18 9.00005C18 9.00005 13.5811 15 12 15C10.4188 15 6 9 6 9",
    paint: Paint::Stroke(1.8),
};

pub const TOGGLE_RIGHT: Icon = Icon {
    d: "M9.00005 18C9.00005 18 15 13.5811 15 12C15 10.4188 9 6 9 6",
    paint: Paint::Stroke(1.8),
};

/// `BrokenImageIcon`'s three paths: the frame, the sun, the cross.
pub const BROKEN_IMAGE: [Icon; 3] = [
    even_odd(
        "M3.25 6A2.75 2.75 0 0 1 6 3.25h12A2.75 2.75 0 0 1 20.75 6v5a.75.75 0 0 1-1.5 0V6c0-.69-.56-1.25-1.25-1.25H6c-.69 0-1.25.56-1.25 1.25v8.19l3.305-3.306a2.75 2.75 0 0 1 3.89 0l.585.586a.75.75 0 1 1-1.06 1.06l-.586-.585a1.25 1.25 0 0 0-1.768 0L4.75 16.31V18c0 .69.56 1.25 1.25 1.25h5a.75.75 0 0 1 0 1.5H6A2.75 2.75 0 0 1 3.25 18z",
    ),
    fill("M15 8a1 1 0 1 1-2 0 1 1 0 0 1 2 0"),
    even_odd(
        "M13.47 13.47a.75.75 0 0 1 1.06 0L17 15.94l2.47-2.47a.75.75 0 1 1 1.06 1.06L18.06 17l2.47 2.47a.75.75 0 1 1-1.06 1.06L17 18.06l-2.47 2.47a.75.75 0 1 1-1.06-1.06L15.94 17l-2.47-2.47a.75.75 0 0 1 0-1.06",
    ),
];

impl Icon {
    pub fn path(&self) -> Option<Path> {
        path_data(self.d)
    }

    /// The stroke a stroked icon is drawn with.
    pub fn stroke(&self) -> Option<Stroke> {
        match self.paint {
            Paint::Stroke(width) => Some(Stroke {
                width,
                line_cap: LineCap::Round,
                line_join: LineJoin::Round,
                ..Stroke::default()
            }),
            Paint::Fill(_) => None,
        }
    }
}

/// SVG path data (`M L H V C S Q T A Z`, absolute and relative) as a path;
/// None for data it can't read.
pub fn path_data(d: &str) -> Option<Path> {
    let mut tokens = Tokens { rest: d.as_bytes() };
    let mut pb = PathBuilder::new();
    let (mut x, mut y) = (0f32, 0f32);
    let (mut start_x, mut start_y) = (0f32, 0f32);
    // The last control point, for S and T.
    let mut last_cubic: Option<(f32, f32)> = None;
    let mut last_quad: Option<(f32, f32)> = None;
    let mut command = None;
    while let Some(next) = tokens.command_or_number() {
        let cmd = match next {
            Token::Command(c) => {
                command = Some(c);
                c
            }
            // Numbers after M continue as L.
            Token::Number => match command? {
                b'M' => b'L',
                b'm' => b'l',
                c => c,
            },
        };
        let relative = cmd.is_ascii_lowercase();
        let (ox, oy) = if relative { (x, y) } else { (0.0, 0.0) };
        let mut cubic = None;
        let mut quad = None;
        match cmd.to_ascii_uppercase() {
            b'M' => {
                x = ox + tokens.number()?;
                y = oy + tokens.number()?;
                pb.move_to(x, y);
                (start_x, start_y) = (x, y);
            }
            b'L' => {
                x = ox + tokens.number()?;
                y = oy + tokens.number()?;
                pb.line_to(x, y);
            }
            b'H' => {
                x = ox + tokens.number()?;
                pb.line_to(x, y);
            }
            b'V' => {
                y = oy + tokens.number()?;
                pb.line_to(x, y);
            }
            b'C' => {
                let c1 = (ox + tokens.number()?, oy + tokens.number()?);
                let c2 = (ox + tokens.number()?, oy + tokens.number()?);
                x = ox + tokens.number()?;
                y = oy + tokens.number()?;
                pb.cubic_to(c1.0, c1.1, c2.0, c2.1, x, y);
                cubic = Some(c2);
            }
            b'S' => {
                let c1 = last_cubic.map_or((x, y), |(cx, cy)| (2.0 * x - cx, 2.0 * y - cy));
                let c2 = (ox + tokens.number()?, oy + tokens.number()?);
                x = ox + tokens.number()?;
                y = oy + tokens.number()?;
                pb.cubic_to(c1.0, c1.1, c2.0, c2.1, x, y);
                cubic = Some(c2);
            }
            b'Q' => {
                let c = (ox + tokens.number()?, oy + tokens.number()?);
                x = ox + tokens.number()?;
                y = oy + tokens.number()?;
                pb.quad_to(c.0, c.1, x, y);
                quad = Some(c);
            }
            b'T' => {
                let c = last_quad.map_or((x, y), |(cx, cy)| (2.0 * x - cx, 2.0 * y - cy));
                x = ox + tokens.number()?;
                y = oy + tokens.number()?;
                pb.quad_to(c.0, c.1, x, y);
                quad = Some(c);
            }
            b'A' => {
                let shape = (tokens.number()?, tokens.number()?, tokens.number()?);
                let flags = (tokens.flag()?, tokens.flag()?);
                let (to_x, to_y) = (ox + tokens.number()?, oy + tokens.number()?);
                arc(&mut pb, (x, y), shape, flags, (to_x, to_y));
                (x, y) = (to_x, to_y);
            }
            b'Z' => {
                pb.close();
                (x, y) = (start_x, start_y);
            }
            _ => return None,
        }
        last_cubic = cubic;
        last_quad = quad;
    }
    pb.finish()
}

enum Token {
    Command(u8),
    Number,
}

struct Tokens<'a> {
    rest: &'a [u8],
}

impl Tokens<'_> {
    fn skip(&mut self) {
        while let [c, rest @ ..] = self.rest
            && (c.is_ascii_whitespace() || *c == b',')
        {
            self.rest = rest;
        }
    }

    fn command_or_number(&mut self) -> Option<Token> {
        self.skip();
        match self.rest.first()? {
            c if c.is_ascii_alphabetic() => {
                let c = *c;
                self.rest = &self.rest[1..];
                Some(Token::Command(c))
            }
            _ => Some(Token::Number),
        }
    }

    /// A number as SVG writes them: `-.5.5` is -0.5 then 0.5.
    fn number(&mut self) -> Option<f32> {
        self.skip();
        let mut end = 0;
        let bytes = self.rest;
        if matches!(bytes.first(), Some(b'-' | b'+')) {
            end += 1;
        }
        let mut dot = false;
        while let Some(&c) = bytes.get(end) {
            if c.is_ascii_digit() {
                end += 1;
            } else if c == b'.' && !dot {
                dot = true;
                end += 1;
            } else if c == b'e' || c == b'E' {
                end += 1;
                if matches!(bytes.get(end), Some(b'-' | b'+')) {
                    end += 1;
                }
            } else {
                break;
            }
        }
        let text = std::str::from_utf8(&bytes[..end]).ok()?;
        self.rest = &bytes[end..];
        text.parse().ok()
    }

    /// An arc flag: one digit, which may run into the next number.
    fn flag(&mut self) -> Option<bool> {
        self.skip();
        let (&c, rest) = self.rest.split_first()?;
        self.rest = rest;
        match c {
            b'0' => Some(false),
            b'1' => Some(true),
            _ => None,
        }
    }
}

/// An SVG elliptical arc as cubic Béziers (the endpoint to centre
/// conversion of SVG 1.1 §F.6.5), a quarter turn at most each: its radii and
/// turn, then its large-arc and sweep flags.
fn arc(
    pb: &mut PathBuilder,
    (x1, y1): (f32, f32),
    (rx, ry, turn): (f32, f32, f32),
    (large, sweep): (bool, bool),
    (x2, y2): (f32, f32),
) {
    let (x1, y1, x2, y2) = (f64::from(x1), f64::from(y1), f64::from(x2), f64::from(y2));
    let (mut rx, mut ry) = (f64::from(rx).abs(), f64::from(ry).abs());
    if (x1 == x2 && y1 == y2) || rx == 0.0 || ry == 0.0 {
        pb.line_to(x2 as f32, y2 as f32);
        return;
    }
    let (sin, cos) = f64::from(turn).to_radians().sin_cos();
    let (dx, dy) = ((x1 - x2) / 2.0, (y1 - y2) / 2.0);
    let (px, py) = (cos * dx + sin * dy, -sin * dx + cos * dy);
    let lambda = (px * px) / (rx * rx) + (py * py) / (ry * ry);
    if lambda > 1.0 {
        rx *= lambda.sqrt();
        ry *= lambda.sqrt();
    }
    let num = rx * rx * ry * ry - rx * rx * py * py - ry * ry * px * px;
    let den = rx * rx * py * py + ry * ry * px * px;
    let mut k = (num / den).max(0.0).sqrt();
    if large == sweep {
        k = -k;
    }
    let (cxp, cyp) = (k * rx * py / ry, -k * ry * px / rx);
    let (cx, cy) = (
        cos * cxp - sin * cyp + (x1 + x2) / 2.0,
        sin * cxp + cos * cyp + (y1 + y2) / 2.0,
    );
    let angle = |ux: f64, uy: f64, vx: f64, vy: f64| {
        let dot = ux * vx + uy * vy;
        let len = (ux * ux + uy * uy).sqrt() * (vx * vx + vy * vy).sqrt();
        let a = (dot / len).clamp(-1.0, 1.0).acos();
        if ux * vy - uy * vx < 0.0 { -a } else { a }
    };
    let start = angle(1.0, 0.0, (px - cxp) / rx, (py - cyp) / ry);
    let mut delta = angle(
        (px - cxp) / rx,
        (py - cyp) / ry,
        (-px - cxp) / rx,
        (-py - cyp) / ry,
    );
    if !sweep && delta > 0.0 {
        delta -= std::f64::consts::TAU;
    } else if sweep && delta < 0.0 {
        delta += std::f64::consts::TAU;
    }
    let pieces = (delta.abs() / std::f64::consts::FRAC_PI_2).ceil().max(1.0) as usize;
    let step = delta / pieces as f64;
    let kappa = 4.0 / 3.0 * (step / 4.0).tan();
    let point = |t: f64| {
        let (s, c) = t.sin_cos();
        (
            cx + rx * c * cos - ry * s * sin,
            cy + rx * c * sin + ry * s * cos,
        )
    };
    let tangent = |t: f64| {
        let (s, c) = t.sin_cos();
        (-rx * s * cos - ry * c * sin, -rx * s * sin + ry * c * cos)
    };
    for i in 0..pieces {
        let (t1, t2) = (start + step * i as f64, start + step * (i + 1) as f64);
        let (p1, p2) = (point(t1), point(t2));
        let (d1, d2) = (tangent(t1), tangent(t2));
        pb.cubic_to(
            (p1.0 + kappa * d1.0) as f32,
            (p1.1 + kappa * d1.1) as f32,
            (p2.0 - kappa * d2.0) as f32,
            (p2.1 - kappa * d2.1) as f32,
            p2.0 as f32,
            p2.1 as f32,
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_icon_reads() {
        for icon in BULLETS
            .iter()
            .chain([&CHECK_BOX, &CHECKED_BOX, &TOGGLE_DOWN, &TOGGLE_RIGHT])
        {
            assert!(icon.path().is_some(), "{}", icon.d);
        }
    }

    /// The first bullet is the circle at (7, 12) of radius 3.
    #[test]
    fn arcs_land_on_their_circle() {
        let bounds = BULLETS[0].path().unwrap().bounds();
        let near = |a: f32, b: f32| (a - b).abs() < 1e-3;
        assert!(near(bounds.left(), 4.0) && near(bounds.right(), 10.0));
        assert!(near(bounds.top(), 9.0) && near(bounds.bottom(), 15.0));
        let ring = BULLETS[1].path().unwrap().bounds();
        assert!(near(ring.left(), 4.0) && near(ring.top(), 9.0));
    }
}
