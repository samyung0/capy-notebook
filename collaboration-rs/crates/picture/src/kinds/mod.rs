//! A board read turned into Done's display list (`drawingBoard.ts`
//! `drawImage('marking')`): the answer area as the frame, at
//! `min(2, 1568 / longest side)`, on white; each layer that reaches into the
//! frame in z-order, a canvas layer on a sheet of its own; the question's
//! parts (locked items) first, together on one sheet at 0.25, under
//! everything else.
//!
//! One module per kind. A kind not ported is refused, never drawn some
//! other way.

mod chart;
mod connector;
mod formula;
pub(crate) mod image;
pub(crate) mod js;

pub(crate) use plane::number::js_string;
mod marks;
mod note;
mod plane;
mod rough;
mod shape;
pub(crate) mod solid;
pub(crate) mod statistics;
mod stroke;
mod text;

use std::cell::RefCell;
use std::collections::HashMap;

use tiny_skia::Color;
use yrs::Any;

use crate::board::{AREA_H, AREA_W, Item, Layer, Read, Value};
use crate::display::{self, DisplayList, GlyphRun, PlacedGlyph};
use crate::geometry::{Matrix, intersects, overlaps, turned_bound};
use crate::text::Font;
use crate::{Fonts, ImageSource, Refusal, catalog};

/// The longest side of Done's picture (`IMAGE_SIDE_MAX`).
const IMAGE_SIDE_MAX: f64 = catalog::limits::MARKING_IMAGE_SIDE as f64;
/// The question's parts' alpha in an answer's picture (`QUESTION_FADE`).
const QUESTION_FADE: f32 = catalog::limits::QUESTION_FADE_PERCENT as f32 / 100.0;

/// Done's frame: the answer area in board units, its scale, and the
/// picture's size.
#[derive(Clone, Copy, Debug)]
pub struct Frame {
    pub bound: [f64; 4],
    pub scale: f64,
    pub width: u32,
    pub height: u32,
    pub small: bool,
}

impl Frame {
    pub fn of([x, y]: [f64; 2]) -> Frame {
        let scale = (IMAGE_SIDE_MAX / AREA_W.max(AREA_H)).min(2.0);
        Frame {
            small: false,
            bound: [x, y, AREA_W, AREA_H],
            scale,
            width: (AREA_W * scale).round() as u32,
            height: (AREA_H * scale).round() as u32,
        }
    }

    /// Keep the same board area at half the output density.
    fn compact(mut self) -> Self {
        self.small = true;
        self.width /= 2;
        self.height /= 2;
        self.scale /= 2.0;
        self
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
    /// Each note laid out once a draw ([note::measured]), taken when drawn.
    notes: RefCell<HashMap<String, note::Laid>>,
    /// Each connector's route, made once a draw from the whole board (its
    /// ends are other items).
    routes: connector::Routes,
}

impl<'a> Ctx<'a> {
    /// The board's context, its notes laid out already (`notes`) and its
    /// connectors routed now.
    pub fn new(
        read: &Read,
        fonts: &'a Fonts,
        images: &'a dyn ImageSource,
        notes: HashMap<String, note::Laid>,
    ) -> Result<Ctx<'a>, Refusal> {
        Ok(Ctx {
            frame: Frame::of(read.area),
            fonts,
            images,
            notes: RefCell::new(notes),
            routes: connector::routes(read)?,
        })
    }
}

/// The board's display list.
pub fn build(
    read: &Read,
    images: &dyn ImageSource,
    fonts: &Fonts,
    small: bool,
) -> Result<DisplayList, Refusal> {
    // Nothing is laid out of a board past its bounds.
    for item in &read.items {
        if let Err(bound) = crate::bounds::check(item)? {
            return Err(bound.refusal(item));
        }
    }
    // Notes at the size they lay out to, as the tab shows them.
    let (measured, notes) = note::measured(read, images, fonts)?;
    let read = measured.as_ref().unwrap_or(read);
    let mut ctx = Ctx::new(read, fonts, images, notes)?;
    // Reduce the raster surface before paint, keeping layout in board units.
    if small {
        ctx.frame = ctx.frame.compact();
    }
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
    let mut out = Vec::new();
    for layer in &read.layers {
        match layer {
            Layer::Canvas(ids) => {
                let mut sheet = Vec::new();
                for item in ids.iter().map(|&i| &read.items[i]) {
                    if !draws(item) {
                        continue;
                    }
                    let Some(bound) = bound(item, ctx)? else {
                        continue;
                    };
                    if !overlaps(ctx.frame.bound, bound) {
                        continue;
                    }
                    // The renderer's own checks: shown, and in its cull.
                    let props = Props(item);
                    if props.boolean("hidden", false)? || !intersects(bound, ctx.frame.bound) {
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
                    if draws(item)
                        && bound(item, ctx)?.is_some_and(|bound| overlaps(ctx.frame.bound, bound))
                    {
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
fn bound(item: &Item, ctx: &Ctx) -> Result<Option<[f64; 4]>, Refusal> {
    if item.kind == "group" {
        return Ok(None);
    }
    if item.kind == "connector" && !item.block {
        return connector::element_bound(item, ctx);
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

/// How the board catalog's row says a kind draws in the picture
/// (todo-canvas-picture-renderer.md §12): an element's type or a block's
/// flavour; none for a kind it does not list.
fn picture_of(kind: &str, block: bool) -> Option<&'static str> {
    if block {
        catalog::BLOCKS
            .iter()
            .find(|row| row.flavour == kind)
            .map(|row| row.picture)
    } else {
        catalog::ELEMENTS
            .iter()
            .find(|row| row.kind == kind)
            .map(|row| row.picture)
    }
}

fn element(item: &Item, ctx: &Ctx) -> Result<Vec<display::Item>, Refusal> {
    match (picture_of(&item.kind, false), item.kind.as_str()) {
        (Some("nothing"), _) => Ok(Vec::new()),
        (Some("itself"), "shape") => shape::draw(item, ctx),
        (Some("itself"), "brush" | "highlighter") => stroke::draw(item, ctx),
        (Some("itself"), "text") => text::draw(item, ctx),
        (Some("itself"), "connector") => connector::draw(item, ctx),
        (Some("itself"), "plane") => plane::draw(item, ctx),
        (Some("itself"), "chart") => chart::draw(item, ctx),
        (Some("itself"), "formula") => formula::draw(item, ctx),
        (Some("itself"), "solid") => solid::draw(item, ctx),
        (Some("itself"), "statistics") => statistics::draw(item, ctx),
        (_, other) => Err(Refusal::Unsupported(format!("{other} elements"))),
    }
}

/// A connector end's element as the router reads it: its box and turn. A
/// note's `xywh` is its laid-out box here (`note::measured`).
pub fn joined_bound(item: &Item) -> Result<([f64; 4], f64), Refusal> {
    let props = Props(item);
    Ok((props.xywh()?, props.number("rotate", 0.0)?))
}

fn block(item: &Item, ctx: &Ctx) -> Result<Vec<display::Item>, Refusal> {
    match (picture_of(&item.kind, true), item.kind.as_str()) {
        // The board's own page and surface are no items: a second one met
        // here is refused, as before the rows (review 2026-12-11).
        (_, other @ ("affine:page" | "affine:surface")) => {
            Err(Refusal::Unsupported(format!("{other} blocks")))
        }
        (Some("nothing"), _) => Ok(Vec::new()),
        (Some("itself"), "affine:image") => image::draw(item, ctx),
        (Some("itself"), "affine:note") => note::draw(item, ctx),
        (_, other) => Err(Refusal::Unsupported(format!("{other} blocks"))),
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
        size: font.size as f32,
        color,
        transform: matrix.transform(),
        snap: matrix.axis_aligned(),
        glyphs: glyphs
            .into_iter()
            .map(|glyph| PlacedGlyph {
                x: (start + f64::from(glyph.x)) as f32,
                y: (baseline + f64::from(glyph.y)) as f32,
                ..glyph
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

    /// Every kind a question's board holds draws itself, or nothing (a
    /// group), as its catalog row says (plan §12); a mind map, whose row is
    /// `refused`, is refused as a kind the renderer does not draw, and so is
    /// a stray second surface, though its row is `nothing`.
    #[test]
    fn kinds_draw_as_their_catalog_rows_say() {
        for row in catalog::ELEMENTS {
            let want = match (row.boards.contains(&"question"), row.kind) {
                (true, "group") => "nothing",
                (true, _) => "itself",
                (false, _) => "refused",
            };
            assert_eq!(picture_of(row.kind, false), Some(want), "{}", row.kind);
        }
        assert_eq!(picture_of("affine:image", true), Some("itself"));
        assert_eq!(picture_of("affine:note", true), Some("itself"));
        assert_eq!(
            picture_of("affine:embed-capy-material", true),
            Some("refused")
        );
        assert_eq!(picture_of("unicorn", false), None);

        let fonts = Fonts::load().unwrap();
        let read = Read {
            area: [0.0, 0.0],
            items: Vec::new(),
            layers: Vec::new(),
        };
        let images = std::collections::HashMap::<String, Vec<u8>>::new();
        let ctx = Ctx::new(&read, &fonts, &images, HashMap::new()).unwrap();
        let item = |kind: &str| Item {
            id: "x".into(),
            kind: kind.into(),
            block: false,
            props: Default::default(),
            locked: false,
            index: "a0".into(),
            groups: Vec::new(),
        };
        assert!(element(&item("group"), &ctx).unwrap().is_empty());
        let block = Item {
            block: true,
            ..item("affine:surface")
        };
        assert!(matches!(
            super::block(&block, &ctx),
            Err(Refusal::Unsupported(what)) if what == "affine:surface blocks"
        ));
        assert!(matches!(
            element(&item("mindmap"), &ctx),
            Err(Refusal::Unsupported(what)) if what == "mindmap elements"
        ));
    }
}
