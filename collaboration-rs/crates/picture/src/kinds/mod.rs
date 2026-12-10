//! A board read turned into Done's display list (`drawingBoard.ts`
//! `drawImage('marking')`): the answer area as the frame, at
//! `min(2, 1568 / longest side)`, on white; each layer that reaches into the
//! frame in z-order, a canvas layer on a sheet of its own; the question's
//! parts (locked items) first, together on one sheet at 0.25, under
//! everything else.
//!
//! One module per kind. A kind not ported yet is refused, never drawn some
//! other way. Later steps, one module each:
//!
//! | kind | module to add |
//! |---|---|
//! | `formula`, and formulas on planes (katex-rs) | `formula` |
//! | `solid` | `solid` |
//! | `affine:note` and its blocks | `note` |

mod chart;
mod connector;
mod image;
mod js;
mod marks;
mod plane;
mod rough;
mod shape;
mod stroke;
mod text;

use tiny_skia::Color;
use yrs::Any;

use crate::board::{AREA_H, AREA_W, Item, Layer, Read, Value};
use crate::display::{self, DisplayList, GlyphRun, PlacedGlyph};
use crate::geometry::{Matrix, intersects, overlaps, turned_bound};
use crate::text::Font;
use crate::{Fonts, ImageSource, Refusal};

/// The longest side of Done's picture (`IMAGE_SIDE_MAX`).
const IMAGE_SIDE_MAX: f64 = 1568.0;
/// The question's parts' alpha in an answer's picture (`QUESTION_FADE`).
const QUESTION_FADE: f32 = 0.25;

/// Done's frame: the answer area in board units, its scale, and the
/// picture's size.
#[derive(Clone, Copy, Debug)]
pub struct Frame {
    pub bound: [f64; 4],
    pub scale: f64,
    pub width: u32,
    pub height: u32,
}

impl Frame {
    pub fn of([x, y]: [f64; 2]) -> Frame {
        let scale = (IMAGE_SIDE_MAX / AREA_W.max(AREA_H)).min(2.0);
        Frame {
            bound: [x, y, AREA_W, AREA_H],
            scale,
            width: (AREA_W * scale).round() as u32,
            height: (AREA_H * scale).round() as u32,
        }
    }

    /// The matrix an element at board (x, y) draws with: the renderer's
    /// scale, then the element's place from the frame's corner.
    pub fn origin(&self, x: f64, y: f64) -> Matrix {
        Matrix::scale(self.scale).translate(x - self.bound[0], y - self.bound[1])
    }
}

/// What every kind's drawing reads.
pub struct Ctx<'a> {
    pub frame: Frame,
    pub fonts: &'a Fonts,
    pub images: &'a dyn ImageSource,
    /// The whole board, for what one item reads of others (a connector's
    /// ends).
    pub read: &'a Read,
}

/// The board's display list.
pub fn build(read: &Read, images: &dyn ImageSource, fonts: &Fonts) -> Result<DisplayList, Refusal> {
    let ctx = Ctx {
        frame: Frame::of(read.area),
        fonts,
        images,
        read,
    };
    // The parts' sheet; an empty one changes no pixel, so it is left out.
    let parts = layers(read, &ctx, |item| item.locked)?;
    let mut items = Vec::new();
    if !parts.is_empty() {
        items.push(display::Item::Layer {
            alpha: QUESTION_FADE,
            items: parts,
        });
    }
    items.extend(layers(read, &ctx, |item| !item.locked)?);
    Ok(DisplayList {
        width: ctx.frame.width,
        height: ctx.frame.height,
        background: Color::WHITE,
        items,
    })
}

/// `drawLayers`: each layer's items that `draws` takes and that reach into
/// the frame.
fn layers(
    read: &Read,
    ctx: &Ctx,
    draws: impl Fn(&Item) -> bool,
) -> Result<Vec<display::Item>, Refusal> {
    let seen = |item: &Item| -> Result<bool, Refusal> {
        Ok(match bound(item, read)? {
            Some(bound) => overlaps(ctx.frame.bound, bound),
            None => false,
        })
    };
    let mut out = Vec::new();
    for layer in &read.layers {
        match layer {
            Layer::Canvas(ids) => {
                let mut sheet = Vec::new();
                for item in ids.iter().map(|&i| &read.items[i]) {
                    if !draws(item) || !seen(item)? {
                        continue;
                    }
                    // The renderer's own checks: shown, and in its cull.
                    let props = Props(item);
                    if props.boolean("hidden", false)? {
                        continue;
                    }
                    if !bound(item, read)?.is_some_and(|bound| intersects(bound, ctx.frame.bound)) {
                        continue;
                    }
                    sheet.extend(element(item, ctx)?);
                }
                if !sheet.is_empty() {
                    out.push(display::Item::Layer {
                        alpha: 1.0,
                        items: sheet,
                    });
                }
            }
            Layer::Blocks(ids) => {
                for item in ids.iter().map(|&i| &read.items[i]) {
                    if draws(item) && seen(item)? {
                        out.extend(block(item, ctx)?);
                    }
                }
            }
        }
    }
    Ok(out)
}

/// An item's `elementBound`: its box turned with it. A group's comes from
/// what it holds and draws nothing, so it has none here; a connector's is
/// its route's with its label, none without a route.
fn bound(item: &Item, read: &Read) -> Result<Option<[f64; 4]>, Refusal> {
    if item.kind == "group" {
        return Ok(None);
    }
    if item.kind == "connector" {
        return connector::element_bound(item, read);
    }
    let props = Props(item);
    // A shape's figure reaches as far as its marks (`figureOf`).
    let figure = if item.kind == "shape" {
        marks::figure(&props)?
    } else {
        props.xywh()?
    };
    Ok(Some(turned_bound(figure, props.number("rotate", 0.0)?)))
}

fn element(item: &Item, ctx: &Ctx) -> Result<Vec<display::Item>, Refusal> {
    match item.kind.as_str() {
        "shape" => shape::draw(item, ctx),
        "brush" | "highlighter" => stroke::draw(item, ctx),
        "text" => text::draw(item, ctx),
        "group" => Ok(Vec::new()),
        "connector" => connector::draw(item, ctx),
        "plane" => plane::draw(item, ctx),
        "chart" => chart::draw(item, ctx),
        "formula" => Err(Refusal::Unsupported("formulas".into())),
        "solid" => Err(Refusal::Unsupported("solids".into())),
        other => Err(Refusal::Unsupported(format!("{other} elements"))),
    }
}

/// A connector end's element as the router reads it: its box and turn.
/// From `xywh` for now; a note will give its laid-out height here.
pub fn joined_bound(item: &Item) -> Result<([f64; 4], f64), Refusal> {
    let props = Props(item);
    Ok((props.xywh()?, props.number("rotate", 0.0)?))
}

fn block(item: &Item, ctx: &Ctx) -> Result<Vec<display::Item>, Refusal> {
    match item.kind.as_str() {
        "affine:image" => image::draw(item, ctx),
        "affine:note" => Err(Refusal::Unsupported("notes".into())),
        other => Err(Refusal::Unsupported(format!("{other} blocks"))),
    }
}

/// An item's stored props as BlockSuite's models read them: an absent,
/// undefined or null key takes the model's default (its `@field` fallback,
/// or what `addElement` writes, as the board catalog's `DEFAULTS` list);
/// a value of the wrong type is refused.
pub struct Props<'a>(pub &'a Item);

impl<'a> Props<'a> {
    fn wrong(&self, key: &str) -> Refusal {
        Refusal::Board(format!("{} {}: {key}", self.0.kind, self.0.id))
    }

    /// The value, or None when it is absent, undefined or null.
    pub fn raw(&self, key: &str) -> Option<&'a Value> {
        match self.0.get(key) {
            None | Some(Value::Plain(Any::Undefined | Any::Null)) => None,
            Some(value) => Some(value),
        }
    }

    pub fn number(&self, key: &str, default: f64) -> Result<f64, Refusal> {
        match self.raw(key) {
            None => Ok(default),
            Some(Value::Plain(Any::Number(n))) if n.is_finite() => Ok(*n),
            Some(Value::Plain(Any::BigInt(n))) => Ok(*n as f64),
            Some(_) => Err(self.wrong(key)),
        }
    }

    pub fn string(&self, key: &str, default: &'a str) -> Result<&'a str, Refusal> {
        match self.raw(key) {
            None => Ok(default),
            Some(Value::Plain(Any::String(text))) => Ok(text),
            Some(_) => Err(self.wrong(key)),
        }
    }

    pub fn boolean(&self, key: &str, default: bool) -> Result<bool, Refusal> {
        match self.raw(key) {
            None => Ok(default),
            Some(Value::Plain(Any::Bool(value))) => Ok(*value),
            Some(_) => Err(self.wrong(key)),
        }
    }

    /// `xywh` (a block's `prop:xywh`): `[x,y,w,h]`, required.
    pub fn xywh(&self) -> Result<[f64; 4], Refusal> {
        let text = self.string("xywh", "")?;
        let parsed: Option<[f64; 4]> = parse_numbers(text).and_then(|n| n.try_into().ok());
        parsed.ok_or_else(|| self.wrong("xywh"))
    }

    /// A Yjs text's runs; None without one.
    pub fn text(&self, key: &str) -> Result<Option<&'a [String]>, Refusal> {
        match self.raw(key) {
            None => Ok(None),
            Some(Value::Text(runs)) => Ok(Some(runs)),
            Some(_) => Err(self.wrong(key)),
        }
    }

    /// A plain array of finite numbers.
    pub fn numbers(&self, key: &str) -> Result<Option<Vec<f64>>, Refusal> {
        match self.raw(key) {
            None => Ok(None),
            Some(Value::Plain(Any::Array(items))) => items
                .iter()
                .map(|item| match item {
                    Any::Number(n) if n.is_finite() => Ok(*n),
                    _ => Err(self.wrong(key)),
                })
                .collect::<Result<Vec<_>, _>>()
                .map(Some),
            Some(_) => Err(self.wrong(key)),
        }
    }
}

/// `JSON.parse` of an array of finite numbers.
fn parse_numbers(text: &str) -> Option<Vec<f64>> {
    let inner = text.trim().strip_prefix('[')?.strip_suffix(']')?;
    inner
        .split(',')
        .map(|part| part.trim().parse::<f64>().ok().filter(|n| n.is_finite()))
        .collect()
}

/// How `fillText` places a line against its x (`ctx.textAlign`).
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Align {
    Left,
    Center,
    Right,
}

impl Align {
    pub fn of(text_align: &str) -> Align {
        match text_align {
            "center" => Align::Center,
            "right" => Align::Right,
            _ => Align::Left,
        }
    }
}

/// `fillText(text, x, baseline)` under `matrix`, as one glyph run.
pub fn fill_text(
    font: &Font,
    text: &str,
    x: f64,
    baseline: f64,
    align: Align,
    color: Option<Color>,
    matrix: Matrix,
) -> Result<Option<display::Item>, Refusal> {
    let (glyphs, width) = font.shape(text)?;
    let Some(color) = color else {
        return Ok(None);
    };
    if glyphs.is_empty() {
        return Ok(None);
    }
    let start = match align {
        Align::Left => x,
        Align::Center => x - width / 2.0,
        Align::Right => x - width,
    };
    Ok(Some(display::Item::Glyphs(GlyphRun {
        face: font.face.id,
        size: font.size as f32,
        color,
        skew: font.face.skew,
        transform: matrix.transform(),
        snap: matrix.axis_aligned(),
        glyphs: glyphs
            .into_iter()
            .map(|glyph| PlacedGlyph {
                id: glyph.id,
                x: (start + f64::from(glyph.x)) as f32,
                y: (baseline + f64::from(glyph.y)) as f32,
            })
            .collect(),
    })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn done_frames_the_answer_area_at_1568() {
        let frame = Frame::of([100.0, -50.0]);
        assert_eq!((frame.width, frame.height), (1568, 980));
        assert_eq!(frame.scale, 1568.0 / 1920.0);
        let (x, y) = frame.origin(100.0, -50.0).apply(0.0, 0.0);
        assert_eq!((x, y), (0.0, 0.0));
        let (x, y) = frame.origin(2020.0, 1150.0).apply(0.0, 0.0);
        assert!((x - 1568.0).abs() < 1e-9 && (y - 980.0).abs() < 1e-9);
    }
}
