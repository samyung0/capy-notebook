//! The picture as lossless WebP (`image-webp`, pure Rust). Past 300 KiB it is
//! refused naming its size, as the browser fails past quality 0.4 rather
//! than shrink (`fitImage.ts`).

use image_webp::{ColorType, WebPEncoder};
use tiny_skia::Pixmap;

use crate::{Picture, Refusal};

/// `IMAGE_BYTES_MAX` in `drawingBoard.ts`.
pub const BYTES_MAX: usize = 300 * 1024;

pub fn webp(pixmap: &Pixmap) -> Result<Picture, Refusal> {
    // The picture is drawn on white, so every pixel is opaque: RGB.
    let rgb: Vec<u8> = pixmap
        .pixels()
        .iter()
        .flat_map(|pixel| {
            let color = pixel.demultiply();
            [color.red(), color.green(), color.blue()]
        })
        .collect();
    let mut webp = Vec::new();
    WebPEncoder::new(&mut webp)
        .encode(&rgb, pixmap.width(), pixmap.height(), ColorType::Rgb8)
        .map_err(|error| Refusal::Encode(error.to_string()))?;
    if webp.len() > BYTES_MAX {
        return Err(Refusal::TooLarge { bytes: webp.len() });
    }
    Ok(Picture {
        webp,
        width: pixmap.width(),
        height: pixmap.height(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encodes_a_board_and_refuses_one_past_the_cap() {
        let mut pixmap = Pixmap::new(64, 40).unwrap();
        pixmap.fill(tiny_skia::Color::WHITE);
        let picture = webp(&pixmap).unwrap();
        assert_eq!((picture.width, picture.height), (64, 40));
        assert_eq!(&picture.webp[..4], b"RIFF");
        // Noise does not compress: 400×400 RGB is 480,000 bytes.
        let mut noisy = Pixmap::new(400, 400).unwrap();
        let mut seed = 1u32;
        for byte in noisy.data_mut().as_chunks_mut::<4>().0 {
            for channel in &mut byte[..3] {
                seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
                *channel = (seed >> 24) as u8;
            }
            byte[3] = 255;
        }
        assert!(matches!(webp(&noisy), Err(Refusal::TooLarge { bytes }) if bytes > BYTES_MAX));
    }
}
