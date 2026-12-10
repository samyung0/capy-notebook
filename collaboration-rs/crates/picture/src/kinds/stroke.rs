//! Pen and highlighter strokes (`affine/gfx/brush/src/renderer/element`):
//! the stored points' outline (perfect-freehand) filled in the stroke's
//! colour, turned about its box's middle.

use tiny_skia::FillRule;
use yrs::Any;

use super::{Ctx, Props};
use crate::board::{Item, Value};
use crate::freehand::{InputPoint, outline, svg_path};
use crate::{Refusal, colour, display};

/// `DefaultTheme.black` (light) and `hightlighterColor`.
const BRUSH_COLOUR: &str = "#000000";
const HIGHLIGHTER_COLOUR: &str = "#84cfff4d";

pub fn draw(item: &Item, ctx: &Ctx) -> Result<Vec<display::Item>, Refusal> {
    let p = Props(item);
    let [x, y, w, h] = p.xywh()?;
    let rotate = p.number("rotate", 0.0)?;
    let highlighter = item.kind == "highlighter";
    // The models' widths: a brush's 4, a highlighter's 18
    // (`DEFAULT_HIGHLIGHTER_LINE_WIDTH`).
    let line_width = p.number("lineWidth", if highlighter { 18.0 } else { 4.0 })?;
    let fallback = if highlighter {
        HIGHLIGHTER_COLOUR
    } else {
        BRUSH_COLOUR
    };
    let Some(color) = colour::resolve(p.raw("color"), fallback)? else {
        return Ok(Vec::new());
    };
    let points = match p.raw("points") {
        Some(Value::Plain(Any::Buffer(bytes))) => decode(bytes)
            .ok_or_else(|| Refusal::Board(format!("{} {}: points", item.kind, item.id)))?,
        _ => return Err(Refusal::Board(format!("{} {}: points", item.kind, item.id))),
    };
    let Some(path) = svg_path(&outline(&points, line_width)) else {
        return Ok(Vec::new());
    };
    let (cx, cy) = (w / 2.0, h / 2.0);
    let matrix = ctx
        .frame
        .origin(x, y)
        .translate(cx, cy)
        .rotate(rotate)
        .translate(-cx, -cy);
    Ok(vec![display::Item::Fill {
        path,
        color,
        rule: FillRule::Winding,
        transform: matrix.transform(),
    }])
}

/// Stored points (`strokePoints.ts`): a 4-byte header (values per point, 2
/// or 3, then zeros) and little-endian f32s, relative to the stroke's box.
fn decode(bytes: &[u8]) -> Option<Vec<InputPoint>> {
    let (header, values) = bytes.split_at_checked(4)?;
    let stride = usize::from(header[0]);
    if !matches!(stride, 2 | 3) || header[1..] != [0, 0, 0] || values.len() % (stride * 4) != 0 {
        return None;
    }
    let floats: Vec<f64> = values
        .as_chunks::<4>()
        .0
        .iter()
        .map(|chunk| f64::from(f32::from_le_bytes(*chunk)))
        .collect();
    if !floats.iter().all(|n| n.is_finite()) {
        return None;
    }
    Some(
        floats
            .chunks_exact(stride)
            .map(|point| (point[0], point[1], point.get(2).copied()))
            .collect(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decodes_points_with_and_without_pressure() {
        let mut bytes = vec![3u8, 0, 0, 0];
        for value in [1.5f32, -2.0, 0.5] {
            bytes.extend(value.to_le_bytes());
        }
        assert_eq!(decode(&bytes), Some(vec![(1.5, -2.0, Some(0.5))]));
        assert_eq!(decode(&[2, 0, 0, 0]), Some(vec![]));
        assert_eq!(decode(&[2, 0, 0, 0, 1]), None);
    }
}
