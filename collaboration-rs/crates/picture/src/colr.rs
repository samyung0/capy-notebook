//! Colour emoji: Noto Color Emoji's COLRv1 glyphs painted with tiny-skia, as
//! Skia paints them for Chrome. skrifa walks a glyph's paint graph (layers,
//! transforms, clips by glyph outlines and boxes, compositing); each fill is
//! a solid colour or a linear, radial or sweep gradient of the font's first
//! palette, the text's own colour for palette index 0xFFFF. A glyph paints
//! on a sheet the size of its box, laid on the picture inside its clip.

use skrifa::color::{Brush, ColorPainter, ColorStop, CompositeMode, Extend, Transform as Affine};
use skrifa::instance::{LocationRef, Size};
use skrifa::raw::types::BoundingBox;
use skrifa::{FontRef, GlyphId, MetadataProvider};
use tiny_skia::{
    BlendMode, Color, FillRule, FilterQuality, GradientStop, LinearGradient, Mask, Paint, Path,
    PathBuilder, Pixmap, PixmapPaint, Point, RadialGradient, Rect, Shader, SpreadMode,
    SweepGradient, Transform,
};

use crate::Refusal;
use crate::fonts::{FaceId, Fonts};

/// The palette index that stands for the text's colour.
const FOREGROUND: u16 = 0xFFFF;

/// Paints `glyph` of the colour face `face` onto `pixmap` under `transform`
/// (font units, y up, to device pixels), inside `mask`. False when the face
/// has no colour glyph for it: its outline draws instead, as Chrome's does.
pub fn paint(
    pixmap: &mut Pixmap,
    fonts: &Fonts,
    face: FaceId,
    glyph: u16,
    transform: Transform,
    foreground: Color,
    mask: Option<&Mask>,
) -> Result<bool, Refusal> {
    let font =
        FontRef::new(fonts.bytes(face)?).map_err(|error| Refusal::Fonts(error.to_string()))?;
    let Some(colour) = font.color_glyphs().get(GlyphId::new(u32::from(glyph))) else {
        return Ok(false);
    };
    // The glyph's clip box, else its em box, in device pixels.
    let bounds = match colour.bounding_box(LocationRef::default(), Size::unscaled()) {
        Some(bounds) => bounds,
        None => {
            let metrics = fonts.metrics(face)?;
            BoundingBox {
                x_min: 0.0,
                y_min: f32::from(metrics.hhea_descender),
                x_max: f32::from(metrics.units_per_em) * 1.25,
                y_max: f32::from(metrics.hhea_ascender),
            }
        }
    };
    let Some(device) = box_path(bounds)
        .and_then(|path| path.transform(transform))
        .map(|path| path.bounds())
    else {
        return Ok(true);
    };
    let x0 = device.left().floor().max(0.0);
    let y0 = device.top().floor().max(0.0);
    let x1 = device.right().ceil().min(pixmap.width() as f32);
    let y1 = device.bottom().ceil().min(pixmap.height() as f32);
    if x1 <= x0 || y1 <= y0 {
        return Ok(true);
    }
    let (width, height) = ((x1 - x0) as u32, (y1 - y0) as u32);
    let palette = font
        .color_palettes()
        .get(0)
        .map(|palette| {
            palette
                .colors()
                .iter()
                .map(|c| Color::from_rgba8(c.red, c.green, c.blue, c.alpha))
                .collect()
        })
        .unwrap_or_default();
    let mut painter = Painter {
        fonts,
        face,
        palette,
        foreground,
        width,
        height,
        layers: vec![sheet(width, height)?],
        modes: Vec::new(),
        clips: Vec::new(),
        transforms: vec![Transform::from_translate(-x0, -y0).pre_concat(transform)],
        error: None,
    };
    colour
        .paint(LocationRef::default(), &mut painter)
        .map_err(|error| Refusal::Fonts(format!("a colour glyph: {error}")))?;
    if let Some(error) = painter.error {
        return Err(error);
    }
    let painted = painter.layers.swap_remove(0);
    pixmap.draw_pixmap(
        x0 as i32,
        y0 as i32,
        painted.as_ref(),
        &PixmapPaint {
            opacity: 1.0,
            blend_mode: BlendMode::SourceOver,
            quality: FilterQuality::Nearest,
        },
        Transform::identity(),
        mask,
    );
    Ok(true)
}

fn sheet(width: u32, height: u32) -> Result<Pixmap, Refusal> {
    Pixmap::new(width, height).ok_or_else(|| Refusal::Encode(format!("a {width}×{height} glyph")))
}

fn box_path(bounds: BoundingBox<f32>) -> Option<Path> {
    Rect::from_ltrb(bounds.x_min, bounds.y_min, bounds.x_max, bounds.y_max)
        .map(PathBuilder::from_rect)
}

/// One glyph's painting: its sheet and the layers pushed over it, the clips
/// (coverage on the sheet) and transforms in force.
struct Painter<'a> {
    fonts: &'a Fonts,
    face: FaceId,
    palette: Vec<Color>,
    foreground: Color,
    width: u32,
    height: u32,
    layers: Vec<Pixmap>,
    modes: Vec<CompositeMode>,
    clips: Vec<Mask>,
    transforms: Vec<Transform>,
    /// The first failure; the trait's calls return nothing.
    error: Option<Refusal>,
}

impl Painter<'_> {
    fn transform(&self) -> Transform {
        self.transforms
            .last()
            .copied()
            .unwrap_or_else(Transform::identity)
    }

    /// Coverage of `path` (font units) under the current transform, within
    /// the clip in force.
    fn clip(&mut self, path: Option<Path>) {
        let Some(mut mask) = Mask::new(self.width, self.height) else {
            self.error = Some(Refusal::Encode("a colour glyph's clip".into()));
            return;
        };
        let size = (self.width, self.height);
        let transform = self.transform();
        if let Some(path) = path
            .as_ref()
            .and_then(|path| crate::paint::fillable(path, transform, size))
        {
            mask.fill_path(&path, FillRule::Winding, true, transform);
        }
        if let Some(outer) = self.clips.last() {
            for (pixel, outer) in mask.data_mut().iter_mut().zip(outer.data()) {
                *pixel = ((u16::from(*pixel) * u16::from(*outer) + 127) / 255) as u8;
            }
        }
        self.clips.push(mask);
    }

    fn colour(&self, index: u16, alpha: f32) -> Color {
        let base = if index == FOREGROUND {
            self.foreground
        } else {
            self.palette
                .get(usize::from(index))
                .copied()
                .unwrap_or(Color::BLACK)
        };
        let mut colour = base;
        colour.apply_opacity(alpha);
        colour
    }

    fn stops(&self, stops: &[ColorStop]) -> Vec<GradientStop> {
        stops
            .iter()
            .map(|stop| {
                GradientStop::new(
                    stop.offset.clamp(0.0, 1.0),
                    self.colour(stop.palette_index, stop.alpha),
                )
            })
            .collect()
    }

    fn shader(&self, brush: Brush<'_>) -> Option<Shader<'static>> {
        let transform = self.transform();
        let spread = |extend: Extend| match extend {
            Extend::Repeat => SpreadMode::Repeat,
            Extend::Reflect => SpreadMode::Reflect,
            _ => SpreadMode::Pad,
        };
        match brush {
            Brush::Solid {
                palette_index,
                alpha,
            } => Some(Shader::SolidColor(self.colour(palette_index, alpha))),
            Brush::LinearGradient {
                p0,
                p1,
                color_stops,
                extend,
            } => LinearGradient::new(
                Point::from_xy(p0.x, p0.y),
                Point::from_xy(p1.x, p1.y),
                self.stops(color_stops),
                spread(extend),
                transform,
            ),
            Brush::RadialGradient {
                c0,
                r0,
                c1,
                r1,
                color_stops,
                extend,
            } => RadialGradient::new(
                Point::from_xy(c0.x, c0.y),
                r0,
                Point::from_xy(c1.x, c1.y),
                r1,
                self.stops(color_stops),
                spread(extend),
                transform,
            ),
            Brush::SweepGradient {
                c0,
                start_angle,
                end_angle,
                color_stops,
                extend,
            } => {
                let mut stops = self.stops(color_stops);
                let (mut start, mut end) = (start_angle, end_angle);
                // tiny-skia 0.12 skips its angle scale when the sweep starts
                // at 0: a padded sweep is spread over the whole turn instead,
                // its stops placed at their angles.
                if matches!(extend, Extend::Pad) && (start, end) != (0.0, 360.0) {
                    stops = color_stops
                        .iter()
                        .map(|stop| {
                            let angle = start + stop.offset * (end - start);
                            GradientStop::new(
                                (angle / 360.0).clamp(0.0, 1.0),
                                self.colour(stop.palette_index, stop.alpha),
                            )
                        })
                        .collect();
                    (start, end) = (0.0, 360.0);
                }
                SweepGradient::new(
                    Point::from_xy(c0.x, c0.y),
                    start,
                    end,
                    stops,
                    spread(extend),
                    transform,
                )
            }
        }
    }
}

impl ColorPainter for Painter<'_> {
    fn push_transform(&mut self, transform: Affine) {
        let Affine {
            xx,
            yx,
            xy,
            yy,
            dx,
            dy,
        } = transform;
        let next = self
            .transform()
            .pre_concat(Transform::from_row(xx, yx, xy, yy, dx, dy));
        self.transforms.push(next);
    }

    fn pop_transform(&mut self) {
        self.transforms.pop();
    }

    fn push_clip_glyph(&mut self, glyph_id: GlyphId) {
        let path = u16::try_from(glyph_id.to_u32())
            .map_err(|_| Refusal::Fonts(format!("glyph {}", glyph_id.to_u32())))
            .and_then(|glyph| self.fonts.outline(self.face, glyph));
        match path {
            Ok(outline) => self.clip(ooxml_raster::outline_path(&outline.cmds)),
            Err(error) => {
                self.error.get_or_insert(error);
                self.clip(None);
            }
        }
    }

    fn push_clip_box(&mut self, clip_box: BoundingBox<f32>) {
        self.clip(box_path(clip_box));
    }

    fn pop_clip(&mut self) {
        self.clips.pop();
    }

    fn fill(&mut self, brush: Brush<'_>) {
        let Some(shader) = self.shader(brush) else {
            return;
        };
        let paint = Paint {
            shader,
            anti_alias: false,
            ..Paint::default()
        };
        let rect = Rect::from_xywh(0.0, 0.0, self.width as f32, self.height as f32);
        if let (Some(rect), Some(layer)) = (rect, self.layers.last_mut()) {
            layer.fill_rect(rect, &paint, Transform::identity(), self.clips.last());
        }
    }

    fn push_layer(&mut self, composite_mode: CompositeMode) {
        match sheet(self.width, self.height) {
            Ok(layer) => {
                self.layers.push(layer);
                self.modes.push(composite_mode);
            }
            Err(error) => {
                self.error.get_or_insert(error);
            }
        }
    }

    fn pop_layer(&mut self) {
        let (Some(layer), Some(mode)) = (self.layers.pop(), self.modes.pop()) else {
            return;
        };
        if let Some(below) = self.layers.last_mut() {
            below.draw_pixmap(
                0,
                0,
                layer.as_ref(),
                &PixmapPaint {
                    opacity: 1.0,
                    blend_mode: blend(mode),
                    quality: FilterQuality::Nearest,
                },
                Transform::identity(),
                None,
            );
        }
    }
}

fn blend(mode: CompositeMode) -> BlendMode {
    match mode {
        CompositeMode::Clear => BlendMode::Clear,
        CompositeMode::Src => BlendMode::Source,
        CompositeMode::Dest => BlendMode::Destination,
        CompositeMode::DestOver => BlendMode::DestinationOver,
        CompositeMode::SrcIn => BlendMode::SourceIn,
        CompositeMode::DestIn => BlendMode::DestinationIn,
        CompositeMode::SrcOut => BlendMode::SourceOut,
        CompositeMode::DestOut => BlendMode::DestinationOut,
        CompositeMode::SrcAtop => BlendMode::SourceAtop,
        CompositeMode::DestAtop => BlendMode::DestinationAtop,
        CompositeMode::Xor => BlendMode::Xor,
        CompositeMode::Plus => BlendMode::Plus,
        CompositeMode::Screen => BlendMode::Screen,
        CompositeMode::Overlay => BlendMode::Overlay,
        CompositeMode::Darken => BlendMode::Darken,
        CompositeMode::Lighten => BlendMode::Lighten,
        CompositeMode::ColorDodge => BlendMode::ColorDodge,
        CompositeMode::ColorBurn => BlendMode::ColorBurn,
        CompositeMode::HardLight => BlendMode::HardLight,
        CompositeMode::SoftLight => BlendMode::SoftLight,
        CompositeMode::Difference => BlendMode::Difference,
        CompositeMode::Exclusion => BlendMode::Exclusion,
        CompositeMode::Multiply => BlendMode::Multiply,
        CompositeMode::HslHue => BlendMode::Hue,
        CompositeMode::HslSaturation => BlendMode::Saturation,
        CompositeMode::HslColor => BlendMode::Color,
        CompositeMode::HslLuminosity => BlendMode::Luminosity,
        _ => BlendMode::SourceOver,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 😀 paints in its palette's colours, its face's yellow, never as a
    /// flat outline in the text's colour.
    #[test]
    fn emoji_paint_in_colour() {
        let fonts = Fonts::load().unwrap();
        let (_, chain) = fonts.chain("blocksuite:surface:Inter", 400, false).unwrap();
        let shaped = crate::text::shape(&fonts, &chain, "\u{1F600}", 48.0, &[]).unwrap();
        let (_, glyph, _) = shaped[0];
        assert!(fonts.is_colour(glyph.face.id));
        let upem = f32::from(fonts.metrics(glyph.face.id).unwrap().units_per_em);
        let scale = 48.0 / upem;
        let transform = Transform::from_translate(8.0, 52.0).pre_scale(scale, -scale);
        let mut pixmap = Pixmap::new(64, 64).unwrap();
        let face = glyph.face.id;
        assert!(
            paint(
                &mut pixmap,
                &fonts,
                face,
                glyph.id,
                transform,
                Color::BLACK,
                None
            )
            .unwrap()
        );
        let yellow = pixmap
            .pixels()
            .iter()
            .map(|pixel| pixel.demultiply())
            .filter(|c| c.alpha() == 255 && c.red() > 200 && c.green() > 150 && c.blue() < 100)
            .count();
        assert!(yellow > 500, "{yellow} yellow pixels");
    }
}
