//! `drawImage` as Chrome's software canvas draws it with image smoothing on
//! (`imageSmoothingQuality` low, the default): Skia's legacy bitmap shader
//! (`SkBitmapProcState`, `SkBitmapProcState_matrixProcs.cpp`). Each device
//! pixel's centre is mapped into the image in 32.32 fixed point, and the four
//! pixels around it are mixed with weights cut to 16ths (4 bits of the
//! fraction: `valid_for_filtering` keeps 14 bits of each packed coordinate
//! for the index), the sum floored; a large upscale shows it as stairs. The
//! image is clamped at its edges and laid on source-over, as Skia's
//! `S32A_Opaque`/`S32A_Blend` rows lay it.
//!
//! Done draws the board's pictures, a note's html2canvas copy and the
//! pictures html2canvas copies inside a note this way.

use tiny_skia::{FillRule, Mask, PathBuilder, Pixmap, Rect, Transform};

/// The pixels the shader maps at once (`BitmapProcShaderContext::shadeSpan`'s
/// 128-word buffer, `maxCountForBufferSize`): a span restarts from its own
/// first pixel's centre every this many pixels.
const SPAN_SCALE: i32 = 127;
const SPAN_AFFINE: i32 = 64;

/// `image` stretched over `rect` (in `ctm`'s units), as
/// `drawImage(image, x, y, w, h)` under the canvas transform `ctm`. An
/// axis-aligned draw is not anti-aliased (Blink's
/// `ShouldDrawImageAntialiased`): it covers the pixels whose edges its rect's
/// rounded edges include; a turned one is.
pub fn draw(
    target: &mut Pixmap,
    image: &Pixmap,
    rect: Rect,
    ctm: Transform,
    anti_alias: bool,
    clip: Option<&Mask>,
) {
    let Some(sampler) = Sampler::new(image, rect, ctm) else {
        return;
    };
    let (width, height) = (target.width() as i32, target.height() as i32);
    // The coverage of each row: runs of (first x, last x + 1, coverage).
    let covered: Option<Mask> = if anti_alias || ctm.has_skew() {
        let mut mask = match Mask::new(target.width(), target.height()) {
            Some(mask) => mask,
            None => return,
        };
        mask.fill_path(
            &PathBuilder::from_rect(rect),
            FillRule::Winding,
            anti_alias,
            ctm,
        );
        Some(mask)
    } else {
        None
    };
    // An unturned draw: SkScan::FillRect rounds each edge of the device rect.
    let bounds = match &covered {
        Some(_) => [0, 0, width, height],
        None => {
            let mut corners = [
                tiny_skia::Point::from_xy(rect.left(), rect.top()),
                tiny_skia::Point::from_xy(rect.right(), rect.bottom()),
            ];
            ctm.map_points(&mut corners);
            let round = |v: f32| (v + 0.5).floor() as i32;
            let (l, r) = (
                corners[0].x.min(corners[1].x),
                corners[0].x.max(corners[1].x),
            );
            let (t, b) = (
                corners[0].y.min(corners[1].y),
                corners[0].y.max(corners[1].y),
            );
            [
                round(l).max(0),
                round(t).max(0),
                round(r).min(width),
                round(b).min(height),
            ]
        }
    };
    let stride = target.width() as usize;
    let data = target.data_mut();
    let mut colours = Vec::new();
    for y in bounds[1]..bounds[3] {
        let mut x = bounds[0];
        while x < bounds[2] {
            let coverage = |x: i32| {
                let own = covered
                    .as_ref()
                    .map_or(255, |mask| mask.data()[y as usize * stride + x as usize]);
                match clip {
                    Some(clip) => mul_div_255(own, clip.data()[y as usize * stride + x as usize]),
                    None => own,
                }
            };
            if coverage(x) == 0 {
                x += 1;
                continue;
            }
            // A run of covered pixels, shaded as one span.
            let start = x;
            while x < bounds[2] && coverage(x) != 0 {
                x += 1;
            }
            colours.clear();
            sampler.span(start, y, x - start, &mut colours);
            for (i, colour) in colours.iter().enumerate() {
                let at = start + i as i32;
                let offset = (y as usize * stride + at as usize) * 4;
                let dst: &mut [u8; 4] =
                    (&mut data[offset..offset + 4]).try_into().expect("a pixel");
                blend(dst, *colour, coverage(at));
            }
        }
    }
}

/// `SkMulDiv255Round`.
fn mul_div_255(a: u8, b: u8) -> u8 {
    let product = u32::from(a) * u32::from(b) + 128;
    ((product + (product >> 8)) >> 8) as u8
}

/// A premultiplied colour laid on `dst` at `coverage`: `SkPMSrcOver` when
/// whole, `SkBlendARGB32` at an edge.
fn blend(dst: &mut [u8; 4], src: [u8; 4], coverage: u8) {
    if coverage == 255 {
        let scale = 256 - u32::from(src[3]);
        for (d, s) in dst.iter_mut().zip(src) {
            *d = (u32::from(s) + ((u32::from(*d) * scale) >> 8)) as u8;
        }
        return;
    }
    let src_scale = u32::from(coverage) + 1;
    // SkAlphaMulInv256.
    let product = 0xFFFF - u32::from(src[3]) * src_scale;
    let dst_scale = (product + (product >> 8)) >> 8;
    for (d, s) in dst.iter_mut().zip(src) {
        *d = ((u32::from(s) * src_scale + u32::from(*d) * dst_scale) >> 8) as u8;
    }
}

/// `SkFloatToFixed3232`: a float in 32.32, truncated.
fn fixed3232(v: f32) -> i64 {
    (v * (65536.0f32 * 65536.0f32)) as i64
}

/// The inverse matrix and how it samples, as `SkBitmapProcState::init`
/// settles them.
struct Sampler<'a> {
    image: &'a Pixmap,
    /// Device pixels to the image's (`fInvMatrix`).
    inverse: Transform,
    /// Bilinear; off where the inverse is a whole-pixel move.
    bilerp: bool,
}

impl<'a> Sampler<'a> {
    fn new(image: &'a Pixmap, rect: Rect, ctm: Transform) -> Option<Sampler<'a>> {
        // SkMatrix::RectToRect from the image's bounds, in f32.
        let sx = rect.width() / image.width() as f32;
        let sy = rect.height() / image.height() as f32;
        let local = Transform::from_row(sx, 0.0, 0.0, sy, rect.left(), rect.top());
        let total = if ctm.is_identity() {
            local
        } else {
            ctm.pre_concat(local)
        };
        let mut inverse = invert(total)?;
        let translate_only =
            |m: &Transform| m.sx == 1.0 && m.sy == 1.0 && m.kx == 0.0 && m.ky == 0.0;
        let integral = |m: &Transform| {
            let near = |v: f32| (v - v.round()).abs() <= 1.0 / 256.0;
            translate_only(m) && near(m.tx) && near(m.ty)
        };
        if !integral(&inverse) && !inverse.has_skew() {
            // Nearly no scale is no scale (`just_trans_general`).
            if let Some(forward) = invert(inverse) {
                let tol = 1.0 / 32768.0;
                if (forward.sx - 1.0).abs() <= tol && (forward.sy - 1.0).abs() <= tol {
                    inverse = Transform::from_translate(-forward.tx, -forward.ty);
                }
            }
        }
        let fits = |side: u32| side & !0x3FFF == 0;
        let bilerp = !integral(&inverse) && fits(image.width() | image.height());
        Some(Sampler {
            image,
            inverse,
            bilerp,
        })
    }

    /// `count` colours from (x, y) on, as `shadeSpan` makes them.
    fn span(&self, x: i32, y: i32, count: i32, out: &mut Vec<[u8; 4]>) {
        let scale_only = !self.inverse.has_skew();
        let chunk = if scale_only { SPAN_SCALE } else { SPAN_AFFINE };
        let mut at = 0;
        while at < count {
            let n = chunk.min(count - at);
            self.chunk(x + at, y, n, scale_only, out);
            at += n;
        }
    }

    /// One matrix proc's worth: the first pixel's centre mapped
    /// (`SkBitmapProcStateAutoMapper`), the rest stepped in 32.32.
    fn chunk(&self, x: i32, y: i32, count: i32, scale_only: bool, out: &mut Vec<[u8; 4]>) {
        let m = self.inverse;
        let (px, py) = (x as f32 + 0.5, y as f32 + 0.5);
        // SkMatrix::mapPoint, in f32.
        let (mx, my) = if scale_only {
            (px * m.sx + m.tx, py * m.sy + m.ty)
        } else {
            (
                px * m.sx + (py * m.kx + m.tx),
                px * m.ky + (py * m.sy + m.ty),
            )
        };
        // Bilinear samples from half a pixel back; nearest from one ulp back,
        // so an exact edge rounds down.
        let bias: i64 = if self.bilerp { 1 << 31 } else { 1 << 16 };
        let (mut fx, mut fy) = (
            fixed3232(mx).wrapping_sub(bias),
            fixed3232(my).wrapping_sub(bias),
        );
        let (dx, dy) = (
            fixed3232(m.sx),
            if scale_only { 0 } else { fixed3232(m.ky) },
        );
        let (max_x, max_y) = (
            self.image.width() as i32 - 1,
            self.image.height() as i32 - 1,
        );
        for _ in 0..count {
            out.push(if self.bilerp {
                self.bilinear(saturate(fx), saturate(fy), max_x, max_y)
            } else {
                let (ix, iy) = ((fx >> 32) as i32, (fy >> 32) as i32);
                self.pixel(ix.clamp(0, max_x), iy.clamp(0, max_y))
            });
            fx = fx.wrapping_add(dx);
            fy = fy.wrapping_add(dy);
        }
    }

    fn pixel(&self, x: i32, y: i32) -> [u8; 4] {
        let offset = (y as usize * self.image.width() as usize + x as usize) * 4;
        self.image.data()[offset..offset + 4]
            .try_into()
            .expect("a pixel")
    }

    /// The four pixels around 16.16 (fx, fy), each fraction cut to 4 bits
    /// (`pack<clamp, extract_low_bits_clamp_clamp>`), mixed as
    /// `S32_alpha_D32_filter_DX` mixes them.
    fn bilinear(&self, fx: i32, fy: i32, max_x: i32, max_y: i32) -> [u8; 4] {
        let (x0, x1, wx) = (
            (fx >> 16).clamp(0, max_x),
            (fx.wrapping_add(1 << 16) >> 16).clamp(0, max_x),
            ((fx >> 12) & 0xF) as u32,
        );
        let (y0, y1, wy) = (
            (fy >> 16).clamp(0, max_y),
            (fy.wrapping_add(1 << 16) >> 16).clamp(0, max_y),
            ((fy >> 12) & 0xF) as u32,
        );
        let (tl, tr, bl, br) = (
            self.pixel(x0, y0),
            self.pixel(x1, y0),
            self.pixel(x0, y1),
            self.pixel(x1, y1),
        );
        let mut out = [0; 4];
        for c in 0..4 {
            let sum = u32::from(tl[c]) * (16 - wx) * (16 - wy)
                + u32::from(tr[c]) * wx * (16 - wy)
                + u32::from(bl[c]) * (16 - wx) * wy
                + u32::from(br[c]) * wx * wy;
            out[c] = (sum >> 8) as u8;
        }
        out
    }
}

/// `sk_fixed3232_saturate2fixed`: 32.32 to 16.16, its whole part pinned to
/// 16 bits.
fn saturate(v: i64) -> i32 {
    let whole = v >> 32;
    let v = if whole >= i64::from(i16::MAX) {
        i64::from(i16::MAX) << 32
    } else if whole <= i64::from(i16::MIN) {
        i64::from(i16::MIN) << 32
    } else {
        v
    };
    (v >> 16) as i32
}

/// `SkMatrix::invert` without perspective: a scale and move in f32 as Skia
/// inverts it, anything else through the determinant in f64.
fn invert(m: Transform) -> Option<Transform> {
    if !m.has_skew() {
        let (ix, iy) = (1.0 / m.sx, 1.0 / m.sy);
        if !(ix.is_finite() && iy.is_finite()) {
            return None;
        }
        return Some(Transform::from_row(
            ix,
            0.0,
            0.0,
            iy,
            -m.tx * ix,
            -m.ty * iy,
        ));
    }
    let (a, b, c, d) = (
        f64::from(m.sx),
        f64::from(m.kx),
        f64::from(m.ky),
        f64::from(m.sy),
    );
    let (tx, ty) = (f64::from(m.tx), f64::from(m.ty));
    let det = a * d - b * c;
    if det == 0.0 || !det.is_finite() {
        return None;
    }
    let inv = 1.0 / det;
    Some(Transform::from_row(
        (d * inv) as f32,
        (-c * inv) as f32,
        (-b * inv) as f32,
        (a * inv) as f32,
        ((b * ty - d * tx) * inv) as f32,
        ((c * tx - a * ty) * inv) as f32,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pixmap(width: u32, pixels: &[[u8; 4]]) -> Pixmap {
        let height = pixels.len() as u32 / width;
        let mut pixmap = Pixmap::new(width, height).unwrap();
        pixmap.data_mut().copy_from_slice(&pixels.concat());
        pixmap
    }

    fn row(pixmap: &Pixmap, y: u32, channel: usize) -> Vec<u8> {
        (0..pixmap.width())
            .map(|x| pixmap.data()[((y * pixmap.width() + x) * 4) as usize + channel])
            .collect()
    }

    /// Two pixels stretched over 64: the ramp between their centres climbs
    /// in 16 steps of 1/16 of the difference, each two pixels wide, from the
    /// floor of the sum (Chrome's stairs), not smoothly.
    #[test]
    fn an_upscale_mixes_in_sixteenths() {
        let image = pixmap(2, &[[0, 0, 0, 255], [160, 160, 160, 255]]);
        let mut target = Pixmap::new(64, 1).unwrap();
        let rect = Rect::from_xywh(0.0, 0.0, 64.0, 1.0).unwrap();
        draw(
            &mut target,
            &image,
            rect,
            Transform::identity(),
            false,
            None,
        );
        let red = row(&target, 0, 0);
        // Left of the first centre (x 16) and right of the second (48): clamped.
        assert!(red[..16].iter().all(|v| *v == 0));
        assert!(red[48..].iter().all(|v| *v == 160));
        let steps: Vec<u8> = (0..16).map(|k| red[16 + 2 * k]).collect();
        assert_eq!(steps, (0..16).map(|k| 10 * k).collect::<Vec<u8>>());
        assert_eq!(red[17], red[16]);
    }

    /// A weighted sum that isn't whole is floored, as the 8-bit shift
    /// floors it: 3/16 of the way from 0 to 255 is 47, not 48.
    #[test]
    fn the_mix_is_floored() {
        let image = pixmap(2, &[[0, 0, 0, 255], [255, 255, 255, 255]]);
        let mut target = Pixmap::new(64, 1).unwrap();
        let rect = Rect::from_xywh(0.0, 0.0, 64.0, 1.0).unwrap();
        draw(
            &mut target,
            &image,
            rect,
            Transform::identity(),
            false,
            None,
        );
        assert_eq!(row(&target, 0, 0)[16 + 6], (255 * 3 * 16 / 256) as u8);
    }

    /// An image drawn at its own size on whole pixels is copied (no
    /// filtering), and an unturned draw covers the pixels inside its
    /// rounded edges only.
    #[test]
    fn a_whole_pixel_draw_copies_inside_its_rounded_edges() {
        let image = pixmap(2, &[[10, 20, 30, 255], [40, 50, 60, 255]]);
        let mut target = Pixmap::new(4, 1).unwrap();
        target.fill(tiny_skia::Color::WHITE);
        let rect = Rect::from_xywh(1.0, 0.0, 2.0, 1.0).unwrap();
        draw(
            &mut target,
            &image,
            rect,
            Transform::identity(),
            false,
            None,
        );
        assert_eq!(row(&target, 0, 0), [255, 10, 40, 255]);
        let mut target = Pixmap::new(4, 1).unwrap();
        let rect = Rect::from_xywh(0.6, 0.0, 2.0, 1.0).unwrap();
        draw(
            &mut target,
            &image,
            rect,
            Transform::identity(),
            false,
            None,
        );
        // From 0.6 to 2.6: pixels 1 and 2, rounded edges.
        assert_eq!(row(&target, 0, 3), [0, 255, 255, 0]);
    }

    /// A half-covered pixel at a turned draw's edge lays the colour on at its
    /// coverage over what is there.
    #[test]
    fn a_turned_draw_blends_its_edges() {
        let image = pixmap(1, &[[0, 0, 0, 255]]);
        let mut target = Pixmap::new(8, 8).unwrap();
        target.fill(tiny_skia::Color::WHITE);
        let rect = Rect::from_xywh(2.0, 2.0, 4.0, 4.0).unwrap();
        let turn = Transform::from_rotate_at(45.0, 4.0, 4.0);
        draw(&mut target, &image, rect, turn, true, None);
        let middle = row(&target, 4, 0);
        assert_eq!(middle[4], 0);
        assert!(middle[1] > 0 && middle[1] < 255, "{middle:?}");
        assert_eq!(middle[7], 255);
    }
}
