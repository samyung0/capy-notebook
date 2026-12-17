//! Exam statistics cards. Keep the layout in step with `statisticsPaint.ts`.
//! The same bounded reader serves both the agent's writes and the picture.

use super::plane::canvas::{Baseline, Canvas};
use super::plane::graph::{Paper, arial, export_paper};
use super::{Align, Ctx, Props, js_string};
use crate::board::{Item, Value};
use crate::catalog::limits;
use crate::geometry::Matrix;
use crate::{Refusal, display};
use tiny_skia::{LineCap, LineJoin};
use yrs::Any;

#[derive(Clone, Copy, PartialEq)]
enum Plot {
    Histogram,
    Polygon,
    Cumulative { straight: bool },
}

struct ExamAxis<'a> {
    label: &'a str,
    min: f64,
    max: f64,
    step: f64,
    divisions: usize,
}

enum BoxAxis<'a> {
    Values,
    Grid(ExamAxis<'a>),
    Labels {
        labels: [&'a str; 5],
        title: &'a str,
    },
    None,
}

struct ExamBar<'a> {
    category: &'a str,
    height: f64,
    label: &'a str,
}

struct BoxStyle {
    shallow: bool,
    bold: bool,
    no_fill: bool,
    no_caps: bool,
    title_at_end: bool,
}

struct BarStyle {
    width: Option<bool>,
    dense: bool,
    dark: bool,
    thick: bool,
}

enum Statistics<'a> {
    ExamGrid {
        x: ExamAxis<'a>,
        y: ExamAxis<'a>,
    },
    Box([f64; 5], BoxAxis<'a>, BoxStyle),
    ExamBars {
        bars: Vec<ExamBar<'a>>,
        style: BarStyle,
        x_label: &'a str,
        y_label: &'a str,
    },
    Grouped {
        plot: Plot,
        edges: Vec<f64>,
        frequencies: Vec<f64>,
        x_label: &'a str,
        y_label: &'a str,
    },
    StemLeaf {
        rows: Vec<(&'a str, &'a str)>,
        key: Option<&'a str>,
        headings: bool,
    },
}

fn text(value: &Any, max: i64, required: bool) -> Option<&str> {
    let Any::String(s) = value else { return None };
    // Limit the walk even when reading an oversized pasted field. As in
    // String.trim(), the BOM counts as a space and U+0085 does not.
    let whitespace = |c: char| c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}');
    (s.len() <= 4 * max as usize
        && s.chars().count() <= max as usize
        && !s.contains(['\x7f', '\u{2028}', '\u{2029}'])
        && !s.bytes().any(|b| b < 32)
        && (!required || !s.trim_matches(whitespace).is_empty()))
    .then_some(s.as_ref())
}

fn quantity(item: &Any) -> Option<f64> {
    let Any::Number(n) = *item else { return None };
    (n.abs() <= limits::STATS_VALUE_MAX as f64 && (n * 1000.0).round() / 1000.0 == n).then_some(n)
}

fn numbers(value: &Any, count: usize) -> Option<Vec<f64>> {
    let Any::Array(items) = value else {
        return None;
    };
    if items.len() != count {
        return None;
    }
    items.iter().map(quantity).collect()
}

fn exam_axis(value: &Any) -> Option<ExamAxis<'_>> {
    let Any::Map(map) = value else { return None };
    if map.len() != 5 {
        return None;
    }
    let min = quantity(map.get("min")?)?;
    let max = quantity(map.get("max")?)?;
    let step = quantity(map.get("step")?)?;
    let divisions = quantity(map.get("divisions")?)?;
    let span = (max * 1000.0).round() - (min * 1000.0).round();
    let stride = (step * 1000.0).round();
    if divisions.fract() != 0.0
        || !(1.0..=limits::EXAM_GRID_DIVISIONS_MAX as f64).contains(&divisions)
        || stride <= 0.0
        || stride > span
        || span * divisions > stride * limits::EXAM_GRID_INTERVALS_MAX as f64
    {
        return None;
    }
    Some(ExamAxis {
        min,
        max,
        step,
        divisions: divisions as usize,
        label: text(map.get("label")?, limits::STATS_LABEL_MAX, false)?,
    })
}

fn parse(data: &Any) -> Option<(Statistics<'_>, bool)> {
    let Any::Map(map) = data else { return None };
    let Any::String(kind) = map.get("kind")? else {
        return None;
    };
    // Count only fields consumed by this kind. Unknown options stay errors.
    let mut len = map.len();
    let mut flag = |name: &str| match map.get(name) {
        Some(Any::Bool(value)) => {
            len -= 1;
            Some(*value)
        }
        None => Some(false),
        _ => None,
    };
    let borderless = flag("borderless")?;
    let chart = match kind.as_ref() {
        "examGrid" => (len == 3).then_some(Statistics::ExamGrid {
            x: exam_axis(map.get("x")?)?,
            y: exam_axis(map.get("y")?)?,
        }),
        "box" => {
            let style = BoxStyle {
                shallow: flag("shallowBox")?,
                bold: flag("boldBox")?,
                no_fill: flag("noFill")?,
                no_caps: flag("noCaps")?,
                title_at_end: flag("titleAtEnd")?,
            };
            let schematic = map.contains_key("positions");
            let field = if schematic { "positions" } else { "values" };
            let points: [f64; 5] = numbers(map.get(field)?, 5)?.try_into().ok()?;
            if !points.is_sorted() || points[0] == points[4] {
                return None;
            }
            let axis = if schematic {
                if points[0] < 0.0 || points[4] > 100.0 {
                    return None;
                }
                match len {
                    2 => BoxAxis::None,
                    3 | 4 => {
                        let Any::Array(labels) = map.get("labels")? else {
                            return None;
                        };
                        if labels.len() != 5 {
                            return None;
                        }
                        let mut printed = [""; 5];
                        for (slot, value) in printed.iter_mut().zip(labels.iter()) {
                            *slot = text(value, limits::STATS_STEM_MAX, false)?;
                        }
                        let title = if len == 4 {
                            text(map.get("axisLabel")?, limits::STATS_LABEL_MAX, false)?
                        } else {
                            ""
                        };
                        BoxAxis::Labels {
                            labels: printed,
                            title,
                        }
                    }
                    _ => return None,
                }
            } else {
                match len {
                    2 => BoxAxis::Values,
                    3 => {
                        let grid = exam_axis(map.get("axis")?)?;
                        if points[0] < grid.min || points[4] > grid.max {
                            return None;
                        }
                        BoxAxis::Grid(grid)
                    }
                    _ => return None,
                }
            };
            Some(Statistics::Box(points, axis, style))
        }
        "examBars" => {
            let style = BarStyle {
                dense: flag("denseHatch")?,
                dark: flag("darkHatch")?,
                thick: flag("thickHatch")?,
                width: match map.get("barWidth") {
                    Some(Any::String(width)) if width.as_ref() == "wide" => Some(true),
                    Some(Any::String(width)) if width.as_ref() == "narrow" => Some(false),
                    None => None,
                    _ => return None,
                },
            };
            if len != 4 + usize::from(style.width.is_some()) {
                return None;
            }
            let Any::Array(rows) = map.get("bars")? else {
                return None;
            };
            if !(1..=limits::STATS_BINS_MAX as usize).contains(&rows.len()) {
                return None;
            }
            let mut bars = Vec::with_capacity(rows.len());
            for row in rows.iter() {
                let Any::Map(fields) = row else { return None };
                let height = quantity(fields.get("height")?)?;
                if fields.len() != 3 || !(0.0..=100.0).contains(&height) {
                    return None;
                }
                bars.push(ExamBar {
                    category: text(fields.get("category")?, limits::STATS_STEM_MAX, true)?,
                    height,
                    label: text(fields.get("label")?, limits::STATS_STEM_MAX, false)?,
                });
            }
            if !bars.iter().any(|bar| bar.height > 0.0) {
                return None;
            }
            Some(Statistics::ExamBars {
                style,
                bars,
                x_label: text(map.get("xLabel")?, limits::STATS_LABEL_MAX, false)?,
                y_label: text(map.get("yLabel")?, limits::STATS_LABEL_MAX, false)?,
            })
        }
        "histogram" | "frequencyPolygon" | "cumulativeFrequency" => {
            let plot = match kind.as_ref() {
                "histogram" => Plot::Histogram,
                "frequencyPolygon" => Plot::Polygon,
                _ => Plot::Cumulative {
                    straight: flag("straight")?,
                },
            };
            if len != 5 {
                return None;
            }
            let bins = map.get("frequencies")?;
            let Any::Array(items) = bins else { return None };
            let min = if plot == Plot::Polygon { 2 } else { 1 };
            if !(min..=limits::STATS_BINS_MAX as usize).contains(&items.len()) {
                return None;
            }
            let frequencies = numbers(bins, items.len())?;
            let edges = numbers(map.get("edges")?, items.len() + 1)?;
            if !edges.windows(2).all(|pair| pair[0] < pair[1])
                || !frequencies.iter().all(|&n| n >= 0.0 && n.fract() == 0.0)
                || !frequencies.iter().any(|&n| n > 0.0)
            {
                return None;
            }
            Some(Statistics::Grouped {
                plot,
                edges,
                frequencies,
                x_label: text(map.get("xLabel")?, limits::STATS_LABEL_MAX, true)?,
                y_label: text(map.get("yLabel")?, limits::STATS_LABEL_MAX, true)?,
            })
        }
        "stemLeaf" => {
            let key = match map.get("key") {
                Some(value) => Some(text(value, limits::STATS_KEY_MAX, true)?),
                None => None,
            };
            let headings = match map.get("headings") {
                Some(Any::Map(names)) if names.len() == 2 => Some((
                    text(names.get("stem")?, limits::STATS_LABEL_MAX, true)?,
                    text(names.get("leaves")?, limits::STATS_LABEL_MAX, true)?,
                )),
                None => None,
                _ => return None,
            };
            if len != 2 + usize::from(key.is_some()) + usize::from(headings.is_some()) {
                return None;
            }
            let Any::Array(rows) = map.get("rows")? else {
                return None;
            };
            if !(1..=limits::STATS_ROWS_MAX as usize).contains(&rows.len()) {
                return None;
            }
            let mut rows = rows
                .iter()
                .map(|row| {
                    let Any::Map(fields) = row else { return None };
                    if fields.len() != 2 {
                        return None;
                    }
                    Some((
                        text(fields.get("stem")?, limits::STATS_STEM_MAX, true)?,
                        text(fields.get("leaves")?, limits::STATS_LEAVES_MAX, false)?,
                    ))
                })
                .collect::<Option<Vec<_>>>()?;
            if let Some(row) = headings {
                rows.insert(0, row);
            }
            Some(Statistics::StemLeaf {
                rows,
                key,
                headings: headings.is_some(),
            })
        }
        _ => None,
    }?;
    Some((chart, borderless))
}

/// A plain `statistics.data` record accepted on the board.
pub fn valid_statistics(data: &Any) -> bool {
    parse(data).is_some()
}

pub fn draw(item: &Item, ctx: &Ctx) -> Result<Vec<display::Item>, Refusal> {
    let p = Props(item);
    let (data, borderless) = match p.raw("data") {
        Some(Value::Plain(value)) => parse(value),
        _ => None,
    }
    .ok_or_else(|| Refusal::Board(format!("statistics {}: data", item.id)))?;
    let [x, y, w, h] = p.xywh()?;
    let rotate = p.number("rotate", 0.0)?;
    if w <= 0.0 || h <= 0.0 {
        return Ok(Vec::new());
    }
    let matrix = ctx
        .frame
        .origin(x, y)
        .translate(w / 2.0, h / 2.0)
        .rotate(rotate)
        .translate(-w / 2.0, -h / 2.0);
    let paper = export_paper();
    let mut card = Canvas::new(ctx.fonts, matrix);
    card.pen.fill = Some(paper.paper);
    card.fill_rect(0.0, 0.0, w, h);
    card.clipped([0.0, 0.0, w, h], |card| {
        let scale = (w / 600.0).min(h / 360.0);
        let transform = matrix
            .translate((w - 600.0 * scale) / 2.0, (h - 360.0 * scale) / 2.0)
            .multiply(Matrix::scale(scale));
        let mut c = Canvas::new(ctx.fonts, transform);
        c.pen.cap = LineCap::Round;
        c.pen.join = LineJoin::Round;
        match data {
            Statistics::ExamGrid { x, y } => {
                // Batch by weight so lighter lines cannot break the axes at crossings.
                c.pen.fill = Some(paper.number);
                for major in [false, true] {
                    c.pen.stroke = Some(if major { paper.axis } else { paper.rule });
                    c.set_line_width(if major { 1.0 } else { 0.8 });
                    c.begin_path();
                    grid_axis(&mut c, &x, true, major, 436.0)?;
                    grid_axis(&mut c, &y, false, major, 216.0)?;
                    c.stroke();
                }
                c.pen.stroke = paper.ink;
                c.set_line_width(1.6);
                line(&mut c, 108.0, 54.0, 108.0, 275.0);
                line(&mut c, 103.0, 270.0, 544.0, 270.0);
                c.pen.fill = Some(paper.text);
                axis_labels(&mut c, x.label, y.label)?;
            }
            Statistics::Box(points, axis, style) => box_plot(&mut c, &paper, points, axis, style)?,
            Statistics::ExamBars {
                style,
                bars,
                x_label,
                y_label,
            } => {
                exam_bars(&mut c, &paper, &bars, x_label, y_label, style)?;
            }
            Statistics::Grouped {
                plot,
                edges,
                frequencies,
                x_label,
                y_label,
            } => grouped_plot(&mut c, &paper, plot, &edges, &frequencies, x_label, y_label)?,
            Statistics::StemLeaf {
                rows,
                key,
                headings,
            } => stem_leaf(&mut c, &paper, &rows, key, headings)?,
        }
        card.items.extend(c.items);
        Ok(())
    })?;
    if !borderless {
        card.pen.stroke = paper.edge;
        card.set_line_width(1.0);
        card.stroke_rect(0.0, 0.0, w, h);
    }
    Ok(card.items)
}

fn line(c: &mut Canvas, x: f64, y: f64, end_x: f64, end_y: f64) {
    c.begin_path();
    c.move_to(x, y);
    c.line_to(end_x, end_y);
    c.stroke();
}

// Width reserved per digit at 15px, halved for centered labels.
fn half(label: &str) -> f64 {
    label.chars().count() as f64 * 4.25
}

fn box_plot(
    c: &mut Canvas,
    paper: &Paper,
    points: [f64; 5],
    axis: BoxAxis<'_>,
    style: BoxStyle,
) -> Result<(), Refusal> {
    let title = match &axis {
        BoxAxis::Grid(grid) => grid.label,
        BoxAxis::Labels { title, .. } => *title,
        _ => "",
    };
    let width = if style.title_at_end && !title.is_empty() {
        arial(c, 17.0)?.width(title)?
    } else {
        0.0
    };
    let room = (width - 30.0).clamp(0.0, 188.0);
    let x = |v: f64| match &axis {
        BoxAxis::Grid(grid) => 108.0 + (436.0 - room) * (v - grid.min) / (grid.max - grid.min),
        BoxAxis::Values => 56.0 + 488.0 * (v - points[0]) / (points[4] - points[0]),
        _ => 56.0 + (488.0 - room) * v / 100.0,
    };
    if let BoxAxis::Grid(grid) = &axis {
        c.pen.fill = Some(paper.number);
        c.pen.stroke = Some(paper.axis);
        c.set_line_width(1.0);
        c.set_line_dash(&[1.0, 4.0]);
        c.begin_path();
        c.move_to(108.0, 54.0);
        c.line_to(108.0, 275.0);
        grid_axis(c, grid, true, false, 436.0 - room)?;
        grid_axis(c, grid, true, true, 436.0 - room)?;
        c.stroke();
        c.set_line_dash(&[]);
        c.set_line_width(1.5);
        line(c, 103.0, 270.0, 549.0 - room, 270.0);
    }
    let [low, q1, median, q3, high] = points.map(x);
    if !title.is_empty() {
        c.pen.fill = Some(paper.text);
        if style.title_at_end {
            let face = arial(c, (17.0 * ((30.0 + room) / width).min(1.0)).floor())?;
            let (x, y) = if matches!(axis, BoxAxis::Grid(_)) {
                (558.0 - room, 270.0)
            } else {
                (high + 14.0, 252.0)
            };
            c.fill_text(&face, title, x, y, Align::Left, Baseline::Middle)?;
        } else {
            axis_labels(c, title, "")?;
        }
    }
    let top = if style.shallow { 120.0 } else { 84.0 };
    let height = 2.0 * (150.0 - top);
    let cap = if style.shallow { 16.0 } else { 34.0 };
    c.set_line_width(if style.bold { 3.0 } else { 2.0 });
    c.pen.stroke = paper.ink;
    line(c, low, 150.0, q1, 150.0);
    line(c, q3, 150.0, high, 150.0);
    if !style.no_caps {
        for end in [low, high] {
            line(c, end, 150.0 - cap, end, 150.0 + cap);
        }
    }
    if q1 != q3 {
        c.pen.fill = Some(paper.minor);
        if !style.no_fill {
            c.fill_rect(q1, top, q3 - q1, height);
        }
        c.stroke_rect(q1, top, q3 - q1, height);
    }
    c.set_line_width(if style.bold { 4.0 } else { 3.0 });
    line(c, median, top, median, top + height);

    if matches!(axis, BoxAxis::Grid(_) | BoxAxis::None) {
        return Ok(());
    }
    // Spread adjacent labels from either end while retaining exact tick positions.
    let mut ticks = Vec::new();
    let mut edge = 8.0;
    for (i, v) in points.into_iter().enumerate() {
        let label = if let BoxAxis::Labels { labels, .. } = &axis {
            if labels[i].is_empty() {
                continue;
            }
            labels[i].to_owned()
        } else {
            if i > 0 && v == points[i - 1] {
                continue;
            }
            js_string(v)
        };
        let radius = half(&label);
        let center = x(v).max(edge + radius);
        edge = center + radius + 8.0;
        ticks.push((x(v), center, radius, label));
    }
    edge = 592.0;
    for (_, center, radius, _) in ticks.iter_mut().rev() {
        *center = center.min(edge - *radius);
        edge = *center - *radius - 8.0;
    }
    c.pen.stroke = Some(paper.axis);
    c.set_line_width(1.5);
    line(c, low, 252.0, high, 252.0);
    let font = arial(c, 15.0)?;
    c.pen.fill = Some(paper.text);
    for (at, center, _, label) in ticks {
        line(c, at, 247.0, at, 258.0);
        if at != center {
            line(c, at, 258.0, center, 277.0);
        }
        c.fill_text(
            &font,
            &label,
            center,
            292.0,
            Align::Center,
            Baseline::Middle,
        )?;
    }
    Ok(())
}

fn exam_bars(
    c: &mut Canvas,
    paper: &Paper,
    bars: &[ExamBar<'_>],
    x_label: &str,
    y_label: &str,
    style: BarStyle,
) -> Result<(), Refusal> {
    let font = arial(c, 15.0)?;
    let mut longest = 0.0_f64;
    for bar in bars {
        longest = longest.max(font.width(bar.category)?);
    }
    let angled = longest > 512.0 / bars.len() as f64 - 3.0;
    let (left, bottom) = if angled { (74.0, 230.0) } else { (44.0, 270.0) };
    let plot_width = 556.0 - left;
    let pitch = plot_width / bars.len() as f64;
    let width = match style.width {
        Some(true) => (pitch * 0.85).min(128.0),
        Some(false) => (pitch * 0.35).min(52.0),
        None => (pitch * 0.6).min(88.0),
    };
    let category_font = if angled {
        let size = 15.0_f64
            .min(pitch * std::f64::consts::FRAC_1_SQRT_2 - 2.0)
            .min(15.0 * 96.0 / longest)
            .floor();
        Some(arial(c, size)?)
    } else {
        None
    };
    c.pen.fill = Some(paper.text);
    c.pen.stroke = paper.ink;
    c.set_line_width(1.5);
    c.begin_path();
    for (i, bar) in bars.iter().enumerate() {
        let x = left + (i as f64 + 0.5) * pitch;
        let h = (bottom - 74.0) * bar.height / 100.0;
        if h > 0.0 {
            c.rect(x - width / 2.0, bottom - h, width, h);
        }
        if let Some(face) = &category_font {
            let matrix = c.matrix;
            c.matrix = matrix.translate(x + 3.0, bottom + 12.0).rotate(-45.);
            c.fill_text(face, bar.category, 0., 0., Align::Right, Baseline::Middle)?;
            c.matrix = matrix;
        } else {
            c.fill_text(
                &font,
                bar.category,
                x,
                291.,
                Align::Center,
                Baseline::Middle,
            )?;
        }
        if !bar.label.is_empty() {
            let measured = font.width(bar.label)?;
            let small;
            let face = if measured > pitch - 3.0 {
                small = arial(c, (15.0 * (pitch - 3.0) / measured).floor())?;
                &small
            } else {
                &font
            };
            c.fill_text(
                face,
                bar.label,
                x,
                bottom - 15.0 - h,
                Align::Center,
                Baseline::Middle,
            )?;
        }
    }
    c.stroke();
    c.hatch_style(
        [left, 74.0, plot_width, bottom - 74.0],
        style.dense,
        style.dark,
        style.thick,
    );
    c.stroke_rect(left, 42.0, plot_width, bottom - 42.0);
    axis_labels(c, x_label, y_label)
}

fn frequency_line(
    c: &mut Canvas,
    paper: &Paper,
    edges: &[f64],
    ys: &[f64],
    plot: Plot,
) -> Result<(), Refusal> {
    let midpoints;
    let xs = if matches!(plot, Plot::Cumulative { .. }) {
        edges
    } else {
        midpoints = edges
            .windows(2)
            .map(|pair| (pair[0] + pair[1]) / 2.0)
            .collect::<Vec<_>>();
        &midpoints
    };
    c.pen.stroke = paper.ink;
    c.set_line_width(2.5);
    c.begin_path();
    c.move_to(xs[0], ys[0]);
    if matches!(plot, Plot::Cumulative { straight: false }) {
        // The smaller adjacent slope keeps each cubic monotone, even across empty classes.
        let slopes: Vec<_> = ys
            .windows(2)
            .zip(xs.windows(2))
            .map(|(y, x)| (y[0] - y[1]) / (x[1] - x[0]))
            .collect();
        let mut slope = slopes[0];
        for (i, &current) in slopes.iter().enumerate() {
            let next = current.min(*slopes.get(i + 1).unwrap_or(&current));
            let dx = (xs[i + 1] - xs[i]) / 3.0;
            c.bezier_curve_to(
                [xs[i] + dx, ys[i] - dx * slope],
                [xs[i + 1] - dx, ys[i + 1] + dx * next],
                [xs[i + 1], ys[i + 1]],
            );
            slope = next;
        }
    } else {
        for (&x, &y) in xs.iter().zip(ys).skip(1) {
            c.line_to(x, y);
        }
    }
    c.stroke();
    c.pen.fill = paper.ink;
    for (&x, &y) in xs.iter().zip(ys) {
        c.begin_path();
        c.arc(x, y, 3.5, 0.0, std::f64::consts::TAU, false)?;
        c.fill();
    }
    Ok(())
}

fn tick_step(peak: f64) -> f64 {
    let mut unit = 1.0;
    while unit * 60.0 < peak {
        unit *= 10.0;
    }
    unit * if peak <= 6.0 * unit {
        1.0
    } else if peak <= 12.0 * unit {
        2.0
    } else if peak <= 30.0 * unit {
        5.0
    } else {
        10.0
    }
}

fn grouped_plot(
    c: &mut Canvas,
    paper: &Paper,
    plot: Plot,
    edges: &[f64],
    frequencies: &[f64],
    x_label: &str,
    y_label: &str,
) -> Result<(), Refusal> {
    // Integer thousandths for edges and units of 10^-7 for density.
    let milli: Vec<_> = edges.iter().map(|v| (v * 1000.0).round()).collect();
    let last = frequencies.len();
    // Equal classes plot frequency, unequal ones frequency density.
    let density = plot == Plot::Histogram
        && milli
            .windows(2)
            .any(|pair| pair[1] - pair[0] != milli[1] - milli[0]);
    // A polygon closes on the axis at the mid-points of an empty class on
    // either side, each as wide as its neighbour.
    let mut ticks = milli.clone();
    let mut values = Vec::with_capacity(frequencies.len() + 2);
    if plot == Plot::Polygon {
        ticks.insert(0, 2.0 * milli[0] - milli[1]);
        ticks.push(2.0 * milli[last] - milli[last - 1]);
    }
    if plot != Plot::Histogram {
        values.push(0.0);
    }
    for (i, &n) in frequencies.iter().enumerate() {
        values.push(match plot {
            Plot::Histogram if density => n * 1e10 / (milli[i + 1] - milli[i]),
            Plot::Cumulative { .. } => values[i] + n,
            _ => n,
        });
    }
    if plot == Plot::Polygon {
        values.push(0.0);
    }
    let peak = values.iter().copied().fold(0.0, f64::max);
    let step = tick_step(peak);
    let count = (peak / step).ceil();
    let end = ticks.len() - 1;
    let xs: Vec<_> = ticks
        .iter()
        .map(|v| 108.0 + 436.0 * (v - ticks[0]) / (ticks[end] - ticks[0]))
        .collect();
    let base = 270.0;
    let font = arial(c, 15.0)?;
    c.pen.fill = Some(paper.number);
    c.pen.stroke = Some(paper.rule);
    if plot != Plot::Histogram {
        c.set_line_width(0.6);
        let span = ticks[end] - ticks[0];
        let stride = tick_step(span);
        for i in 1..=(10.0 * span / stride) as usize {
            let x = 108.0 + 436.0 * i as f64 * stride / (10.0 * span);
            line(c, x, 54.0, x, base);
        }
        let parts = step.min(10.0) as usize;
        for i in 1..count as usize * parts {
            if i % parts == 0 {
                continue;
            }
            let y = base - 216.0 * i as f64 / (count * parts as f64);
            line(c, 108.0, y, 544.0, y);
        }
    }
    c.set_line_width(1.0);
    for i in 0..=count as usize {
        let y = base - 216.0 * i as f64 / count;
        line(c, 108.0, y, 544.0, y);
        let label = js_string(i as f64 * step / if density { 1e7 } else { 1.0 });
        c.fill_text(&font, &label, 98.0, y, Align::Right, Baseline::Middle)?;
    }
    if plot == Plot::Histogram {
        c.pen.fill = Some(paper.major);
        c.pen.stroke = paper.ink;
        c.set_line_width(1.75);
        for (i, d) in values.iter().enumerate() {
            if *d == 0.0 {
                continue;
            }
            let h = 216.0 * d / (step * count);
            let w = xs[i + 1] - xs[i];
            c.fill_rect(xs[i], base - h, w, h);
            c.stroke_rect(xs[i], base - h, w, h);
        }
    }
    c.pen.stroke = Some(paper.axis);
    c.set_line_width(1.5);
    line(c, 108.0, 54.0, 108.0, base);
    line(c, 108.0, base, 544.0, base);
    c.pen.fill = Some(paper.number);
    let mut next = [0.0, 0.0];
    let labels: Vec<_> = ticks.iter().map(|v| js_string(v / 1000.0)).collect();
    let stop = xs[end] - half(&labels[end]) - 6.0;
    for (i, label) in labels.iter().enumerate() {
        let x = xs[i];
        let size = half(label);
        line(c, x, base, x, base + 6.0);
        let row = if i == end || (x - size >= next[0] && x + size <= stop) {
            0
        } else {
            1
        };
        if x - size < next[row] {
            continue;
        }
        c.fill_text(
            &font,
            label,
            x,
            289.0 + row as f64 * 18.0,
            Align::Center,
            Baseline::Middle,
        )?;
        next[row] = x + size + 6.0;
    }
    c.pen.fill = Some(paper.text);
    if plot != Plot::Histogram {
        let ys: Vec<_> = values
            .iter()
            .map(|n| base - 216.0 * n / (step * count))
            .collect();
        frequency_line(c, paper, &xs, &ys, plot)?;
    }
    axis_labels(c, x_label, y_label)
}

fn axis_labels(c: &mut Canvas, x_label: &str, y_label: &str) -> Result<(), Refusal> {
    let axis = arial(c, 17.0)?;
    if !y_label.is_empty() {
        c.fill_text(&axis, y_label, 300.0, 24.0, Align::Center, Baseline::Middle)?;
    }
    if !x_label.is_empty() {
        c.fill_text(
            &axis,
            x_label,
            300.0,
            337.0,
            Align::Center,
            Baseline::Middle,
        )?;
    }
    Ok(())
}

fn grid_axis(
    c: &mut Canvas,
    axis: &ExamAxis<'_>,
    horizontal: bool,
    major: bool,
    length: f64,
) -> Result<(), Refusal> {
    let lower = (axis.min * 1000.0).round();
    let step = (axis.step * 1000.0).round();
    let range = ((axis.max * 1000.0).round() - lower) * axis.divisions as f64;
    let intervals = (range / step).ceil() as usize;
    let radius = |label: &str| if horizontal { half(label) } else { 7.5 };
    let stop = length - radius(&js_string(axis.max)) - 6.0;
    let mut next = 0.0;
    let font = arial(c, 15.0)?;
    for i in 0..=intervals {
        let last = i == intervals;
        if major != (last || i % axis.divisions == 0) {
            continue;
        }
        let at = if last {
            length
        } else {
            length * i as f64 * step / range
        };
        let tick = if major { 5.0 } else { 0.0 };
        if i != 0 {
            if horizontal {
                c.move_to(108.0 + at, 54.0);
                c.line_to(108.0 + at, 270.0 + tick);
            } else {
                c.move_to(108.0 - tick, 270.0 - at);
                c.line_to(544.0, 270.0 - at);
            }
        }
        if !major {
            continue;
        }
        let label = js_string(if last {
            axis.max
        } else {
            (lower + (i / axis.divisions) as f64 * step) / 1000.0
        });
        let size = radius(&label);
        if i != 0 && !last && (at - size < next || at + size > stop) {
            continue;
        }
        let (x, y, align) = if horizontal {
            (108.0 + at, 291.0, Align::Center)
        } else {
            (98.0, 270.0 - at, Align::Right)
        };
        c.fill_text(&font, &label, x, y, align, Baseline::Middle)?;
        next = at + size + 6.0;
    }
    Ok(())
}

fn stem_leaf(
    c: &mut Canvas,
    paper: &Paper,
    rows: &[(&str, &str)],
    key: Option<&str>,
    headings: bool,
) -> Result<(), Refusal> {
    let footer = if key.is_some() { 48.0 } else { 0.0 };
    let pitch = ((336.0 - footer) / rows.len() as f64).min(40.0);
    let height = pitch * rows.len() as f64;
    let top = (360.0 - height - footer) / 2.0;
    let size = (pitch * 0.78).floor().min(24.0);
    let font = arial(c, size)?;
    let (mut stems, mut leaves) = (0.0f64, 0.0f64);
    for (stem, leaf) in rows {
        stems = stems.max(font.width(stem)?);
        leaves = leaves.max(font.width(leaf)?);
    }
    let scale = (520.0 / (stems + leaves)).min(1.0);
    let split = 300.0 + (stems - leaves) * scale / 2.0;
    c.pen.stroke = paper.ink;
    c.set_line_width(2.0);
    line(c, split, top, split, top + height);
    if headings {
        line(
            c,
            split - stems * scale - 26.0,
            top + pitch,
            split + leaves * scale + 26.0,
            top + pitch,
        );
    }
    c.pen.fill = Some(paper.text);
    let body = arial(c, (size * scale).floor())?;
    for (i, (stem, leaf)) in rows.iter().enumerate() {
        let y = top + pitch * (i as f64 + 0.5);
        c.fill_text(&body, stem, split - 16.0, y, Align::Right, Baseline::Middle)?;
        c.fill_text(&body, leaf, split + 16.0, y, Align::Left, Baseline::Middle)?;
    }
    let Some(key) = key else {
        return Ok(());
    };
    let width = arial(c, 17.0)?.width(key)?;
    let key_font = arial(c, (17.0 * (552.0 / width).min(1.0)).floor())?;
    c.fill_text(
        &key_font,
        key,
        300.0,
        top + height + 32.0,
        Align::Center,
        Baseline::Middle,
    )
}

/// A specific correction when a supplied key fails the same check as the painter.
pub fn invalid_stem_key(data: &Any) -> bool {
    matches!(data,Any::Map(map) if matches!(map.get("kind"),Some(Any::String(k)) if k.as_ref()=="stemLeaf")
        && map.get("key").is_some_and(|v|text(v,limits::STATS_KEY_MAX,true).is_none()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Fonts;
    use serde_json::json;

    fn valid(record: serde_json::Value) -> bool {
        valid_statistics(&Any::from_json(&record.to_string()).unwrap())
    }

    #[test]
    fn presentation_fields_are_specific_to_each_diagram() {
        let mut record = json!({"kind":"stemLeaf","rows":[{"stem":"2","leaves":"1 2 2 3"}],
            "headings":{"stem":"Stem (tens)","leaves":"Leaves (units)"},"borderless":true});
        assert!(valid(record.clone()));
        record["headings"]["leaves"] = json!(" ");
        assert!(!valid(record));
        assert!(valid(
            json!({"kind":"box","values":[1,2,3,4,5],"noFill":true,"noCaps":true,
            "shallowBox":true,"boldBox":true,"titleAtEnd":true})
        ));
        assert!(valid(
            json!({"kind":"examBars","xLabel":"","yLabel":"","bars":[{"category":"A","height":100,"label":"k"}],
            "barWidth":"narrow","denseHatch":true,"darkHatch":true,"thickHatch":true})
        ));
        let mut cumulative = json!({"kind":"cumulativeFrequency","edges":[0,4,7],"frequencies":[5,6],
            "xLabel":"Time","yLabel":"Count","straight":true});
        assert!(valid(cumulative.clone()));
        cumulative["kind"] = json!("histogram");
        assert!(!valid(cumulative));
    }

    #[test]
    fn blank_grids_have_only_bounded_axes() {
        let mut grid = json!({"kind":"examGrid","x":{"min":-0.1,"max":0.2,"step":0.03,"divisions":10,"label":""},
            "y":{"min":0,"max":35,"step":10,"divisions":5,"label":"Frequency"}});
        assert!(valid(grid.clone()));
        grid["x"]["max"] = json!(0.201);
        assert!(!valid(grid.clone()));
        grid["x"]["max"] = json!(0.2);
        grid["frequencies"] = json!([2, 3]);
        assert!(!valid(grid));
    }

    #[test]
    fn summaries_allow_ties_and_thousandths_but_require_a_span() {
        let summary = |values| json!({"kind":"box","values":values});
        assert!(valid(summary([-1e6, 1.001, 1.001, 1.001, 1e6])));
        assert!(!valid(summary([1.0; 5])));
        assert!(!valid(summary([1.0, 1.0001, 2.0, 3.0, 4.0])));
        assert!(!valid(summary([1.0, 3.0, 2.0, 3.0, 4.0])));
    }

    #[test]
    fn numeric_box_axis_contains_every_observation() {
        let mut record = json!({"kind":"box","values":[5,15,20,40,55],
            "axis":{"min":0,"max":60,"step":10,"divisions":2,"label":"Hours"}});
        assert!(valid(record.clone()));
        record["axis"]["max"] = json!(54);
        assert!(!valid(record));
    }

    #[test]
    fn schematic_boxes_take_visual_positions_and_optional_text_only() {
        let mut record = json!({"kind":"box","positions":[0,20,35.125,60,100]});
        assert!(valid(record.clone()));
        record["axisLabel"] = json!("Time (s)");
        assert!(!valid(record.clone()));
        record["labels"] = json!(["a", "12.1", "13.2", "b", "18.1"]);
        assert!(valid(record.clone()));
        record["values"] = json!([1, 2, 3, 4, 5]);
        assert!(!valid(record));
    }

    #[test]
    fn exam_bars_keep_symbolic_labels_and_bound_their_heights() {
        let mut record = json!({"kind":"examBars","xLabel":"","yLabel":"Students","bars":[
            {"category":"23","height":0,"label":""},{"category":"24","height":100,"label":"k"}]});
        assert!(valid(record.clone()));
        for height in [0.0, 100.001, 91.2345] {
            record["bars"][1]["height"] = json!(height);
            assert!(!valid(record.clone()));
        }
    }

    #[test]
    fn histogram_requires_one_count_per_interval_and_nonblank_labels() {
        let mut record = json!({"kind":"histogram","edges":[-2,0,4],"frequencies":[0,1_000_000],
            "xLabel":"Age","yLabel":"Frequency density"});
        assert!(valid(record.clone()));
        for bins in [json!([0]), json!([0, 0]), json!([0, 1.5]), json!([1, -1])] {
            record["frequencies"] = bins;
            assert!(!valid(record.clone()));
        }
        record["frequencies"] = json!([2, 4]);
        record["xLabel"] = json!(" \u{feff}");
        assert!(!valid(record));
    }

    #[test]
    fn stem_leaf_keeps_empty_rows_and_literal_leaves_and_counts_code_points() {
        let mut record = json!({"kind":"stemLeaf","rows":[{"stem":"1","leaves":""},{"stem":"2","leaves":"2  x 4"}],
            "key":"🟠".repeat(48)});
        assert!(valid(record.clone()));
        record["key"] = json!("A\u{2028}B");
        assert!(!valid(record.clone()));
        record["key"] = json!("1 | 3 = 13");
        record["rows"][1]["extra"] = json!(1);
        assert!(!valid(record));
    }

    #[test]
    fn grouped_lines_use_raw_counts_and_a_polygon_needs_two_classes() {
        let mut record = json!({"kind":"cumulativeFrequency","edges":[0,5],"frequencies":[2],"xLabel":"Time","yLabel":"Count"});
        assert!(valid(record.clone()));
        record["kind"] = json!("frequencyPolygon");
        assert!(!valid(record.clone()));
        record["edges"] = json!([0, 5, 20]);
        record["frequencies"] = json!([2, 0]);
        assert!(valid(record));
    }

    #[test]
    fn a_polygon_closes_on_the_axis_at_empty_end_classes() {
        let fonts = Fonts::load().unwrap();
        let mut c = Canvas::new(&fonts, Matrix::IDENTITY);
        grouped_plot(
            &mut c,
            &export_paper(),
            Plot::Polygon,
            &[0.0, 10.0, 20.0, 30.0],
            &[2.0, 5.0, 3.0],
            "Mass",
            "Frequency",
        )
        .unwrap();
        let dots: Vec<_> = c
            .items
            .iter()
            .filter_map(|item| match item {
                display::Item::Fill { path, .. } => {
                    let b = path.bounds();
                    Some((
                        f64::from(b.left() + b.right()) / 2.0,
                        f64::from(b.top() + b.bottom()) / 2.0,
                    ))
                }
                _ => None,
            })
            .collect();
        // Classes -10..0 and 30..40 extend the axis; their mid-points sit on it.
        assert_eq!(dots.len(), 5);
        assert!((dots[0].0 - (108.0 + 436.0 * 5.0 / 50.0)).abs() < 1e-3);
        assert!((dots[4].0 - (108.0 + 436.0 * 45.0 / 50.0)).abs() < 1e-3);
        assert!((dots[0].1 - 270.0).abs() < 1e-3 && (dots[4].1 - 270.0).abs() < 1e-3);
    }

    #[test]
    fn adjacent_bars_have_area_proportional_to_frequency() {
        let fonts = Fonts::load().unwrap();
        let mut c = Canvas::new(&fonts, Matrix::IDENTITY);
        grouped_plot(
            &mut c,
            &export_paper(),
            Plot::Histogram,
            &[2.0, 3.0, 6.0],
            &[3.0, 3.0],
            "Age",
            "Frequency density",
        )
        .unwrap();
        let bars: Vec<_> = c
            .items
            .iter()
            .filter_map(|item| match item {
                display::Item::Fill { path, .. } => Some(path.bounds()),
                _ => None,
            })
            .collect();
        assert_eq!(bars.len(), 2);
        assert_eq!(bars[0].right(), bars[1].left());
        assert_eq!(bars[0].bottom(), bars[1].bottom());
        assert_eq!(bars[1].width(), bars[0].width() * 3.0);
        assert_eq!(bars[0].height(), bars[1].height() * 3.0);
    }
}
