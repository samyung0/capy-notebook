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
//! 4. [encode] writes lossless WebP, refusing a picture past 300 KiB.
//!
//! The crate is pure: no threads, files or network. Fonts load once
//! ([Fonts::load]); a board's pictures come in through [ImageSource].

pub mod board;
mod colour;
mod conic;
pub mod display;
mod encode;
mod fonts;
mod freehand;
mod geometry;
mod kinds;
mod paint;
mod text;

use std::collections::HashMap;

pub use fonts::Fonts;
pub use tiny_skia::Pixmap;

/// The picture: lossless WebP and its size in pixels.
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
    /// A character no server face covers.
    #[error("Capy can't draw {0} on a canvas yet")]
    Character(char),
    /// Text the renderer cannot lay out (right-to-left scripts).
    #[error("Capy can't draw {0} on a canvas yet: right-to-left text")]
    Script(char),
    /// A colour the renderer can't read.
    #[error("the colour {0:?} can't be drawn")]
    Colour(String),
    /// A picture whose file was not sent.
    #[error("the picture {0} was not sent with the board")]
    MissingImage(String),
    /// A picture the decoders can't read.
    #[error("the picture {id} can't be decoded: {reason}")]
    Image { id: String, reason: String },
    /// A font the store could not read or shape with.
    #[error("a server font failed: {0}")]
    Fonts(String),
    /// The finished picture past the 300 KiB the browser keeps to.
    #[error("the picture is {bytes} bytes, over the 307200 a picture may be")]
    TooLarge { bytes: usize },
    /// The encoder failed.
    #[error("the picture could not be encoded: {0}")]
    Encode(String),
}

/// The board's picture, as Done stores it.
pub fn draw(board: &yrs::Doc, images: &dyn ImageSource, fonts: &Fonts) -> Result<Picture, Refusal> {
    encode::webp(&render(board, images, fonts)?)
}

/// The picture before it is encoded: what the compare test reads.
pub fn render(
    board: &yrs::Doc,
    images: &dyn ImageSource,
    fonts: &Fonts,
) -> Result<Pixmap, Refusal> {
    use yrs::Transact;
    let read = board::read(&board.transact())?;
    let list = kinds::build(&read, images, fonts)?;
    paint::paint(&list, fonts)
}
