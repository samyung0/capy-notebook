//! Text elements (`affine/gfx/text/src/element-renderer`): runs wrapped to
//! the box's width, each line's runs side by side, set on the ideographic
//! baseline of the line's bottom, turned about the box's middle.

use super::{Align, Ctx, Props, fill_text};
use crate::board::Item;
use crate::text::{Font, wrapped_lines};
use crate::{Refusal, colour, display};

/// `DefaultTheme.textColor`'s light side.
const TEXT_COLOUR: &str = "#000000";

pub fn draw(item: &Item, ctx: &Ctx) -> Result<Vec<display::Item>, Refusal> {
    let p = Props(item);
    let [x, y, w, h] = p.xywh()?;
    let rotate = p.number("rotate", 0.0)?;
    let font = Font::new(
        ctx.fonts,
        p.string("fontFamily", "blocksuite:surface:Inter")?,
        p.string("fontWeight", "400")?,
        p.string("fontStyle", "normal")? == "italic",
        p.number("fontSize", 16.0)?,
    )?;
    let text_align = p.string("textAlign", "center")?;
    let colour = colour::resolve(p.raw("color"), TEXT_COLOUR)?;
    let (cx, cy) = (w / 2.0, h / 2.0);
    let matrix = ctx
        .frame
        .origin(x, y)
        .translate(cx, cy)
        .rotate(rotate)
        .translate(-cx, -cy);

    let runs = p.text("text")?.unwrap_or(&[]);
    let lines = wrapped_lines(&font, runs, w)?;
    let metrics = font.metrics()?;
    let start = match text_align {
        "center" => w / 2.0,
        "right" => w,
        _ => 0.0,
    };
    // 0.5: the editor's line padding.
    let nudge = match text_align {
        "center" => 0.0,
        "right" => -0.5,
        _ => 0.5,
    };
    let align = Align::of(text_align);
    let mut out = Vec::new();
    for (index, line) in lines.iter().enumerate() {
        // `textBaseline = 'ideographic'`: y is the line's bottom, the
        // descent below the alphabetic baseline (no BASE table in the faces).
        let baseline = (index as f64 + 1.0) * metrics.line_height - metrics.descent;
        let mut before = 0.0;
        for run in line {
            out.extend(fill_text(
                &font,
                run,
                start + before + nudge,
                baseline,
                align,
                colour,
                matrix,
            )?);
            before += font.text_width(run)?;
        }
    }
    Ok(out)
}
