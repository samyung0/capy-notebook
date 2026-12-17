//! The display list painted with tiny-skia, as a canvas paints: paths
//! anti-aliased, glyphs as filled outlines, images as Chrome's `drawImage`
//! samples them ([bitmap]), layers on sheets of their own laid on at their
//! alpha. A picture's file is decoded as it is painted and dropped once
//! drawn, so one picture's pixels are held at a time. A note's copy past
//! its [Copies] limit is painted a band at a time, only the pixels
//! its drawing reads ([capture_in_bands]), so a note at a small scale or far
//! larger than the picture costs what it draws.

use std::collections::HashMap;
use std::collections::hash_map::Entry;

use tiny_skia::{
    BlendMode, FillRule, FilterQuality, Mask, Paint, Path, PathBuilder, Pixmap, PixmapPaint,
    Stroke, Transform,
};

use crate::display::{DisplayList, GlyphRun, Item, Picture};
use crate::fonts::FaceId;
use crate::{Fonts, ImageSource, Refusal, bitmap, colr, dash};

/// How a note's copy is painted ([capture_in_bands]).
#[derive(Clone, Copy, Debug)]
pub struct Copies {
    /// The most pixels a copy is painted whole on.
    pub whole_max: u64,
    /// Lower ceiling when a picture must be decoded while the copy is live.
    pub with_image_max: u64,
    /// The most bytes a band of a larger copy takes, with its clip.
    pub band_bytes: u64,
}

impl Copies {
    /// Full-size copies are 1.5 pixels per CSS pixel, so these keep the
    /// same notes whole as 8 Mi and 4 Mi pixels did at 2 ((1.5 / 2)²). A
    /// copy and its clip take 5 bytes a pixel: a whole picture note at most
    /// 11.25 MiB beside its picture's 22 MiB decode (a 16-bit PNG read a row
    /// at a time), the request, output, faces and faded question layer in
    /// the 100 MiB child.
    pub const DRAW: Copies = Copies {
        whole_max: (8 << 20) * 9 / 16,
        with_image_max: (4 << 20) * 9 / 16,
        band_bytes: 8 << 20,
    };

    fn needs_bands(self, pixels: u64, items: &[Item]) -> bool {
        pixels > self.whole_max || (pixels > self.with_image_max && has_image(items))
    }
}

// The note's content sits inside a clip. A rotated picture also decodes
// at the file's original size.
fn has_image(items: &[Item]) -> bool {
    items.iter().any(|item| match item {
        Item::Image { .. } | Item::TurnedImage { .. } => true,
        Item::Clip { items, .. } | Item::ClipPath { items, .. } | Item::Layer { items, .. } => {
            has_image(items)
        }
        _ => false,
    })
}

/// An item of a note's copy up to this many pixels tall is painted whole on
/// each band it meets; a taller one is cut by the band's edges where it runs
/// straight down ([Extent]).
const ITEM_WHOLE: f32 = 512.0;
/// How far past the picture tiny-skia draws a path as it is, in pixels. Its
/// fixed-point steps lose the path further out: from about 1e9 they
/// overflow and panic (a polar plane panned 1e8, a note's border 1e9 wide,
/// 2026-12-12), and a 5e6 Scribbled ellipse's hachures, 4e6 pixels long,
/// already cover and uncover pixels they never reach. A path reaching past
/// it is cut to the picture first ([cut]); no fixture's does.
const NEAR: f64 = 32768.0;

/// Glyph outlines by face and id; None for a blank glyph.
type Glyphs = HashMap<(FaceId, u16), Option<Path>>;

/// What painting reads besides the list: the faces, the board's picture
/// files, the glyph outlines made so far and how copies are painted.
struct Inks<'a> {
    fonts: &'a Fonts,
    images: &'a dyn ImageSource,
    glyphs: Glyphs,
    copies: Copies,
    /// While a note's copy is painted in parts ([capture_in_bands]), the
    /// last picture it decoded (its pixels none when there is no file or it
    /// can't be read), so the next part does not decode it again; otherwise
    /// None, each picture dropped once drawn.
    kept: Option<Option<(String, Option<Pixmap>)>>,
}

pub fn paint(
    list: &DisplayList,
    images: &dyn ImageSource,
    fonts: &Fonts,
    copies: Copies,
) -> Result<Pixmap, Refusal> {
    let mut pixmap = sheet(list.width, list.height)?;
    pixmap.fill(list.background);
    let mut inks = Inks {
        fonts,
        images,
        glyphs: Glyphs::new(),
        copies,
        kept: None,
    };
    items(&mut pixmap, &list.items, &mut inks, None)?;
    Ok(pixmap)
}

/// Where a sheet lies in the drawing it is painted for: all of it, or a band
/// of a note's copy, its first pixel at (`left`, `top`) of a copy `size`.
/// How a path is drawn is settled on the whole ([fillable], [dash::culled]),
/// and a band's paths are then moved onto it by whole pixels ([lay]), so
/// each point lands where it does on the whole copy.
#[derive(Clone, Copy)]
struct Place {
    left: i32,
    top: i32,
    size: (u32, u32),
    band: Option<Band>,
}

/// A band of a note's copy: its sheet's pixels and those of them the
/// picture reads, in the copy's pixels (left, top, right, bottom).
#[derive(Clone, Copy)]
struct Band {
    sheet: [f32; 4],
    read: [f32; 4],
}

impl Place {
    fn whole(pixmap: &Pixmap) -> Place {
        Place {
            left: 0,
            top: 0,
            size: (pixmap.width(), pixmap.height()),
            band: None,
        }
    }

    fn moved(&self) -> bool {
        self.left != 0 || self.top != 0
    }

    fn shift(&self) -> Transform {
        Transform::from_translate(-self.left as f32, -self.top as f32)
    }
}

/// A picture's pixels, decoded now or kept from the last part of a copy
/// (none: the source has no file for it or the decoders can't read it).
fn decoded<'i>(inks: &'i mut Inks, picture: &Picture) -> Option<std::borrow::Cow<'i, Pixmap>> {
    let decode =
        |images: &dyn ImageSource| crate::kinds::image::decode(images.image(&picture.source)?).ok();
    let Some(kept) = &mut inks.kept else {
        return decode(inks.images).map(std::borrow::Cow::Owned);
    };
    if kept
        .as_ref()
        .is_none_or(|(source, _)| *source != picture.source)
    {
        // The last one's pixels go before the next's are decoded.
        *kept = None;
        *kept = Some((picture.source.clone(), decode(inks.images)));
    }
    kept.as_ref()
        .and_then(|(_, pixels)| pixels.as_ref())
        .map(std::borrow::Cow::Borrowed)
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
    inks: &mut Inks,
    mask: Option<&Mask>,
) -> Result<(), Refusal> {
    let at = Place::whole(pixmap);
    placed_items(pixmap, list, inks, mask, at)
}

/// [items] on a sheet at `at` (a band of a note's copy, [capture_in_bands]).
fn placed_items(
    pixmap: &mut Pixmap,
    list: &[Item],
    inks: &mut Inks,
    mask: Option<&Mask>,
    at: Place,
) -> Result<(), Refusal> {
    for item in list {
        paint_item(pixmap, item, inks, mask, at)?;
    }
    Ok(())
}

fn paint_item(
    pixmap: &mut Pixmap,
    item: &Item,
    inks: &mut Inks,
    mask: Option<&Mask>,
    at: Place,
) -> Result<(), Refusal> {
    match item {
        Item::Fill {
            path,
            color,
            rule,
            transform,
        } => fill(pixmap, path, &solid(*color), *rule, *transform, mask, at),
        Item::Stroke {
            path,
            color,
            stroke,
            dash: None,
            transform,
        } => stroke_path(pixmap, path, &solid(*color), stroke, *transform, mask, at),
        Item::Stroke {
            path,
            color,
            stroke,
            dash: Some(dash),
            transform,
        } => {
            // The path Skia's dasher measures (a rect's sides apart).
            let culled = dash::culled(path, dash, stroke, *transform, at.size);
            let dashed = Stroke {
                dash: dash.stroke_dash(),
                ..stroke.clone()
            };
            let path = culled.as_ref().unwrap_or(path);
            stroke_path(pixmap, path, &solid(*color), &dashed, *transform, mask, at);
        }
        Item::Glyphs(run) => glyph_run(pixmap, run, inks.fonts, &mut inks.glyphs, mask, at)?,
        Item::Image { picture, rect } => match decoded(inks, picture) {
            Some(pixels) => bitmap::draw_at(pixmap, (at.left, at.top), &pixels, *rect, mask),
            None => placed_items(pixmap, &picture.missing, inks, mask, at)?,
        },
        Item::TurnedImage {
            picture,
            rect,
            transform,
        } => match decoded(inks, picture) {
            Some(pixels) => {
                // Moved onto a band (a 256th of a pixel apart at most).
                let moved = if at.moved() {
                    transform.post_concat(at.shift())
                } else {
                    *transform
                };
                bitmap::draw(pixmap, &pixels, *rect, moved, true, mask);
            }
            None => placed_items(pixmap, &picture.missing, inks, mask, at)?,
        },
        Item::Capture {
            width,
            height,
            rect,
            items: inner,
        } => {
            let pixels = u64::from(*width) * u64::from(*height);
            if at.band.is_none() && inks.copies.needs_bands(pixels, inner) {
                return capture_in_bands(pixmap, [*width, *height], *rect, inner, inks, mask);
            }
            let mut copy = sheet(*width, *height)?;
            copy.fill(tiny_skia::Color::WHITE);
            items(&mut copy, inner, inks, None)?;
            bitmap::draw_at(pixmap, (at.left, at.top), &copy, *rect, mask);
        }
        Item::Clip { rect, items: inner } => {
            let clip = clip_mask(pixmap, &PathBuilder::from_rect(*rect), mask, at)?;
            placed_items(pixmap, inner, inks, Some(&clip), at)?;
        }
        Item::ClipPath { path, items: inner } => {
            let clip = clip_mask(pixmap, path, mask, at)?;
            placed_items(pixmap, inner, inks, Some(&clip), at)?;
        }
        Item::Layer {
            alpha,
            items: inner,
        } => {
            let mut layer = sheet(pixmap.width(), pixmap.height())?;
            placed_items(&mut layer, inner, inks, None, at)?;
            let paint = PixmapPaint {
                opacity: *alpha,
                blend_mode: BlendMode::SourceOver,
                quality: FilterQuality::Nearest,
            };
            pixmap.draw_pixmap(0, 0, layer.as_ref(), &paint, Transform::identity(), mask);
        }
    }
    Ok(())
}

/// `fill_path`, a path reaching past [NEAR] cut to the picture first.
fn fill(
    pixmap: &mut Pixmap,
    path: &Path,
    paint: &Paint,
    rule: FillRule,
    transform: Transform,
    mask: Option<&Mask>,
    at: Place,
) {
    if let Some(path) = fillable(path, transform, at.size) {
        lay(pixmap, &path, paint, rule, transform, mask, at);
    }
}

/// `fill_path` at `at`: on a band, the device path tiny-skia makes
/// ([Path::transform]) kept to the band's rows ([trim]) and moved by the
/// band's whole pixels.
fn lay(
    pixmap: &mut Pixmap,
    path: &Path,
    paint: &Paint,
    rule: FillRule,
    transform: Transform,
    mask: Option<&Mask>,
    at: Place,
) {
    if at.band.is_none() {
        pixmap.fill_path(path, paint, rule, transform, mask);
    } else if let Some(device) = path.clone().transform(transform) {
        let device = trim(&device, at);
        pixmap.fill_path(&device, paint, rule, at.shift(), mask);
    }
}

/// A device path the whole copy holds, kept to a band's sheet so that
/// tiny-skia, which cuts a path leaving its sheet (starting each cut edge
/// again and splitting curves at their leftmost and rightmost points), has
/// nothing to cut. A piece off the sheet is laid along its edge, which
/// changes no pixel's winding inside; a line running straight down or
/// across is cut there, its points unmoved; and a slanted or curved piece
/// that meets no pixel read is laid onto the sheet, which moves only pixels
/// unread. As it is when the whole copy cuts it too, or when a slanted or
/// curved piece a pixel read meets leaves the sheet (the band reached no
/// further, [capture_in_bands]).
fn trim(path: &Path, at: Place) -> std::borrow::Cow<'_, Path> {
    use std::borrow::Cow;
    use tiny_skia::{PathSegment, Point};
    let Some(Band { sheet, read }) = at.band else {
        return Cow::Borrowed(path);
    };
    let bounds = path.bounds();
    let (width, height) = (at.size.0 as f32, at.size.1 as f32);
    let held = bounds.left().floor() >= 0.0
        && bounds.top().floor() >= 0.0
        && bounds.right().ceil() <= width
        && bounds.bottom().ceil() <= height;
    let within =
        |[l, t, r, b]: [f32; 4]| l >= sheet[0] && t >= sheet[1] && r <= sheet[2] && b <= sheet[3];
    let box_of = |points: &[Point]| {
        points.iter().fold(
            [f32::MAX, f32::MAX, f32::MIN, f32::MIN],
            |[l, t, r, b], p| [l.min(p.x), t.min(p.y), r.max(p.x), b.max(p.y)],
        )
    };
    let whole = [bounds.left(), bounds.top(), bounds.right(), bounds.bottom()];
    if !held || within(whole) {
        return Cow::Borrowed(path);
    }
    let pin =
        |p: Point| Point::from_xy(p.x.clamp(sheet[0], sheet[2]), p.y.clamp(sheet[1], sheet[3]));
    // Each piece kept, laid on or cut: false when it can't be.
    let piece = |out: &mut PathBuilder, points: &[Point]| -> bool {
        let [l, t, r, b] = box_of(points);
        let (first, end) = (points[0], points[points.len() - 1]);
        let line = points.len() == 2;
        let kept = within([l, t, r, b]);
        let down = line && first.x == end.x && l >= sheet[0] && r <= sheet[2];
        let unread = r <= read[0] || l >= read[2] || b <= read[1] || t >= read[3];
        if !(kept || down || (line && first.y == end.y) || unread) {
            return false;
        }
        let at = |p: Point| if kept { p } else { pin(p) };
        let end = at(end);
        match points.len() {
            2 => out.line_to(end.x, end.y),
            3 => {
                let c = at(points[1]);
                out.quad_to(c.x, c.y, end.x, end.y);
            }
            _ => {
                let (c, d) = (at(points[1]), at(points[2]));
                out.cubic_to(c.x, c.y, d.x, d.y, end.x, end.y);
            }
        }
        true
    };
    let mut out = PathBuilder::new();
    let (mut start, mut pen) = (Point::zero(), Point::zero());
    let mut open = false;
    for segment in path.segments() {
        let kept = match segment {
            PathSegment::MoveTo(p) => {
                // The contour before closes as a fill closes it.
                let closed = !open || piece(&mut out, &[pen, start]);
                let at = pin(p);
                out.move_to(at.x, at.y);
                (start, open) = (p, true);
                closed
            }
            PathSegment::LineTo(p) => piece(&mut out, &[pen, p]),
            PathSegment::QuadTo(q, p) => piece(&mut out, &[pen, q, p]),
            PathSegment::CubicTo(q, r, p) => piece(&mut out, &[pen, q, r, p]),
            PathSegment::Close => piece(&mut out, &[pen, start]),
        };
        if !kept {
            return Cow::Borrowed(path);
        }
        pen = match segment {
            PathSegment::MoveTo(p)
            | PathSegment::LineTo(p)
            | PathSegment::QuadTo(_, p)
            | PathSegment::CubicTo(_, _, p) => p,
            PathSegment::Close => start,
        };
    }
    if open && !piece(&mut out, &[pen, start]) {
        return Cow::Borrowed(path);
    }
    out.finish().map_or(Cow::Borrowed(path), Cow::Owned)
}

/// Whether `bounds` under `transform` paints none of the pixels `read`
/// (left, top, right, bottom), anti-aliasing included: a glyph of a run
/// that does may be skipped.
fn unread(bounds: tiny_skia::Rect, transform: Transform, read: [f32; 4]) -> bool {
    let mut corners = [
        tiny_skia::Point::from_xy(bounds.left(), bounds.top()),
        tiny_skia::Point::from_xy(bounds.right(), bounds.top()),
        tiny_skia::Point::from_xy(bounds.left(), bounds.bottom()),
        tiny_skia::Point::from_xy(bounds.right(), bounds.bottom()),
    ];
    transform.map_points(&mut corners);
    let [mut l, mut t, mut r, mut b] = [f32::MAX, f32::MAX, f32::MIN, f32::MIN];
    for p in corners {
        (l, t, r, b) = (l.min(p.x), t.min(p.y), r.max(p.x), b.max(p.y));
    }
    r + 2.0 <= read[0] || l - 2.0 >= read[2] || b + 2.0 <= read[1] || t - 2.0 >= read[3]
}

/// `path` as tiny-skia can fill it under `transform` on a picture `size`:
/// as it is within [NEAR] of it, else cut to it ([cut]); None when nothing
/// of it is left.
pub(crate) fn fillable(
    path: &Path,
    transform: Transform,
    size: (u32, u32),
) -> Option<std::borrow::Cow<'_, Path>> {
    if near(path.bounds(), transform, 0.0, size) {
        Some(std::borrow::Cow::Borrowed(path))
    } else {
        cut(path, transform, size, Cut::Fill).map(std::borrow::Cow::Owned)
    }
}

/// `stroke_path`, a stroke reaching past [NEAR] cut to the picture first,
/// after its dashes; one wider than [NEAR] is the outline tiny-skia would
/// fill for it, filled through [fill].
fn stroke_path(
    pixmap: &mut Pixmap,
    path: &Path,
    paint: &Paint,
    stroke: &Stroke,
    transform: Transform,
    mask: Option<&Mask>,
    at: Place,
) {
    let size = at.size;
    let reach = f64::from(stroke.width) * f64::from(stroke.miter_limit.max(1.0)) + 1.0;
    if near(path.bounds(), transform, reach, size) {
        trace(pixmap, path, paint, stroke, transform, mask, at);
        return;
    }
    // Nothing is drawn under a transform that is not finite.
    if !transform.is_finite() {
        return;
    }
    let dashed = match &stroke.dash {
        Some(dash) => path.dash(
            dash,
            tiny_skia::PathStroker::compute_resolution_scale(&transform),
        ),
        None => Some(path.clone()),
    };
    let solid = Stroke {
        dash: None,
        ..stroke.clone()
    };
    let Some(dashed) = dashed else {
        return;
    };
    let t = transform;
    let scale = f64::from(t.sx.hypot(t.ky).max(t.kx.hypot(t.sy)));
    if f64::from(stroke.width) * scale > NEAR {
        let resolution = tiny_skia::PathStroker::compute_resolution_scale(&transform);
        if let Some(outline) = dashed.stroke(&solid, resolution) {
            fill(
                pixmap,
                &outline,
                paint,
                FillRule::Winding,
                transform,
                mask,
                at,
            );
        }
    } else if let Some(cut) = cut(&dashed, transform, size, Cut::Stroke(reach)) {
        trace(pixmap, &cut, paint, &solid, transform, mask, at);
    }
}

/// `stroke_path` at `at`: on a band, the outline tiny-skia fills for it (its
/// dashes, then the stroke, in the path's units) laid as a fill is ([lay]);
/// a hairline is drawn moved (a 256th of a pixel apart at most).
fn trace(
    pixmap: &mut Pixmap,
    path: &Path,
    paint: &Paint,
    stroke: &Stroke,
    transform: Transform,
    mask: Option<&Mask>,
    at: Place,
) {
    if at.band.is_none() {
        pixmap.stroke_path(path, paint, stroke, transform, mask);
        return;
    }
    if hairline(stroke, transform) {
        let moved = transform.post_concat(at.shift());
        pixmap.stroke_path(path, paint, stroke, moved, mask);
        return;
    }
    let resolution = tiny_skia::PathStroker::compute_resolution_scale(&transform);
    let dashed;
    let path = match &stroke.dash {
        Some(dash) => match path.dash(dash, resolution) {
            Some(pieces) => {
                dashed = pieces;
                &dashed
            }
            None => return,
        },
        None => path,
    };
    if let Some(outline) = path.stroke(stroke, resolution) {
        lay(
            pixmap,
            &outline,
            paint,
            FillRule::Winding,
            transform,
            mask,
            at,
        );
    }
}

/// tiny-skia's `treat_as_hairline` (anti-aliased): no width, or under a
/// pixel each way under the transform.
fn hairline(stroke: &Stroke, transform: Transform) -> bool {
    if stroke.width == 0.0 {
        return true;
    }
    let linear = Transform::from_row(
        transform.sx,
        transform.ky,
        transform.kx,
        transform.sy,
        0.0,
        0.0,
    );
    let mut points = [
        tiny_skia::Point::from_xy(stroke.width, 0.0),
        tiny_skia::Point::from_xy(0.0, stroke.width),
    ];
    linear.map_points(&mut points);
    let fast_len = |p: tiny_skia::Point| {
        let (x, y) = (p.x.abs(), p.y.abs());
        x.max(y) + x.min(y) * 0.5
    };
    fast_len(points[0]) <= 1.0 && fast_len(points[1]) <= 1.0
}

/// Whether `bounds` (path units), outset by `reach` and placed by
/// `transform`, stay within [NEAR] of a picture `size`.
fn near(bounds: tiny_skia::Rect, transform: Transform, reach: f64, size: (u32, u32)) -> bool {
    let t = transform;
    let (l, r) = (
        f64::from(bounds.left()) - reach,
        f64::from(bounds.right()) + reach,
    );
    let (top, b) = (
        f64::from(bounds.top()) - reach,
        f64::from(bounds.bottom()) + reach,
    );
    let (w, h) = (f64::from(size.0), f64::from(size.1));
    [[l, top], [r, top], [l, b], [r, b]].iter().all(|&[x, y]| {
        let dx = f64::from(t.sx) * x + f64::from(t.kx) * y + f64::from(t.tx);
        let dy = f64::from(t.ky) * x + f64::from(t.sy) * y + f64::from(t.ty);
        (-NEAR..=w + NEAR).contains(&dx) && (-NEAR..=h + NEAR).contains(&dy)
    })
}

/// How a path is cut to the picture ([cut]).
#[derive(Clone, Copy)]
enum Cut {
    /// For a fill: what lies off the picture laid along its edge.
    Fill,
    /// For a stroke reaching this far (path units): what lies off the
    /// picture dropped.
    Stroke(f64),
}

/// `path` cut to the picture `size` it is drawn on under `transform`, in
/// the path's own units, where the picture (a few pixels round it) is held
/// in a box: the box the picture's corners mapped back make. Its pieces
/// near the box are kept as they are, a piece far larger than the picture
/// halved until its halves are near or off the box, and one off the box
/// dropped for a stroke (with the box outset by the stroke, so its ends
/// are far off the picture) or, for a fill, laid along the box's edge as its
/// projection onto it: each point moved to its nearest in the box, which
/// winds round every point of the box as the piece did, so the fill covers
/// the same pixels. None when the transform has no inverse or is not finite
/// (tiny-skia draws nothing under it either).
fn cut(path: &Path, transform: Transform, (width, height): (u32, u32), how: Cut) -> Option<Path> {
    use tiny_skia::PathSegment;
    type V = [f64; 2];
    /// A piece no wider or taller than this, in pixels, is kept.
    const SMALL: f64 = 4096.0;
    const PAD: f64 = 64.0;
    if !transform.is_finite() {
        return None;
    }
    let t = transform;
    let (sx, kx, tx) = (f64::from(t.sx), f64::from(t.kx), f64::from(t.tx));
    let (ky, sy, ty) = (f64::from(t.ky), f64::from(t.sy), f64::from(t.ty));
    let det = sx * sy - kx * ky;
    if det == 0.0 || !det.is_finite() {
        return None;
    }
    let place = |[x, y]: V| -> V { [sx * x + kx * y + tx, ky * x + sy * y + ty] };
    let back = |[x, y]: V| -> V {
        let (x, y) = (x - tx, y - ty);
        [(sy * x - kx * y) / det, (sx * y - ky * x) / det]
    };
    let reach = match how {
        Cut::Fill => 0.0,
        Cut::Stroke(reach) => reach,
    };
    let (w, h) = (f64::from(width) + PAD, f64::from(height) + PAD);
    let (mut l, mut top, mut r, mut b) = (f64::MAX, f64::MAX, f64::MIN, f64::MIN);
    for corner in [[-PAD, -PAD], [w, -PAD], [-PAD, h], [w, h]] {
        let [x, y] = back(corner);
        (l, top, r, b) = (l.min(x), top.min(y), r.max(x), b.max(y));
    }
    let area = [l - reach, top - reach, r + reach, b + reach];
    if !area.iter().all(|v| v.is_finite()) {
        return None;
    }
    let clamp = |[x, y]: V| -> V { [x.clamp(area[0], area[2]), y.clamp(area[1], area[3])] };

    struct Cutter {
        out: PathBuilder,
        /// Where the pen is, and whether a contour is open there.
        pen: Option<V>,
        /// Whether a piece of the contour was dropped.
        dropped: bool,
    }
    impl Cutter {
        fn to(&mut self, p: V) {
            match self.pen {
                Some(pen) if pen == p => {}
                Some(_) => self.out.line_to(p[0] as f32, p[1] as f32),
                None => self.out.move_to(p[0] as f32, p[1] as f32),
            }
            self.pen = Some(p);
        }
    }
    let point = |[x, y]: V| tiny_skia::Point::from_xy(x as f32, y as f32);
    let piece = |c: &mut Cutter, points: &[V]| {
        let mut stack = vec![(points.to_vec(), 0u32)];
        while let Some((points, depth)) = stack.pop() {
            let (mut pl, mut pt, mut pr, mut pb) = (f64::MAX, f64::MAX, f64::MIN, f64::MIN);
            for &p in &points {
                (pl, pt, pr, pb) = (pl.min(p[0]), pt.min(p[1]), pr.max(p[0]), pb.max(p[1]));
            }
            if !(pl.is_finite() && pt.is_finite() && pr.is_finite() && pb.is_finite()) {
                continue;
            }
            let (start, end) = (points[0], points[points.len() - 1]);
            if pr < area[0] || pl > area[2] || pb < area[1] || pt > area[3] {
                match how {
                    // Beyond one side: its projection runs along that side.
                    Cut::Fill => {
                        c.to(clamp(start));
                        c.to(clamp(end));
                    }
                    Cut::Stroke(_) => {
                        c.pen = None;
                        c.dropped = true;
                    }
                }
                continue;
            }
            let (mut dl, mut dt, mut dr, mut db) = (f64::MAX, f64::MAX, f64::MIN, f64::MIN);
            for &p in &points {
                let [x, y] = place(p);
                (dl, dt, dr, db) = (dl.min(x), dt.min(y), dr.max(x), db.max(y));
            }
            if (dr - dl).max(db - dt) <= SMALL || depth == 64 {
                c.to(start);
                let p = |i: usize| point(points[i]);
                match points.len() {
                    2 => c.out.line_to(p(1).x, p(1).y),
                    3 => c.out.quad_to(p(1).x, p(1).y, p(2).x, p(2).y),
                    _ => c
                        .out
                        .cubic_to(p(1).x, p(1).y, p(2).x, p(2).y, p(3).x, p(3).y),
                }
                c.pen = Some(end);
                continue;
            }
            // de Casteljau at a half, the first half on top.
            let mid = |a: V, b: V| [(a[0] + b[0]) / 2.0, (a[1] + b[1]) / 2.0];
            let mut rows = vec![points.clone()];
            while rows.last().is_some_and(|row| row.len() > 1) {
                let row = rows.last().expect("a row");
                let next = row.windows(2).map(|w| mid(w[0], w[1])).collect();
                rows.push(next);
            }
            let first: Vec<V> = rows.iter().map(|row| row[0]).collect();
            let second: Vec<V> = rows.iter().rev().map(|row| row[row.len() - 1]).collect();
            stack.push((second, depth + 1));
            stack.push((first, depth + 1));
        }
    };

    let mut c = Cutter {
        out: PathBuilder::new(),
        pen: None,
        dropped: false,
    };
    let v = |p: tiny_skia::Point| [f64::from(p.x), f64::from(p.y)];
    let mut first: Option<V> = None;
    let mut at: V = [0.0; 2];
    let close = |c: &mut Cutter, first: &mut Option<V>, at: V| {
        if let Some(start) = first.take() {
            match how {
                Cut::Fill => {
                    piece(c, &[at, start]);
                    c.to(clamp(start));
                    c.out.close();
                }
                // A contour kept whole stays closed (its first join).
                Cut::Stroke(_) => {
                    piece(c, &[at, start]);
                    if !c.dropped {
                        c.out.close();
                    }
                }
            }
            c.pen = None;
        }
    };
    for segment in path.segments() {
        match segment {
            PathSegment::MoveTo(p) => {
                close(&mut c, &mut first, at);
                at = v(p);
                first = Some(at);
                c.pen = None;
                c.dropped = false;
                if let Cut::Fill = how {
                    c.to(clamp(at));
                }
            }
            PathSegment::LineTo(p) => {
                piece(&mut c, &[at, v(p)]);
                at = v(p);
            }
            PathSegment::QuadTo(q, p) => {
                piece(&mut c, &[at, v(q), v(p)]);
                at = v(p);
            }
            PathSegment::CubicTo(q, r, p) => {
                piece(&mut c, &[at, v(q), v(r), v(p)]);
                at = v(p);
            }
            PathSegment::Close => close(&mut c, &mut first, at),
        }
    }
    if let Cut::Fill = how {
        close(&mut c, &mut first, at);
    }
    c.out.finish()
}

/// A note's copy (`width` by `height` pixels, drawn into `rect`) painted a
/// part at a time: the rows of the copy a band of the picture's rows reads
/// ([bitmap::Plan]), and around them as far as the items that meet them
/// reach ([Extent]), so each is cut by the band's edges only where it runs
/// straight down and its pixels in the rows read are the whole copy's. A
/// band takes at most [Copies::band_bytes]; a copy too wide for that is
/// painted a run of the picture's columns at a time. A note at a small
/// scale reads one copy row in hundreds, and one far past the picture none,
/// so neither is painted whole.
fn capture_in_bands(
    pixmap: &mut Pixmap,
    [width, height]: [u32; 2],
    rect: tiny_skia::Rect,
    list: &[Item],
    inks: &mut Inks,
    mask: Option<&Mask>,
) -> Result<(), Refusal> {
    let Some(plan) = bitmap::Plan::new(width, height, rect, (pixmap.width(), pixmap.height()))
    else {
        return Ok(());
    };
    // Its pixels and one clip's.
    const PIXEL: u64 = 5;
    let budget = inks.copies.band_bytes;
    let extents = list
        .iter()
        .map(|item| extent(item, inks))
        .collect::<Result<Vec<_>, _>>()?;
    let most = |of: fn(&Extent) -> f32| extents.iter().map(of).fold(0.0, f32::max).ceil() as i32;
    let (reach, reach_across) = (most(|e| e.tall), most(|e| e.wide));
    // The copy's whole width when it fits two rows and the reach about
    // them, else runs of the columns the picture's read, reaching across.
    let whole_width = u64::from(width) * (2 + 2 * reach as u64) * PIXEL <= budget;
    let widest = (budget / (2 * PIXEL)) as i32;
    let across = reach_across.min((widest - 1) / 4).max(0);
    inks.kept = Some(None);
    let [l, t, r, b] = plan.bounds;
    let mut x = l;
    while x < r {
        let (end, left, right, read) = if whole_width {
            (r, 0, width as i32 - 1, [0, width as i32])
        } else {
            let mut end = x + 1;
            while end < r && {
                let (first, last) = plan.columns(x, end + 1);
                last - first + 2 * across < widest
            } {
                end += 1;
            }
            let (first, last) = plan.columns(x, end);
            let left = (first - across).max(0);
            let right = (last + across).min(width as i32 - 1);
            (end, left, right, [first, last + 1])
        };
        let columns = right - left + 1;
        let deepest = (budget / (PIXEL * columns as u64)).max(2) as i32;
        // At most a quarter of the band each side, so a band reads half its
        // rows at least: a piece reaching further, if read, is cut by
        // tiny-skia ([trim]).
        let margin = reach.min(deepest / 4).max(0);
        let rows_most = deepest - 2 * margin;
        let mut y = t;
        while y < b {
            let (mut first, mut last) = plan.rows(y);
            let mut below = y + 1;
            while below < b {
                let (next_first, next_last) = plan.rows(below);
                if next_last.max(last) - next_first.min(first) + 1 > rows_most {
                    break;
                }
                (first, last) = (first.min(next_first), last.max(next_last));
                below += 1;
            }
            let top = (first - margin).max(0);
            let bottom = (last + margin).min(height as i32 - 1);
            let mut band = sheet(columns as u32, (bottom - top + 1) as u32)?;
            band.fill(tiny_skia::Color::WHITE);
            // What paints in the pixels read.
            let read = [
                read[0] as f32,
                first as f32,
                read[1] as f32,
                (last + 1) as f32,
            ];
            let at = Place {
                left,
                top,
                size: (width, height),
                band: Some(Band {
                    sheet: [
                        left as f32,
                        top as f32,
                        (right + 1) as f32,
                        (bottom + 1) as f32,
                    ],
                    read,
                }),
            };
            paint_band(&mut band, list, &extents, inks, None, at)?;
            let window = bitmap::Window {
                pixels: &band,
                left,
                top,
                width,
                height,
            };
            let part = Some([x, y, end, below]);
            bitmap::draw_part(
                pixmap,
                (0, 0),
                window,
                rect,
                Transform::identity(),
                false,
                mask,
                part,
            );
            y = below;
        }
        x = end;
    }
    inks.kept = None;
    Ok(())
}

fn paint_band(
    band: &mut Pixmap,
    list: &[Item],
    extents: &[Extent],
    inks: &mut Inks,
    mask: Option<&Mask>,
    at: Place,
) -> Result<(), Refusal> {
    let read = at.band.expect("painting a band").read;
    for (item, extent) in list.iter().zip(extents) {
        if extent.rect.is_some_and(|r| {
            r.left() >= read[2]
                || r.right() <= read[0]
                || r.top() >= read[3]
                || r.bottom() <= read[1]
        }) {
            continue;
        }
        if let Item::ClipPath { path, items } = item {
            let clip = clip_mask(band, path, mask, at)?;
            paint_band(band, items, &extent.children, inks, Some(&clip), at)?;
        } else {
            paint_item(band, item, inks, mask, at)?;
        }
    }
    Ok(())
}

/// Where an item of a note's copy paints, in the copy's pixels, and how far
/// past a band's rows the band reaches for the item meeting them to be cut
/// only where it runs straight down. tiny-skia cuts a path at a band's top
/// and bottom where it leaves the band: a straight-down edge keeps every
/// point, but a slanted or curved one starts again at the edge, rounded to
/// a 256th of a pixel, and its curves are split at their leftmost and
/// rightmost points, which flips a 16th of a pixel's coverage here and
/// there. So an item up to [ITEM_WHOLE] tall lies wholly in the band (a
/// glyph is its own path), and a taller one has each slanted or curved
/// piece in it.
struct Extent {
    // A note clips all of its paragraphs together. Keep their bounds so
    // a band skips entire glyph runs before visiting individual glyphs.
    children: Vec<Extent>,
    /// A pixel to spare; None where it is not worked out (it paints in
    /// every band).
    rect: Option<tiny_skia::Rect>,
    tall: f32,
    /// The same across, for a band of columns.
    wide: f32,
}

fn extent(item: &Item, inks: &mut Inks) -> Result<Extent, Refusal> {
    let mapped = |r: tiny_skia::Rect, t: Transform, pad: f32| {
        let mut corners = [
            tiny_skia::Point::from_xy(r.left(), r.top()),
            tiny_skia::Point::from_xy(r.right(), r.top()),
            tiny_skia::Point::from_xy(r.left(), r.bottom()),
            tiny_skia::Point::from_xy(r.right(), r.bottom()),
        ];
        t.map_points(&mut corners);
        let (mut l, mut t, mut r, mut b) = (f32::MAX, f32::MAX, f32::MIN, f32::MIN);
        for p in corners {
            (l, t, r, b) = (l.min(p.x), t.min(p.y), r.max(p.x), b.max(p.y));
        }
        tiny_skia::Rect::from_ltrb(l - pad, t - pad, r + pad, b + pad)
    };
    let outset = |r: tiny_skia::Rect, by: f32| {
        tiny_skia::Rect::from_ltrb(r.left() - by, r.top() - by, r.right() + by, r.bottom() + by)
    };
    // Whole when small, else its slanted and curved pieces and `ends` (a
    // stroke's caps and joins).
    let path_extent = |rect: Option<tiny_skia::Rect>, path: &Path, t: Transform, ends: f32| {
        let (tall, wide) = match rect {
            Some(rect) if rect.height().max(rect.width()) <= ITEM_WHOLE => {
                (rect.height(), rect.width())
            }
            _ => {
                let [tall, wide] = slanted(path, t);
                (tall + ends + 2.0, wide + ends + 2.0)
            }
        };
        Extent {
            rect,
            tall,
            wide,
            children: Vec::new(),
        }
    };
    let inner = |list: &[Item], inks: &mut Inks| -> Result<_, Refusal> {
        let mut children = Vec::with_capacity(list.len());
        let mut most = [0.0f32; 2];
        for item in list {
            let e = extent(item, inks)?;
            most = [most[0].max(e.tall), most[1].max(e.wide)];
            children.push(e);
        }
        Ok((most, children))
    };
    let whole = |rect: Option<tiny_skia::Rect>| Extent {
        children: Vec::new(),
        rect,
        tall: rect.map_or(0.0, |r| r.height().min(ITEM_WHOLE)),
        wide: rect.map_or(0.0, |r| r.width().min(ITEM_WHOLE)),
    };
    Ok(match item {
        Item::Fill {
            path, transform, ..
        } => path_extent(
            mapped(path.bounds(), *transform, 2.0),
            path,
            *transform,
            0.0,
        ),
        Item::Stroke {
            path,
            stroke,
            transform,
            ..
        } => {
            let rect = outset(path.bounds(), stroke.width * stroke.miter_limit.max(2.0))
                .and_then(|r| mapped(r, *transform, 2.0));
            let t = transform;
            let scale = t.sx.hypot(t.ky).max(t.kx.hypot(t.sy));
            // How far a cap or join reaches past its point, both ways.
            let join = match stroke.line_join {
                tiny_skia::LineJoin::Miter | tiny_skia::LineJoin::MiterClip => {
                    stroke.miter_limit.max(std::f32::consts::SQRT_2)
                }
                _ => std::f32::consts::SQRT_2,
            };
            let ends = stroke.width * join * scale;
            path_extent(rect, path, *transform, ends)
        }
        Item::Glyphs(run) => glyph_extent(run, inks)?,
        // Sampled the same on any band.
        Item::Image { rect, .. } | Item::Capture { rect, .. } => Extent {
            children: Vec::new(),
            rect: outset(*rect, 2.0),
            tall: 0.0,
            wide: 0.0,
        },
        Item::TurnedImage {
            rect, transform, ..
        } => whole(mapped(*rect, *transform, 2.0)),
        Item::Clip { rect, items } => {
            let ([tall, wide], children) = inner(items, inks)?;
            Extent {
                children,
                rect: outset(*rect, 2.0),
                tall,
                wide,
            }
        }
        Item::ClipPath { path, items } => {
            let own = path_extent(outset(path.bounds(), 2.0), path, Transform::identity(), 0.0);
            let ([tall, wide], children) = inner(items, inks)?;
            Extent {
                children,
                rect: own.rect,
                tall: own.tall.max(tall),
                wide: own.wide.max(wide),
            }
        }
        Item::Layer { items, .. } => {
            let ([tall, wide], children) = inner(items, inks)?;
            Extent {
                children,
                rect: None,
                tall,
                wide,
            }
        }
    })
}

/// The most pixels any piece of `path` but a line straight down spans
/// down, and any but a line straight across spans across, under `transform`
/// (with each contour's closing line, as a fill draws it).
fn slanted(path: &Path, transform: Transform) -> [f32; 2] {
    use tiny_skia::PathSegment;
    let mut most = [0.0f32; 2];
    let mut span = |points: &mut [tiny_skia::Point]| {
        transform.map_points(points);
        let (first, line) = (points[0], points.len() == 2);
        let [mut l, mut t, mut r, mut b] = [f32::MAX, f32::MAX, f32::MIN, f32::MIN];
        for p in points.iter() {
            (l, t, r, b) = (l.min(p.x), t.min(p.y), r.max(p.x), b.max(p.y));
        }
        if !(line && points[1].x == first.x) {
            most[0] = most[0].max(b - t);
        }
        if !(line && points[1].y == first.y) {
            most[1] = most[1].max(r - l);
        }
    };
    let (mut start, mut at) = (tiny_skia::Point::zero(), tiny_skia::Point::zero());
    for segment in path.segments() {
        match segment {
            PathSegment::MoveTo(p) => {
                span(&mut [at, start]);
                (start, at) = (p, p);
            }
            PathSegment::LineTo(p) => {
                span(&mut [at, p]);
                at = p;
            }
            PathSegment::QuadTo(q, p) => {
                span(&mut [at, q, p]);
                at = p;
            }
            PathSegment::CubicTo(q, r, p) => {
                span(&mut [at, q, r, p]);
                at = p;
            }
            PathSegment::Close => {
                span(&mut [at, start]);
                at = start;
            }
        }
    }
    span(&mut [at, start]);
    most.map(|v| if v.is_finite() { v } else { 0.0 })
}

/// A glyph run's [Extent]: each glyph's outline where [glyph_run] places it.
fn glyph_extent(run: &GlyphRun, inks: &mut Inks) -> Result<Extent, Refusal> {
    let (mut l, mut t, mut r, mut b) = (f32::MAX, f32::MAX, f32::MIN, f32::MIN);
    let (mut tall, mut wide) = (0.0f32, 0.0f32);
    for glyph in &run.glyphs {
        let id = glyph.face.id;
        let transform = glyph_place(run, glyph, inks.fonts)?;
        let bounds = if inks.fonts.is_colour(id) {
            // A colour glyph paints its own clip box: two ems each way.
            let em = 2.0 * f32::from(inks.fonts.metrics(id)?.units_per_em);
            tiny_skia::Rect::from_ltrb(-em, -em, em, em)
        } else {
            outline(inks.fonts, &mut inks.glyphs, id, glyph.id)?
                .as_ref()
                .map(Path::bounds)
        };
        let Some(bounds) = bounds else {
            continue;
        };
        let mut corners = [
            tiny_skia::Point::from_xy(bounds.left(), bounds.top()),
            tiny_skia::Point::from_xy(bounds.right(), bounds.top()),
            tiny_skia::Point::from_xy(bounds.left(), bounds.bottom()),
            tiny_skia::Point::from_xy(bounds.right(), bounds.bottom()),
        ];
        transform.map_points(&mut corners);
        let [mut left, mut top, mut right, mut bottom] = [f32::MAX, f32::MAX, f32::MIN, f32::MIN];
        for p in corners {
            (left, right) = (left.min(p.x), right.max(p.x));
            (top, bottom) = (top.min(p.y), bottom.max(p.y));
        }
        (l, t, r, b) = (l.min(left), t.min(top), r.max(right), b.max(bottom));
        // Each glyph is its own path, wholly on a band about it.
        tall = tall.max(bottom - top + 4.0);
        wide = wide.max(right - left + 4.0);
    }
    let finite = |v: f32| if v.is_finite() { v } else { 0.0 };
    Ok(Extent {
        children: Vec::new(),
        rect: tiny_skia::Rect::from_ltrb(l - 2.0, t - 2.0, r + 2.0, b + 2.0),
        tall: finite(tall),
        wide: finite(wide),
    })
}

/// A glyph's outline (None for a blank glyph), made once a draw.
fn outline<'g>(
    fonts: &Fonts,
    glyphs: &'g mut Glyphs,
    id: FaceId,
    glyph: u16,
) -> Result<&'g Option<Path>, Refusal> {
    Ok(match glyphs.entry((id, glyph)) {
        Entry::Occupied(found) => found.into_mut(),
        Entry::Vacant(slot) => {
            slot.insert(ooxml_raster::outline_path(&fonts.outline(id, glyph)?.cmds))
        }
    })
}

/// Where a glyph's outline is drawn: scaled to the size (y up to y down),
/// slanted when its face is, at its origin under the run's transform, an
/// origin on an unturned line snapped as Skia places glyphs with subpixel
/// positions (x to a quarter pixel, the baseline to a whole one).
fn glyph_place(
    run: &GlyphRun,
    glyph: &crate::display::PlacedGlyph,
    fonts: &Fonts,
) -> Result<Transform, Refusal> {
    let t = run.transform;
    let linear = Transform::from_row(t.sx, t.ky, t.kx, t.sy, 0.0, 0.0);
    let mut origin = tiny_skia::Point::from_xy(glyph.x, glyph.y);
    t.map_point(&mut origin);
    if run.snap {
        origin.x = ((origin.x + 0.125) * 4.0).floor() / 4.0;
        origin.y = (origin.y + 0.5).floor();
    }
    let upem = f32::from(fonts.metrics(glyph.face.id)?.units_per_em);
    let scale = run.size / upem;
    Ok(Transform::from_translate(origin.x, origin.y)
        .pre_concat(linear)
        .pre_concat(Transform::from_row(
            1.0,
            0.0,
            glyph.face.skew,
            1.0,
            0.0,
            0.0,
        ))
        .pre_scale(scale, -scale))
}

/// Each glyph's outline where [glyph_place] puts it. A colour emoji paints
/// its COLRv1 layers there instead ([colr]).
fn glyph_run(
    pixmap: &mut Pixmap,
    run: &GlyphRun,
    fonts: &Fonts,
    glyphs: &mut Glyphs,
    mask: Option<&Mask>,
    at: Place,
) -> Result<(), Refusal> {
    let paint = solid(run.color);
    for glyph in &run.glyphs {
        let id = glyph.face.id;
        let transform = glyph_place(run, glyph, fonts)?;
        if fonts.is_colour(id) {
            // Moved onto a band (a 256th of a pixel apart at most).
            let moved = if at.moved() {
                transform.post_concat(at.shift())
            } else {
                transform
            };
            if colr::paint(pixmap, fonts, id, glyph.id, moved, run.color, mask)? {
                continue;
            }
        }
        let Some(path) = outline(fonts, glyphs, id, glyph.id)? else {
            continue;
        };
        if at
            .band
            .is_some_and(|band| unread(path.bounds(), transform, band.read))
        {
            continue;
        }
        fill(pixmap, path, &paint, FillRule::Winding, transform, mask, at);
    }
    Ok(())
}

/// The coverage inside `path` (the drawing's pixels) on a sheet at `at`, and
/// inside the outer clip too: the outer clip's coverage times this one's.
fn clip_mask(
    pixmap: &Pixmap,
    path: &Path,
    outer: Option<&Mask>,
    at: Place,
) -> Result<Mask, Refusal> {
    let mut clip = Mask::new(pixmap.width(), pixmap.height())
        .ok_or_else(|| Refusal::Encode("a clip".into()))?;
    if let Some(path) = fillable(path, Transform::identity(), at.size) {
        clip.fill_path(&trim(&path, at), FillRule::Winding, true, at.shift());
    }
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
    /// half on a copy twice its place's size stays a black half.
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
        let pixmap = paint(
            &list,
            &HashMap::<String, Vec<u8>>::new(),
            &Fonts::load().unwrap(),
            Copies::DRAW,
        )
        .unwrap();
        let at = |x, y| {
            let p = pixmap.pixel(x, y).unwrap();
            (p.red(), p.green(), p.blue())
        };
        assert_eq!(at(0, 0), (255, 0, 0));
        assert_eq!(at(2, 3), (0, 0, 0));
        assert_eq!(at(3, 3), (0, 0, 0));
        assert_eq!(at(5, 3), (255, 255, 255));
    }

    #[test]
    fn a_clipped_picture_lowers_the_whole_copy_limit() {
        let copies = Copies::DRAW;
        let rect = Rect::from_xywh(0., 0., 400., 400.).unwrap();
        let content = [Item::ClipPath {
            path: PathBuilder::from_rect(rect),
            items: vec![Item::TurnedImage {
                picture: Picture {
                    source: "photo".into(),
                    missing: vec![],
                },
                rect,
                transform: Transform::from_rotate(17.),
            }],
        }];
        assert!(!copies.needs_bands(2_359_296, &content));
        assert!(copies.needs_bands(2_359_297, &content));
        assert!(!copies.needs_bands(4_718_592, &[]));
        assert!(copies.needs_bands(4_718_593, &[]));
    }

    /// A picture's file is decoded as it is painted: one the source holds is
    /// drawn, and one it lacks or can't read paints its placeholder instead.
    #[test]
    fn a_picture_is_decoded_when_painted() {
        let mut png = Vec::new();
        image::RgbaImage::from_pixel(4, 4, image::Rgba([0, 0, 255, 255]))
            .write_to(&mut std::io::Cursor::new(&mut png), image::ImageFormat::Png)
            .unwrap();
        let images = HashMap::from([("blue".to_owned(), png), ("bad".to_owned(), b"no".to_vec())]);
        let placeholder = |x: f32| Item::Fill {
            path: PathBuilder::from_rect(Rect::from_xywh(x, 0.0, 4.0, 4.0).unwrap()),
            color: Color::BLACK,
            rule: FillRule::Winding,
            transform: Transform::identity(),
        };
        let picture = |source: &str, x: f32| Item::Image {
            picture: Picture {
                source: source.to_owned(),
                missing: vec![placeholder(x)],
            },
            rect: Rect::from_xywh(x, 0.0, 4.0, 4.0).unwrap(),
        };
        let list = DisplayList {
            width: 12,
            height: 4,
            background: Color::WHITE,
            items: vec![
                picture("blue", 0.0),
                picture("gone", 4.0),
                picture("bad", 8.0),
            ],
        };
        let pixmap = paint(&list, &images, &Fonts::load().unwrap(), Copies::DRAW).unwrap();
        let at = |x| {
            let p = pixmap.pixel(x, 2).unwrap();
            (p.red(), p.green(), p.blue())
        };
        assert_eq!([at(1), at(5), at(9)], [(0, 0, 255), (0, 0, 0), (0, 0, 0)]);
    }

    /// Bars on whole pixels, whose edges cover the same pixels in any band.
    fn bars(width: f32, height: f32) -> Vec<Item> {
        (0..12)
            .map(|i| {
                let left = (width / 12.0 * i as f32).floor();
                let top = (height / 7.0 * (i % 7) as f32).floor();
                Item::Fill {
                    path: PathBuilder::from_rect(
                        Rect::from_ltrb(left, top, width, height).unwrap(),
                    ),
                    color: Color::from_rgba8(20 * i, 255 - 20 * i, 90, 255),
                    rule: FillRule::Winding,
                    transform: Transform::identity(),
                }
            })
            .collect()
    }

    /// A note's copy past [Copies::whole_max] painted a part at a time draws
    /// the picture's pixels the whole copy draws: a copy a little larger
    /// than the picture (bands of rows), and one 2,000 times as wide as its
    /// place (runs of columns, each band two of its rows).
    #[test]
    fn a_large_copy_in_parts_draws_as_the_whole_copy() {
        let fonts = Fonts::load().unwrap();
        let none = HashMap::<String, Vec<u8>>::new();
        for ([width, height], rect) in [
            (
                [4000, 2500],
                Rect::from_xywh(3.0, 5.0, 1500.0, 940.0).unwrap(),
            ),
            (
                [3_000_000, 12],
                Rect::from_xywh(10.0, 20.0, 1500.0, 6.0).unwrap(),
            ),
        ] {
            assert!(u64::from(width) * u64::from(height) > Copies::DRAW.whole_max);
            let items = bars(width as f32, height as f32);
            let mut parts = sheet(1568, 980).unwrap();
            let mut inks = Inks {
                fonts: &fonts,
                images: &none,
                glyphs: Glyphs::new(),
                copies: Copies::DRAW,
                kept: None,
            };
            capture_in_bands(&mut parts, [width, height], rect, &items, &mut inks, None).unwrap();
            let mut copy = sheet(width, height).unwrap();
            copy.fill(Color::WHITE);
            for item in &items {
                let at = Place::whole(&copy);
                paint_item(&mut copy, item, &mut inks, None, at).unwrap();
            }
            let mut whole = sheet(1568, 980).unwrap();
            bitmap::draw(&mut whole, &copy, rect, Transform::identity(), false, None);
            assert!(parts.data() == whole.data(), "{width}×{height}");
        }
    }

    /// Paths reaching far past the picture, up to what the overflow guard
    /// lets a board hold at the largest zoom (1e18 pixels), draw cut to the
    /// picture where tiny-skia would panic or lose them: a fill covers what
    /// it covers, a stroke is drawn where it passes and one wider than the
    /// picture covers it.
    #[test]
    fn far_paths_draw_cut_to_the_picture() {
        let mut pixmap = sheet(64, 64).unwrap();
        let far = 1e18_f32;
        let paint = solid(Color::BLACK);
        let at = |pixmap: &Pixmap, x, y| pixmap.pixel(x, y).unwrap().alpha();
        // A huge square whose right side runs down column 32, and a huge
        // ring (even-odd) round it, which covers nothing here.
        let mut shapes = PathBuilder::new();
        shapes.push_rect(Rect::from_ltrb(-far, -far, 32.0, far).unwrap());
        shapes.push_circle(0.0, 0.0, far / 2.0);
        shapes.push_circle(0.0, 0.0, far / 4.0);
        let shapes = shapes.finish().unwrap();
        let whole = Place::whole(&pixmap);
        fill(
            &mut pixmap,
            &shapes,
            &paint,
            FillRule::EvenOdd,
            Transform::identity(),
            None,
            whole,
        );
        assert_eq!([at(&pixmap, 31, 32), at(&pixmap, 32, 32)], [255, 0]);

        // A line from far left to far right, two pixels wide, dashed.
        let mut pixmap = sheet(64, 64).unwrap();
        let mut line = PathBuilder::new();
        line.move_to(-far, 40.0);
        line.line_to(far, 40.0);
        let line = line.finish().unwrap();
        let stroke = Stroke {
            width: 2.0,
            ..Stroke::default()
        };
        stroke_path(
            &mut pixmap,
            &line,
            &paint,
            &stroke,
            Transform::identity(),
            None,
            whole,
        );
        assert_eq!([at(&pixmap, 20, 40), at(&pixmap, 20, 36)], [255, 0]);

        // A small square stroked 1e12 wide, dashed, under a zoom of 1e6.
        let mut pixmap = sheet(64, 64).unwrap();
        let square = PathBuilder::from_rect(Rect::from_xywh(0.0, 0.0, 1e-5, 1e-5).unwrap());
        let wide = Stroke {
            width: 1e12,
            dash: tiny_skia::StrokeDash::new(vec![1e12, 1e12], 0.0),
            ..Stroke::default()
        };
        let zoom = Transform::from_scale(1e6, 1e6);
        stroke_path(&mut pixmap, &square, &paint, &wide, zoom, None, whole);
        assert_eq!(at(&pixmap, 32, 32), 255);

        // Under a transform that is not finite nothing is drawn, as
        // tiny-skia draws nothing (a chart's axis up to 0 once panicked).
        let mut pixmap = sheet(64, 64).unwrap();
        let lost = Transform::from_translate(0.0, f32::NAN);
        fill(
            &mut pixmap,
            &shapes,
            &paint,
            FillRule::Winding,
            lost,
            None,
            whole,
        );
        stroke_path(&mut pixmap, &line, &paint, &wide, lost, None, whole);
        assert!(pixmap.data().iter().all(|&byte| byte == 0));
    }
}
