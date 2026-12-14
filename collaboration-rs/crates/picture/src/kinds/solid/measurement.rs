//! Section measurements use model coordinates. Only the direction chosen to
//! draw a diameter and the place of its text depend on the viewer.
use super::form::Measure;
use super::mesh::{EPS, V3, cross, dot, length3, mean, mul, sub, unit};

pub(super) struct Reading {
    pub kind: Measure,
    pub value: f64,
    pub centre: V3,
    pub normal: V3,
    pub line: Option<[V3; 2]>,
}

impl Reading {
    pub fn text(&self) -> String {
        let symbol = match self.kind {
            Measure::Radius => "r",
            Measure::Diameter => "d",
            Measure::Distance => "h",
            Measure::Slant => "l",
            Measure::Area => "A",
        };
        let unit = if self.kind == Measure::Area {
            "cm²"
        } else {
            "cm"
        };
        let value = (self.value * 100.0 + 0.5 + 1e-9).floor() / 100.0;
        if value == 0.0 {
            format!("{symbol} < 0.01 {unit}")
        } else {
            format!("{symbol} = {value} {unit}")
        }
    }
}

pub(super) fn polygon(points: &[V3], base: Option<&[V3]>) -> Option<Reading> {
    if !super::surface::convex(points) {
        return None;
    }
    let centre = mean(points.iter().copied());
    let normal = unit(cross(sub(points[1], points[0]), sub(points[2], points[0])));
    let (kind, value, line) = if let Some(base) = base {
        if base.len() < 3
            || base
                .iter()
                .any(|&v| dot(sub(v, base[0]), normal).abs() > EPS)
        {
            return None;
        }
        let distance = dot(sub(centre, base[0]), normal);
        if distance.abs() <= EPS {
            return None;
        }
        (
            Measure::Distance,
            distance.abs(),
            Some([sub(centre, mul(normal, distance)), centre]),
        )
    } else {
        let area = points[1..]
            .windows(2)
            .map(|pair| length3(cross(sub(pair[0], points[0]), sub(pair[1], points[0]))) / 2.0)
            .sum();
        (Measure::Area, area, None)
    };
    Some(Reading {
        kind,
        value,
        centre,
        normal,
        line,
    })
}
