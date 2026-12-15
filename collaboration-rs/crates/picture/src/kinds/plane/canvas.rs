//! The part of a canvas 2D context the cards draw with, as Chrome runs it:
//! its state (styles, line width, dash, caps, joins, alpha), its path
//! (`CanvasPath`: lines, Béziers, rectangles, and arcs and ellipses as
//! Blink's `Path::AddEllipse` hands them to Skia's `SkPath::arcTo`, as
//! conics), and text filled or stroked at a `textBaseline`. Each `fill`,
//! `stroke`, `fillText` and `strokeText` becomes display items under the
//! card's matrix, in the order drawn.

use std::f32::consts::PI;

use tiny_skia::{
    Color, FillRule, LineCap, LineJoin, Path, PathBuilder, Point, Rect, Stroke, Transform,
};

use super::super::{Align, fill_text};
use crate::conic::conic_to;
use crate::display::{self, Dash};
use crate::geometry::Matrix;
use crate::text::Font;
use crate::{Fonts, Refusal};

/// Skia's `SK_ScalarNearlyZero`.
const NEARLY_ZERO: f32 = 1.0 / 4096.0;
const TWO_PI: f32 = 2.0 * PI;

/// The drawing state a canvas keeps between calls (`save` copies it).
#[derive(Clone, Debug)]
pub struct Pen {
    /// `strokeStyle` and `fillStyle`; None paints nothing (transparent).
    pub stroke: Option<Color>,
    pub fill: Option<Color>,
    line_width: f64,
    dash: Vec<f64>,
    pub cap: LineCap,
    pub join: LineJoin,
    /// `globalAlpha`.
    pub alpha: f32,
}

impl Default for Pen {
    /// A fresh context's state.
    fn default() -> Pen {
        Pen {
            stroke: Some(Color::BLACK),
            fill: Some(Color::BLACK),
            line_width: 1.0,
            dash: Vec::new(),
            cap: LineCap::Butt,
            join: LineJoin::Miter,
            alpha: 1.0,
        }
    }
}

/// `textBaseline`.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Baseline {
    Top,
    Middle,
    Bottom,
}

/// `CanvasPath`'s path, tracking what Skia's `arcTo` reads: whether any verb
/// was added, and the last point stored.
#[derive(Default)]
struct CanvasPath {
    builder: PathBuilder,
    /// Whether the path has a current point (`HasCurrentPoint`).
    current: bool,
    verbs: bool,
    /// `SkPath::getLastPt`: the last point added.
    tail: Option<Point>,
}

impl CanvasPath {
    fn move_to(&mut self, p: Point) {
        self.builder.move_to(p.x, p.y);
        self.current = true;
        self.verbs = true;
        self.tail = Some(p);
    }

    /// `lineTo`; with no current point it moves there (the zero-length line
    /// Blink adds after is dropped by the stroker).
    fn line_to(&mut self, p: Point) {
        if !self.current {
            self.move_to(p);
            return;
        }
        self.builder.line_to(p.x, p.y);
        self.tail = Some(p);
    }
}

/// A canvas drawing under one matrix (the card's transform).
pub struct Canvas<'a> {
    pub fonts: &'a Fonts,
    pub matrix: Matrix,
    /// Device pixels per unit (the matrix is a similarity).
    scale: f64,
    /// Skia turns conics into quads within a quarter of a device pixel.
    tolerance: f32,
    pub pen: Pen,
    path: CanvasPath,
    pub items: Vec<display::Item>,
}

impl<'a> Canvas<'a> {
    pub fn new(fonts: &'a Fonts, matrix: Matrix) -> Canvas<'a> {
        let scale = (matrix.a * matrix.d - matrix.b * matrix.c).abs().sqrt();
        Canvas {
            fonts,
            matrix,
            scale,
            tolerance: (0.25 / scale) as f32,
            pen: Pen::default(),
            path: CanvasPath::default(),
            items: Vec::new(),
        }
    }

    /// `lineWidth = width`: a width that is not above zero is ignored.
    pub fn set_line_width(&mut self, width: f64) {
        if width.is_finite() && width > 0.0 {
            self.pen.line_width = width;
        }
    }

    /// `setLineDash(segments)`.
    pub fn set_line_dash(&mut self, segments: &[f64]) {
        if segments.iter().any(|s| !s.is_finite() || *s < 0.0) {
            return;
        }
        self.pen.dash = segments.to_vec();
        if self.pen.dash.len() % 2 == 1 {
            self.pen.dash.extend_from_slice(segments);
        }
    }

    pub fn begin_path(&mut self) {
        self.path = CanvasPath::default();
    }

    fn point(x: f64, y: f64) -> Point {
        Point::from_xy(x as f32, y as f32)
    }

    pub fn move_to(&mut self, x: f64, y: f64) {
        if x.is_finite() && y.is_finite() {
            self.path.move_to(Self::point(x, y));
        }
    }

    pub fn line_to(&mut self, x: f64, y: f64) {
        if x.is_finite() && y.is_finite() {
            self.path.line_to(Self::point(x, y));
        }
    }

    pub fn bezier_curve_to(&mut self, c1: [f64; 2], c2: [f64; 2], to: [f64; 2]) {
        if !c1.iter().chain(&c2).chain(&to).all(|v| v.is_finite()) {
            return;
        }
        if !self.path.current {
            self.path.move_to(Self::point(c1[0], c1[1]));
        }
        let [a, b, c] = [c1, c2, to].map(|[x, y]| Self::point(x, y));
        self.path.builder.cubic_to(a.x, a.y, b.x, b.y, c.x, c.y);
        self.path.tail = Some(c);
    }

    pub fn close_path(&mut self) {
        if self.path.current {
            self.path.builder.close();
        }
    }

    /// `rect(x, y, w, h)`: `SkPath::addRect`, clockwise from its corner.
    pub fn rect(&mut self, x: f64, y: f64, w: f64, h: f64) {
        if ![x, y, w, h].iter().all(|v| v.is_finite()) {
            return;
        }
        let (l, t, r, b) = (x as f32, y as f32, (x + w) as f32, (y + h) as f32);
        self.path.move_to(Point::from_xy(l, t));
        self.path.line_to(Point::from_xy(r, t));
        self.path.line_to(Point::from_xy(r, b));
        self.path.line_to(Point::from_xy(l, b));
        self.close_path();
    }

    /// `arc(x, y, r, start, end, anticlockwise)` (`CanvasPath::arc`).
    pub fn arc(
        &mut self,
        x: f64,
        y: f64,
        r: f64,
        start: f64,
        end: f64,
        anticlockwise: bool,
    ) -> Result<(), Refusal> {
        let [x, y, r, start, end] = [x, y, r, start, end].map(|v| v as f32);
        if ![x, y, r, start, end].iter().all(|v| v.is_finite()) {
            return Ok(());
        }
        if r < 0.0 {
            return Err(Refusal::Board(format!("an arc of radius {r}")));
        }
        if r == 0.0 || start == end {
            self.path
                .line_to(Point::from_xy(x + r * start.cos(), y + r * start.sin()));
            return Ok(());
        }
        let (start, end) = canonical(start, end);
        let end = adjusted_end(start, end, anticlockwise);
        self.add_ellipse(x, y, r, r, start, end);
        Ok(())
    }

    /// `ellipse(x, y, rx, ry, 0, start, end, anticlockwise)`
    /// (`CanvasPath::ellipse`, unturned).
    #[allow(clippy::too_many_arguments)]
    pub fn ellipse(
        &mut self,
        x: f64,
        y: f64,
        rx: f64,
        ry: f64,
        start: f64,
        end: f64,
        anticlockwise: bool,
    ) -> Result<(), Refusal> {
        let [x, y, rx, ry, start, end] = [x, y, rx, ry, start, end].map(|v| v as f32);
        if ![x, y, rx, ry, start, end].iter().all(|v| v.is_finite()) {
            return Ok(());
        }
        if rx < 0.0 || ry < 0.0 {
            return Err(Refusal::Board(format!("an ellipse of radii {rx}, {ry}")));
        }
        let (start, end) = canonical(start, end);
        let end = adjusted_end(start, end, anticlockwise);
        if rx == 0.0 || ry == 0.0 || start == end {
            self.degenerate_ellipse(x, y, rx, ry, start, end, anticlockwise);
            return Ok(());
        }
        self.add_ellipse(x, y, rx, ry, start, end);
        Ok(())
    }

    /// Blink's `DegenerateEllipse`: lines through the points the ellipse
    /// would pass at the quarter turns.
    #[allow(clippy::too_many_arguments)]
    fn degenerate_ellipse(
        &mut self,
        x: f32,
        y: f32,
        rx: f32,
        ry: f32,
        start: f32,
        end: f32,
        anticlockwise: bool,
    ) {
        let on = |angle: f32| Point::from_xy(x + rx * angle.cos(), y + ry * angle.sin());
        self.path.line_to(on(start));
        if (rx == 0.0 && ry == 0.0) || start == end {
            return;
        }
        let quarter = PI / 2.0;
        if anticlockwise {
            let mut angle = start - start % quarter;
            while angle > end {
                self.path.line_to(on(angle));
                angle -= quarter;
            }
        } else {
            let mut angle = start - start % quarter + quarter;
            while angle < end {
                self.path.line_to(on(angle));
                angle += quarter;
            }
        }
        self.path.line_to(on(end));
    }

    /// Blink's `Path::AddEllipse`: a whole turn as two half arcs, as
    /// `SkPath::arcTo` draws nothing for 360°.
    fn add_ellipse(&mut self, cx: f32, cy: f32, rx: f32, ry: f32, start: f32, end: f32) {
        let oval = [cx - rx, cy - ry, cx + rx, cy + ry];
        let sweep = end - start;
        let start_degrees = start * 180.0 / PI;
        let sweep_degrees = sweep * 180.0 / PI;
        if (sweep_degrees - 360.0).abs() <= NEARLY_ZERO {
            self.arc_to(oval, start_degrees, 180.0);
            self.arc_to(oval, start_degrees + 180.0, 180.0);
        } else if (sweep_degrees + 360.0).abs() <= NEARLY_ZERO {
            self.arc_to(oval, start_degrees, -180.0);
            self.arc_to(oval, start_degrees - 180.0, -180.0);
        } else {
            self.arc_to(oval, start_degrees, sweep_degrees);
        }
    }

    /// `SkPath::arcTo(oval, startAngle, sweepAngle, false)`.
    fn arc_to(&mut self, [l, t, r, b]: [f32; 4], start: f32, sweep: f32) {
        let (width, height) = (r - l, b - t);
        if width < 0.0 || height < 0.0 {
            return;
        }
        let start = start % 360.0;
        let force_move = !self.path.verbs;
        let (cx, cy) = (
            ((f64::from(l) + f64::from(r)) * 0.5) as f32,
            ((f64::from(t) + f64::from(b)) * 0.5) as f32,
        );
        // `arc_is_lone_point`.
        let lone = if sweep == 0.0 && (start == 0.0 || start == 360.0) {
            Some(Point::from_xy(r, cy))
        } else if width == 0.0 && height == 0.0 {
            Some(Point::from_xy(r, t))
        } else {
            None
        };
        if let Some(p) = lone {
            if force_move {
                self.path.move_to(p);
            } else {
                self.path.line_to(p);
            }
            return;
        }
        let (start_v, stop_v, clockwise) = unit_vectors(start, sweep);
        let add = |path: &mut CanvasPath, p: Point| {
            let near = |a: f32, b: f32| (a - b).abs() <= NEARLY_ZERO;
            if force_move {
                path.move_to(p);
            } else if !path
                .tail
                .is_some_and(|last| near(last.x, p.x) && near(last.y, p.y))
            {
                path.line_to(p);
            }
        };
        let (rx, ry) = (width / 2.0, height / 2.0);
        if start_v == stop_v {
            let end = (start + sweep) * (PI / 180.0);
            add(
                &mut self.path,
                Point::from_xy(cx + rx * end.cos(), cy + ry * end.sin()),
            );
            return;
        }
        let map = |p: Point| Point::from_xy(p.x * rx + cx, p.y * ry + cy);
        let conics = unit_arc(start_v, stop_v, clockwise);
        let Some(first) = conics.first() else {
            add(&mut self.path, map(stop_v));
            return;
        };
        add(&mut self.path, map(first.0[0]));
        for (points, weight) in &conics {
            let from = self.path.tail.unwrap_or(map(points[0]));
            let (control, to) = (map(points[1]), map(points[2]));
            conic_to(
                &mut self.path.builder,
                from,
                control,
                to,
                *weight,
                self.tolerance,
            );
            self.path.tail = Some(to);
        }
    }

    fn with_alpha(&self, color: Option<Color>) -> Option<Color> {
        let mut color = color?;
        color.apply_opacity(self.pen.alpha);
        Some(color)
    }

    fn stroke_of(&self, scale: f64) -> Stroke {
        Stroke {
            width: (self.pen.line_width * scale) as f32,
            miter_limit: 10.0,
            line_cap: self.pen.cap,
            line_join: self.pen.join,
            dash: None,
        }
    }

    /// `setLineDash`'s pattern at `scale`; none for an empty one.
    fn dash_of(&self, scale: f64) -> Option<Dash> {
        let dash: Vec<f32> = self.pen.dash.iter().map(|d| (d * scale) as f32).collect();
        (!dash.is_empty()).then(|| Dash::new(dash))
    }

    pub fn fill(&mut self) {
        let Some(color) = self.with_alpha(self.pen.fill) else {
            return;
        };
        if let Some(path) = self.path.builder.clone().finish() {
            self.items.push(display::Item::Fill {
                path,
                color,
                rule: FillRule::Winding,
                transform: self.matrix.transform(),
            });
        }
    }

    /// Clip the diagonal lines to the current path, preserving the path
    /// and its pen for the outline. ClipPath takes device coordinates.
    pub fn hatch_style(&mut self, [x, y, w, h]: [f64; 4], dense: bool, dark: bool, thick: bool) {
        let Some(mut color) = self.pen.stroke else {
            return;
        };
        let transform = self.matrix.transform();
        let Some(path) = self
            .path
            .builder
            .clone()
            .finish()
            .and_then(|p| p.transform(transform))
        else {
            return;
        };
        let mut lines = PathBuilder::new();
        let step = ((w + h) / 1024.0).max(if dense { 6.0 } else { 10.0 });
        for index in 0..=1024 {
            let k = f64::from(index) * step;
            if k > w + h {
                break;
            }
            lines.move_to((x + k) as f32, y as f32);
            lines.line_to((x + k - h) as f32, (y + h) as f32);
        }
        let Some(lines) = lines.finish() else { return };
        if !dark {
            color.apply_opacity(0.65);
        }
        let mut stroke = self.stroke_of(1.0);
        stroke.width = if thick { 2.0 } else { 1.0 };
        self.items.push(display::Item::ClipPath {
            path,
            items: vec![display::Item::Stroke {
                path: lines,
                color,
                stroke,
                dash: None,
                transform,
            }],
        });
    }

    pub fn stroke(&mut self) {
        if let Some(path) = self.path.builder.clone().finish() {
            self.stroke_path(path);
        }
    }

    fn stroke_path(&mut self, path: Path) {
        let Some(color) = self.with_alpha(self.pen.stroke) else {
            return;
        };
        self.items.push(display::Item::Stroke {
            path,
            color,
            stroke: self.stroke_of(1.0),
            dash: self.dash_of(1.0),
            transform: self.matrix.transform(),
        });
    }

    /// `fillRect`: nothing for an empty rectangle.
    pub fn fill_rect(&mut self, x: f64, y: f64, w: f64, h: f64) {
        let Some((x, y, w, h)) = rect_for_canvas(x, y, w, h) else {
            return;
        };
        if w == 0.0 || h == 0.0 {
            return;
        }
        let Some(color) = self.with_alpha(self.pen.fill) else {
            return;
        };
        if let Some(rect) = Rect::from_xywh(x as f32, y as f32, w as f32, h as f32) {
            self.items.push(display::Item::Fill {
                path: PathBuilder::from_rect(rect),
                color,
                rule: FillRule::Winding,
                transform: self.matrix.transform(),
            });
        }
    }

    /// `strokeRect` (`StrokeRectOnCanvas`): a rectangle flat on one side is
    /// a closed line along it.
    pub fn stroke_rect(&mut self, x: f64, y: f64, w: f64, h: f64) {
        let Some((x, y, w, h)) = rect_for_canvas(x, y, w, h) else {
            return;
        };
        let mut path = PathBuilder::new();
        if (w > 0.0) != (h > 0.0) {
            path.move_to(x as f32, y as f32);
            path.line_to((x + w) as f32, (y + h) as f32);
            path.close();
        } else {
            let (l, t, r, b) = (x as f32, y as f32, (x + w) as f32, (y + h) as f32);
            path.move_to(l, t);
            path.line_to(r, t);
            path.line_to(r, b);
            path.line_to(l, b);
            path.close();
        }
        if let Some(path) = path.finish() {
            self.stroke_path(path);
        }
    }

    /// What `draw` paints, clipped to the box `(x, y, w, h)` (`save`,
    /// `rect`, `clip`, then `restore`): a device rectangle when the box is
    /// upright or turned by right angles, else the turned box's outline.
    pub fn clipped(
        &mut self,
        [x, y, w, h]: [f64; 4],
        draw: impl FnOnce(&mut Canvas<'a>) -> Result<(), Refusal>,
    ) -> Result<(), Refusal> {
        let corners = [(x, y), (x + w, y), (x + w, y + h), (x, y + h)]
            .map(|(px, py)| self.matrix.apply(px, py));
        let (mut l, mut t, mut r, mut b) = (f64::MAX, f64::MAX, f64::MIN, f64::MIN);
        for &(cx, cy) in &corners {
            (l, t, r, b) = (l.min(cx), t.min(cy), r.max(cx), b.max(cy));
        }
        // Every corner on the device box's corners: turned by right angles.
        let on = |v: f64, lo: f64, hi: f64| (v - lo).abs() < 1e-6 || (v - hi).abs() < 1e-6;
        let upright = corners.iter().all(|&(cx, cy)| on(cx, l, r) && on(cy, t, b));
        let clip = if upright {
            let Some(rect) = Rect::from_ltrb(l as f32, t as f32, r as f32, b as f32) else {
                return Ok(());
            };
            Clip::Rect(rect)
        } else {
            let mut outline = PathBuilder::new();
            outline.move_to(corners[0].0 as f32, corners[0].1 as f32);
            for &(cx, cy) in &corners[1..] {
                outline.line_to(cx as f32, cy as f32);
            }
            outline.close();
            let Some(path) = outline.finish() else {
                return Ok(());
            };
            Clip::Path(path)
        };
        let saved = self.pen.clone();
        let outer = std::mem::take(&mut self.items);
        let drawn = draw(self);
        let inner = std::mem::replace(&mut self.items, outer);
        self.pen = saved;
        drawn?;
        if !inner.is_empty() {
            self.items.push(match clip {
                Clip::Rect(rect) => display::Item::Clip { rect, items: inner },
                Clip::Path(path) => display::Item::ClipPath { path, items: inner },
            });
        }
        Ok(())
    }

    /// The baseline's offset from y (`TextMetrics::GetFontBaseline`): the
    /// face's typo ascent and descent normalized to the font size, each
    /// rounded to a 64th as Blink's `LayoutUnit`.
    fn baseline(&self, font: &Font, baseline: Baseline) -> Result<f64, Refusal> {
        let metrics = self.fonts.metrics(font.face.id)?;
        let ascent = f32::from(metrics.os2_typo_ascender);
        let descent = -f32::from(metrics.os2_typo_descender);
        let height = ascent + descent;
        if height <= 0.0 || ascent < 0.0 || ascent > height {
            return Err(Refusal::Fonts("a face without typo metrics".into()));
        }
        let size = font.size as f32;
        let layout = |v: f32| (v * 64.0).round() / 64.0;
        let (ascent, descent) = (
            layout(size * ascent / height),
            layout(size * descent / height),
        );
        Ok(f64::from(match baseline {
            Baseline::Top => ascent,
            Baseline::Middle => (ascent - descent) / 2.0,
            Baseline::Bottom => -descent,
        }))
    }

    /// `fillText(text, x, y)` at `textAlign` and `textBaseline`; nothing at
    /// an infinite or NaN place, as the canvas draws nothing there.
    pub fn fill_text(
        &mut self,
        font: &Font,
        text: &str,
        x: f64,
        y: f64,
        align: Align,
        baseline: Baseline,
    ) -> Result<(), Refusal> {
        if !(x.is_finite() && y.is_finite()) {
            return Ok(());
        }
        let at = y + self.baseline(font, baseline)?;
        let color = self.with_alpha(self.pen.fill);
        self.items
            .extend(fill_text(font, text, x, at, align, color, self.matrix)?);
        Ok(())
    }

    /// `strokeText(text, x, y)`: each glyph's outline stroked at the line
    /// width, placed (or not) as `fillText` places it (snapped on an unturned line, as
    /// Skia caches stroked glyphs at small sizes as it does filled ones).
    pub fn stroke_text(
        &mut self,
        font: &Font,
        text: &str,
        x: f64,
        y: f64,
        align: Align,
        baseline: Baseline,
    ) -> Result<(), Refusal> {
        if !(x.is_finite() && y.is_finite()) {
            return Ok(());
        }
        let (glyphs, width) = font.shape(text)?;
        let at = y + self.baseline(font, baseline)?;
        let Some(color) = self.with_alpha(self.pen.stroke) else {
            return Ok(());
        };
        let start = match align {
            Align::Left => x,
            Align::Center => x - width / 2.0,
            Align::Right => x - width,
        };
        let m = self.matrix;
        let linear = Transform::from_row(m.a as f32, m.b as f32, m.c as f32, m.d as f32, 0.0, 0.0);
        let snap = m.axis_aligned();
        let mut outlines = PathBuilder::new();
        for glyph in glyphs {
            let slant = Transform::from_row(1.0, 0.0, glyph.face.skew, 1.0, 0.0, 0.0);
            let outline = self.fonts.outline(glyph.face.id, glyph.id)?;
            let Some(path) = ooxml_raster::outline_path(&outline.cmds) else {
                continue;
            };
            let scale = font.size as f32 / f32::from(outline.upem);
            let (mut ox, mut oy) = m.apply(start + f64::from(glyph.x), at + f64::from(glyph.y));
            if snap {
                ox = ((ox + 0.125) * 4.0).floor() / 4.0;
                oy = (oy + 0.5).floor();
            }
            let place = Transform::from_translate(ox as f32, oy as f32)
                .pre_concat(linear)
                .pre_concat(slant)
                .pre_scale(scale, -scale);
            if let Some(placed) = path.transform(place) {
                outlines.push_path(&placed);
            }
        }
        let Some(path) = outlines.finish() else {
            return Ok(());
        };
        self.items.push(display::Item::Stroke {
            path,
            color,
            stroke: self.stroke_of(self.scale),
            dash: self.dash_of(self.scale),
            transform: Transform::identity(),
        });
        Ok(())
    }
}

/// `ValidateRectForCanvas`: finite, not empty both ways, sides made
/// positive.
fn rect_for_canvas(x: f64, y: f64, w: f64, h: f64) -> Option<(f64, f64, f64, f64)> {
    if ![x, y, w, h].iter().all(|v| v.is_finite()) || (w == 0.0 && h == 0.0) {
        return None;
    }
    let (x, w) = if w < 0.0 { (x + w, -w) } else { (x, w) };
    let (y, h) = if h < 0.0 { (y + h, -h) } else { (y, h) };
    Some((x, y, w, h))
}

/// Blink's `CanonicalizeAngle`: the start within [0, 2π), the end moved
/// with it.
fn canonical(start: f32, end: f32) -> (f32, f32) {
    let mut new_start = start % TWO_PI;
    if new_start < 0.0 {
        new_start += TWO_PI;
        if new_start >= TWO_PI {
            new_start -= TWO_PI;
        }
    }
    (new_start, end + (new_start - start))
}

/// Blink's `AdjustEndAngle`: at most a whole turn, the way asked.
fn adjusted_end(start: f32, end: f32, anticlockwise: bool) -> f32 {
    if !anticlockwise && end - start >= TWO_PI {
        start + TWO_PI
    } else if anticlockwise && start - end >= TWO_PI {
        start - TWO_PI
    } else if !anticlockwise && start > end {
        start + (TWO_PI - (start - end) % TWO_PI)
    } else if anticlockwise && start < end {
        start - (TWO_PI - (end - start) % TWO_PI)
    } else {
        end
    }
}

/// `SkScalarSinSnapToZero`, `SkScalarCosSnapToZero`.
fn snapped(v: f32) -> f32 {
    if v.abs() <= NEARLY_ZERO { 0.0 } else { v }
}

/// Skia's `angles_to_unit_vectors`: the arc's ends on the unit circle and
/// whether it runs clockwise (on the page).
fn unit_vectors(start: f32, sweep: f32) -> (Point, Point, bool) {
    let start_rad = start * (PI / 180.0);
    let mut stop_rad = (start + sweep) * (PI / 180.0);
    let unit = |rad: f32| Point::from_xy(snapped(rad.cos()), snapped(rad.sin()));
    let start_v = unit(start_rad);
    let mut stop_v = unit(stop_rad);
    if start_v == stop_v {
        let sw = sweep.abs();
        if sw < 360.0 && sw > 359.0 {
            let delta = (1.0f32 / 512.0).copysign(sweep);
            while start_v == stop_v {
                stop_rad -= delta;
                stop_v = unit(stop_rad);
            }
        }
    }
    (start_v, stop_v, sweep > 0.0)
}

/// `SkConic::BuildUnitArc`: a conic per quarter turn and one for the rest,
/// on the unit circle, from `start` to `stop`.
fn unit_arc(start: Point, stop: Point, clockwise: bool) -> Vec<([Point; 3], f32)> {
    let x = start.x * stop.x + start.y * stop.y;
    let mut y = start.x * stop.y - start.y * stop.x;
    let abs_y = y.abs();
    if abs_y <= NEARLY_ZERO && x > 0.0 && ((y >= 0.0 && clockwise) || (y <= 0.0 && !clockwise)) {
        return Vec::new();
    }
    if !clockwise {
        y = -y;
    }
    let quadrant = if y == 0.0 {
        2
    } else if x == 0.0 {
        if y > 0.0 { 1 } else { 3 }
    } else {
        let mut q = 0;
        if y < 0.0 {
            q += 2;
        }
        if (x < 0.0) != (y < 0.0) {
            q += 1;
        }
        q
    };
    const QUADRANT: [(f32, f32); 8] = [
        (1.0, 0.0),
        (1.0, 1.0),
        (0.0, 1.0),
        (-1.0, 1.0),
        (-1.0, 0.0),
        (-1.0, -1.0),
        (0.0, -1.0),
        (1.0, -1.0),
    ];
    let p = |i: usize| Point::from_xy(QUADRANT[i % 8].0, QUADRANT[i % 8].1);
    let weight = std::f32::consts::FRAC_1_SQRT_2;
    let mut conics: Vec<([Point; 3], f32)> = (0..quadrant)
        .map(|i| ([p(i * 2), p(i * 2 + 1), p(i * 2 + 2)], weight))
        .collect();
    let last_q = p(quadrant * 2);
    let dot = last_q.x * x + last_q.y * y;
    if dot < 1.0 {
        let (ox, oy) = (f64::from(last_q.x + x), f64::from(last_q.y + y));
        let cos_half = ((1.0 + dot) / 2.0).sqrt();
        let length = f64::from(1.0 / cos_half);
        let scale = length / ox.hypot(oy);
        let off = Point::from_xy((ox * scale) as f32, (oy * scale) as f32);
        if last_q != off {
            conics.push(([last_q, off, Point::from_xy(x, y)], cos_half));
        }
    }
    // Flipped for anticlockwise, then turned so (1, 0) lands on the start, as
    // Skia's `setSinCos(start)` then `preScale(1, dir)` applies them.
    let (sin, cos) = (start.y, start.x);
    let dir = if clockwise { 1.0 } else { -1.0 };
    let turn = |q: Point| {
        let y = q.y * dir;
        Point::from_xy(cos * q.x - sin * y, sin * q.x + cos * y)
    };
    for (points, _) in &mut conics {
        *points = points.map(turn);
    }
    conics
}

/// A clip's shape in device pixels.
enum Clip {
    Rect(Rect),
    Path(Path),
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_anticlockwise_arc_runs_back_from_its_start() {
        // From 90° (0, 1) anticlockwise to 0° (1, 0): a quarter turn back
        // through 45°, as Skia draws it (the marks fixture's sector).
        let conics = unit_arc(Point::from_xy(0.0, 1.0), Point::from_xy(1.0, 0.0), false);
        assert_eq!(conics.len(), 1);
        let [from, control, to] = conics[0].0;
        let near = |p: Point, x: f32, y: f32| (p.x - x).abs() < 1e-5 && (p.y - y).abs() < 1e-5;
        assert!(near(from, 0.0, 1.0), "{from:?}");
        assert!(near(control, 1.0, 1.0), "{control:?}");
        assert!(near(to, 1.0, 0.0), "{to:?}");
    }

    #[test]
    fn a_quarter_arc_is_one_conic_from_the_start() {
        let conics = unit_arc(Point::from_xy(1.0, 0.0), Point::from_xy(0.0, 1.0), true);
        assert_eq!(conics.len(), 1);
        let ([a, b, c], w) = conics[0];
        assert_eq!(
            (a, b, c),
            (
                Point::from_xy(1.0, 0.0),
                Point::from_xy(1.0, 1.0),
                Point::from_xy(0.0, 1.0)
            )
        );
        assert!((w - std::f32::consts::FRAC_1_SQRT_2).abs() < 1e-7);
        // 135° anticlockwise on the page: a quarter and the rest, ending at
        // (cos 135°, -sin 135°).
        let stop = Point::from_xy((135f32).to_radians().cos(), -(135f32).to_radians().sin());
        let conics = unit_arc(Point::from_xy(1.0, 0.0), stop, false);
        assert_eq!(conics.len(), 2);
        let end = conics[1].0[2];
        assert!((end.x - stop.x).abs() < 1e-6 && (end.y - stop.y).abs() < 1e-6);
    }

    #[test]
    fn end_angles_adjust_as_blink() {
        assert_eq!(adjusted_end(0.0, 7.0, false), TWO_PI);
        assert_eq!(adjusted_end(1.0, 0.5, false), 1.0 + (TWO_PI - 0.5));
        assert_eq!(adjusted_end(0.5, 1.0, true), 0.5 - (TWO_PI - 0.5));
        let (start, end) = canonical(-1.0, 1.0);
        assert!((start - (TWO_PI - 1.0)).abs() < 1e-6 && (end - (TWO_PI + 1.0)).abs() < 1e-6);
    }
}
