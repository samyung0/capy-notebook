//! The display list a board turns into before it is painted, modelled on
//! BetterOffice's drawing list (`vsdx-render`): paths, glyph runs, images,
//! clips and layers, each in device pixels of the picture (its transform
//! carries Done's frame and scale).

use tiny_skia::{Color, FillRule, Path, Rect, Stroke, Transform};

pub use crate::dash::Dash;
use crate::fonts::Face;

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
    /// A stroke: width, cap, join and miter limit in `stroke` (its own dash
    /// unset), the dashes in `dash`, in the path's own units (the transform
    /// scales them, as a canvas does).
    Stroke {
        path: Path,
        color: Color,
        stroke: Stroke,
        dash: Option<Dash>,
        transform: Transform,
    },
    Glyphs(GlyphRun),
    /// A picture's pixels drawn into `rect` (device pixels) as a canvas
    /// draws an axis-aligned `drawImage` ([crate::bitmap]).
    Image {
        picture: Picture,
        rect: Rect,
    },
    /// A picture's pixels drawn into `rect` under `transform` (from the
    /// rect's units to device pixels), edges anti-aliased as a canvas draws
    /// a turned `drawImage`: a picture in a turned note.
    TurnedImage {
        picture: Picture,
        rect: Rect,
        transform: Transform,
    },
    /// `items` painted on a white sheet `width` by `height` pixels (in its
    /// own pixels), then the sheet drawn into `rect` (device pixels) as a
    /// canvas draws an axis-aligned `drawImage`: a note's html2canvas copy.
    Capture {
        width: u32,
        height: u32,
        rect: Rect,
        items: Vec<Item>,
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

/// A picture's file, decoded only when it is painted and dropped once drawn
/// ([crate::paint]), so a board's pictures are held one at a time, never
/// all at once (ten at 2400 px held 22 MiB each: todo-collab-memory.md,
/// Trimmed).
#[derive(Clone, Debug)]
pub struct Picture {
    /// Its `sourceId` in the board's [crate::ImageSource].
    pub source: String,
    /// What paints in its place when the source has no file for it or the
    /// decoders can't read it: Done's placeholder for a board's picture;
    /// none for a note's, whose layout read it already.
    pub missing: Vec<Item>,
}

/// Shaped glyphs of one size and colour, each in its own face (a text's
/// fallback faces among them).
#[derive(Clone, Debug)]
pub struct GlyphRun {
    /// Font size, in the units of `transform`'s source (CSS pixels).
    pub size: f32,
    pub color: Color,
    /// From the run's units to device pixels.
    pub transform: Transform,
    /// Whether glyph origins snap as a canvas places them on an unturned
    /// line: x to a quarter pixel, the baseline to a whole one.
    pub snap: bool,
    pub glyphs: Vec<PlacedGlyph>,
}

/// A glyph id of a face at its origin on the baseline, in the run's units.
/// The face carries its synthetic oblique (Chrome's skew of -1/4), or 0.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct PlacedGlyph {
    pub face: Face,
    pub id: u16,
    pub x: f32,
    pub y: f32,
}
