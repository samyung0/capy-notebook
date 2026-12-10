//! The display list painted with tiny-skia, as a canvas paints: paths
//! anti-aliased, glyphs as filled outlines, images as Chrome's `drawImage`
//! samples them ([bitmap]), layers on sheets of their own laid on at their
//! alpha.

use std::collections::HashMap;
use std::collections::hash_map::Entry;

use tiny_skia::{
    BlendMode, FillRule, FilterQuality, Mask, Paint, Path, PathBuilder, Pixmap, PixmapPaint,
    Stroke, Transform,
};

use crate::display::{DisplayList, GlyphRun, Item};
use crate::fonts::FaceId;
use crate::{Fonts, Refusal, bitmap, colr, dash};

/// Glyph outlines by face and id; None for a blank glyph.
type Glyphs = HashMap<(FaceId, u16), Option<Path>>;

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
                dash: None,
                transform,
            } => pixmap.stroke_path(path, &solid(*color), stroke, *transform, mask),
            Item::Stroke {
                path,
                color,
                stroke,
                dash: Some(dash),
                transform,
            } => {
                // The path Skia's dasher measures (a rect's sides apart).
                let size = (pixmap.width(), pixmap.height());
                let culled = dash::culled(path, dash, stroke, *transform, size);
                let dashed = Stroke {
                    dash: dash.stroke_dash(),
                    ..stroke.clone()
                };
                let path = culled.as_ref().unwrap_or(path);
                pixmap.stroke_path(path, &solid(*color), &dashed, *transform, mask);
            }
            Item::Glyphs(run) => glyph_run(pixmap, run, fonts, glyphs, mask)?,
            Item::Image { pixels, rect } => {
                bitmap::draw(pixmap, pixels, *rect, Transform::identity(), false, mask);
            }
            Item::TurnedImage {
                pixels,
                rect,
                transform,
            } => bitmap::draw(pixmap, pixels, *rect, *transform, true, mask),
            Item::Capture {
                width,
                height,
                rect,
                items: inner,
            } => {
                let mut copy = sheet(*width, *height)?;
                copy.fill(tiny_skia::Color::WHITE);
                items(&mut copy, inner, fonts, glyphs, None)?;
                bitmap::draw(pixmap, &copy, *rect, Transform::identity(), false, mask);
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
/// slanted when its face is, under the run's transform; an origin on an
/// unturned line snapped as Skia places glyphs with subpixel positions (x to
/// a quarter pixel, the baseline to a whole one). A colour emoji paints its
/// COLRv1 layers there instead ([colr]).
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
    for glyph in &run.glyphs {
        let mut origin = tiny_skia::Point::from_xy(glyph.x, glyph.y);
        t.map_point(&mut origin);
        if run.snap {
            origin.x = ((origin.x + 0.125) * 4.0).floor() / 4.0;
            origin.y = (origin.y + 0.5).floor();
        }
        let id = glyph.face.id;
        let upem = f32::from(fonts.metrics(id)?.units_per_em);
        let scale = run.size / upem;
        let transform = Transform::from_translate(origin.x, origin.y)
            .pre_concat(linear)
            .pre_concat(Transform::from_row(
                1.0,
                0.0,
                glyph.face.skew,
                1.0,
                0.0,
                0.0,
            ))
            .pre_scale(scale, -scale);
        if fonts.is_colour(id)
            && colr::paint(pixmap, fonts, id, glyph.id, transform, run.color, mask)?
        {
            continue;
        }
        let outline = match glyphs.entry((id, glyph.id)) {
            Entry::Occupied(found) => found.into_mut(),
            Entry::Vacant(slot) => slot.insert(ooxml_raster::outline_path(
                &fonts.outline(id, glyph.id)?.cmds,
            )),
        };
        let Some(path) = &*outline else {
            continue;
        };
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

#[cfg(test)]
mod tests {
    use tiny_skia::{Color, Rect};

    use super::*;
    use crate::display::DisplayList;

    /// A note's copy is white where nothing is drawn (html2canvas's canvas)
    /// and is shrunk onto the picture as `drawImage` shrinks it: a black
    /// half on the copy at 2× stays a black half at 1×.
    #[test]
    fn a_capture_is_white_and_shrunk_into_its_place() {
        let half = PathBuilder::from_rect(Rect::from_xywh(0.0, 0.0, 4.0, 8.0).unwrap());
        let list = DisplayList {
            width: 8,
            height: 8,
            background: Color::from_rgba8(255, 0, 0, 255),
            items: vec![Item::Capture {
                width: 8,
                height: 8,
                rect: Rect::from_xywh(2.0, 2.0, 4.0, 4.0).unwrap(),
                items: vec![Item::Fill {
                    path: half,
                    color: Color::BLACK,
                    rule: FillRule::Winding,
                    transform: Transform::identity(),
                }],
            }],
        };
        let pixmap = paint(&list, &Fonts::load().unwrap()).unwrap();
        let at = |x, y| {
            let p = pixmap.pixel(x, y).unwrap();
            (p.red(), p.green(), p.blue())
        };
        assert_eq!(at(0, 0), (255, 0, 0));
        assert_eq!(at(2, 3), (0, 0, 0));
        assert_eq!(at(3, 3), (0, 0, 0));
        assert_eq!(at(5, 3), (255, 255, 255));
    }
}
