//! Notes (`affine:note`) use Done's layout and a temporary white sheet
//! like html2canvas's capture of the note view (`blockImage`). The server
//! chooses the density of that sheet for the output size ([capture]). It has no
//! shadows (Done's `onclone` drops every `box-shadow`) and no underline or
//! strike (see `inline`).
//!
//! The note is laid out as the page lays it out (`layout`): a card
//! (`note-edgeless-block.ts`) is its stored width over its `edgeless.scale`
//! with 8 by 10 px of padding (`drawingBoard.css`); an inline note
//! (`isInlineNote`) is its text alone, as wide as its widest line up to
//! `DEFAULT_NOTE_WIDTH`. Its height is always the laid-out one: the tab shows
//! what it measures in place of the stored size (`note-size.ts`), and so
//! does [measured] for the frame's cull and connectors' ends.

mod blocks;
mod icons;
mod inline;
mod layout;
mod picture;

use std::collections::HashMap;

use tiny_skia::{Color, FillRule, Path, PathBuilder, Rect, Stroke};
use yrs::Any;

use super::{Ctx, Frame, Props};
use crate::board::{Item, Read, Value};
use crate::display::{self, Dash, GlyphRun, PlacedGlyph};
use crate::geometry::Matrix;
use crate::text::Font;
use crate::{Fonts, ImageSource, Refusal, colour};

/// `DEFAULT_NOTE_WIDTH`: where an inline note's text wraps.
const INLINE_WIDTH: f64 = 498.0;
/// `INLINE_NOTE_FILL`.
const INLINE_FILL: &str = "transparent";
/// An opaque colour from its channels.
fn rgb(r: u8, g: u8, b: u8) -> Color {
    Color::from_rgba8(r, g, b, 255)
}

/// `--affine-black-10`, the background's border colour.
fn border_colour() -> Color {
    Color::from_rgba(0.0, 0.0, 0.0, 0.1).expect("a colour")
}

/// A note's stored style (`NoteProps`), with the model's defaults.
struct Style {
    /// The fill before html2canvas lays it over white: half see-through
    /// (local change 52).
    fill: Option<Color>,
    radius: f64,
    border: f64,
    border_style: BorderStyle,
    scale: f64,
    inline: bool,
}

#[derive(Clone, Copy, PartialEq)]
enum BorderStyle {
    None,
    Solid,
    Dashed,
}

/// A plain value of a stored map, whether stored as a Yjs map or as JSON.
fn plain(value: &Value) -> Option<Any> {
    match value {
        Value::Plain(any) => Some(any.clone()),
        Value::Map(map) => Some(Any::from(
            map.iter()
                .filter_map(|(key, value)| Some((key.clone(), plain(value)?)))
                .collect::<HashMap<String, Any>>(),
        )),
        _ => None,
    }
}

fn field<'a>(map: Option<&'a Any>, key: &str) -> Option<&'a Any> {
    match map? {
        Any::Map(map) => match map.get(key) {
            None | Some(Any::Undefined | Any::Null) => None,
            found => found,
        },
        _ => None,
    }
}

impl Style {
    fn read(item: &Item) -> Result<Style, Refusal> {
        let props = Props(item);
        let wrong = |key: &str| Refusal::Board(format!("affine:note {}: {key}", item.id));
        let edgeless = props.raw("edgeless").and_then(plain);
        let style = field(edgeless.as_ref(), "style");
        let number = |key: &str, default: f64| match field(style, key) {
            None => Ok(default),
            Some(Any::Number(n)) if n.is_finite() => Ok(*n),
            Some(Any::BigInt(n)) => Ok(*n as f64),
            Some(_) => Err(wrong(key)),
        };
        let text = |key: &str, default: &'static str| match field(style, key) {
            None => Ok(default.to_owned()),
            Some(Any::String(text)) => Ok(text.to_string()),
            Some(_) => Err(wrong(key)),
        };
        let border_style = match text("borderStyle", "none")?.as_str() {
            "none" => BorderStyle::None,
            "solid" => BorderStyle::Solid,
            "dash" => BorderStyle::Dashed,
            other => return Err(Refusal::Unsupported(format!("{other} note borders"))),
        };
        let shadow = text("shadowType", "--affine-note-shadow-box")?;
        let scale = match field(edgeless.as_ref(), "scale") {
            None => 1.0,
            Some(Any::Number(n)) if n.is_finite() && *n > 0.0 => *n,
            Some(_) => return Err(wrong("edgeless.scale")),
        };
        // A `{light, dark}` pair stored as a Yjs map reads as a JSON one.
        let background = match props.raw("background") {
            None => None,
            Some(stored) => Some(Value::Plain(
                plain(stored).ok_or_else(|| Refusal::Colour(format!("{stored:?}")))?,
            )),
        };
        let inline = matches!(&background, Some(Value::Plain(Any::String(fill))) if &**fill == INLINE_FILL)
            && shadow.is_empty()
            && border_style == BorderStyle::None;
        let fill = colour::resolve(background.as_ref(), "#ffffff")?.map(|mut fill| {
            fill.set_alpha(fill.alpha() * 0.5);
            fill
        });
        Ok(Style {
            fill,
            radius: number("borderRadius", 8.0)?,
            border: number("borderSize", 4.0)?,
            border_style,
            scale,
            inline,
        })
    }
}

/// What a note's layout paints, in its own CSS pixels, and its size.
pub struct Laid {
    pub width: f64,
    pub height: f64,
    pub items: Vec<display::Item>,
}

/// Paints in a note's own CSS pixels: the items' transforms are the
/// identity until [transformed] places them.
#[derive(Default)]
pub struct Painter {
    pub items: Vec<display::Item>,
}

impl Painter {
    pub fn fill(&mut self, path: Path, color: Color, rule: FillRule) {
        self.items.push(display::Item::Fill {
            path,
            color,
            rule,
            transform: tiny_skia::Transform::identity(),
        });
    }

    pub fn stroke(&mut self, path: Path, color: Color, stroke: Stroke, dash: Option<Dash>) {
        self.items.push(display::Item::Stroke {
            path,
            color,
            stroke,
            dash,
            transform: tiny_skia::Transform::identity(),
        });
    }

    pub fn glyphs(&mut self, font: &Font, color: Color, glyphs: Vec<PlacedGlyph>) {
        if glyphs.is_empty() {
            return;
        }
        self.items.push(display::Item::Glyphs(GlyphRun {
            size: font.size as f32,
            color,
            transform: tiny_skia::Transform::identity(),
            snap: false,
            glyphs,
        }));
    }

    /// A picture whose file the layout read ([layout::Env]), so it paints
    /// with no placeholder.
    pub fn image(&mut self, source: &str, [x, y, w, h]: [f64; 4]) {
        if let Some(rect) = Rect::from_xywh(x as f32, y as f32, w as f32, h as f32) {
            self.items.push(display::Item::Image {
                picture: display::Picture {
                    source: source.to_owned(),
                    missing: Vec::new(),
                },
                rect,
            });
        }
    }

    /// What `paint` adds, inside `path` only (a dashed border's side).
    pub fn clipped(&mut self, path: Path, paint: impl FnOnce(&mut Painter)) {
        let mut inner = Painter::default();
        paint(&mut inner);
        self.items.push(display::Item::ClipPath {
            path,
            items: inner.items,
        });
    }
}

/// An item painted in a note's pixels, placed by `m` (the note's box, scale
/// and turn).
fn transformed(item: display::Item, m: Matrix) -> Result<display::Item, Refusal> {
    let t = m.transform();
    Ok(match item {
        display::Item::Fill {
            path,
            color,
            rule,
            transform,
        } => display::Item::Fill {
            path,
            color,
            rule,
            transform: transform.post_concat(t),
        },
        display::Item::Stroke {
            path,
            color,
            stroke,
            dash,
            transform,
        } => display::Item::Stroke {
            path,
            color,
            stroke,
            dash,
            transform: transform.post_concat(t),
        },
        // A run that snaps (a formula's) snaps only on an unturned copy.
        display::Item::Glyphs(mut run) => {
            run.transform = run.transform.post_concat(t);
            run.snap &= m.axis_aligned();
            display::Item::Glyphs(run)
        }
        // html2canvas draws a turned note's picture under its turn.
        display::Item::Image { picture, rect } if !m.axis_aligned() => display::Item::TurnedImage {
            picture,
            rect,
            transform: t,
        },
        display::Item::Image { picture, rect } => {
            let (l, t) = m.apply(f64::from(rect.left()), f64::from(rect.top()));
            let (r, b) = m.apply(f64::from(rect.right()), f64::from(rect.bottom()));
            let rect = Rect::from_ltrb(l as f32, t as f32, r as f32, b as f32)
                .ok_or_else(|| Refusal::Board("a picture in a note with no size".into()))?;
            display::Item::Image { picture, rect }
        }
        display::Item::ClipPath { path, items } => display::Item::ClipPath {
            path: path
                .transform(t)
                .ok_or_else(|| Refusal::Board("a note's clip".into()))?,
            items: items
                .into_iter()
                .map(|item| transformed(item, m))
                .collect::<Result<_, _>>()?,
        },
        // A formula's stretched sign, cut to its box: the box placed (and
        // turned) with the note.
        display::Item::Clip { rect, items } => display::Item::ClipPath {
            path: PathBuilder::from_rect(rect)
                .transform(t)
                .ok_or_else(|| Refusal::Board("a note's clip".into()))?,
            items: items
                .into_iter()
                .map(|item| transformed(item, m))
                .collect::<Result<_, _>>()?,
        },
        display::Item::Layer { .. }
        | display::Item::Capture { .. }
        | display::Item::TurnedImage { .. } => {
            unreachable!("a note's layout makes no layers, copies or turned pictures")
        }
    })
}

/// The note laid out: its blocks, then its background and border under them.
fn lay_out(item: &Item, fonts: &Fonts, images: &dyn ImageSource) -> Result<Laid, Refusal> {
    let style = Style::read(item)?;
    let blocks = blocks::of_note(&item.props)?;
    let env = layout::Env::new(fonts, images);
    let width = if style.inline {
        let widest = layout::max_content(&env, &blocks)?;
        if widest == 0.0 {
            // Only a note with no blocks is no wide (an empty block's
            // children container keeps 24px), and Done fails on it:
            // `drawImage` throws on html2canvas's empty capture.
            return Err(Refusal::Unsupported("inline notes with no blocks".into()));
        }
        widest.min(INLINE_WIDTH)
    } else {
        let [_, _, w, _] = Props(item).xywh()?;
        w / style.scale
    };
    let mut content = Painter::default();
    let height = layout::note(&env, &blocks, style.inline, width, &mut content)?;
    let mut painter = Painter::default();
    background(&style, [0.0, 0.0, width, height], &mut painter);
    // html2canvas cuts both axes at `.affine-note-clip` (`overflow-y: clip`;
    // `hasOverflowClip`): the note's box inside its padding.
    let (pad_x, pad_y) = layout::padding(style.inline);
    let inside = Rect::from_xywh(
        pad_x as f32,
        pad_y as f32,
        (width - 2.0 * pad_x) as f32,
        (height - 2.0 * pad_y) as f32,
    );
    if let Some(inside) = inside {
        painter.clipped(PathBuilder::from_rect(inside), |inner| {
            inner.items = content.items;
        });
    }
    Ok(Laid {
        width,
        height,
        items: painter.items,
    })
}

/// `edgeless-note-background`: its fill over the whole box, its border
/// inside it, as html2canvas paints an element's background and borders.
fn background(style: &Style, rect: [f64; 4], painter: &mut Painter) {
    let border = match style.border_style {
        BorderStyle::None => 0.0,
        _ => style.border.max(0.0),
    };
    let curves = Curves::new(rect, style.radius, border);
    if let Some(fill) = style.fill
        && fill.alpha() > 0.0
        && let Some(path) = curves.border_box()
    {
        painter.fill(path, fill, FillRule::Winding);
    }
    if border > 0.0 {
        for side in 0..4 {
            match style.border_style {
                BorderStyle::Solid => curves.solid_side(side, border_colour(), painter),
                BorderStyle::Dashed => curves.dashed_side(side, border, border_colour(), painter),
                BorderStyle::None => {}
            }
        }
    }
}

/// The note's box on the board as the tab shows it: its stored place, and
/// the width and height its layout takes, times its scale.
fn laid_box(item: &Item, laid: &Laid) -> Result<[f64; 4], Refusal> {
    let [x, y, ..] = Props(item).xywh()?;
    let scale = Style::read(item)?.scale;
    Ok([x, y, laid.width * scale, laid.height * scale])
}

/// The board with each note's `xywh` the box its layout takes, as the tab
/// stashes it, so the frame's cull and connectors read that (None without
/// notes), and each note's layout by its id, which [draw] takes. A note that
/// can't be laid out refuses the board.
pub fn measured(
    read: &Read,
    images: &dyn ImageSource,
    fonts: &Fonts,
) -> Result<(Option<Read>, HashMap<String, Laid>), Refusal> {
    let mut notes = HashMap::new();
    if !read.items.iter().any(|item| item.kind == "affine:note") {
        return Ok((None, notes));
    }
    let mut items = read.items.clone();
    for item in &mut items {
        if item.kind != "affine:note" {
            continue;
        }
        let laid = lay_out(item, fonts, images)?;
        let [x, y, w, h] = laid_box(item, &laid)?;
        item.props.insert(
            "xywh".to_owned(),
            Value::Plain(Any::from(format!("[{x},{y},{w},{h}]"))),
        );
        notes.insert(item.id.clone(), laid);
    }
    let read = Read {
        area: read.area,
        items,
        layers: read.layers.clone(),
    };
    Ok((Some(read), notes))
}

struct Capture {
    width: u32,
    height: u32,
    rect: Rect,
    transform: Matrix,
}

/// Full-size draws keep the rounded CSS box, at 1.5 pixels per CSS pixel.
/// In a small preview the bilinear sampler would skip thin strokes. Give
/// each output pixel exactly a 2 by 2 square to average: the note's box is
/// stretched onto the pixels drawImage covers (its edges rounded, in f64),
/// so an edge between pixels is filled as drawImage fills it, with no white
/// rim and nothing painted over its neighbours.
fn capture(frame: &Frame, place: Matrix, w: f64, h: f64) -> Option<Capture> {
    let (l, t) = place.apply(0.0, 0.0);
    let (r, b) = place.apply(w, h);
    if !frame.small {
        let rect = Rect::from_xywh(l as f32, t as f32, (r - l) as f32, (b - t) as f32)?;
        const SCALE: f64 = 1.5;
        // Chrome measures in 64ths of a CSS pixel before rounding the box up.
        let side = |css: f64| (((css * 64.0).floor() / 64.0).ceil() * SCALE).ceil() as u32;
        let (width, height) = (side(w), side(h));
        return (width > 0 && height > 0).then_some(Capture {
            width,
            height,
            rect,
            transform: Matrix::scale(SCALE),
        });
    }
    // SkScan::FillRect's rounding (`bitmap::unturned`). Clip before
    // allocation, so even an enormous off-screen note costs at most one
    // full-size surface.
    let round = |v: f64| (v + 0.5).floor();
    let [rl, rt, rr, rb] = [round(l), round(t), round(r), round(b)];
    let [left, top] = [rl.max(0.0), rt.max(0.0)];
    let [right, bottom] = [
        rr.min(f64::from(frame.width)),
        rb.min(f64::from(frame.height)),
    ];
    if left >= right || top >= bottom {
        return None;
    }
    let (sx, sy) = ((rr - rl) / (r - l), (rb - rt) / (b - t));
    let stretch = Matrix {
        a: 2.0 * sx,
        d: 2.0 * sy,
        e: 2.0 * (rl - left - sx * l),
        f: 2.0 * (rt - top - sy * t),
        ..Matrix::IDENTITY
    };
    Some(Capture {
        width: 2 * (right - left) as u32,
        height: 2 * (bottom - top) as u32,
        rect: Rect::from_ltrb(left as f32, top as f32, right as f32, bottom as f32)?,
        transform: stretch.multiply(place),
    })
}

pub fn draw(item: &Item, ctx: &Ctx) -> Result<Vec<display::Item>, Refusal> {
    let taken = ctx.notes.borrow_mut().remove(&item.id);
    let laid = match taken {
        Some(laid) => laid,
        None => lay_out(item, ctx.fonts, ctx.images)?,
    };
    let style = Style::read(item)?;
    let [x, y, ..] = Props(item).xywh()?;
    let rotate = Props(item).number("rotate", 0.0)?;
    let (w, h) = (laid.width, laid.height);
    let place = ctx.frame.origin(x, y).multiply(Matrix::scale(style.scale));
    let Some(Capture {
        width,
        height,
        rect,
        transform,
    }) = capture(&ctx.frame, place, w, h)
    else {
        return Ok(Vec::new());
    };
    let turned = transform
        .translate(w / 2.0, h / 2.0)
        .rotate(rotate)
        .translate(-w / 2.0, -h / 2.0);
    let items = laid
        .items
        .into_iter()
        .map(|item| transformed(item, turned))
        .collect::<Result<_, _>>()?;
    Ok(vec![display::Item::Capture {
        width,
        height,
        rect,
        items,
    }])
}

/// A point or a corner's cubic (start, two controls, end): html2canvas's
/// `Vector` and `BezierCurve`.
#[derive(Clone, Copy, Debug)]
enum Corner {
    Point((f64, f64)),
    Curve([(f64, f64); 4]),
}

fn lerp(a: (f64, f64), b: (f64, f64), t: f64) -> (f64, f64) {
    (a.0 + (b.0 - a.0) * t, a.1 + (b.1 - a.1) * t)
}

impl Corner {
    fn start(self) -> (f64, f64) {
        match self {
            Corner::Point(p) => p,
            Corner::Curve([start, ..]) => start,
        }
    }

    fn end(self) -> (f64, f64) {
        match self {
            Corner::Point(p) => p,
            Corner::Curve([.., end]) => end,
        }
    }

    /// `subdivide(0.5, first)`.
    fn half(self, first: bool) -> Corner {
        let Corner::Curve([a, b, c, d]) = self else {
            return self;
        };
        let (ab, bc, cd) = (lerp(a, b, 0.5), lerp(b, c, 0.5), lerp(c, d, 0.5));
        let (abbc, bccd) = (lerp(ab, bc, 0.5), lerp(bc, cd, 0.5));
        let mid = lerp(abbc, bccd, 0.5);
        Corner::Curve(if first {
            [a, ab, abbc, mid]
        } else {
            [mid, bccd, cd, d]
        })
    }

    fn reverse(self) -> Corner {
        match self {
            Corner::Curve([a, b, c, d]) => Corner::Curve([d, c, b, a]),
            point => point,
        }
    }
}

/// `formatCanvasPath`: each piece from its start, a line between pieces.
fn format_path(pb: &mut PathBuilder, pieces: &[Corner]) {
    for (i, piece) in pieces.iter().enumerate() {
        let (x, y) = piece.start();
        if i == 0 {
            pb.move_to(x as f32, y as f32);
        } else {
            pb.line_to(x as f32, y as f32);
        }
        if let Corner::Curve([_, c1, c2, end]) = piece {
            pb.cubic_to(
                c1.0 as f32,
                c1.1 as f32,
                c2.0 as f32,
                c2.1 as f32,
                end.0 as f32,
                end.1 as f32,
            );
        }
    }
}

/// `createCanvasPath`: the pieces closed.
fn canvas_path(pieces: &[Corner]) -> Option<Path> {
    let mut pb = PathBuilder::new();
    format_path(&mut pb, pieces);
    pb.close();
    pb.finish()
}

/// html2canvas's `BoundCurves` for a box with one radius on every corner and
/// one border width on every side: its border box's and padding box's
/// corners, top left, top right, bottom right, bottom left.
pub struct Curves {
    border_box: [Corner; 4],
    padding_box: [Corner; 4],
}

/// `getCurvePoints(x, y, r1, r2, position)`.
fn curve(x: f64, y: f64, r1: f64, r2: f64, corner: usize) -> Corner {
    let kappa = 4.0 * ((2f64.sqrt() - 1.0) / 3.0);
    let (ox, oy) = (r1 * kappa, r2 * kappa);
    let (xm, ym) = (x + r1, y + r2);
    Corner::Curve(match corner {
        0 => [(x, ym), (x, ym - oy), (xm - ox, y), (xm, y)],
        1 => [(x, y), (x + ox, y), (xm, ym - oy), (xm, ym)],
        2 => [(xm, y), (xm, y + oy), (x + ox, ym), (x, ym)],
        _ => [(xm, ym), (xm - ox, ym), (x, y + oy), (x, y)],
    })
}

impl Curves {
    pub fn new([left, top, width, height]: [f64; 4], radius: f64, b: f64) -> Curves {
        let mut r = radius.max(0.0);
        // Radii that don't fit shrink together.
        let factor = (2.0 * r / width).max(2.0 * r / height);
        if factor > 1.0 {
            r /= factor;
        }
        let round = r > 0.0;
        let (top_width, right_height) = (width - r, height - r);
        let (bottom_width, left_height) = (width - r, height - r);
        let inner = (r - b).max(0.0);
        let corner = |round_corner: Corner, square: (f64, f64)| {
            if round {
                round_corner
            } else {
                Corner::Point(square)
            }
        };
        Curves {
            border_box: [
                corner(curve(left, top, r, r, 0), (left, top)),
                corner(curve(left + top_width, top, r, r, 1), (left + width, top)),
                corner(
                    curve(left + bottom_width, top + right_height, r, r, 2),
                    (left + width, top + height),
                ),
                corner(
                    curve(left, top + left_height, r, r, 3),
                    (left, top + height),
                ),
            ],
            padding_box: [
                corner(
                    curve(left + b, top + b, inner, inner, 0),
                    (left + b, top + b),
                ),
                corner(
                    curve(
                        left + top_width.min(width - b),
                        top + b,
                        if top_width > width + b { 0.0 } else { inner },
                        inner,
                        1,
                    ),
                    (left + width - b, top + b),
                ),
                corner(
                    curve(
                        left + bottom_width.min(width - b),
                        top + right_height.min(height - b),
                        inner,
                        inner,
                        2,
                    ),
                    (left + width - b, top + height - b),
                ),
                corner(
                    curve(left + b, top + left_height.min(height - b), inner, inner, 3),
                    (left + b, top + height - b),
                ),
            ],
        }
    }

    /// `calculateBorderBoxPath`: what a background fills.
    pub fn border_box(&self) -> Option<Path> {
        canvas_path(&self.border_box)
    }

    /// `parsePathForBorder(curves, side)`: one side's band, from the middle
    /// of one corner to the middle of the next.
    fn side(&self, side: usize) -> [Corner; 4] {
        let (a, b) = (side, (side + 1) % 4);
        let (outer1, inner1) = (self.border_box[a], self.padding_box[a]);
        let (outer2, inner2) = (self.border_box[b], self.padding_box[b]);
        [
            outer1.half(false),
            outer2.half(true),
            inner2.half(true).reverse(),
            inner1.half(false).reverse(),
        ]
    }

    /// `renderSolidBorder`: the side's band filled.
    pub fn solid_side(&self, side: usize, color: Color, painter: &mut Painter) {
        if let Some(path) = canvas_path(&self.side(side)) {
            painter.fill(path, color, FillRule::Winding);
        }
    }

    /// `renderDashedDottedBorder` for `dashed`: inside the side's band, its
    /// outer edge stroked `2w + 1.1` wide in dashes fitted to its length, and
    /// a rounded corner's ends stroked whole.
    pub fn dashed_side(&self, side: usize, width: f64, color: Color, painter: &mut Painter) {
        let pieces = self.side(side);
        let Some(band) = canvas_path(&pieces) else {
            return;
        };
        let (start, end) = (pieces[0].start(), pieces[1].end());
        let length = if side.is_multiple_of(2) {
            (start.0 - end.0).abs()
        } else {
            (start.1 - end.1).abs()
        };
        let (mut dash, mut space) = if width < 3.0 {
            (width * 3.0, width * 2.0)
        } else {
            (width * 2.0, width)
        };
        let mut dashed = true;
        if length <= dash * 2.0 {
            dashed = false;
        } else if length <= dash * 2.0 + space {
            let multiplier = length / (2.0 * dash + space);
            dash *= multiplier;
            space *= multiplier;
        } else {
            let count = ((length + space) / (dash + space)).floor();
            let min_space = (length - count * dash) / (count - 1.0);
            let max_space = (length - (count + 1.0) * dash) / count;
            space = if max_space <= 0.0 || (space - min_space).abs() < (space - max_space).abs() {
                min_space
            } else {
                max_space
            };
        }
        let line = Stroke {
            width: (width * 2.0 + 1.1) as f32,
            ..Stroke::default()
        };
        let mut edge = PathBuilder::new();
        format_path(&mut edge, &pieces[..2]);
        let mut gaps = Vec::new();
        if matches!(pieces[0], Corner::Curve(_)) {
            gaps.push((pieces[3].end(), pieces[0].start()));
        }
        if matches!(pieces[1], Corner::Curve(_)) {
            gaps.push((pieces[1].end(), pieces[2].start()));
        }
        painter.clipped(band, |inner| {
            if let Some(path) = edge.finish() {
                let dash = dashed.then(|| Dash::new(vec![dash as f32, space as f32]));
                inner.stroke(path, color, line.clone(), dash);
            }
            for (from, to) in gaps {
                let mut pb = PathBuilder::new();
                pb.move_to(from.0 as f32, from.1 as f32);
                pb.line_to(to.0 as f32, to.1 as f32);
                if let Some(path) = pb.finish() {
                    inner.stroke(path, color, line.clone(), None);
                }
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn near(a: (f64, f64), b: (f64, f64)) -> bool {
        (a.0 - b.0).abs() < 1e-9 && (a.1 - b.1).abs() < 1e-9
    }

    #[test]
    fn compact_capture_stretches_the_box_onto_its_rounded_pixels() {
        let frame = Frame::of([0., 0.]).compact();
        // From 10.75 to 31.25 across: pixels 11 to 30, as the bitmap draw
        // rounds them. Expanding outwards would paint over adjacent content.
        let place = Matrix::IDENTITY
            .translate(10.75, 3.25)
            .multiply(Matrix::scale(0.5));
        let c = capture(&frame, place, 41., 20.).unwrap();
        assert_eq!(c.rect, Rect::from_ltrb(11., 3., 31., 13.).unwrap());
        assert_eq!((c.width, c.height), (40, 20));
        assert!(near(c.transform.apply(0., 0.), (0., 0.)));
        assert!(near(c.transform.apply(41., 20.), (40., 20.)));
    }

    #[test]
    fn compact_capture_is_bounded_by_the_visible_frame() {
        let frame = Frame::of([30., 20.]).compact();
        let place = frame.origin(-150., -80.).multiply(Matrix::scale(4.));
        let c = capture(&frame, place, 1e6, 1e6).unwrap();
        assert_eq!((c.width, c.height), (1568, 980));
        assert_eq!(c.rect, Rect::from_xywh(0., 0., 784., 490.).unwrap());
        // The box's rounded corner keeps its place off the frame.
        let (x, y) = place.apply(0., 0.);
        let round = |v: f64| (v + 0.5).floor();
        assert!(near(
            c.transform.apply(0., 0.),
            (2. * round(x), 2. * round(y))
        ));
        assert!(capture(&frame, frame.origin(-100., 0.), 10., 10.).is_none());
    }

    #[test]
    fn full_capture_rounds_layout_before_scaling() {
        let frame = Frame::of([0., 0.]);
        let copy = capture(&frame, frame.origin(0., 0.), 100.01, 522.391).unwrap();
        assert_eq!((copy.width, copy.height), (150, 785));
        assert_eq!(copy.transform.apply(20., 10.), (30., 15.));
        assert!(capture(&frame, frame.origin(0., 0.), 0.01, 10.).is_none());
    }
}
