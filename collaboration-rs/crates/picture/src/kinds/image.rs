//! Pictures (`affine:image` blocks), drawn as Done draws them
//! (`drawingBoard.ts` `blockImage`): the decoded file stretched over the
//! block's box, unturned, a GIF's first frame, a JPEG turned upright by its
//! EXIF orientation as an `<img>` is. A picture whose file the source cannot
//! give (its asset deleted, gone from the bucket) or whose file the decoders
//! can't read is Done's placeholder at its place (`missingImage`; Epo
//! 2026-12-10: a board never fails on a reference it cannot resolve;
//! 2026-12-11: uploads are not checked against these decoders).

use std::cell::RefCell;
use std::collections::HashMap;
use std::io::Cursor;
use std::sync::Arc;

use image::{DynamicImage, ImageDecoder, ImageReader, Limits};
use tiny_skia::{IntSize, Pixmap, Rect};

use super::plane::canvas::{Baseline, Canvas};
use super::{Align, Ctx, Props};
use crate::board::Item;
use crate::geometry::Matrix;
use crate::text::Font;
use crate::{ImageSource, Refusal, catalog, colour, display};

/// The largest side a picture may have: every picture on a board is fitted
/// within the shared `IMAGE_MAX_SIDE` (the browser's `fitImage`, the
/// gateway's `imagecheck`), so a file of 1 MiB claiming more is refused
/// before it is unpacked.
const SIDE_MAX: u32 = catalog::limits::IMAGE_MAX_SIDE as u32;
/// The most a decode of such a picture allocates: a 16-bit RGBA PNG, the
/// widest of the four formats' decodes, at 8 bytes a pixel.
const DECODED_MAX: u64 = SIDE_MAX as u64 * SIDE_MAX as u64 * 8;

/// The placeholder's words, the app's `drawing_board_image_unavailable` in
/// English.
const UNAVAILABLE: &str = "Image not available";

pub fn draw(item: &Item, ctx: &Ctx) -> Result<Vec<display::Item>, Refusal> {
    let p = Props(item);
    let [x, y, w, h] = p.xywh()?;
    let source = p.string("sourceId", "")?;
    let frame = ctx.frame;
    let place = [
        (x - frame.bound[0]) * frame.scale,
        (y - frame.bound[1]) * frame.scale,
        w * frame.scale,
        h * frame.scale,
    ];
    let Some(pixels) = ctx.images.pixels(source) else {
        return missing(ctx, place);
    };
    let [x, y, w, h] = place.map(|n| n as f32);
    Ok(Rect::from_xywh(x, y, w, h)
        .map(|rect| display::Item::Image {
            pixels: Arc::new(pixels),
            rect,
        })
        .into_iter()
        .collect())
}

/// A board's pictures as the kinds read them: a picture with no file, or
/// whose file the decoders can't read, is none, drawn as missing.
pub struct Pictures<'a> {
    source: &'a dyn ImageSource,
    /// Whether each file asked for through [ImageSource] decodes.
    readable: RefCell<HashMap<String, bool>>,
}

impl<'a> Pictures<'a> {
    pub fn new(source: &'a dyn ImageSource) -> Pictures<'a> {
        Pictures {
            source,
            readable: RefCell::new(HashMap::new()),
        }
    }

    /// The picture's pixels, decoded; None draws the placeholder.
    pub fn pixels(&self, source: &str) -> Option<Pixmap> {
        decode(self.source.image(source)?).ok()
    }
}

/// A note lays its pictures out from their files and decodes them itself:
/// it is handed only a file that decodes, checked once.
impl ImageSource for Pictures<'_> {
    fn image(&self, source_id: &str) -> Option<&[u8]> {
        let bytes = self.source.image(source_id)?;
        let readable = *self
            .readable
            .borrow_mut()
            .entry(source_id.to_owned())
            .or_insert_with(|| decode(bytes).is_ok());
        readable.then_some(bytes)
    }
}

/// `missingImage` (Epo 2026-11-20, Q43), at `place` in device pixels: a
/// light box, a hairline one device unit wide inside its edge, and
/// [UNAVAILABLE] in its middle in the app's Fustat at 500, 14 units, which
/// `fillText`'s `maxWidth` squeezes to the box's width when wider.
fn missing(ctx: &Ctx, [x, y, w, h]: [f64; 4]) -> Result<Vec<display::Item>, Refusal> {
    let scale = ctx.frame.scale;
    let mut c = Canvas::new(ctx.fonts, Matrix::IDENTITY);
    c.pen.fill = colour::parse("#f4f4f4")?;
    c.fill_rect(x, y, w, h);
    c.pen.stroke = colour::parse("rgba(0, 0, 0, 0.12)")?;
    c.set_line_width(scale);
    c.stroke_rect(x + scale / 2.0, y + scale / 2.0, w - scale, h - scale);
    // A maxWidth that is not above zero draws no text.
    if w > 0.0 {
        c.pen.fill = colour::parse("#5c5c5c")?;
        let font = Font::new(ctx.fonts, "Fustat Variable", "500", false, 14.0 * scale)?;
        let (cx, cy) = (x + w / 2.0, y + h / 2.0);
        let width = font.width(UNAVAILABLE)?;
        if width > w {
            // Blink scales the run by maxWidth / its width, from where the
            // centred maxWidth starts.
            let squeeze = w / width;
            c.matrix = Matrix {
                a: squeeze,
                e: cx * (1.0 - squeeze),
                ..Matrix::IDENTITY
            };
        }
        c.fill_text(&font, UNAVAILABLE, cx, cy, Align::Center, Baseline::Middle)?;
    }
    Ok(c.items)
}

/// A PNG, JPEG, GIF (its first frame) or WebP as premultiplied pixels.
pub fn decode(bytes: &[u8]) -> Result<Pixmap, String> {
    let mut reader = ImageReader::new(Cursor::new(bytes))
        .with_guessed_format()
        .map_err(|error| error.to_string())?;
    let mut limits = Limits::default();
    limits.max_image_width = Some(SIDE_MAX);
    limits.max_image_height = Some(SIDE_MAX);
    limits.max_alloc = Some(DECODED_MAX);
    reader.limits(limits);
    let mut decoder = reader.into_decoder().map_err(|error| error.to_string())?;
    let orientation = decoder.orientation().map_err(|error| error.to_string())?;
    let mut image = DynamicImage::from_decoder(decoder).map_err(|error| error.to_string())?;
    image.apply_orientation(orientation);
    let rgba = image.into_rgba8();
    let (width, height) = rgba.dimensions();
    let mut data = rgba.into_raw();
    for pixel in data.as_chunks_mut::<4>().0 {
        let alpha = u16::from(pixel[3]);
        for channel in &mut pixel[..3] {
            // Rounded as tiny-skia premultiplies.
            *channel = ((u16::from(*channel) * alpha + 127) / 255) as u8;
        }
    }
    let size = IntSize::from_wh(width, height).ok_or("a picture with no pixels")?;
    Pixmap::from_vec(data, size).ok_or_else(|| "pixels that don't fit their size".to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decodes_a_png_premultiplied() {
        let mut png = Vec::new();
        let pixels =
            image::RgbaImage::from_raw(2, 1, vec![255, 0, 0, 255, 0, 0, 255, 128]).unwrap();
        pixels
            .write_to(&mut Cursor::new(&mut png), image::ImageFormat::Png)
            .unwrap();
        let decoded = decode(&png).unwrap();
        assert_eq!((decoded.width(), decoded.height()), (2, 1));
        assert_eq!(decoded.data(), &[255, 0, 0, 255, 0, 0, 128, 128]);
        assert!(decode(b"not a picture").is_err());
    }

    /// Done draws a GIF's first frame, whatever frame the page shows (plan
    /// §5a): a red frame then a blue one decodes red.
    #[test]
    fn decodes_a_gifs_first_frame() {
        use image::codecs::gif::GifEncoder;
        use image::{Delay, Frame, RgbaImage};
        let frame = |colour: [u8; 4]| {
            Frame::from_parts(
                RgbaImage::from_pixel(2, 2, image::Rgba(colour)),
                0,
                0,
                Delay::from_numer_denom_ms(100, 1),
            )
        };
        let mut gif = Vec::new();
        {
            let mut encoder = GifEncoder::new(&mut gif);
            encoder
                .encode_frames([frame([255, 0, 0, 255]), frame([0, 0, 255, 255])])
                .unwrap();
        }
        let decoded = decode(&gif).unwrap();
        assert_eq!((decoded.width(), decoded.height()), (2, 2));
        assert_eq!(&decoded.data()[..4], &[255, 0, 0, 255]);
    }

    /// The placeholder's words are the app's English message.
    #[test]
    fn the_placeholder_says_what_the_app_says() {
        let path = concat!(env!("CARGO_MANIFEST_DIR"), "/../../../messages/en.json");
        let messages: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
        assert_eq!(messages["drawing_board_image_unavailable"], UNAVAILABLE);
    }

    /// A picture whose file the source cannot give draws Done's placeholder
    /// in its place, never a refusal (Epo 2026-12-10): the light box, its
    /// hairline and the words, squeezed into a box narrower than they are.
    #[test]
    fn a_missing_picture_draws_the_placeholder() {
        use crate::board::Read;
        use crate::kinds::Frame;
        let fonts = crate::Fonts::load().unwrap();
        let images: HashMap<String, Vec<u8>> = HashMap::new();
        let read = Read {
            area: [0.0, 0.0],
            items: Vec::new(),
            layers: Vec::new(),
        };
        let ctx = Ctx {
            frame: Frame::of([0.0, 0.0]),
            fonts: &fonts,
            images: &Pictures::new(&images),
            read: &read,
        };
        let scale = ctx.frame.scale;
        for (w, squeezed) in [(400.0, false), (40.0, true)] {
            let items = missing(&ctx, [10.0, 20.0, w * scale, 100.0 * scale]).unwrap();
            let [fill, edge, words] = items.as_slice() else {
                panic!("{items:?}");
            };
            assert!(matches!(fill, display::Item::Fill { color, .. }
                if color.to_color_u8() == tiny_skia::ColorU8::from_rgba(0xf4, 0xf4, 0xf4, 255)));
            assert!(matches!(edge, display::Item::Stroke { stroke, .. }
                if (stroke.width - scale as f32).abs() < 1e-6));
            let display::Item::Glyphs(run) = words else {
                panic!("{words:?}");
            };
            assert_eq!(run.glyphs.len(), UNAVAILABLE.len());
            assert_eq!(run.size, (14.0 * scale) as f32);
            assert_eq!(run.transform.sx < 1.0, squeezed);
        }
    }

    /// A picture's sides stop at the shared IMAGE_MAX_SIDE: one pixel past it
    /// is refused, at it is drawn. Fails if the limit is the decoder's own.
    #[test]
    fn a_picture_past_the_shared_side_is_refused() {
        let png = |width: u32| {
            let mut png = Vec::new();
            image::GrayImage::new(width, 1)
                .write_to(&mut Cursor::new(&mut png), image::ImageFormat::Png)
                .unwrap();
            png
        };
        assert_eq!(SIDE_MAX, 2400);
        assert!(decode(&png(SIDE_MAX)).is_ok());
        assert!(decode(&png(SIDE_MAX + 1)).is_err());
    }
}
