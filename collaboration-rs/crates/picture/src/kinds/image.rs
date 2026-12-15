//! Pictures (`affine:image` blocks), drawn as Done draws them
//! (`drawingBoard.ts` `blockImage`): the decoded file stretched over the
//! block's box, unturned, a GIF's first frame, a JPEG turned upright by its
//! EXIF orientation as an `<img>` is. A picture whose file the source cannot
//! give (its asset deleted, gone from the bucket) or whose file the decoders
//! can't read is Done's placeholder at its place (`missingImage`; Epo
//! 2026-12-10: a board never fails on a reference it cannot resolve;
//! 2026-12-11: uploads are not checked against these decoders). The file is
//! decoded when the picture is painted ([display::Picture]).

use std::io::Cursor;

use image::metadata::Orientation;
use image::{ColorType, DynamicImage, ImageDecoder, ImageReader, Limits, RgbaImage};
use tiny_skia::{IntSize, Pixmap, Rect};

use super::plane::canvas::{Baseline, Canvas};
use super::{Align, Ctx, Props};
use crate::board::Item;
use crate::geometry::Matrix;
use crate::text::Font;
use crate::{Refusal, catalog, colour, display};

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
    let missing = missing(ctx, place)?;
    let [x, y, w, h] = place.map(|n| n as f32);
    let Some(rect) = Rect::from_xywh(x, y, w, h) else {
        // A box with no area draws no file, but the placeholder still
        // paints for a file that can't be read.
        let readable = ctx
            .images
            .image(source)
            .is_some_and(|bytes| decode(bytes).is_ok());
        return Ok(if readable { Vec::new() } else { missing });
    };
    Ok(vec![display::Item::Image {
        picture: display::Picture {
            source: source.to_owned(),
            missing,
        },
        rect,
    }])
}

/// `missingImage` (Epo 2026-11-20, Q43), at `place` in device pixels: a
/// light box, a hairline one device unit wide inside its edge, and
/// [UNAVAILABLE] in its middle in the app's Google Sans Flex Soft at 500, 14
/// units, which `fillText`'s `maxWidth` squeezes to the box's width when
/// wider.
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
        let font = Font::new(
            ctx.fonts,
            "Google Sans Flex Soft",
            "500",
            false,
            14.0 * scale,
        )?;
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

/// A picture file's size upright (turned by its EXIF orientation), read
/// from its header alone; none for one whose header the decoders can't
/// read or whose side is past [SIDE_MAX], which [decode] refuses.
pub fn size(bytes: &[u8]) -> Option<(u32, u32)> {
    let reader = ImageReader::new(Cursor::new(bytes))
        .with_guessed_format()
        .ok()?;
    let mut decoder = reader.into_decoder().ok()?;
    let (width, height) = decoder.dimensions();
    if width > SIDE_MAX || height > SIDE_MAX {
        return None;
    }
    let turned = matches!(
        decoder.orientation().ok()?,
        Orientation::Rotate90
            | Orientation::Rotate270
            | Orientation::Rotate90FlipH
            | Orientation::Rotate270FlipH
    );
    Some(if turned {
        (height, width)
    } else {
        (width, height)
    })
}

/// A PNG, JPEG, GIF (its first frame) or WebP as premultiplied pixels.
pub fn decode(bytes: &[u8]) -> Result<Pixmap, String> {
    let Rgba8 {
        width,
        height,
        pixels,
        orientation,
        alpha,
    } = match png16(bytes) {
        Some(rows) => rows.map_err(|error| error.to_string())?,
        None => whole(bytes).map_err(|error| error.to_string())?,
    };
    let mut image = DynamicImage::ImageRgba8(
        RgbaImage::from_raw(width, height, pixels).ok_or("pixels that don't fit their size")?,
    );
    // Turned after the conversion, which is per pixel: the same pixels.
    image.apply_orientation(orientation);
    let rgba = image.into_rgba8();
    let (width, height) = rgba.dimensions();
    let mut data = rgba.into_raw();
    if alpha {
        for pixel in data.as_chunks_mut::<4>().0 {
            let alpha = u16::from(pixel[3]);
            for channel in &mut pixel[..3] {
                // Rounded as tiny-skia premultiplies.
                *channel = ((u16::from(*channel) * alpha + 127) / 255) as u8;
            }
        }
    }
    let size = IntSize::from_wh(width, height).ok_or("a picture with no pixels")?;
    Pixmap::from_vec(data, size).ok_or_else(|| "pixels that don't fit their size".to_owned())
}

/// A file's pixels as 8-bit RGBA before its orientation is applied.
struct Rgba8 {
    width: u32,
    height: u32,
    pixels: Vec<u8>,
    orientation: Orientation,
    /// The file carries alpha (a PNG's tRNS counts), so the pixels are
    /// premultiplied.
    alpha: bool,
}

/// Any file through `image`'s decoders, at most [DECODED_MAX] bytes.
fn whole(bytes: &[u8]) -> image::ImageResult<Rgba8> {
    let mut reader = ImageReader::new(Cursor::new(bytes)).with_guessed_format()?;
    let mut limits = Limits::default();
    limits.max_image_width = Some(SIDE_MAX);
    limits.max_image_height = Some(SIDE_MAX);
    limits.max_alloc = Some(DECODED_MAX);
    reader.limits(limits);
    let mut decoder = reader.into_decoder()?;
    let orientation = decoder.orientation()?;
    let (width, height) = decoder.dimensions();
    let alpha = decoder.color_type().has_alpha();
    Ok(Rgba8 {
        width,
        height,
        pixels: rgba8(decoder)?,
        orientation,
        alpha,
    })
}

/// A 16-bit PNG read a row at a time, each row narrowed as [rgba8] narrows
/// it, so the 8-bit pixels are the only picture-sized buffer: a 2400² RGBA16
/// file holds 22 MiB at once, not 44 (2026-12-16, the Linux picture child's
/// 100 MiB cap). An interlaced file's rows are laid where their pass puts
/// them. None for a file that is no PNG or not 16 bits a sample, which
/// [whole] decodes.
fn png16(bytes: &[u8]) -> Option<Result<Rgba8, png::DecodingError>> {
    const SIGNATURE: &[u8] = b"\x89PNG\r\n\x1a\n";
    if !bytes.starts_with(SIGNATURE) {
        return None;
    }
    let mut decoder = png::Decoder::new_with_limits(
        Cursor::new(bytes),
        png::Limits {
            bytes: DECODED_MAX as usize,
        },
    );
    // As `image` reads PNGs: low bit depths, palettes and tRNS expanded,
    // 16-bit samples kept.
    decoder.set_transformations(png::Transformations::EXPAND);
    let mut reader = match decoder.read_info() {
        Ok(reader) => reader,
        // `image` reads the header again and fails as it fails.
        Err(_) => return None,
    };
    let (colour, depth) = reader.output_color_type();
    if depth != png::BitDepth::Sixteen {
        return None;
    }
    Some((|| {
        let info = reader.info();
        let (width, height) = (info.width, info.height);
        if width > SIDE_MAX || height > SIDE_MAX {
            return Err(png::DecodingError::LimitsExceeded);
        }
        let orientation = info
            .exif_metadata
            .as_deref()
            .and_then(Orientation::from_exif_chunk)
            .unwrap_or(Orientation::NoTransforms);
        let channels = colour.samples();
        let stride = width as usize * 4;
        let mut pixels = vec![0; stride * height as usize];
        let mut narrowed = Vec::with_capacity(stride);
        let mut line = 0;
        while let Some(row) = reader.next_interlaced_row()? {
            narrowed.clear();
            for sample in row.data().as_chunks::<2>().0.chunks_exact(channels) {
                // `FromPrimitive<u16> for u8`, as [rgba8]: round(v × 255 / 65535).
                let c = |k: usize| ((u32::from(u16::from_be_bytes(sample[k])) + 128) / 257) as u8;
                narrowed.extend_from_slice(&match channels {
                    4 => [c(0), c(1), c(2), c(3)],
                    3 => [c(0), c(1), c(2), 255],
                    2 => [c(0), c(0), c(0), c(1)],
                    _ => [c(0), c(0), c(0), 255],
                });
            }
            match row.interlace() {
                png::InterlaceInfo::Adam7(pass) => {
                    png::expand_interlaced_row(&mut pixels, stride, &narrowed, pass, 32);
                }
                png::InterlaceInfo::Null(_) => {
                    pixels[line * stride..][..stride].copy_from_slice(&narrowed);
                    line += 1;
                }
            }
        }
        Ok(Rgba8 {
            width,
            height,
            pixels,
            orientation,
            alpha: matches!(
                colour,
                png::ColorType::Rgba | png::ColorType::GrayscaleAlpha
            ),
        })
    })())
}

/// The decoder's pixels as 8-bit RGBA, converted as `into_rgba8` converts
/// them, in the one buffer they are decoded into: a narrower pixel (RGB, grey)
/// is decoded at the buffer's end and widened forward, so no pixel is written
/// over before it is read. A 2400² JPEG holds 22 MiB at once, not 38. A
/// 16-bit PNG goes a row at a time ([png16]); other pixels, which no board's
/// file has, are converted as `image` converts them.
fn rgba8(decoder: impl ImageDecoder) -> image::ImageResult<Vec<u8>> {
    let colour = decoder.color_type();
    if !matches!(
        colour,
        ColorType::Rgba8 | ColorType::Rgb8 | ColorType::L8 | ColorType::La8
    ) {
        return Ok(DynamicImage::from_decoder(decoder)?.into_rgba8().into_raw());
    }
    let (width, height) = decoder.dimensions();
    let pixels = width as usize * height as usize;
    let channels = usize::from(colour.channel_count());
    let length = pixels * 4;
    let at = length - pixels * channels;
    let mut data = vec![0; length];
    decoder.read_image(&mut data[at..])?;
    if channels == 4 {
        return Ok(data);
    }
    // Read the whole pixel before writing, since the last few overlap.
    for i in 0..pixels {
        let from = at + i * channels;
        let c = &data[from..from + channels];
        let pixel = match channels {
            4 => [c[0], c[1], c[2], c[3]],
            3 => [c[0], c[1], c[2], 255],
            2 => [c[0], c[0], c[0], c[1]],
            _ => [c[0], c[0], c[0], 255],
        };
        data[4 * i..4 * i + 4].copy_from_slice(&pixel);
    }
    Ok(data)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A picture's size is read from its header; a file that is no picture
    /// has none, nor one past the side a board's pictures keep to.
    #[test]
    fn sizes_are_read_from_the_header() {
        let png = |width: u32, height: u32| {
            let mut png = Vec::new();
            image::GrayImage::new(width, height)
                .write_to(&mut Cursor::new(&mut png), image::ImageFormat::Png)
                .unwrap();
            png
        };
        assert_eq!(size(&png(30, 20)), Some((30, 20)));
        assert_eq!(size(b"not a picture"), None);
        assert_eq!(size(&png(SIDE_MAX + 1, 1)), None);
    }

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

    /// Every 8- and 16-bit layout a PNG or JPEG decodes to converts in its
    /// own buffer to the pixels `into_rgba8` gives.
    #[test]
    fn pixels_convert_as_into_rgba8() {
        use image::ImageEncoder;
        use image::codecs::png::PngEncoder;
        fn decoder(bytes: &[u8]) -> impl ImageDecoder + '_ {
            ImageReader::new(Cursor::new(bytes))
                .with_guessed_format()
                .unwrap()
                .into_decoder()
                .unwrap()
        }
        let (width, height) = (7, 5);
        let mut files = Vec::new();
        for colour in [
            image::ExtendedColorType::L8,
            image::ExtendedColorType::La8,
            image::ExtendedColorType::Rgb8,
            image::ExtendedColorType::Rgba8,
            image::ExtendedColorType::L16,
            image::ExtendedColorType::La16,
            image::ExtendedColorType::Rgb16,
            image::ExtendedColorType::Rgba16,
        ] {
            let samples: Vec<u8> = (0..width * height * u32::from(colour.bits_per_pixel()) / 8)
                .map(|i| (i.wrapping_mul(2_654_435_761) >> 13) as u8)
                .collect();
            let mut png = Vec::new();
            PngEncoder::new(&mut png)
                .write_image(&samples, width, height, colour)
                .unwrap();
            files.push(png);
        }
        let mut jpeg = Vec::new();
        image::RgbImage::from_fn(width, height, |x, y| {
            image::Rgb([x as u8 * 30, y as u8 * 50, 7])
        })
        .write_to(&mut Cursor::new(&mut jpeg), image::ImageFormat::Jpeg)
        .unwrap();
        files.push(jpeg);
        for file in &files {
            let expected = DynamicImage::from_decoder(decoder(file))
                .unwrap()
                .into_rgba8();
            assert_eq!(rgba8(decoder(file)).unwrap(), expected.into_raw());
        }
    }

    /// A 16-bit PNG read a row at a time gives what `image` gives reading it
    /// whole: every 16-bit layout, a tRNS, an interlaced file and an EXIF
    /// orientation. An 8-bit PNG is left to [whole].
    #[test]
    fn sixteen_bit_pngs_read_by_rows_as_whole() {
        use image::ImageEncoder;
        use image::codecs::png::PngEncoder;
        let (width, height) = (7, 5);
        let encoded = |colour: image::ExtendedColorType| {
            let samples: Vec<u8> = (0..width * height * u32::from(colour.bits_per_pixel()) / 8)
                .map(|i| (i.wrapping_mul(2_654_435_761) >> 13) as u8)
                .collect();
            let mut png = Vec::new();
            PngEncoder::new(&mut png)
                .write_image(&samples, width, height, colour)
                .unwrap();
            png
        };
        let mut files: Vec<Vec<u8>> = [
            image::ExtendedColorType::L16,
            image::ExtendedColorType::La16,
            image::ExtendedColorType::Rgb16,
            image::ExtendedColorType::Rgba16,
        ]
        .into_iter()
        .map(encoded)
        .collect();
        files.extend([
            include_bytes!("../../fixtures/sixteen-adam7.png").to_vec(),
            include_bytes!("../../fixtures/sixteen-trns.png").to_vec(),
            include_bytes!("../../fixtures/sixteen-turned.png").to_vec(),
        ]);
        for file in &files {
            let rows = png16(file).unwrap().unwrap();
            let whole = whole(file).unwrap();
            assert_eq!(
                (rows.width, rows.height, rows.orientation, rows.alpha),
                (whole.width, whole.height, whole.orientation, whole.alpha)
            );
            assert_eq!(rows.pixels, whole.pixels);
        }
        let turned = &files[files.len() - 1];
        assert_eq!(
            png16(turned).unwrap().unwrap().orientation,
            Orientation::Rotate90
        );
        assert!(png16(&encoded(image::ExtendedColorType::Rgba8)).is_none());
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
        use std::collections::HashMap;

        use crate::board::Read;
        let fonts = crate::Fonts::load().unwrap();
        let images: HashMap<String, Vec<u8>> = HashMap::new();
        let read = Read {
            area: [0.0, 0.0],
            items: Vec::new(),
            layers: Vec::new(),
        };
        let ctx = Ctx::new(&read, &fonts, &images, HashMap::new()).unwrap();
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
    /// is refused by the decoder (and drawn as missing), at it is drawn.
    /// Fails if the limit is the decoder's own.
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
