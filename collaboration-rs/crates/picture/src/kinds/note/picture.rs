//! A picture block's parts besides its file (`affine/blocks/image`,
//! `image-block.ts`): its caption (`BlockCaptionEditor`'s textarea) and the
//! card the page shows when the file can't be had
//! (`affine-image-fallback-card`, `image-block-fallback.ts`), as html2canvas
//! draws them.
//!
//! A note's picture without its file is that card, not the board's own
//! "Image not available" box (`missingImage`, `kinds::image`): Done
//! captures the note's DOM, where the image block shows the card. Its words
//! take `--affine-font-family` (Inter, then the system's), which the app
//! never loads: Done draws them in the device's face, and the server in the
//! stack's Arial (Liberation Sans), as it draws footnote labels.

use tiny_skia::{Color, FillRule, PathBuilder, Rect};

use super::icons;
use super::inline::{
    SYSTEM_FAMILY, TEXT_FAMILY, fill_text, layout_unit, page_baseline, run_box, snapped,
};
use super::layout::icon;
use super::{Curves, Painter};
use crate::Refusal;
use crate::fonts::Fonts;
use crate::text::{Font, graphemes, line_breaks};

/// The capy style's body text (`--body-font-size: 0.925rem`), which a
/// picture block inherits, on the note's 22.8px lines: the strut of its
/// caption's line, and the 1em its card's icon is.
const BODY_SIZE: f64 = 14.8;
const BODY_LINE: f64 = 22.8;
const WEIGHT: &str = "500";
/// `.block-caption-editor`: `--affine-font-sm` on the body's 1.45 lines,
/// 4px below the picture, `--affine-icon-color`.
const CAPTION_SIZE: f64 = 14.0;
const CAPTION_LINE: f64 = 20.3;
const CAPTION_GAP: f64 = 4.0;

fn caption_colour() -> Color {
    Color::from_rgba8(119, 117, 125, 255)
}

/// The card: 12px of padding in a 1px border, 8px corners; a 22px title
/// row (a 16px icon box, 8px, the title) over a 20px description, 8px
/// apart; `layer/background/secondary` and `tertiary`, `status/error`,
/// `--affine-placeholder-color`, `--affine-text-secondary-color`.
const CARD_INSET: f64 = 13.0;
const CARD_RADIUS: f64 = 8.0;
const ICON_BOX: f64 = 16.0;
const TITLE_GAP: f64 = 8.0;
const TITLE_LINE: f64 = 22.0;
const DESCRIPTION_LINE: f64 = 20.0;
pub const CARD_HEIGHT: f64 = 2.0 * CARD_INSET + TITLE_LINE + 8.0 + DESCRIPTION_LINE;
/// The state `resolveStateWith` gives an image block whose blob is none
/// (`${kind} not found`).
const TITLE: &str = "Image";
const DESCRIPTION: &str = "Image not found";

fn rgb(r: u8, g: u8, b: u8) -> Color {
    Color::from_rgba8(r, g, b, 255)
}

fn caption_font(fonts: &Fonts) -> Result<Font<'_>, Refusal> {
    Font::new(fonts, TEXT_FAMILY, WEIGHT, false, CAPTION_SIZE)
}

/// How many rows a textarea `width` wide wraps one line of `text` into
/// (`white-space: pre-wrap; overflow-wrap: break-word`): at the furthest
/// opportunity whose text fits, the spaces before it hanging past the
/// edge, else between graphemes.
fn rows(font: &Font, text: &str, width: f64) -> Result<usize, Refusal> {
    if text.is_empty() {
        return Ok(1);
    }
    let clusters = font.clusters(text, &[])?;
    let x = |at: usize| -> f64 {
        clusters
            .iter()
            .take_while(|(start, ..)| *start < at)
            .map(|(.., advance)| advance)
            .sum()
    };
    let breaks = line_breaks(text);
    let bounds = graphemes(text);
    let (mut rows, mut start) = (0, 0);
    while start < text.len() {
        let fits = |end: usize| {
            let shown = start + text[start..end].trim_end_matches(' ').len();
            snapped(x(shown) - x(start)) <= width
        };
        let furthest = |stops: &[usize]| {
            stops
                .iter()
                .copied()
                .skip_while(|&at| at <= start)
                .take_while(|&at| fits(at))
                .last()
        };
        start = furthest(&breaks)
            .or_else(|| furthest(&bounds))
            .or_else(|| bounds.iter().copied().find(|&at| at > start))
            .unwrap_or(text.len());
        rows += 1;
    }
    Ok(rows)
}

/// The caption's rows in a textarea `width` wide (`field-sizing: content`
/// makes it as tall as they are).
fn caption_rows(font: &Font, caption: &str, width: f64) -> Result<usize, Refusal> {
    if caption.contains('\t') {
        // A textarea's tab stops, which only a paste can put there.
        return Err(Refusal::Unsupported("tabs in picture captions".into()));
    }
    caption
        .split('\n')
        .map(|line| rows(font, line, width))
        .sum()
}

/// The caption's line under a picture, `width` wide from (x, top): the
/// textarea (an inline-block 4px down, its baseline its last row's) on the
/// block's strut. html2canvas draws a textarea's value as one line centred
/// in its box (`renderReplacedElement`: `fillText` of the whole value,
/// whitespace as spaces), cut at the box. Returns the line's height.
pub fn caption(
    fonts: &Fonts,
    text: &str,
    [x, top, width]: [f64; 3],
    painter: &mut Painter,
) -> Result<f64, Refusal> {
    let font = caption_font(fonts)?;
    let row = layout_unit(CAPTION_LINE);
    let count = caption_rows(&font, text, width)? as f64;
    let strut = Font::new(fonts, TEXT_FAMILY, WEIGHT, false, BODY_SIZE)?;
    let strut_above = page_baseline(fonts, &strut, BODY_LINE)?;
    let strut_below = layout_unit(BODY_LINE) - strut_above;
    let own = page_baseline(fonts, &font, CAPTION_LINE)?;
    let above = CAPTION_GAP + (count - 1.0) * row + own;
    let below = row - own;
    let baseline = top + above.max(strut_above);
    let box_top = baseline - above + CAPTION_GAP;
    let (glyphs, advance) = font.shape(text)?;
    let ascent = fonts.vertical(font.face, CAPTION_SIZE)?.ascent;
    if let Some(clip) =
        Rect::from_xywh(x as f32, box_top as f32, width as f32, (count * row) as f32)
    {
        let mut inner = Painter::default();
        let left = x + width / 2.0 - advance / 2.0;
        fill_text(
            &font,
            caption_colour(),
            glyphs,
            [left, box_top + ascent],
            &mut inner,
        );
        painter.clipped(PathBuilder::from_rect(clip), |clipped| {
            clipped.items = inner.items;
        });
    }
    Ok(above.max(strut_above) + below.max(strut_below))
}

/// The caption's max-content width: its widest line (`field-sizing:
/// content`; a percentage width counts as none there).
pub fn caption_width(fonts: &Fonts, text: &str) -> Result<f64, Refusal> {
    let font = caption_font(fonts)?;
    text.split('\n').try_fold(0f64, |widest, line| {
        Ok(widest.max(snapped(font.width(line.trim_end_matches(' '))?)))
    })
}

fn title_font(fonts: &Fonts) -> Result<Font<'_>, Refusal> {
    Font::new(fonts, SYSTEM_FAMILY, "600", false, 14.0)
}

fn description_font(fonts: &Fonts) -> Result<Font<'_>, Refusal> {
    Font::new(fonts, SYSTEM_FAMILY, "400", false, 12.0)
}

/// `text` cut to fit `max` with an ellipsis after it, as html2canvas cuts
/// it (`truncateTextWithEllipsis`: the most graphemes that fit with "…").
fn truncated(font: &Font, text: &str, max: f64) -> Result<String, Refusal> {
    let ellipsis = font.width("\u{2026}")?;
    let bounds = graphemes(text);
    let (mut lo, mut hi) = (0, bounds.len());
    while lo < hi {
        let mid = (lo + hi).div_ceil(2);
        let end = bounds[mid - 1];
        if font.width(&text[..end])? + ellipsis <= max {
            lo = mid;
        } else {
            hi = mid - 1;
        }
    }
    let end = if lo == 0 { 0 } else { bounds[lo - 1] };
    Ok(format!("{}\u{2026}", &text[..end]))
}

/// One `.truncate` line (`overflow: hidden; white-space: nowrap;
/// text-overflow: ellipsis`) in its box, as html2canvas draws it
/// (`renderEllipsisText`): when its words run together (it joins them
/// without their spaces) are wider than the box, those cut with "…";
/// else the text as laid out. Cut at the box either way.
fn truncate_line(
    fonts: &Fonts,
    font: &Font,
    text: &str,
    [x, y, w, h]: [f64; 4],
    colour: Color,
    painter: &mut Painter,
) -> Result<(), Refusal> {
    let (top, _, ascent) = run_box(fonts, font, h)?;
    let joined: String = text.split_whitespace().collect();
    let shown = if font.width(&joined)? <= w {
        text.to_owned()
    } else {
        truncated(font, &joined, w)?
    };
    let (glyphs, _) = font.shape(&shown)?;
    if let Some(clip) = Rect::from_xywh(x as f32, y as f32, w as f32, h as f32) {
        let mut inner = Painter::default();
        fill_text(font, colour, glyphs, [x, y + top + ascent], &mut inner);
        painter.clipped(PathBuilder::from_rect(clip), |clipped| {
            clipped.items = inner.items;
        });
    }
    Ok(())
}

/// The card in place of a picture whose file can't be had, `width` wide at
/// (x, top) (`width: 100%`, whatever the picture's own size): its fill and
/// border, the broken-picture icon (1em of the body's size, centred in
/// its box and the row), the title (as wide as it is, up to the row) and
/// the description at the bottom (`justify-content: space-between`).
pub fn missing(
    fonts: &Fonts,
    [x, top, width]: [f64; 3],
    painter: &mut Painter,
) -> Result<f64, Refusal> {
    let curves = Curves::new([x, top, width, CARD_HEIGHT], CARD_RADIUS, 1.0);
    if let Some(path) = curves.border_box() {
        painter.fill(path, rgb(245, 245, 245), FillRule::Winding);
    }
    for side in 0..4 {
        curves.solid_side(side, rgb(243, 243, 243), painter);
    }
    let (left, row, room) = (x + CARD_INSET, top + CARD_INSET, width - 2.0 * CARD_INSET);
    let size = layout_unit(BODY_SIZE);
    let at = [
        left + (ICON_BOX - size) / 2.0,
        row + (TITLE_LINE - size) / 2.0,
        size,
    ];
    for part in &icons::BROKEN_IMAGE {
        icon(part, at, rgb(237, 63, 63), painter);
    }
    let title = title_font(fonts)?;
    let title_x = left + ICON_BOX + TITLE_GAP;
    let title_w = snapped(title.width(TITLE)?).min((room - ICON_BOX - TITLE_GAP).max(0.0));
    truncate_line(
        fonts,
        &title,
        TITLE,
        [title_x, row, title_w, TITLE_LINE],
        rgb(192, 191, 193),
        painter,
    )?;
    truncate_line(
        fonts,
        &description_font(fonts)?,
        DESCRIPTION,
        [
            left,
            top + CARD_HEIGHT - CARD_INSET - DESCRIPTION_LINE,
            room.max(0.0),
            DESCRIPTION_LINE,
        ],
        rgb(142, 141, 145),
        painter,
    )?;
    Ok(CARD_HEIGHT)
}

/// The card's max-content width: its padding and border round the wider of
/// the title row and the description.
pub fn missing_width(fonts: &Fonts) -> Result<f64, Refusal> {
    let title = snapped(title_font(fonts)?.width(TITLE)?);
    let description = snapped(description_font(fonts)?.width(DESCRIPTION)?);
    Ok(2.0 * CARD_INSET + (ICON_BOX + TITLE_GAP + title).max(description))
}
