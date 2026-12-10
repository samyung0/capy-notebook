//! A pen or highlighter stroke's outline: perfect-freehand as the board
//! vendors it (`framework/global/src/gfx/perfect-freehand`, MIT, Steve
//! Ruiz), with the board's options (`getSolidStrokePoints`), and the SVG
//! path the model keeps (`getSvgPathFromStroke`) read back as Chrome's
//! `Path2D` reads it. Ported step for step in f64, as JS computes, so the
//! outline's points match the browser's before they are rounded to the
//! path's two decimals.

use std::f64::consts::PI;

use tiny_skia::{Path, PathBuilder};

type Vec2 = [f64; 2];

/// One input point: x, y and the pen's pressure when it gave one.
pub type InputPoint = (f64, f64, Option<f64>);

fn add(a: Vec2, b: Vec2) -> Vec2 {
    [a[0] + b[0], a[1] + b[1]]
}
fn sub(a: Vec2, b: Vec2) -> Vec2 {
    [a[0] - b[0], a[1] - b[1]]
}
fn mul(a: Vec2, n: f64) -> Vec2 {
    [a[0] * n, a[1] * n]
}
fn neg(a: Vec2) -> Vec2 {
    [-a[0], -a[1]]
}
fn per(a: Vec2) -> Vec2 {
    [a[1], -a[0]]
}
fn dpr(a: Vec2, b: Vec2) -> f64 {
    a[0] * b[0] + a[1] * b[1]
}
fn len(a: Vec2) -> f64 {
    a[0].hypot(a[1])
}
fn uni(a: Vec2) -> Vec2 {
    let l = len(a);
    [a[0] / l, a[1] / l]
}
fn dist(a: Vec2, b: Vec2) -> f64 {
    (a[1] - b[1]).hypot(a[0] - b[0])
}
fn dist2(a: Vec2, b: Vec2) -> f64 {
    let d = sub(a, b);
    d[0] * d[0] + d[1] * d[1]
}
fn lrp(a: Vec2, b: Vec2, t: f64) -> Vec2 {
    add(a, mul(sub(b, a), t))
}
fn prj(a: Vec2, b: Vec2, c: f64) -> Vec2 {
    add(a, mul(b, c))
}
fn rot_around(a: Vec2, c: Vec2, r: f64) -> Vec2 {
    let (s, co) = (r.sin(), r.cos());
    let (px, py) = (a[0] - c[0], a[1] - c[1]);
    [px * co - py * s + c[0], px * s + py * co + c[1]]
}

/// "Browser strokes seem to be off if PI is regular."
const FIXED_PI: f64 = PI + 0.0001;

#[derive(Clone, Copy, Debug)]
struct StrokePoint {
    point: Vec2,
    pressure: f64,
    vector: Vec2,
    running_length: f64,
}

/// The board's options: `size` is the line width over √2 (local change
/// 50), thinning 0.6, streamline and smoothing 0.5, a sine easing, no
/// simulated pressure, round caps, no taper, not `last`.
struct Options {
    size: f64,
    thinning: f64,
    smoothing: f64,
    streamline: f64,
}

fn easing(t: f64) -> f64 {
    (t * PI / 2.0).sin()
}

fn stroke_radius(size: f64, thinning: f64, pressure: f64) -> f64 {
    size * easing(0.5 - thinning * (0.5 - pressure))
}

fn stroke_points(input: &[InputPoint], options: &Options) -> Vec<StrokePoint> {
    if input.is_empty() {
        return Vec::new();
    }
    let t = 0.15 + (1.0 - options.streamline) * 0.85;
    let mut pts: Vec<InputPoint> = input.to_vec();
    if pts.len() == 2 {
        // Points between, made from x and y only.
        let (first, last) = (pts[0], pts[1]);
        pts.truncate(1);
        for i in 1..5 {
            let [x, y] = lrp([first.0, first.1], [last.0, last.1], f64::from(i) / 4.0);
            pts.push((x, y, None));
        }
    }
    if pts.len() == 1 {
        let (x, y, pressure) = pts[0];
        pts.push((x + 1.0, y + 1.0, pressure));
    }
    let pressure_of = |point: &InputPoint, otherwise: f64| match point.2 {
        Some(p) if p >= 0.0 => p,
        _ => otherwise,
    };
    let mut points = vec![StrokePoint {
        point: [pts[0].0, pts[0].1],
        pressure: pressure_of(&pts[0], 0.25),
        vector: [1.0, 1.0],
        running_length: 0.0,
    }];
    let mut reached_minimum = false;
    let mut running_length = 0.0;
    let mut prev = points[0];
    let max = pts.len() - 1;
    for (i, input) in pts.iter().enumerate().skip(1) {
        // `last` is false: every point is eased toward.
        let point = lrp(prev.point, [input.0, input.1], t);
        if prev.point == point {
            continue;
        }
        let distance = dist(point, prev.point);
        running_length += distance;
        if i < max && !reached_minimum {
            if running_length < options.size {
                continue;
            }
            reached_minimum = true;
        }
        prev = StrokePoint {
            point,
            pressure: pressure_of(input, 0.5),
            vector: uni(sub(prev.point, point)),
            running_length,
        };
        points.push(prev);
    }
    points[0].vector = points.get(1).map_or([0.0, 0.0], |second| second.vector);
    points
}

fn outline_points(points: &[StrokePoint], options: &Options) -> Vec<Vec2> {
    let Options {
        size,
        smoothing,
        thinning,
        ..
    } = *options;
    if points.is_empty() || size <= 0.0 {
        return Vec::new();
    }
    let last = points.len() - 1;
    let total_length = points[last].running_length;
    let min_distance = (size * smoothing).powi(2);
    let mut left: Vec<Vec2> = Vec::new();
    let mut right: Vec<Vec2> = Vec::new();
    // Pressure is not simulated, so the running pressure average (and the
    // previous pressure it seeds) never changes a radius.
    let mut radius = stroke_radius(size, thinning, points[last].pressure);
    let mut first_radius: Option<f64> = None;
    let mut prev_vector = points[0].vector;
    let mut pl = points[0].point;
    let mut pr = pl;
    let mut tl = pl;
    let mut tr = pr;
    let mut prev_sharp = false;

    for (i, current) in points.iter().enumerate() {
        let StrokePoint {
            point,
            pressure,
            vector,
            running_length,
            ..
        } = *current;
        if i < last && total_length - running_length < 3.0 {
            continue;
        }
        radius = if thinning != 0.0 {
            stroke_radius(size, thinning, pressure)
        } else {
            size / 2.0
        };
        if first_radius.is_none() {
            first_radius = Some(radius);
        }
        // No taper: both strengths are 1.
        radius = radius.max(0.01);

        let next_vector = if i < last {
            points[i + 1].vector
        } else {
            vector
        };
        let next_dpr = if i < last {
            dpr(vector, next_vector)
        } else {
            1.0
        };
        let prev_dpr = dpr(vector, prev_vector);
        let sharp = prev_dpr < 0.0 && !prev_sharp;
        let next_sharp = next_dpr < 0.0;

        if sharp || next_sharp {
            let offset = mul(per(prev_vector), radius);
            let step = 1.0 / 13.0;
            let mut t = 0.0;
            while t <= 1.0 {
                tl = rot_around(sub(point, offset), point, FIXED_PI * t);
                left.push(tl);
                tr = rot_around(add(point, offset), point, FIXED_PI * -t);
                right.push(tr);
                t += step;
            }
            pl = tl;
            pr = tr;
            if next_sharp {
                prev_sharp = true;
            }
            continue;
        }
        prev_sharp = false;

        if i == last {
            let offset = mul(per(vector), radius);
            left.push(sub(point, offset));
            right.push(add(point, offset));
            continue;
        }

        let offset = mul(per(lrp(next_vector, vector, next_dpr)), radius);
        tl = sub(point, offset);
        if i <= 1 || dist2(pl, tl) > min_distance {
            left.push(tl);
            pl = tl;
        }
        tr = add(point, offset);
        if i <= 1 || dist2(pr, tr) > min_distance {
            right.push(tr);
            pr = tr;
        }
        prev_vector = vector;
    }

    let first_point = points[0].point;
    let last_point = if points.len() > 1 {
        points[last].point
    } else {
        add(points[0].point, [1.0, 1.0])
    };

    if points.len() == 1 {
        // A dot.
        let start = prj(
            first_point,
            uni(per(sub(first_point, last_point))),
            -first_radius.filter(|r| *r != 0.0).unwrap_or(radius),
        );
        let mut dot = Vec::new();
        let step = 1.0 / 13.0;
        let mut t = step;
        while t <= 1.0 {
            dot.push(rot_around(start, first_point, FIXED_PI * 2.0 * t));
            t += step;
        }
        return dot;
    }

    let mut start_cap = Vec::new();
    let step = 1.0 / 13.0;
    let mut t = step;
    while t <= 1.0 {
        start_cap.push(rot_around(right[0], first_point, FIXED_PI * t));
        t += step;
    }
    let mut end_cap = Vec::new();
    let direction = per(neg(points[last].vector));
    let start = prj(last_point, direction, radius);
    let step = 1.0 / 29.0;
    let mut t = step;
    while t < 1.0 {
        end_cap.push(rot_around(start, last_point, FIXED_PI * 3.0 * t));
        t += step;
    }

    right.reverse();
    left.extend(end_cap);
    left.extend(right);
    left.extend(start_cap);
    left
}

/// `getSolidStrokePoints(points, lineWidth)`: the outline's points.
pub fn outline(input: &[InputPoint], line_width: f64) -> Vec<Vec2> {
    let options = Options {
        size: line_width / std::f64::consts::SQRT_2,
        thinning: 0.6,
        smoothing: 0.5,
        streamline: 0.5,
    };
    outline_points(&stroke_points(input, &options), &options)
}

/// JS `toFixed(2)` read back as `Path2D` reads a number (f32).
fn fixed2(x: f64) -> f32 {
    // Rust rounds an exact tie to even, JS away from zero; a tie at two
    // decimals is an odd multiple of 1/8.
    let eighths = x * 8.0;
    let text = if eighths.fract() == 0.0 && eighths.rem_euclid(2.0) == 1.0 {
        let hundredths = (x.abs() * 100.0).ceil();
        format!(
            "{}{:.2}",
            if x < 0.0 { "-" } else { "" },
            hundredths / 100.0
        )
    } else {
        format!("{x:.2}")
    };
    text.parse().unwrap_or(f32::NAN)
}

/// `getSvgPathFromStroke(points)` as Chrome builds it: `M`, one `Q`, then
/// smooth `T`s through the midpoints, closed; each quadratic raised to the
/// cubic Blink's path normalizer makes of it. None under four points (an
/// empty path).
pub fn svg_path(points: &[Vec2]) -> Option<Path> {
    if points.len() < 4 {
        return None;
    }
    let at = |p: Vec2| [fixed2(p[0]), fixed2(p[1])];
    let mid = |a: Vec2, b: Vec2| at([(a[0] + b[0]) / 2.0, (a[1] + b[1]) / 2.0]);
    let mut builder = PathBuilder::new();
    let start = at(points[0]);
    builder.move_to(start[0], start[1]);
    let blend = |p: [f32; 2], c: [f32; 2]| [(p[0] + 2.0 * c[0]) / 3.0, (p[1] + 2.0 * c[1]) / 3.0];
    let mut current = start;
    let quad =
        |builder: &mut PathBuilder, control: [f32; 2], to: [f32; 2], current: &mut [f32; 2]| {
            let c1 = blend(*current, control);
            let c2 = blend(to, control);
            builder.cubic_to(c1[0], c1[1], c2[0], c2[1], to[0], to[1]);
            *current = to;
        };
    let mut control = at(points[1]);
    quad(
        &mut builder,
        control,
        mid(points[1], points[2]),
        &mut current,
    );
    for i in 2..points.len() - 1 {
        // `T`: the last control reflected through the current point.
        control = [2.0 * current[0] - control[0], 2.0 * current[1] - control[1]];
        quad(
            &mut builder,
            control,
            mid(points[i], points[i + 1]),
            &mut current,
        );
    }
    builder.close();
    builder.finish()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rounds_as_to_fixed() {
        assert_eq!(fixed2(0.125), 0.13);
        assert_eq!(fixed2(-0.125), -0.13);
        assert_eq!(fixed2(1.005), 1.0); // 1.005 is below the tie in binary
        assert_eq!(fixed2(2.0 / 3.0), 0.67);
    }

    /// Values from the vendored TS (`getSolidStrokePoints`) run with bun.
    #[test]
    fn outline_matches_the_js() {
        let points: Vec<InputPoint> = vec![
            (0.0, 0.0, None),
            (10.0, 0.0, None),
            (20.0, 5.0, None),
            (30.0, 15.0, None),
            (35.0, 30.0, None),
        ];
        let outline = outline(&points, 4.0);
        assert_eq!(outline.len(), JS_LINE.len());
        for (ours, js) in outline.iter().zip(JS_LINE) {
            assert!(
                (ours[0] - js[0]).abs() < 1e-9 && (ours[1] - js[1]).abs() < 1e-9,
                "{ours:?} vs {js:?}"
            );
        }
        let dot = super::outline(&[(5.0, 5.0, Some(0.5))], 6.0);
        assert_eq!(dot.len(), JS_DOT.len());
        for (ours, js) in dot.iter().zip(JS_DOT) {
            assert!((ours[0] - js[0]).abs() < 1e-9 && (ours[1] - js[1]).abs() < 1e-9);
        }
    }

    #[allow(clippy::excessive_precision)]
    const JS_LINE: &[[f64; 2]] = &[
        [0.0000000000000000, -1.4778491130835421],
        [5.7873467058608474, -1.9936380759691767],
        [14.631702817258873, 1.0016198302604229],
        [24.421062984543664, 8.2954471784659329],
        [31.699862025071067, 20.422845556756016],
        [31.932724324907038, 21.026647018506942],
        [31.960595602734557, 21.673194965506788],
        [31.780557728407782, 22.294795657032584],
        [31.411460714894108, 22.826367336594934],
        [30.891949116940566, 23.212254309022367],
        [30.276415935990634, 23.412054106437459],
        [29.629307658574753, 23.404847637308830],
        [29.018376692158355, 23.191389420856567],
        [28.507587670195356, 22.794028588690718],
        [28.150420338120487, 22.254368924832121],
        [27.984270209885004, 21.628912938543092],
        [28.026533247774534, 20.983146036692432],
        [28.272784500565692, 20.384680184369813],
        [28.697241397087218, 19.896174914293056],
        [29.255463188227580, 19.568776857192066],
        [29.889003905098125, 19.436764676070009],
        [30.531531667404014, 19.513960081138194],
        [31.115773648820955, 19.792280693108378],
        [31.580559559669695, 20.242586270437773],
        [31.877226192392801, 20.817729700310863],
        [31.974712472231783, 21.457493313796821],
        [31.862811559953617, 22.094893691682469],
        [31.553239510612805, 22.663194846145821],
        [31.078408599494406, 23.102895496297634],
        [30.488033748335710, 23.367958867997306],
        [29.843927359896860, 23.430632756257957],
        [29.213527543074967, 23.284355188434386],
        [28.662837325100682, 22.944441464491259],
        [28.249514117164008, 22.446480641053924],
        [28.249817662428928, 22.446998193243985],
        [21.931124515456336, 11.398302821534068],
        [13.255797182741127, 4.7483801697395771],
        [5.7126532941391526, 1.9936380759691767],
        [0.0000000000000000, 1.4778491130835421],
        [-0.35368347993854632, 1.4349027831391128],
        [-0.68681085940531728, 1.3085598360200199],
        [-0.98002075945378131, 1.1061633297490230],
        [-1.2162718069167133, 0.83947655878015159],
        [-1.3818330798153600, 0.52399937077234060],
        [-1.4670821491899890, 0.17806731471523610],
        [-1.4670643351231363, -0.17821402203957479],
        [-1.3817806729692046, -0.52413755146009533],
        [-1.2161878531796162, -0.83959818176325762],
        [-0.97991013822088702, -1.1062613262939884],
        [-0.68667999998787965, -1.3086285105630464],
        [-0.35353998789205476, -1.4349381443125337],
        [0.00014778491106086432, -1.4778491056942966],
    ];
    #[allow(clippy::excessive_precision)]
    const JS_DOT: &[[f64; 2]] = &[
        [7.6963203435596421, 3.4536796564403582],
        [8.2626305711162438, 4.2420926839418422],
        [8.5475451684114088, 5.1700614592879752],
        [8.5212335018981804, 6.1404274067400504],
        [8.1864504100061009, 7.0515929554481032],
        [7.5782477708304237, 7.8081588319380542],
        [6.7603045612427461, 8.3309123892274108],
        [5.8182596512029363, 8.5651211918744394],
        [4.8507453914678678, 8.4862635164168765],
        [3.9590607804307627, 8.1025957822915355],
        [3.2365654322490824, 7.4542881025397820],
        [2.7589048005976999, 6.6092184623682346],
        [2.5760900797006752, 5.6558658761795719],
        [2.7072620190943253, 4.6940466114083907],
        [3.1386868820981073, 3.8244633989718606],
        [3.8251943716704231, 3.1381618307597599],
        [4.6949069724326673, 2.7069978621299180],
        [5.6567655455032098, 2.5761144744141111],
        [6.6100632443755565, 2.7592151928560411],
        [7.4549895483316240, 3.2371293239009455],
        [8.1030804503083260, 3.9598191318713414],
        [8.4864806617893205, 4.8516188031011502],
        [8.5650480794247201, 5.8191566766003566],
        [8.3305566738483172, 6.7611312816084048],
        [7.8075577571236749, 7.5789176283238042],
        [7.0508094538901727, 8.1868932703708222],
        [6.1395435112585144, 8.5214029975371499],
        [5.1691697139730710, 8.5474235530864870],
        [4.2412864547634381, 8.2622305779840559],
        [3.4530433558062570, 7.6956838520067112],
        [3.4536796564403582, 7.6963203435596421],
        [2.8533239295869222, 7.2478949816919522],
        [2.3777331168070375, 6.6688218578714329],
        [2.0545485784850088, 5.9927567292621671],
        [1.9025538151728743, 5.2589925329037088],
        [1.9305827696557771, 4.5101756783641749],
        [2.1370063977822373, 3.7898274364124123],
        [2.5098273485867719, 3.1398144807160744],
        [3.0273772508917030, 2.5979155948009609],
        [3.6595760800580903, 2.1956259673774681],
        [4.3696804104310507, 1.9563266904929453],
        [5.1164189449651971, 1.8939258493633502],
        [5.8563912049480455, 2.0120501838070255],
        [6.5465899678619444, 2.3038343019560563],
    ];
}
