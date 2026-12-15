//! Chart cards (`boardChart.ts` `chartRenderer`, `drawChart`, with
//! `boardData.ts`'s pads, bar plot, pie circle and slices): a bar chart's
//! rules, numbers, bars and axes, or a pie's filled slices, rim, lines and
//! labels, on opaque paper clipped to the card, then its edge, in the card's
//! box turned about its middle. Text in Liberation Sans for Arial.

use std::f64::consts::PI;

use tiny_skia::{LineCap, LineJoin};
use yrs::Any;

use super::plane::canvas::{Baseline, Canvas};
use super::plane::graph::{arial, export_paper, number};
use super::plane::grid::ticks;
use super::plane::keyed;
use super::plane::number::{js_string, precision};
use super::{Align, Ctx, Props};
use crate::board::{Item, Value};
use crate::{Refusal, colour, display};

/// A chart's text size until a label sets one (`CHART_TEXT`).
const CHART_TEXT: f64 = 12.0;
/// A bar's width within its slot (`BAR_SHARE`).
const BAR_SHARE: f64 = 0.56;

/// Room around the chart (`CARD_PADS`): left, top, right, bottom.
fn pads(bar: bool) -> [f64; 4] {
    if bar {
        [36.0, 14.0, 12.0, 30.0]
    } else {
        [14.0, 14.0, 14.0, 14.0]
    }
}

/// `clockwise from 12 o'clock` to the page (`onScreen`).
fn on_screen(cx: f64, cy: f64, r: f64, degrees: f64) -> (f64, f64) {
    let turn = degrees * PI / 180.0;
    (cx + r * turn.sin(), cy - r * turn.cos())
}

struct Fields<'a> {
    map: &'a std::collections::HashMap<String, Any>,
    what: &'a str,
}

impl Fields<'_> {
    fn wrong(&self, key: &str) -> Refusal {
        Refusal::Board(format!("{}: {key}", self.what))
    }

    fn number(&self, key: &str) -> Result<Option<f64>, Refusal> {
        match self.map.get(key) {
            None | Some(Any::Null | Any::Undefined) => Ok(None),
            Some(value) => number(value).map(Some).ok_or_else(|| self.wrong(key)),
        }
    }

    fn required(&self, key: &str) -> Result<f64, Refusal> {
        self.number(key)?.ok_or_else(|| self.wrong(key))
    }

    fn text(&self, key: &str) -> Result<String, Refusal> {
        match self.map.get(key) {
            Some(Any::String(text)) => Ok(text.to_string()),
            _ => Err(self.wrong(key)),
        }
    }

    /// A board colour as the renderer resolves it (`getColorValue(color,
    /// 'transparent', true)`); None paints nothing.
    fn colour(&self, key: &str) -> Result<Option<tiny_skia::Color>, Refusal> {
        let stored = self.map.get(key).map(|any| Value::Plain(any.clone()));
        colour::resolve(stored.as_ref(), "transparent")
    }
}

pub fn draw(item: &Item, ctx: &Ctx) -> Result<Vec<display::Item>, Refusal> {
    let p = Props(item);
    let [x, y, w, h] = p.xywh()?;
    let rotate = p.number("rotate", 0.0)?;
    let what = format!("chart {}", item.id);
    let bar = match p.string("kind", "bar")? {
        "bar" => true,
        "pie" => false,
        _ => return Err(Refusal::Board(format!("{what}: kind"))),
    };
    let list = |key: &str| keyed(p.raw(key), &format!("{what} {key}"), false);
    let paper = export_paper();
    // Turned round its middle, as a formula card is.
    let matrix = ctx
        .frame
        .origin(x, y)
        .translate(w / 2.0, h / 2.0)
        .rotate(rotate)
        .translate(-w / 2.0, -h / 2.0);
    let mut c = Canvas::new(ctx.fonts, matrix);
    c.begin_path();
    c.rect(0.0, 0.0, w, h);
    c.pen.fill = Some(paper.paper);
    c.fill();
    let [pad_left, pad_top, pad_right, pad_bottom] = pads(bar);
    let bars = list("bars")?;
    let labels = list("labels")?;
    let spokes = list("spokes")?;
    let axis_max = p.number("axisMax", 10.0)?;
    let axis_step = p.number("axisStep", 2.0)?;
    c.clipped([0.0, 0.0, w, h], |c| {
        let font = arial(c, CHART_TEXT)?;
        c.pen.cap = LineCap::Round;
        c.pen.join = LineJoin::Round;
        if bar {
            // `barPlot`, a slot per bar (at least one).
            let slots = bars.len().max(1) as f64;
            let left = pad_left;
            let top = pad_top;
            let width = (w - pad_left - pad_right).max(1.0);
            let height = (h - pad_top - pad_bottom).max(1.0);
            let base = top + height;
            let slot_w = width / slots;
            let at = |value: f64| base - height * value / axis_max;
            c.set_line_width(1.0);
            for value in ticks(0.0, axis_max, axis_step) {
                c.pen.stroke = Some(paper.rule);
                c.begin_path();
                c.move_to(left, at(value));
                c.line_to(left + width, at(value));
                c.stroke();
                c.pen.fill = Some(paper.number);
                let text = js_string(precision(value, 10));
                c.fill_text(
                    &font,
                    &text,
                    left - 7.0,
                    at(value),
                    Align::Right,
                    Baseline::Middle,
                )?;
            }
            c.set_line_width(2.0);
            for (i, entry) in bars.iter().enumerate() {
                let f = Fields {
                    map: entry,
                    what: &what,
                };
                let bw = slot_w * BAR_SHARE;
                let bx = left + slot_w * i as f64 + (slot_w - bw) / 2.0;
                let by = at(f.required("value")?.min(axis_max));
                c.pen.fill = f.colour("fill")?;
                c.fill_rect(bx, by, bw, base - by);
                c.pen.stroke = paper.ink;
                c.stroke_rect(bx, by, bw, base - by);
                c.pen.fill = Some(paper.text);
                c.fill_text(
                    &font,
                    &f.text("label")?,
                    bx + bw / 2.0,
                    base + 14.0,
                    Align::Center,
                    Baseline::Middle,
                )?;
            }
            c.pen.stroke = Some(paper.axis);
            c.set_line_width(1.5);
            c.begin_path();
            c.move_to(left, top);
            c.line_to(left, base);
            c.line_to(left + width, base);
            c.stroke();
        } else {
            // `pieCircle`.
            let width = (w - pad_left - pad_right).max(2.0);
            let height = (h - pad_top - pad_bottom).max(2.0);
            let cx = pad_left + width / 2.0;
            let cy = pad_top + height / 2.0;
            let r = width.min(height) / 2.0;
            // `slicesOf`: by angle, each from its line to the next.
            let mut lines = spokes
                .iter()
                .map(|entry| {
                    let f = Fields {
                        map: entry,
                        what: &what,
                    };
                    // `fill ? …`: a fill that is there and not empty.
                    let filled = match entry.get("fill") {
                        None | Some(Any::Null | Any::Undefined) => false,
                        Some(Any::String(text)) => !text.is_empty(),
                        Some(_) => true,
                    };
                    let arcs = match entry.get("arcs") {
                        None => 0,
                        Some(Any::Number(1.0)) => 1,
                        Some(Any::Number(2.0)) => 2,
                        Some(Any::Number(3.0)) => 3,
                        _ => return Err(f.wrong("arcs")),
                    };
                    Ok((f.required("angle")?, f.colour("fill")?, filled, arcs))
                })
                .collect::<Result<Vec<_>, Refusal>>()?;
            let drawn: Vec<f64> = lines.iter().map(|line| line.0).collect();
            lines.sort_by(|a, b| a.0.partial_cmp(&b.0).unwrap_or(std::cmp::Ordering::Equal));
            // The canvas measures from 3 o'clock, the pie from 12.
            let at = |degrees: f64| (degrees - 90.0) * PI / 180.0;
            let size =
                |i: usize| lines.get(i + 1).map_or(lines[0].0 + 360.0, |line| line.0) - lines[i].0;
            for (i, (from, fill, filled, _)) in lines.iter().enumerate() {
                // `filledSlices`: a line without a fill starts no slice.
                if !filled {
                    continue;
                }
                let to = from + size(i);
                c.pen.fill = *fill;
                c.begin_path();
                c.move_to(cx, cy);
                c.arc(cx, cy, r, at(*from), at(to), false)?;
                c.close_path();
                c.fill();
            }
            c.pen.stroke = paper.ink;
            c.set_line_width(2.0);
            c.begin_path();
            c.arc(cx, cy, r, 0.0, PI * 2.0, false)?;
            c.stroke();
            for angle in drawn {
                c.begin_path();
                c.move_to(cx, cy);
                let (ex, ey) = on_screen(cx, cy, r, angle);
                c.line_to(ex, ey);
                c.stroke();
            }
            // `drawPieAngles`: a square for a quarter turn, concentric arcs otherwise.
            for (i, &(from, _, _, arcs)) in lines.iter().enumerate() {
                let sweep = size(i);
                if arcs == 0 || sweep <= 0.0 || sweep >= 360.0 {
                    continue;
                }
                if (sweep - 90.0).abs() < 1e-8 {
                    let (ax, ay) = on_screen(cx, cy, r * 0.14, from);
                    let (bx, by) = on_screen(cx, cy, r * 0.14, from + sweep);
                    c.begin_path();
                    c.move_to(ax, ay);
                    c.line_to(ax + bx - cx, ay + by - cy);
                    c.line_to(bx, by);
                    c.stroke();
                    continue;
                }
                for j in 0..arcs {
                    let radius = r * (0.2 + f64::from(j) * 0.045);
                    c.begin_path();
                    c.arc(cx, cy, radius, at(from), at(from + sweep), false)?;
                    c.stroke();
                }
            }
            c.pen.fill = Some(paper.text);
            for entry in &labels {
                let f = Fields {
                    map: entry,
                    what: &what,
                };
                let size = f.number("size")?.unwrap_or(CHART_TEXT);
                let label_font = arial(c, size)?;
                let (lx, ly) = on_screen(cx, cy, r * f.required("reach")?, f.required("angle")?);
                c.fill_text(
                    &label_font,
                    &f.text("text")?,
                    lx,
                    ly,
                    Align::Center,
                    Baseline::Middle,
                )?;
            }
        }
        Ok(())
    })?;
    c.pen.stroke = Some(paper.edge);
    c.set_line_width(1.0);
    c.stroke_rect(0.0, 0.0, w, h);
    Ok(c.items)
}

#[cfg(test)]
mod tests {
    use super::super::plane::tests::{drawn, item};
    use super::*;

    fn count(items: &[display::Item], of: fn(&display::Item) -> bool) -> usize {
        items
            .iter()
            .map(|item| match item {
                display::Item::Clip { items, .. } | display::Item::ClipPath { items, .. } => {
                    count(items, of)
                }
                item => usize::from(of(item)),
            })
            .sum()
    }

    fn fills(items: &[display::Item]) -> usize {
        count(items, |item| matches!(item, display::Item::Fill { .. }))
    }

    #[test]
    fn a_pie_fills_a_slice_from_each_filled_line() {
        // boardData.ts filledSlices (vitest): lines at 290 (red), 0 (green),
        // 90 (none) and 200 (blue) fill 0–90, 200–290 and 290–360.
        let pie = item(
            "chart",
            r##"{"xywh":"[0,0,300,300]","kind":"pie","spokes":{"$map":{
                "d":{"order":"a0","element":{"id":"d","angle":290,"fill":"#f00"}},
                "a":{"order":"a1","element":{"id":"a","angle":0,"arcs":2,"fill":"#0f0"}},
                "b":{"order":"a2","element":{"id":"b","angle":90,"arcs":3}},
                "c":{"order":"a3","element":{"id":"c","angle":200,"fill":"#00f"}}}}}"##,
        );
        // The paper, then three slices.
        let items = drawn(&pie).unwrap();
        assert_eq!(fills(&items), 4);
        // The frame, rim, four spokes, one right-angle square and three arcs.
        assert_eq!(
            count(&items, |item| matches!(item, display::Item::Stroke { .. })),
            10
        );
        assert_eq!(
            on_screen(100.0, 100.0, 50.0, 30.0),
            (125.0, 56.69872981077806)
        );
    }

    #[test]
    fn bars_fill_and_outline_even_at_zero() {
        // A bar at 0 fills nothing (an empty rect) but strokes a flat line;
        // a transparent bar strokes only.
        let bars = item(
            "chart",
            r##"{"xywh":"[0,0,300,200]","kind":"bar","bars":{"$map":{
                "z":{"order":"a0","element":{"id":"z","label":"","value":0,"fill":"#84cfff"}},
                "t":{"order":"a1","element":{"id":"t","label":"","value":4,"fill":"transparent"}},
                "f":{"order":"a2","element":{"id":"f","label":"","value":12,"fill":"#84cfff"}}}}}"##,
        );
        // The paper and the one filled bar; the axis numbers are glyphs.
        assert_eq!(fills(&drawn(&bars).unwrap()), 2);
    }

    #[test]
    fn an_axis_up_to_zero_draws_as_the_canvas_does() {
        // `height * value / axisMax` is NaN at 0, where the canvas draws no
        // rule, number or bar: the paper, the bar's label and the axes stay.
        let bars = item(
            "chart",
            r##"{"xywh":"[0,0,300,200]","kind":"bar","axisMax":0,"axisStep":10,"bars":{"$map":{
                "b":{"order":"a0","element":{"id":"b","label":"b","value":4,"fill":"#84cfff"}}}}}"##,
        );
        let items = drawn(&bars).unwrap();
        assert_eq!(fills(&items), 1);
        assert_eq!(
            count(&items, |item| matches!(item, display::Item::Glyphs(_))),
            1
        );
        // The axes, then the card's edge.
        assert_eq!(
            count(&items, |item| matches!(item, display::Item::Stroke { .. })),
            2
        );
    }
}
