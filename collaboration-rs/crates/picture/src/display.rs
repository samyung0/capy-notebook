//! The display list a board turns into before it is painted, modelled on
//! BetterOffice's drawing list (`vsdx-render`): paths, glyph runs, images,
//! clips and layers, each in device pixels of the picture (its transform
//! carries Done's frame and scale).

use std::sync::Arc;

use ooxml_text::FontId;
use tiny_skia::{Color, FillRule, Path, Pixmap, Rect, Stroke, Transform};

#[derive(Clone, Debug)]
pub struct DisplayList {
    pub width: u32,
    pub height: u32,
    /// Painted over the background in order.
    pub background: Color,
    pub items: Vec<Item>,
}

#[derive(Clone, Debug)]
pub enum Item {
    Fill {
        path: Path,
        color: Color,
        rule: FillRule,
        transform: Transform,
    },
    /// A stroke: width, cap, join, miter limit and dash in `stroke`, in the
    /// path's own units (the transform scales them, as a canvas does).
    Stroke {
        path: Path,
        color: Color,
        stroke: Stroke,
        transform: Transform,
    },
    Glyphs(GlyphRun),
    /// Decoded pixels drawn into `rect` (device pixels), unsmoothed edges as
    /// a canvas draws an axis-aligned `drawImage`, bilinear inside.
    Image {
        pixels: Arc<Pixmap>,
        rect: Rect,
    },
    /// Decoded pixels drawn into `rect` under `transform` (from the rect's
    /// units to device pixels), bilinear, edges anti-aliased as a canvas
    /// draws a turned `drawImage`: a picture in a turned note.
    TurnedImage {
        pixels: Arc<Pixmap>,
        rect: Rect,
        transform: Transform,
    },
    /// What `items` paint, inside `rect` (device pixels) only.
    Clip {
        rect: Rect,
        items: Vec<Item>,
    },
    /// What `items` paint, inside `path` (device pixels) only, anti-aliased
    /// as a canvas's `clip()`: a card turned off a right angle.
    ClipPath {
        path: Path,
        items: Vec<Item>,
    },
    /// `items` painted on a sheet of their own, then laid on at `alpha`: a
    /// canvas layer of Done's, and the question's faded parts.
    Layer {
        alpha: f32,
        items: Vec<Item>,
    },
}

/// Shaped glyphs of one face, size and colour.
#[derive(Clone, Debug)]
pub struct GlyphRun {
    pub face: FontId,
    /// Font size, in the units of `transform`'s source (CSS pixels).
    pub size: f32,
    pub color: Color,
    /// The synthetic oblique of a face without italics (Chrome's skew of
    /// -1/4), or 0.
    pub skew: f32,
    /// From the run's units to device pixels.
    pub transform: Transform,
    /// Whether glyph origins snap as a canvas places them on an unturned
    /// line: x to a quarter pixel, the baseline to a whole one.
    pub snap: bool,
    pub glyphs: Vec<PlacedGlyph>,
}

/// A glyph id at its origin on the baseline, in the run's units.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct PlacedGlyph {
    pub id: u16,
    pub x: f32,
    pub y: f32,
}
