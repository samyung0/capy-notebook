//! A plane's grid and axes (`graph/draw.ts` `drawSquareGrid`,
//! `drawPolarGrid`) and the number rules they use (`graph/view.ts`
//! `tickStep`, `minorStep`, `ticks`, `axisNumber`).

use std::cmp::Ordering;
use std::f64::consts::PI;

use super::super::Align;
use super::canvas::{Baseline, Canvas};
use super::elements::{ARROW_LENGTH, stroke_line};
use super::graph::{Arrow, Screen, arial, halo_text};
use super::number::intl;
use crate::Refusal;

/// A polar board's spokes: one every 15°, darker every 30°.
const POLAR_SPOKE: usize = 15;
/// The room between a number pinned to an edge and that edge.
const EDGE_GAP: f64 = 4.0;
/// Most lines one direction of a grid draws (`TICKS_MAX`).
const TICKS_MAX: f64 = 1000.0;
/// The axes' numbers: `12px Arial, sans-serif`.
const NUMBER_SIZE: f64 = 12.0;

/// `tickStep`: 100px worth of units rounded down to 1, 2 or 5 × 10ⁿ.
pub fn tick_step(pixels_per_unit: f64) -> f64 {
    let units = 100.0 / pixels_per_unit;
    let power = 10f64.powf(units.log10().floor());
    let n = units / power;
    (if n > 5.0 {
        5.0
    } else if n > 2.0 {
        2.0
    } else {
        1.0
    }) * power
}

/// `minorStep`: 1 and 5 split in five, 2 in four.
pub fn minor_step(step: f64) -> f64 {
    let power = 10f64.powf(step.log10().floor());
    if js_round(step / power) == 2.0 {
        step / 4.0
    } else {
        step / 5.0
    }
}

/// `Math.round`: halves up.
fn js_round(value: f64) -> f64 {
    (value + 0.5).floor()
}

/// `ticks`: the multiples of `every` from `from` to `to`, by index; none
/// past the cap.
pub fn ticks(from: f64, to: f64, every: f64) -> Vec<f64> {
    let first = (from / every).ceil();
    let last = (to / every).floor();
    let count = last - first + 1.0;
    if !count.is_finite() || count < 1.0 || count > TICKS_MAX {
        return Vec::new();
    }
    (0..count as usize)
        .map(|i| (first + i as f64) * every)
        .collect()
}

/// `axisNumber`: plain with enough decimals for the step, scientific when
/// the step is under 10⁻⁵ or over 10⁷, an en dash for minus; empty at 0.
pub fn axis_number(value: f64, step: f64) -> String {
    if value.abs() < step * 1e-9 {
        return String::new();
    }
    let digits = (-step.log10().floor()).clamp(2.0, 14.0) as usize;
    let scientific = !(1e-5..=1e7).contains(&step);
    let text = intl(value, digits, scientific);
    match text.strip_prefix('-') {
        Some(rest) => format!("–{rest}"),
        None => text,
    }
}

pub enum Grid {
    Polar,
    Cartesian {
        lines: bool,
        x_axis: bool,
        y_axis: bool,
        numbers: bool,
        x_ticks: bool,
        y_ticks: bool,
        outside_ticks: bool,
        arrows: bool,
    },
}

/// `drawSquareGrid` or a polar plane's rings and spokes.
pub fn draw(canvas: &mut Canvas, at: &Screen, grid: Grid) -> Result<(), Refusal> {
    let Grid::Cartesian {
        lines,
        x_axis,
        y_axis,
        numbers,
        x_ticks,
        y_ticks,
        outside_ticks,
        arrows,
    } = grid
    else {
        return polar(canvas, at);
    };
    let [fx, fy, fw, fh] = at.frame;
    let view = at.view;
    let paper = &at.paper;
    let left = view.left;
    let right = view.left + fw / view.ppu_x;
    let top = view.top;
    let bottom = view.top - fh / view.ppu_y;
    let step_x = tick_step(view.ppu_x);
    let step_y = tick_step(view.ppu_y);
    canvas.set_line_dash(&[]);
    let mut grid = |every_x: f64, every_y: f64, color| {
        canvas.pen.stroke = Some(color);
        canvas.set_line_width(1.0);
        canvas.begin_path();
        for x in ticks(left, right, every_x) {
            canvas.move_to(at.x(x), fy);
            canvas.line_to(at.x(x), fy + fh);
        }
        for y in ticks(bottom, top, every_y) {
            canvas.move_to(fx, at.y(y));
            canvas.line_to(fx + fw, at.y(y));
        }
        canvas.stroke();
    };
    if lines {
        grid(minor_step(step_x), minor_step(step_y), paper.minor);
        grid(step_x, step_y, paper.major);
    }
    if !x_axis && !y_axis {
        return Ok(());
    }
    // Numbers sit by their axis; one gone past an edge leaves them on that
    // edge.
    let origin_x = at.x(0.0);
    let origin_y = at.y(0.0);
    canvas.pen.stroke = Some(paper.axis);
    canvas.set_line_width(1.5);
    let show_y = y_axis && origin_x >= fx && origin_x <= fx + fw;
    let show_x = x_axis && origin_y >= fy && origin_y <= fy + fh;
    if arrows {
        canvas.pen.fill = Some(paper.axis);
        if show_y {
            stroke_line(canvas, &[[origin_x, fy + fh], [origin_x, fy]], Arrow::End);
        }
        if show_x {
            stroke_line(canvas, &[[fx, origin_y], [fx + fw, origin_y]], Arrow::End);
        }
    }
    canvas.begin_path();
    let start = if outside_ticks { 0.0 } else { -3.0 };
    let end = start + 6.0;
    if show_y {
        if !arrows {
            canvas.move_to(origin_x, fy);
            canvas.line_to(origin_x, fy + fh);
        }
        if y_ticks {
            for y in ticks(bottom, top, step_y) {
                if (y == 0.0 && show_x) || (arrows && at.y(y) < fy + ARROW_LENGTH) {
                    continue;
                }
                canvas.move_to(origin_x - start, at.y(y));
                canvas.line_to(origin_x - end, at.y(y));
            }
        }
    }
    if show_x {
        if !arrows {
            canvas.move_to(fx, origin_y);
            canvas.line_to(fx + fw, origin_y);
        }
        if x_ticks {
            for x in ticks(left, right, step_x) {
                if (x == 0.0 && show_y) || (arrows && at.x(x) > fx + fw - ARROW_LENGTH) {
                    continue;
                }
                canvas.move_to(at.x(x), origin_y + start);
                canvas.line_to(at.x(x), origin_y + end);
            }
        }
    }
    canvas.stroke();
    if !numbers {
        return Ok(());
    }
    let font = arial(canvas, NUMBER_SIZE)?;
    canvas.pen.fill = Some(paper.number);
    let (frame_right, frame_bottom) = (fx + fw, fy + fh);
    if x_axis {
        // Under the x axis, kept between the top and bottom edges.
        let numbers_y = (origin_y + 14.0).max(fy + 10.0).min(frame_bottom - 8.0);
        for x in ticks(left, right, step_x) {
            let text = axis_number(x, step_x);
            halo_text(
                canvas,
                paper,
                &font,
                &text,
                at.x(x),
                numbers_y,
                Align::Center,
                Baseline::Middle,
            )?;
        }
    }
    if y_axis {
        let padding = if y_ticks && outside_ticks { 10.0 } else { 7.0 };
        for y in ticks(bottom, top, step_y) {
            let text = axis_number(y, step_y);
            let (x, align) = if origin_x > frame_right {
                (frame_right - EDGE_GAP, Align::Right)
            } else if origin_x - padding - text.encode_utf16().count() as f64 * 7.0 < fx + EDGE_GAP
            {
                // 12 px Arial digits are under 7 px wide: the app's estimate.
                ((origin_x + 7.0).max(fx + EDGE_GAP), Align::Left)
            } else {
                (origin_x - padding, Align::Right)
            };
            halo_text(
                canvas,
                paper,
                &font,
                &text,
                x,
                at.y(y),
                align,
                Baseline::Middle,
            )?;
        }
    }
    Ok(())
}

/// `drawPolarGrid` with grid and axes shown: rings at the grid's steps
/// round the origin, numbered along 0°, and spokes with their angles where
/// they leave the frame.
fn polar(canvas: &mut Canvas, at: &Screen) -> Result<(), Refusal> {
    let [fx, fy, fw, fh] = at.frame;
    let view = at.view;
    let paper = &at.paper;
    let ox = at.x(0.0);
    let oy = at.y(0.0);
    let ppu = view.ppu_x;
    let squash = view.ppu_y / view.ppu_x;
    // Out to the frame's farthest corner, in plane units.
    let reach = [
        (fx - ox).hypot((fy - oy) / squash),
        (fx + fw - ox).hypot((fy - oy) / squash),
        (fx - ox).hypot((fy + fh - oy) / squash),
        (fx + fw - ox).hypot((fy + fh - oy) / squash),
    ]
    .into_iter()
    .fold(f64::NEG_INFINITY, f64::max)
        / ppu;
    let step = tick_step(ppu);
    let minor = minor_step(step);
    canvas.set_line_dash(&[]);
    let rings = |canvas: &mut Canvas, every: f64, color| -> Result<(), Refusal> {
        // A ring too fine to draw leaves them all out.
        if !matches!(
            (reach / every).partial_cmp(&1000.0),
            Some(Ordering::Less | Ordering::Equal)
        ) {
            return Ok(());
        }
        canvas.pen.stroke = Some(color);
        canvas.set_line_width(1.0);
        canvas.begin_path();
        let mut i = 1.0;
        while i * every <= reach {
            let r = i * every;
            canvas.move_to(ox + r * ppu, oy);
            canvas.ellipse(ox, oy, r * ppu, r * view.ppu_y, 0.0, PI * 2.0, false)?;
            i += 1.0;
        }
        canvas.stroke();
        Ok(())
    };
    let far = reach * ppu;
    rings(canvas, minor, paper.minor)?;
    for a in (0..360).step_by(POLAR_SPOKE) {
        let axis = a % 90 == 0;
        let t = a as f64 * PI / 180.0;
        canvas.pen.stroke = Some(if axis {
            paper.axis
        } else if a % 30 == 0 {
            paper.major
        } else {
            paper.minor
        });
        canvas.set_line_width(if axis { 1.5 } else { 1.0 });
        canvas.begin_path();
        canvas.move_to(ox, oy);
        canvas.line_to(ox + far * t.cos(), oy - far * squash * t.sin());
        canvas.stroke();
    }
    rings(canvas, step, paper.major)?;
    let font = arial(canvas, NUMBER_SIZE)?;
    canvas.pen.fill = Some(paper.number);
    if reach / step <= 1000.0 {
        let mut i = 1.0;
        while i * step <= reach {
            let text = axis_number(i * step, step);
            halo_text(
                canvas,
                paper,
                &font,
                &text,
                ox + i * step * ppu,
                oy + 14.0,
                Align::Center,
                Baseline::Middle,
            )?;
            i += 1.0;
        }
    }
    // Each 30° spoke's angle, just inside where it leaves the frame.
    let inset = 16.0;
    let (left, right) = (fx + inset, fx + fw - inset);
    let (top, bottom) = (fy + inset, fy + fh - inset);
    for a in (30..360).step_by(30) {
        if a % 90 == 0 && a != 90 && a != 270 {
            continue;
        }
        let t = a as f64 * PI / 180.0;
        let (dx, dy) = (t.cos(), -t.sin() * squash);
        let along = |d: f64, high: f64, low: f64, from: f64| {
            if d > 0.0 {
                (high - from) / d
            } else if d < 0.0 {
                (low - from) / d
            } else {
                f64::INFINITY
            }
        };
        let k = along(dx, right, left, ox).min(along(dy, bottom, top, oy));
        if k.partial_cmp(&24.0) != Some(Ordering::Greater) {
            continue;
        }
        halo_text(
            canvas,
            paper,
            &font,
            &format!("{a}°"),
            ox + dx * k,
            oy + dy * k,
            Align::Center,
            Baseline::Middle,
        )?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn numbers_axes_like_geogebra() {
        // graph/view.test.ts "numbers axes like GeoGebra".
        assert_eq!(tick_step(77.0), 1.0);
        assert_eq!(tick_step(30.0), 2.0);
        assert_eq!(tick_step(0.15), 500.0);
        assert_eq!(tick_step(4e7), 2e-6);
        assert_eq!(axis_number(2010.0, 5.0), "2010");
        assert_eq!(axis_number(-0.25, 0.05), "–0.25");
        assert_eq!(axis_number(5e8, 5e8), "5E8");
        assert_eq!(axis_number(-1.5e-6, 5e-7), "–1.5E-6");
        assert_eq!(axis_number(0.0, 2.0), "");
        // vitest, 2026-12-10.
        assert_eq!(axis_number(0.30000000000000004, 0.1), "0.3");
        assert_eq!(axis_number(-600.0, 500.0), "–600");
        assert_eq!(axis_number(3e-6, 1e-6), "3E-6");
        assert_eq!(axis_number(12345678.0, 2e7), "1.23E7");
    }

    #[test]
    fn steps_and_ticks_as_the_app() {
        // vitest: [ppu, tickStep, minorStep(tickStep)].
        for (ppu, step, minor) in [
            (41.0, 2.0, 0.5),
            (20.0, 2.0, 0.5),
            (0.15, 500.0, 100.0),
            (7.0, 10.0, 2.0),
            (333.0, 0.2, 0.05),
        ] {
            assert_eq!((tick_step(ppu), minor_step(step)), (step, minor));
        }
        assert_eq!(
            ticks(-2.0, 14.0, 2.0),
            vec![-2.0, 0.0, 2.0, 4.0, 6.0, 8.0, 10.0, 12.0, 14.0]
        );
        assert_eq!(ticks(-1.0, 3.3, 1.0), vec![-1.0, 0.0, 1.0, 2.0, 3.0]);
        assert!(ticks(0.0, 1e6, 0.5).is_empty());
    }
}
