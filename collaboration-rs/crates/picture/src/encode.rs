//! The picture as WebP (Epo 2026-12-11): lossless (`image-webp`, pure Rust)
//! while it is at most [LOSSLESS_MAX], which keeps a board of lines and flat
//! fills exact; past that lossy at Done's quality 0.75 through libwebp (built
//! from its sources by `libwebp-sys`); past [BYTES_MAX] it is refused naming
//! its size, with no further step. Done's own picture in the browser keeps
//! its 300 KiB rule (`fitImage.ts`).

use image_webp::{ColorType, WebPEncoder};
use tiny_skia::Pixmap;

use crate::{Picture, Refusal, catalog};

/// The most a lossless picture may be before it is written lossy (Epo:
/// "if larger than lets say 500kB or 400kB start compressing"; the lower,
/// for storage).
pub const LOSSLESS_MAX: usize = 400 * 1024;
/// The most a picture the server draws may be (`DRAWN_PICTURE_MAX`, Go's
/// `fieldlimits.DrawnPictureBytes`, which every read of a stored canvas
/// picture keeps to).
pub const BYTES_MAX: usize = catalog::limits::DRAWN_PICTURE_MAX as usize;
// The refusal says it in whole MiB.
const _: () = assert!(BYTES_MAX.is_multiple_of(1 << 20));
/// Done's WebP quality, 0.75 (`fitImage.ts`), on libwebp's 0 to 100.
const QUALITY: f32 = 75.0;

pub fn webp(pixmap: Pixmap) -> Result<Picture, Refusal> {
    within(pixmap, LOSSLESS_MAX, BYTES_MAX)
}

/// [webp] with its two sizes given.
fn within(pixmap: Pixmap, lossless_max: usize, bytes_max: usize) -> Result<Picture, Refusal> {
    let (width, height) = (pixmap.width(), pixmap.height());
    let rgb = rgb(pixmap);
    let mut webp = lossless(&rgb, width, height)?;
    if webp.len() > lossless_max {
        webp = lossy(&rgb, width, height)?;
    }
    if webp.len() > bytes_max {
        return Err(Refusal::TooLarge { bytes: webp.len() });
    }
    Ok(Picture {
        webp,
        width,
        height,
    })
}

/// The picture is drawn on white, so every pixel is opaque: RGB, written
/// over the pixmap's own pixels (each pixel's three before the next is read).
fn rgb(pixmap: Pixmap) -> Vec<u8> {
    let count = pixmap.pixels().len();
    let mut data = pixmap.take();
    for i in 0..count {
        let [r, g, b, a] = [
            data[4 * i],
            data[4 * i + 1],
            data[4 * i + 2],
            data[4 * i + 3],
        ];
        // A pixmap's pixels are premultiplied, each channel within its alpha.
        let color = tiny_skia::PremultipliedColorU8::from_rgba(r, g, b, a)
            .map_or(tiny_skia::ColorU8::from_rgba(r, g, b, a), |pixel| {
                pixel.demultiply()
            });
        data[3 * i..3 * i + 3].copy_from_slice(&[color.red(), color.green(), color.blue()]);
    }
    data.truncate(3 * count);
    data
}

fn lossless(rgb: &[u8], width: u32, height: u32) -> Result<Vec<u8>, Refusal> {
    let mut webp = Vec::new();
    WebPEncoder::new(&mut webp)
        .encode(rgb, width, height, ColorType::Rgb8)
        .map_err(|error| Refusal::Encode(error.to_string()))?;
    Ok(webp)
}

/// libwebp's simple encoder (`WebPEncodeRGB`, its default preset) at
/// [QUALITY].
#[allow(unsafe_code)]
fn lossy(rgb: &[u8], width: u32, height: u32) -> Result<Vec<u8>, Refusal> {
    let side = |n: u32| i32::try_from(n).map_err(|_| Refusal::Encode(format!("a side of {n}")));
    let (w, h, stride) = (side(width)?, side(height)?, side(width.saturating_mul(3))?);
    if rgb.len() != width as usize * height as usize * 3 {
        return Err(Refusal::Encode("pixels that don't fit their size".into()));
    }
    let mut out: *mut u8 = std::ptr::null_mut();
    // SAFETY: `rgb` holds `h` rows of `stride` bytes, which libwebp only
    // reads; it sets `out` to a buffer of the size it answers (null and 0 when
    // it fails), which is copied before libwebp's own free releases it.
    let webp = unsafe {
        let size = libwebp_sys::WebPEncodeRGB(rgb.as_ptr(), w, h, stride, QUALITY, &mut out);
        let webp =
            (!out.is_null() && size > 0).then(|| std::slice::from_raw_parts(out, size).to_vec());
        libwebp_sys::WebPFree(out.cast());
        webp
    };
    webp.ok_or_else(|| Refusal::Encode("libwebp wrote no picture".into()))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A picture whose every pixel `colour` picks.
    fn pixmap(width: u32, height: u32, colour: impl Fn(u32, u32) -> [u8; 3]) -> Pixmap {
        let mut pixmap = Pixmap::new(width, height).unwrap();
        for (i, pixel) in pixmap
            .data_mut()
            .as_chunks_mut::<4>()
            .0
            .iter_mut()
            .enumerate()
        {
            let [r, g, b] = colour(i as u32 % width, i as u32 / width);
            *pixel = [r, g, b, 255];
        }
        pixmap
    }

    /// The WebP's first chunk: `VP8L` lossless, `VP8 ` lossy.
    fn chunk(webp: &[u8]) -> &[u8] {
        assert_eq!((&webp[..4], &webp[8..12]), (&b"RIFF"[..], &b"WEBP"[..]));
        &webp[12..16]
    }

    /// Noise at `amplitude` around a smooth sweep, as a photograph's grain is.
    fn grain(amplitude: u32) -> impl Fn(u32, u32) -> [u8; 3] {
        move |x, y| {
            let mut seed =
                (x.wrapping_mul(73_856_093) ^ y.wrapping_mul(19_349_663)).wrapping_add(1);
            let mut channel = |base: u32| {
                seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
                (base + (seed >> 24) % (2 * amplitude + 1))
                    .saturating_sub(amplitude)
                    .min(255) as u8
            };
            [channel(x % 256), channel(y % 256), channel((x + y) % 256)]
        }
    }

    /// A board of lines and flat fills stays lossless; one past the lossless
    /// size is written lossy at 0.75; one past the cap even lossy is refused
    /// naming its size (here at 2 and 6 KiB, on 64 × 64). Fails if any step
    /// is skipped.
    #[test]
    fn lossless_then_lossy_then_refused() {
        let (small, cap) = (2 << 10, 6 << 10);
        let flat = within(
            pixmap(64, 64, |x, _| if x % 16 < 2 { [0; 3] } else { [255; 3] }),
            small,
            cap,
        )
        .unwrap();
        assert_eq!((flat.width, flat.height), (64, 64));
        assert_eq!(chunk(&flat.webp), b"VP8L");

        let photo = pixmap(64, 64, grain(24));
        assert!(lossless(&rgb(photo.clone()), 64, 64).unwrap().len() > small);
        let lossy = within(photo, small, cap).unwrap();
        assert_eq!(chunk(&lossy.webp), b"VP8 ");
        assert!(lossy.webp.len() <= cap);

        let noise = pixmap(128, 128, grain(128));
        assert!(
            matches!(within(noise, small, cap), Err(Refusal::TooLarge { bytes }) if bytes > cap)
        );
    }

    /// Epo's figures (2026-12-11): lossless up to 400 KiB, refused past
    /// 1 MiB, the limit Go reads stored pictures within.
    #[test]
    fn the_sizes_are_epos() {
        assert_eq!((LOSSLESS_MAX, BYTES_MAX), (400 * 1024, 1024 * 1024));
    }

    /// The encoder's sizes for each picture in `PICTURE_SIZES` (the PNGs the
    /// compare test writes with `PICTURE_OUT=<dir>`, or any picture of a
    /// board): lossless, lossy at 0.75 and what is stored. A measurement:
    ///
    /// ```sh
    /// PICTURE_SIZES=<dir> cargo test --release -p picture encoded_sizes -- --ignored --nocapture
    /// ```
    #[test]
    #[ignore = "a measurement, run by hand"]
    fn encoded_sizes() {
        let dir = std::env::var("PICTURE_SIZES").expect("PICTURE_SIZES=<dir>");
        let mut found: Vec<_> = std::fs::read_dir(dir)
            .unwrap()
            .map(|entry| entry.unwrap().path())
            .filter(|path| path.extension().is_some_and(|ext| ext == "png"))
            .collect();
        found.sort();
        for path in found {
            let image = image::open(&path).unwrap().into_rgb8();
            let (width, height) = image.dimensions();
            let rgb = image.into_raw();
            let pixmap = pixmap(width, height, |x, y| {
                let at = 3 * (y * width + x) as usize;
                [rgb[at], rgb[at + 1], rgb[at + 2]]
            });
            let stored = match webp(pixmap) {
                Ok(picture) => format!(
                    "{} {}",
                    picture.webp.len(),
                    String::from_utf8_lossy(chunk(&picture.webp))
                ),
                Err(refusal) => refusal.to_string(),
            };
            println!(
                "{}: {width}×{height}, lossless {}, lossy 0.75 {}, stored {stored}",
                path.file_stem().unwrap().to_string_lossy(),
                lossless(&rgb, width, height).unwrap().len(),
                lossy(&rgb, width, height).unwrap().len(),
            );
        }
    }
}
