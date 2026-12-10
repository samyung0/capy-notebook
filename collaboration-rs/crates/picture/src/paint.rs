//! The display list painted with tiny-skia, as a canvas paints: paths
//! anti-aliased, glyphs as filled outlines, images unsmoothed at their edges
//! and bilinear inside, layers on sheets of their own laid on at their alpha.

use std::collections::HashMap;
use std::collections::hash_map::Entry;

use ooxml_text::FontId;
use tiny_skia::{
    BlendMode, FillRule, FilterQuality, Mask, Paint, Path, PathBuilder, Pattern, Pixmap,
    PixmapPaint, SpreadMode, Transform,
};

use crate::display::{DisplayList, GlyphRun, Item};
use crate::{Fonts, Refusal};

/// Glyph outlines by face and id, with their units per em; None for a blank
/// glyph.
type Glyphs = HashMap<(FontId, u16), Option<(Path, f32)>>;

pub fn paint(list: &DisplayList, fonts: &Fonts) -> Result<Pixmap, Refusal> {
    let mut pixmap = sheet(list.width, list.height)?;
    pixmap.fill(list.background);
    let mut glyphs = Glyphs::new();
    items(&mut pixmap, &list.items, fonts, &mut glyphs, None)?;
    Ok(pixmap)
}

fn sheet(width: u32, height: u32) -> Result<Pixmap, Refusal> {
    Pixmap::new(width, height).ok_or_else(|| Refusal::Encode(format!("a {width}×{height} picture")))
}

fn solid(color: tiny_skia::Color) -> Paint<'static> {
    let mut paint = Paint::default();
    paint.set_color(color);
    paint.anti_alias = true;
    paint
}

fn items(
    pixmap: &mut Pixmap,
    list: &[Item],
    fonts: &Fonts,
    glyphs: &mut Glyphs,
    mask: Option<&Mask>,
) -> Result<(), Refusal> {
    for item in list {
        match item {
            Item::Fill {
                path,
                color,
                rule,
                transform,
            } => pixmap.fill_path(path, &solid(*color), *rule, *transform, mask),
            Item::Stroke {
                path,
                color,
                stroke,
                transform,
            } => pixmap.stroke_path(path, &solid(*color), stroke, *transform, mask),
            Item::Glyphs(run) => glyph_run(pixmap, run, fonts, glyphs, mask)?,
            Item::Image { pixels, rect } => {
                let to_rect = Transform::from_row(
                    rect.width() / pixels.width() as f32,
                    0.0,
                    0.0,
                    rect.height() / pixels.height() as f32,
                    rect.x(),
                    rect.y(),
                );
                let paint = Paint {
                    shader: Pattern::new(
                        pixels.as_ref().as_ref(),
                        SpreadMode::Pad,
                        FilterQuality::Bilinear,
                        1.0,
                        to_rect,
                    ),
                    anti_alias: false,
                    ..Paint::default()
                };
                pixmap.fill_rect(*rect, &paint, Transform::identity(), mask);
            }
            Item::TurnedImage {
                pixels,
                rect,
                transform,
            } => {
                let to_rect = Transform::from_row(
                    rect.width() / pixels.width() as f32,
                    0.0,
                    0.0,
                    rect.height() / pixels.height() as f32,
                    rect.x(),
                    rect.y(),
                );
                let paint = Paint {
                    shader: Pattern::new(
                        pixels.as_ref().as_ref(),
                        SpreadMode::Pad,
                        FilterQuality::Bilinear,
                        1.0,
                        to_rect,
                    ),
                    anti_alias: true,
                    ..Paint::default()
                };
                pixmap.fill_rect(*rect, &paint, *transform, mask);
            }
            Item::Clip { rect, items: inner } => {
                let clip = clip_mask(pixmap, &PathBuilder::from_rect(*rect), mask)?;
                items(pixmap, inner, fonts, glyphs, Some(&clip))?;
            }
            Item::ClipPath { path, items: inner } => {
                let clip = clip_mask(pixmap, path, mask)?;
                items(pixmap, inner, fonts, glyphs, Some(&clip))?;
            }
            Item::Layer {
                alpha,
                items: inner,
            } => {
                let mut layer = sheet(pixmap.width(), pixmap.height())?;
                items(&mut layer, inner, fonts, glyphs, None)?;
                let paint = PixmapPaint {
                    opacity: *alpha,
                    blend_mode: BlendMode::SourceOver,
                    quality: FilterQuality::Nearest,
                };
                pixmap.draw_pixmap(0, 0, layer.as_ref(), &paint, Transform::identity(), mask);
            }
        }
    }
    Ok(())
}

/// Each glyph's outline at its origin: scaled to the size (y up to y down),
/// slanted when the face is, under the run's transform; an origin on an
/// unturned line snapped as Skia places glyphs with subpixel positions (x to
/// a quarter pixel, the baseline to a whole one).
fn glyph_run(
    pixmap: &mut Pixmap,
    run: &GlyphRun,
    fonts: &Fonts,
    glyphs: &mut Glyphs,
    mask: Option<&Mask>,
) -> Result<(), Refusal> {
    let paint = solid(run.color);
    let t = run.transform;
    let linear = Transform::from_row(t.sx, t.ky, t.kx, t.sy, 0.0, 0.0);
    let slant = Transform::from_row(1.0, 0.0, run.skew, 1.0, 0.0, 0.0);
    for glyph in &run.glyphs {
        let outline = match glyphs.entry((run.face, glyph.id)) {
            Entry::Occupied(found) => found.into_mut(),
            Entry::Vacant(slot) => {
                let outline = fonts
                    .store()
                    .outline_glyph(run.face, glyph.id)
                    .map_err(|error| Refusal::Fonts(error.to_string()))?;
                slot.insert(
                    ooxml_raster::outline_path(&outline.cmds)
                        .map(|path| (path, f32::from(outline.upem))),
                )
            }
        };
        let Some((path, upem)) = &*outline else {
            continue;
        };
        let scale = run.size / upem;
        let mut origin = tiny_skia::Point::from_xy(glyph.x, glyph.y);
        t.map_point(&mut origin);
        if run.snap {
            origin.x = ((origin.x + 0.125) * 4.0).floor() / 4.0;
            origin.y = (origin.y + 0.5).floor();
        }
        let transform = Transform::from_translate(origin.x, origin.y)
            .pre_concat(linear)
            .pre_concat(slant)
            .pre_scale(scale, -scale);
        pixmap.fill_path(path, &paint, FillRule::Winding, transform, mask);
    }
    Ok(())
}

/// The coverage inside `path` (device pixels), and inside the outer clip too:
/// the outer clip's coverage times this one's.
fn clip_mask(pixmap: &Pixmap, path: &Path, outer: Option<&Mask>) -> Result<Mask, Refusal> {
    let mut clip = Mask::new(pixmap.width(), pixmap.height())
        .ok_or_else(|| Refusal::Encode("a clip".into()))?;
    clip.fill_path(path, FillRule::Winding, true, Transform::identity());
    if let Some(outer) = outer {
        for (pixel, outer) in clip.data_mut().iter_mut().zip(outer.data()) {
            *pixel = ((u16::from(*pixel) * u16::from(*outer) + 127) / 255) as u8;
        }
    }
    Ok(clip)
}
