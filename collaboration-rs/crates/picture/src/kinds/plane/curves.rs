//! Formula rows as runs of points (`graph/curves.ts` `functionRuns`,
//! `equationRuns` and `traceRuns`), framed as `graph/draw.ts`'s
//! `expressionRuns` frames them: a function sampled every two pixels
//! across, an implicit curve traced on a grid of `EQUATION_CELL` pixels.

use super::expression::{Expression, Shape, js_max, js_min};
use super::graph::{Screen, Vec2, View};

/// An implicit curve's grid, in screen pixels.
const EQUATION_CELL: f64 = 4.0;
/// The most samples a function takes across.
const SAMPLES_MAX: f64 = 4000.0;
/// Halvings along a grid edge where the curve crosses it, closing in on the
/// crossing to a sixteenth of the edge before it is interpolated.
const CLOSE_IN: usize = 4;
/// The most coarse grid cells across or up, however small the step asked for.
const GRID_MAX: f64 = 600.0;

/// `expressionRuns`: where a row is drawn in a `w` × `h` frame seen through
/// `view`, in plane units.
pub fn expression_runs(
    expression: &mut Expression,
    [w, h]: [f64; 2],
    view: &View,
) -> Vec<Vec<Vec2>> {
    let right = view.left + w / view.ppu_x;
    let bottom = view.top - h / view.ppu_y;
    match expression.shape {
        Shape::Equation => equation_runs(
            expression,
            [view.left, bottom, right, view.top],
            [EQUATION_CELL / view.ppu_x, EQUATION_CELL / view.ppu_y],
        ),
        Shape::Function => function_runs(
            expression,
            view.left,
            right,
            2.0 / view.ppu_x,
            h / view.ppu_y,
        ),
    }
}

/// `functionRuns`: where a function is drawn between two x, as runs of
/// points: a run breaks where it isn't defined or leaps more than `leap`
/// (an asymptote, say).
pub fn function_runs(
    f: &mut Expression,
    from: f64,
    to: f64,
    step: f64,
    leap: f64,
) -> Vec<Vec<Vec2>> {
    let (low, high) = match f.domain {
        Some([start, end]) => (js_max(from, start), js_min(to, end)),
        None => (from, to),
    };
    let mut runs = Vec::new();
    let mut run: Vec<Vec2> = Vec::new();
    let count = js_min(SAMPLES_MAX, ((high - low) / step).ceil());
    let gap = (high - low) / js_max(count, 1.0);
    // Counted in f64 as the browser counts, so a NaN or negative count
    // samples nothing.
    let mut i = 0.0;
    while i <= count {
        let x = if i == count { high } else { low + i * gap };
        let y = f.at(x, 0.0);
        // A leap past `leap` breaks the run only where the value between
        // isn't between, as at tan's or 1/x's asymptote; a steep line keeps
        // drawing.
        let jumps = y.is_finite()
            && run.last().is_some_and(|&[x0, y0]| {
                if (y - y0).abs() <= leap {
                    return false;
                }
                let middle = f.at((x0 + x) / 2.0, 0.0);
                !(middle >= y0.min(y) && middle <= y0.max(y))
            });
        if !y.is_finite() || jumps {
            if run.len() > 1 {
                runs.push(std::mem::take(&mut run));
            }
            run.clear();
            if y.is_finite() {
                run.push([x, y]);
            }
        } else {
            run.push([x, y]);
        }
        i += 1.0;
    }
    if run.len() > 1 {
        runs.push(run);
    }
    runs
}

/// Sample both boundaries on one x grid, splitting the fill wherever
/// either curve breaks. A missing second curve means the x axis.
pub fn fill_runs(
    first: &mut Expression,
    second: Option<&mut Expression>,
    [mut low, mut high]: Vec2,
    at: &Screen,
) -> Vec<Vec<Vec2>> {
    let [_, _, w, h] = at.frame;
    let view = at.view;
    low = low.max(view.left);
    high = high.min(view.left + w / view.ppu_x);
    for curve in std::iter::once(&*first).chain(second.as_deref()) {
        if curve.shape != Shape::Function {
            return Vec::new();
        }
        if let Some([from, to]) = curve.domain {
            low = low.max(from);
            high = high.min(to);
        }
    }
    if low >= high {
        return Vec::new();
    }
    let samples =
        |curve: &mut Expression| function_runs(curve, low, high, 2.0 / view.ppu_x, h / view.ppu_y);
    let mut top = samples(first);
    let Some(other) = second else {
        for run in &mut top {
            let left = run[0][0];
            let right = run[run.len() - 1][0];
            run.extend([[right, 0.0], [left, 0.0]]);
        }
        return top;
    };
    // Every run has at least two points. Their x coordinates come from
    // the same grid, so overlapping runs join at exact sample locations.
    fn span(run: &[Vec2], start: f64, end: f64) -> &[Vec2] {
        &run[run.partition_point(|p| p[0] < start)..run.partition_point(|p| p[0] <= end)]
    }
    let bottom = samples(other);
    let mut regions = Vec::new();
    let mut i = 0;
    let mut j = 0;
    while let (Some(a), Some(b)) = (top.get(i), bottom.get(j)) {
        let (last_a, last_b) = (a[a.len() - 1][0], b[b.len() - 1][0]);
        let start = a[0][0].max(b[0][0]);
        let end = last_a.min(last_b);
        if start < end {
            let mut region = span(a, start, end).to_vec();
            region.extend(span(b, start, end).iter().rev());
            regions.push(region);
        }
        if last_a <= last_b {
            i += 1;
        }
        if last_b <= last_a {
            j += 1;
        }
    }
    regions
}

/// `equationRuns`: where an implicit curve F(x, y) = 0 is drawn within a box
/// (left, bottom, right, top), `step` its finest cell; a restriction limits
/// x.
pub fn equation_runs(
    f: &mut Expression,
    [left, bottom, right, top]: [f64; 4],
    step: Vec2,
) -> Vec<Vec<Vec2>> {
    let (x0, x1) = match f.domain {
        Some([start, end]) => (js_max(left, start), js_min(right, end)),
        None => (left, right),
    };
    trace_runs(|x, y| f.at(x, y), [x0, bottom, x1, top], step)
}

/// `traceRuns`' grid and the crossings found on it.
struct Trace<F> {
    f: F,
    x0: f64,
    bottom: f64,
    fx: f64,
    fy: f64,
    row: usize,
    /// Corner values, once each is known.
    values: Vec<f64>,
    known: Vec<bool>,
    /// Each edge's crossing: -2 not looked for, -1 a pole's, else its index.
    edges: Vec<i32>,
    px: Vec<f64>,
    py: Vec<f64>,
    link_a: Vec<i32>,
    link_b: Vec<i32>,
}

fn sign(v: f64) -> u32 {
    u32::from(v < 0.0)
}

/// Whether corners p and q of a cell's mask differ in sign.
fn differ(mask: u32, p: u32, q: u32) -> bool {
    ((mask >> p) ^ (mask >> q)) & 1 == 1
}

impl<F: FnMut(f64, f64) -> f64> Trace<F> {
    fn value(&mut self, i: usize, j: usize) -> f64 {
        let k = j * self.row + i;
        if !self.known[k] {
            self.known[k] = true;
            self.values[k] = (self.f)(
                self.x0 + i as f64 * self.fx,
                self.bottom + j as f64 * self.fy,
            );
        }
        self.values[k]
    }

    /// The crossing on edge `key` (2k runs right from corner k, 2k + 1 up
    /// from it): closed in on by halving, then interpolated; -1 where F grows
    /// as it is closed in on (a pole) or is undefined.
    fn crossing(&mut self, key: usize) -> i32 {
        if self.edges[key] != -2 {
            return self.edges[key];
        }
        let k = key >> 1;
        let i = k % self.row;
        let j = (k - i) / self.row;
        let up = key & 1 == 1;
        let a = self.values[k];
        let b = self.values[if up { k + self.row } else { k + 1 }];
        let ax = self.x0 + i as f64 * self.fx;
        let ay = self.bottom + j as f64 * self.fy;
        let ux = if up { 0.0 } else { self.fx };
        let uy = if up { self.fy } else { 0.0 };
        let (mut lo, mut hi, mut low, mut high) = (0.0, 1.0, a, b);
        let mut defined = true;
        let mut n = 0;
        while n < CLOSE_IN && defined {
            let t = (lo + hi) / 2.0;
            let middle = (self.f)(ax + ux * t, ay + uy * t);
            defined = middle.is_finite();
            if (middle < 0.0) == (low < 0.0) {
                lo = t;
                low = middle;
            } else {
                hi = t;
                high = middle;
            }
            n += 1;
        }
        let shrank = js_max(low.abs(), high.abs()) <= js_max(a.abs(), b.abs()) / 4.0;
        let mut index = -1;
        if defined && shrank {
            let t = lo + ((hi - lo) * low) / (low - high);
            index = self.px.len() as i32;
            self.px.push(ax + ux * t);
            self.py.push(ay + uy * t);
            self.link_a.push(-1);
            self.link_b.push(-1);
        }
        self.edges[key] = index;
        index
    }

    fn at(&mut self, edge: Option<usize>) -> i32 {
        edge.map_or(-2, |edge| self.crossing(edge))
    }

    fn link(&mut self, a: i32, b: i32) {
        if a < 0 || b < 0 {
            return;
        }
        let (ua, ub) = (a as usize, b as usize);
        if self.link_a[ua] < 0 {
            self.link_a[ua] = b;
        } else {
            self.link_b[ua] = b;
        }
        if self.link_a[ub] < 0 {
            self.link_a[ub] = a;
        } else {
            self.link_b[ub] = a;
        }
    }

    /// One fine cell from corner (i, j): its edges crossed, joined in pairs.
    fn cell(&mut self, i: usize, j: usize) {
        let v00 = self.value(i, j);
        let v10 = self.value(i + 1, j);
        let v11 = self.value(i + 1, j + 1);
        let v01 = self.value(i, j + 1);
        if !(v00 + v10 + v11 + v01).is_finite() {
            return;
        }
        let mask = sign(v00) | (sign(v10) << 1) | (sign(v11) << 2) | (sign(v01) << 3);
        if mask == 0 || mask == 15 {
            return;
        }
        let k = j * self.row + i;
        let bottom = differ(mask, 0, 1).then_some(2 * k);
        let right = differ(mask, 1, 2).then_some(2 * (k + 1) + 1);
        let top = differ(mask, 2, 3).then_some(2 * (k + self.row));
        let left = differ(mask, 3, 0).then_some(2 * k + 1);
        let b = self.at(bottom);
        let r = self.at(right);
        let t = self.at(top);
        let l = self.at(left);
        if mask == 5 || mask == 10 {
            // A saddle: the middle's sign says which corners join through it.
            let middle = (self.f)(
                self.x0 + (i as f64 + 0.5) * self.fx,
                self.bottom + (j as f64 + 0.5) * self.fy,
            );
            if sign(middle) == sign(v00) {
                self.link(b, r);
                self.link(t, l);
            } else {
                self.link(b, l);
                self.link(r, t);
            }
            return;
        }
        // Two edges are crossed: the first found links to the next.
        let first = if b == -2 {
            if r == -2 { t } else { r }
        } else {
            b
        };
        let second = if l == -2 {
            if t != -2 && first != t { t } else { r }
        } else {
            l
        };
        self.link(first, second);
    }

    /// Linked crossings from `start` as one run; a loop closes on its start.
    fn walk(&self, start: usize, walked: &mut [bool], runs: &mut Vec<Vec<Vec2>>) {
        let mut run = Vec::new();
        let (mut previous, mut at) = (-1i32, start as i32);
        while at >= 0 && !walked[at as usize] {
            let here = at as usize;
            walked[here] = true;
            run.push([self.px[here], self.py[here]]);
            let (a, b) = (self.link_a[here], self.link_b[here]);
            let next = if a >= 0 && a != previous && !walked[a as usize] {
                a
            } else if b >= 0 && b != previous && !walked[b as usize] {
                b
            } else {
                -1
            };
            previous = at;
            at = next;
        }
        let last = previous as usize;
        if run.len() > 2 && (self.link_a[last] == start as i32 || self.link_b[last] == start as i32)
        {
            run.push(run[0]);
        }
        if run.len() > 1 {
            runs.push(run);
        }
    }
}

/// `traceRuns`: marching squares for F within a box. F is evaluated on a
/// grid of twice `step`, and only cells whose corners differ in sign (or
/// hold an undefined corner) are split in four; each crossed edge's
/// crossing is closed in on and interpolated, and the crossings linked
/// into runs, open ones from their ends first, then loops.
fn trace_runs(
    f: impl FnMut(f64, f64) -> f64,
    [x0, bottom, x1, top]: [f64; 4],
    [step_x, step_y]: Vec2,
) -> Vec<Vec<Vec2>> {
    if !(x1 > x0 && top > bottom && step_x > 0.0 && step_y > 0.0) {
        return Vec::new();
    }
    // The coarse grid, then the fine grid of half its cells.
    let nx = js_min(GRID_MAX, ((x1 - x0) / (2.0 * step_x)).ceil());
    let ny = js_min(GRID_MAX, ((top - bottom) / (2.0 * step_y)).ceil());
    // No cell to split: the browser's loops run over none (NaN or 0).
    if !(nx >= 1.0 && ny >= 1.0) {
        return Vec::new();
    }
    let (fx, fy) = ((x1 - x0) / (2.0 * nx), (top - bottom) / (2.0 * ny));
    let (nx, ny) = (nx as usize, ny as usize);
    let row = 2 * nx + 1;
    let size = row * (2 * ny + 1);
    let mut trace = Trace {
        f,
        x0,
        bottom,
        fx,
        fy,
        row,
        values: vec![0.0; size],
        known: vec![false; size],
        edges: vec![-2; 2 * size],
        px: Vec::new(),
        py: Vec::new(),
        link_a: Vec::new(),
        link_b: Vec::new(),
    };
    for j in 0..=ny {
        for i in 0..=nx {
            trace.value(2 * i, 2 * j);
        }
    }
    for j in 0..ny {
        for i in 0..nx {
            let k = 2 * j * row + 2 * i;
            let a = trace.values[k];
            let b = trace.values[k + 2];
            let c = trace.values[k + 2 * row + 2];
            let d = trace.values[k + 2 * row];
            let signs = sign(a) + sign(b) + sign(c) + sign(d);
            // Only a cell the curve may cross is split; one with an
            // undefined corner is split too, so a curve ending where F is
            // undefined (a root's edge) is still drawn.
            let finite = (a + b + c + d).is_finite();
            if finite && (signs == 0 || signs == 4) {
                continue;
            }
            trace.cell(2 * i, 2 * j);
            trace.cell(2 * i + 1, 2 * j);
            trace.cell(2 * i, 2 * j + 1);
            trace.cell(2 * i + 1, 2 * j + 1);
        }
    }
    let mut runs = Vec::new();
    let mut walked = vec![false; trace.px.len()];
    for c in 0..trace.px.len() {
        if !walked[c] && trace.link_a[c] >= 0 && trace.link_b[c] < 0 {
            trace.walk(c, &mut walked, &mut runs);
        }
    }
    for c in 0..trace.px.len() {
        if !walked[c] && trace.link_a[c] >= 0 {
            trace.walk(c, &mut walked, &mut runs);
        }
    }
    runs
}

#[cfg(test)]
mod tests {
    use serde_json::Value;

    use super::super::expression::{RowError, read};
    use super::*;

    #[test]
    fn filled_functions_share_a_domain_and_break_at_either_pole() {
        let at = Screen {
            frame: [0., 0., 160., 120.],
            view: View {
                left: -2.,
                top: 3.,
                ppu_x: 40.,
                ppu_y: 20.,
            },
            paper: super::super::graph::export_paper(),
        };
        let mut line = read("y=x").unwrap();
        line.domain = Some([-1., 4.]);
        let mut pole = read(r"y=\frac{1}{x}").unwrap();
        pole.domain = Some([-2., 1.]);
        let runs = fill_runs(&mut line, Some(&mut pole), [-4., 4.], &at);
        assert_eq!(runs.len(), 2);
        assert_eq!(runs[0][0][0], -1.);
        assert!(runs[0].iter().all(|p| p[0] < 0.));
        assert!(runs[1].iter().all(|p| p[0] > 0.));
        assert!(runs[1].contains(&[1., 1.]));
    }

    /// A refusal as rowParity.testing.ts names it: the message key, and what
    /// the message names.
    fn key(error: &RowError) -> Vec<String> {
        let (key, value) = match error {
            RowError::Unfinished => ("unfinished", None),
            RowError::Unreadable => ("unreadable", None),
            RowError::NotYet => ("not_yet", None),
            RowError::NeedsNumber => ("needs_number", None),
            RowError::Undefined(name) => ("undefined", Some(name.as_str())),
            RowError::Domain => ("domain", None),
            RowError::DomainOrder => ("domain_order", None),
            RowError::NameTooLong => ("name_too_long", None),
            RowError::Circle => ("circle", None),
            RowError::Radius => ("radius", None),
            RowError::Points(command) => ("points", Some(*command)),
            RowError::TooDeep => ("too_deep", None),
        };
        std::iter::once(key)
            .chain(value)
            .map(str::to_owned)
            .collect()
    }

    fn number(value: &Value) -> f64 {
        match value {
            Value::String(text) => match text.as_str() {
                "Infinity" => f64::INFINITY,
                "-Infinity" => f64::NEG_INFINITY,
                _ => panic!("{text} is no number"),
            },
            value => value.as_f64().expect("a number"),
        }
    }

    fn numbers(value: &Value) -> Vec<f64> {
        value
            .as_array()
            .expect("numbers")
            .iter()
            .map(number)
            .collect()
    }

    /// Every row of the corpus (`fixtures/rows/results.jsonl`, written by
    /// `pnpm run gen:row-parity` from the browser's code) is refused by the
    /// same message key, or read as the same shape and restriction and drawn
    /// as the same runs of the same points, within a millionth of a pixel
    /// or, off the frame, a billionth of the value.
    #[test]
    fn rows_read_and_draw_as_the_browser() {
        let path = concat!(env!("CARGO_MANIFEST_DIR"), "/fixtures/rows/results.jsonl");
        let text = std::fs::read_to_string(path).expect("the results");
        let cases: Vec<Value> = text
            .lines()
            .map(|line| serde_json::from_str(line).expect("a case"))
            .collect();
        let (mut points, mut worst_px, mut worst_value) = (0usize, 0f64, 0f64);
        let mut failures = Vec::new();
        for case in &cases {
            let latex = case["latex"].as_str().expect("a row");
            let read = read(latex);
            let mut read = match (&case["read"], read) {
                (Value::Array(refusal), Err(error)) => {
                    let expected: Vec<String> = refusal
                        .iter()
                        .map(|v| v.as_str().expect("a key").to_owned())
                        .collect();
                    if key(&error) != expected {
                        failures.push(format!(
                            "{latex:?}: refused {:?}, the browser {expected:?}",
                            key(&error)
                        ));
                    }
                    continue;
                }
                (Value::Array(refusal), Ok(_)) => {
                    failures.push(format!("{latex:?}: read, the browser refuses {refusal:?}"));
                    continue;
                }
                (_, Err(error)) => {
                    failures.push(format!(
                        "{latex:?}: refused {:?}, the browser reads it",
                        key(&error)
                    ));
                    continue;
                }
                (expected, Ok(read)) => {
                    let shape = match read.shape {
                        Shape::Function => "function",
                        Shape::Equation => "equation",
                    };
                    let domain =
                        (!expected["domain"].is_null()).then(|| numbers(&expected["domain"]));
                    if expected["shape"] != shape || domain != read.domain.map(|d| d.to_vec()) {
                        failures.push(format!(
                            "{latex:?}: {shape} {:?}, the browser {expected}",
                            read.domain
                        ));
                    }
                    read
                }
            };
            for draw in case["draws"].as_array().expect("draws") {
                let [w, h] = numbers(&draw["frame"])[..] else {
                    panic!("a frame")
                };
                let [left, top, ppu] = numbers(&draw["view"])[..] else {
                    panic!("a view")
                };
                let view = View {
                    left,
                    top,
                    ppu_x: ppu,
                    ppu_y: ppu,
                };
                let ours = expression_runs(&mut read, [w, h], &view);
                let theirs: Vec<Vec<f64>> = draw["runs"]
                    .as_array()
                    .expect("runs")
                    .iter()
                    .map(numbers)
                    .collect();
                let shape =
                    |runs: &[Vec<f64>]| runs.iter().map(|run| run.len() / 2).collect::<Vec<_>>();
                let flat: Vec<Vec<f64>> = ours.iter().map(|run| run.concat()).collect();
                if shape(&flat) != shape(&theirs) {
                    failures.push(format!(
                        "{latex:?} at {:?}: runs of {:?} points, the browser {:?}",
                        draw["view"],
                        shape(&flat),
                        shape(&theirs)
                    ));
                    continue;
                }
                for (a, b) in flat.iter().flatten().zip(theirs.iter().flatten()) {
                    let gap = (a - b).abs();
                    points += 1;
                    worst_px = worst_px.max(gap * ppu);
                    worst_value = worst_value.max(gap / b.abs().max(1.0));
                    if gap * ppu > 1e-6 && gap > 1e-9 * b.abs() {
                        failures.push(format!("{latex:?} at {:?}: {a} against {b}", draw["view"]));
                        break;
                    }
                }
            }
        }
        eprintln!(
            "{} rows, {} coordinates; most apart {worst_px:e} px, {worst_value:e} of a value",
            cases.len(),
            points
        );
        assert!(failures.is_empty(), "{}", failures.join("\n"));
    }
}
