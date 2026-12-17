//! A question canvas's picture, drawn as the browser's Done draws it
//! (todo-canvas-picture-renderer.md; `drawingBoard.ts` `toImage`).
//!
//! [draw] runs in four steps, as BetterOffice's raster crates do:
//!
//! 1. [board] reads the board's Yjs document as BlockSuite does: the surface's
//!    elements and the blocks on the canvas, their stored props, z-order and
//!    locks, and the answer area.
//! 2. [kinds] lays each item out and turns it into a [display] list, in
//!    Done's frame and scale. One module per kind; a kind not ported yet is
//!    refused ([Refusal::Unsupported]), never drawn some other way.
//! 3. [paint] paints the list with tiny-skia.
//! 4. [encode] writes WebP: lossless up to 400 KiB, lossy at 0.75 past it,
//!    refusing a picture past 1 MiB.
//!
//! The crate is pure: no threads, files or network. Fonts load once
//! ([Fonts::load]); a board's pictures come in through [ImageSource].

mod bitmap;
pub mod board;
pub mod bounds;
use board_catalog as catalog;
mod characters;
mod colour;
mod colr;
mod conic;
mod dash;
pub mod display;
mod encode;
mod fonts;
mod freehand;
mod geometry;
mod gfx;
mod kinds;
mod paint;
mod text;

use std::collections::HashMap;

pub use fonts::{Face, FaceId, Fonts};
pub use kinds::solid::{valid_section, valid_solid_text, valid_surface};
pub use kinds::statistics::{invalid_stem_key, valid_statistics};
pub use paint::Copies;
pub use tiny_skia::Pixmap;

/// The picture: WebP and its size in pixels.
#[derive(Clone, Debug, PartialEq)]
pub struct Picture {
    pub webp: Vec<u8>,
    pub width: u32,
    pub height: u32,
}

/// A board's pictures (`affine:image` blocks) by their `sourceId`: the
/// stored file's bytes, PNG, JPEG, GIF or WebP.
pub trait ImageSource {
    fn image(&self, source_id: &str) -> Option<&[u8]>;
}

impl ImageSource for HashMap<String, Vec<u8>> {
    fn image(&self, source_id: &str) -> Option<&[u8]> {
        self.get(source_id).map(Vec::as_slice)
    }
}

/// Why a board has no picture. Anything the renderer cannot draw as Done
/// draws it is refused (plan §5a), never drawn some other way.
#[derive(Clone, Debug, PartialEq, thiserror::Error)]
pub enum Refusal {
    /// The document is not a board the editor would open.
    #[error("the board can't be read: {0}")]
    Board(String),
    /// A kind or feature the renderer does not draw yet.
    #[error("Capy can't draw {0} on a canvas picture yet")]
    Unsupported(String),
    /// A font family the board has no faces for.
    #[error("the font {0} has no faces on the server")]
    Font(String),
    /// A character a board may not hold ([drawable]): no face draws it, or
    /// it needs a layout the renderer does not do (right-to-left and complex
    /// scripts). The browser's toast says the same.
    #[error("Capy can't draw {0} on a canvas yet")]
    Character(char),
    /// A colour the renderer can't read.
    #[error("the colour {0:?} can't be drawn")]
    Colour(String),
    /// A font the store could not read or shape with.
    #[error("a server font failed: {0}")]
    Fonts(String),
    /// The finished picture past [encode::BYTES_MAX] even lossy (Epo
    /// 2026-12-11), its limit in whole MiB (Epo 2026-12-12).
    #[error(
        "the picture is {bytes} bytes, over the {} MiB a picture may be",
        encode::BYTES_MAX >> 20
    )]
    TooLarge { bytes: usize },
    /// The encoder failed.
    #[error("the picture could not be encoded: {0}")]
    Encode(String),
}

/// Whether a board may hold `c` (plan §5a): one of the code points
/// [characters::DRAWABLE] lists, the table the browser checks with too
/// (`boardCharacters.generated.ts`), both generated from the faces.
pub fn drawable(c: char) -> bool {
    let point = u32::from(c);
    let runs = characters::DRAWABLE;
    // The runs that start at or before `point`; it is held when the last of
    // them reaches it.
    let (mut lo, mut hi) = (0, runs.len() / 2);
    while lo < hi {
        let mid = usize::midpoint(lo, hi);
        if runs[2 * mid] <= point {
            lo = mid + 1;
        } else {
            hi = mid;
        }
    }
    lo > 0 && point <= runs[2 * lo - 1]
}

/// The first character of `text` a board may not hold, if any.
pub fn refused(text: &str) -> Option<char> {
    text.chars().find(|c| !drawable(*c))
}

/// The first of `ids` on `board` past its bounds ([bounds]), with its id;
/// a board the renderer cannot read is its refusal. Collab checks an agent's
/// write with it before the picture is drawn.
pub fn unbounded<T: yrs::ReadTxn>(
    board: &T,
    ids: &[String],
) -> Result<Option<(String, bounds::Bound)>, Refusal> {
    let read = board::read(board)?;
    for item in read.items.iter().filter(|item| ids.contains(&item.id)) {
        if let Err(bound) = bounds::check(item)? {
            return Ok(Some((item.id.clone(), bound)));
        }
    }
    Ok(None)
}

/// The board's picture, as Done stores it.
pub fn draw(board: &yrs::Doc, images: &dyn ImageSource, fonts: &Fonts) -> Result<Picture, Refusal> {
    encode::webp(render(board, images, fonts)?)
}

/// A placement preview covers the same area as Done at half the pixel density.
pub fn small_preview(
    board: &yrs::Doc,
    images: &dyn ImageSource,
    fonts: &Fonts,
) -> Result<Picture, Refusal> {
    encode::webp(render_frame(board, images, fonts, Copies::DRAW, true)?)
}

/// The picture before it is encoded: what the compare test reads.
pub fn render(
    board: &yrs::Doc,
    images: &dyn ImageSource,
    fonts: &Fonts,
) -> Result<Pixmap, Refusal> {
    render_with(board, images, fonts, Copies::DRAW)
}

/// [render] with notes' copies painted as `copies` says: the compare test
/// paints them in narrow bands against whole.
pub fn render_with(
    board: &yrs::Doc,
    images: &dyn ImageSource,
    fonts: &Fonts,
    copies: Copies,
) -> Result<Pixmap, Refusal> {
    render_frame(board, images, fonts, copies, false)
}

fn render_frame(
    board: &yrs::Doc,
    images: &dyn ImageSource,
    fonts: &Fonts,
    copies: Copies,
    small: bool,
) -> Result<Pixmap, Refusal> {
    use yrs::Transact;
    let read = board::read(&board.transact())?;
    let list = kinds::build(&read, images, fonts, small)?;
    paint::paint(&list, images, fonts, copies)
}
