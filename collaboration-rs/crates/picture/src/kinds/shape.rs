//! General shapes (`affine/gfx/shape/src/element-renderer/shape`): the
//! outline `drawGeneralShape` builds, stroked and filled in its order
//! (stroke, fill with the shadow, then fill and stroke again), and the
//! text `renderText` lays over it, in the transform each type's renderer
//! leaves behind.

use std::f64::consts::PI;

use tiny_skia::{Color, FillRule, LineCap, LineJoin, Path, PathBuilder, Point, Stroke, Transform};
use yrs::Any;

use super::{Align, Ctx, Props, fill_text};
use crate::Refusal;
use crate::board::{Item, Value};
use crate::colour;
use crate::conic::conic_to;
use crate::display::{self, Dash};
use crate::geometry::Matrix;
use crate::text::{Font, wrapped_lines};

/// `DefaultTheme.shapeFillColor`, `shapeStrokeColor` (Medium yellow) and
/// `shapeTextColor` (pure black).
const SHAPE_COLOUR: &str = "#fcd34d";
const SHAPE_TEXT: &str = "#000000";

/// `POLYGON_SHAPES`: each polygon type's corners as fractions of its box.
pub(super) fn corners_of(shape_type: &str) -> Option<&'static [[f64; 2]]> {
    Some(match shape_type {
        "rightTriangle" => &[[0.0, 0.0], [1.0, 1.0], [0.0, 1.0]],
        "parallelogram" => &[[0.25, 0.0], [1.0, 0.0], [0.75, 1.0], [0.0, 1.0]],
        "trapezium" => &[[0.25, 0.0], [0.75, 0.0], [1.0, 1.0], [0.0, 1.0]],
        "pentagon" => &[
            [0.5, 0.0],
            [1.0, 0.38],
            [0.81, 1.0],
            [0.19, 1.0],
            [0.0, 0.38],
        ],
        "hexagon" => &[
            [0.25, 0.0],
            [0.75, 0.0],
            [1.0, 0.5],
            [0.75, 1.0],
            [0.25, 1.0],
            [0.0, 0.5],
        ],
        _ => return None,
    })
}

pub fn draw(item: &Item, ctx: &Ctx) -> Result<Vec<display::Item>, Refusal> {
    let p = Props(item);
    let style = p.string("shapeStyle", "General")?;
    let shape_type = p.string("shapeType", "rect")?;
    let [x, y, w, h] = p.xywh()?;
    let rotate = p.number("rotate", 0.0)?;
    let stroke_width = p.number("strokeWidth", 4.0)?;
    let fill = if p.boolean("filled", false)? {
        colour::resolve(p.raw("fillColor"), SHAPE_COLOUR)?
    } else {
        None
    };
    let stroke_colour = colour::resolve(p.raw("strokeColor"), SHAPE_COLOUR)?;

    // Each renderer moves the matrix into the outline's frame: inside half
    // the stroke, turned about that inner box's middle.
    let m0 = ctx.frame.origin(x, y);
    let offset = stroke_width.max(0.0) / 2.0;
    let (rw, rh) = if shape_type == "ellipse" {
        ((w - offset * 2.0).max(1.0), (h - offset * 2.0).max(1.0))
    } else {
        (w - offset * 2.0, h - offset * 2.0)
    };
    let (cx, cy) = (rw / 2.0, rh / 2.0);
    let inner = m0
        .translate(offset, offset)
        .translate(cx, cy)
        .rotate(rotate)
        .translate(-cx, -cy);

    let mut out = Vec::new();
    // Skia turns conics into quads within a quarter of a device pixel.
    let tolerance = (0.25 / ctx.frame.scale) as f32;
    if style != "General" {
        // Hand-drawn: rough.js from the shape's seed, no shadow.
        let filled = p.boolean("filled", false)?.then_some(fill);
        out.extend(super::rough::shape(
            &p,
            shape_type,
            style,
            (rw, rh),
            filled,
            stroke_colour,
            SHAPE_COLOUR,
            inner,
            [ctx.frame.width, ctx.frame.height],
        )?);
    } else if let Some(path) = outline(&p, shape_type, w, h, stroke_width, tolerance)? {
        let transform = inner.transform();
        // A canvas ignores a line width that is not above zero, keeping 1.
        let width = if stroke_width > 0.0 {
            stroke_width
        } else {
            1.0
        };
        let stroke_colour = match p.string("strokeStyle", "solid")? {
            "none" => None,
            _ => stroke_colour,
        };
        let dash = p.string("strokeStyle", "solid")? == "dash";
        let stroke = Stroke {
            width: width as f32,
            miter_limit: 10.0,
            line_cap: LineCap::Butt,
            line_join: LineJoin::Miter,
            dash: None,
        };
        let dash = dash.then(|| Dash::new(vec![12.0, 12.0]));
        let stroke_item = |color: Color, transform: Transform| display::Item::Stroke {
            path: path.clone(),
            color,
            stroke: stroke.clone(),
            dash: dash.clone(),
            transform,
        };
        let fill_item = |color: Color, transform: Transform| display::Item::Fill {
            path: path.clone(),
            color,
            rule: FillRule::Winding,
            transform,
        };
        // A hard shadow (blur 0; soft ones are off, `enable_shape_shadow_blur`)
        // is the same paint moved by its offset in device pixels, scaled by
        // the transform's `a` as the renderer scales it.
        let shadow = shadow(&p, inner)?;
        if let Some(color) = stroke_colour {
            if let Some((shadow_colour, shift)) = shadow {
                out.push(stroke_item(shadow_colour, transform.post_concat(shift)));
            }
            out.push(stroke_item(color, transform));
        }
        if let Some(color) = fill {
            if let Some((shadow_colour, shift)) = shadow {
                out.push(fill_item(shadow_colour, transform.post_concat(shift)));
            }
            out.push(fill_item(color, transform));
            out.push(fill_item(color, transform));
        }
        if let Some(color) = stroke_colour {
            out.push(stroke_item(color, transform));
        }
    }

    // `rect` turns the matrix back to the box's own corner; the others leave
    // it at the inner box.
    let text_matrix = if shape_type == "rect" {
        inner
            .translate(cx, cy)
            .rotate(-rotate)
            .translate(-cx, -cy)
            .translate(-offset, -offset)
            .translate(cx, cy)
            .rotate(rotate)
            .translate(-cx, -cy)
    } else {
        inner
    };
    // The board's marks, over the shape and under its text (local change
    // 87), from the matrix the renderer got.
    out.extend(super::marks::draw(&p, ctx, m0)?);
    out.extend(text(&p, ctx, w, h, text_matrix)?);
    Ok(out)
}

/// `drawGeneralShape`'s path, in the inner frame: the box less the whole
/// stroke width.
fn outline(
    p: &Props,
    shape_type: &str,
    w: f64,
    h: f64,
    stroke_width: f64,
    tolerance: f32,
) -> Result<Option<Path>, Refusal> {
    let size_offset = stroke_width.max(0.0);
    let w = (w - size_offset).max(0.0);
    let h = (h - size_offset).max(0.0);
    let mut path = PathBuilder::new();
    match shape_type {
        "rect" => rounded_rect(&mut path, w, h, p.number("radius", 0.0)?, tolerance),
        "diamond" => polygon(
            &mut path,
            &[[w / 2.0, 0.0], [w, h / 2.0], [w / 2.0, h], [0.0, h / 2.0]],
        ),
        "triangle" => polygon(&mut path, &[[w / 2.0, 0.0], [w, h], [0.0, h]]),
        "ellipse" => ellipse(&mut path, w / 2.0, h / 2.0, w / 2.0, h / 2.0, tolerance),
        "polygon" => {
            // A `polygon`'s own corners, `[[fx, fy], …]`; none drawn without.
            let corners: Vec<[f64; 2]> = match p.raw("corners") {
                Some(Value::Plain(Any::Array(corners))) => corners
                    .iter()
                    .map(|corner| match corner {
                        Any::Array(pair) => match pair.as_ref() {
                            [Any::Number(fx), Any::Number(fy)] => Ok([fx * w, fy * h]),
                            _ => Err(Refusal::Board(format!("shape {}: corners", p.0.id))),
                        },
                        _ => Err(Refusal::Board(format!("shape {}: corners", p.0.id))),
                    })
                    .collect::<Result<_, _>>()?,
                None => Vec::new(),
                Some(_) => return Err(Refusal::Board(format!("shape {}: corners", p.0.id))),
            };
            polygon(&mut path, &corners)
        }
        other => match corners_of(other) {
            Some(corners) => polygon(
                &mut path,
                &corners
                    .iter()
                    .map(|[fx, fy]| [fx * w, fy * h])
                    .collect::<Vec<_>>(),
            ),
            None => {
                return Err(Refusal::Board(format!(
                    "shape {}: shapeType {other}",
                    p.0.id
                )));
            }
        },
    }
    Ok(path.finish())
}

fn polygon(path: &mut PathBuilder, corners: &[[f64; 2]]) {
    for (i, [x, y]) in corners.iter().enumerate() {
        if i == 0 {
            path.move_to(*x as f32, *y as f32);
        } else {
            path.line_to(*x as f32, *y as f32);
        }
    }
    if !corners.is_empty() {
        path.close();
    }
}

/// `drawRect`: a radius under 1 is a share of the shorter side.
fn rounded_rect(path: &mut PathBuilder, w: f64, h: f64, radius: f64, tolerance: f32) {
    let r = if radius < 1.0 {
        (w * radius).min(h * radius).max(0.0)
    } else {
        radius
    };
    let mut at = (r, 0.0);
    path.move_to(r as f32, 0.0);
    line_to(path, &mut at, (w - r, 0.0));
    arc_to(path, &mut at, (w, 0.0), (w, r), r, tolerance);
    line_to(path, &mut at, (w, h - r));
    arc_to(path, &mut at, (w, h), (w - r, h), r, tolerance);
    line_to(path, &mut at, (r, h));
    arc_to(path, &mut at, (0.0, h), (0.0, h - r), r, tolerance);
    line_to(path, &mut at, (0.0, r));
    arc_to(path, &mut at, (0.0, 0.0), (r, 0.0), r, tolerance);
    path.close();
}

fn line_to(path: &mut PathBuilder, at: &mut (f64, f64), to: (f64, f64)) {
    path.line_to(to.0 as f32, to.1 as f32);
    *at = to;
}

/// Canvas `arcTo` as Blink and Skia draw it (`CanvasPath::arcTo`,
/// `SkPath::arcTo`): a line to where the arc of radius `r` touches the line
/// to `p1`, then a conic to where it touches the line on to `p2`; a line to
/// `p1` when the radius is 0 or the turn too small.
fn arc_to(
    path: &mut PathBuilder,
    at: &mut (f64, f64),
    p1: (f64, f64),
    p2: (f64, f64),
    r: f64,
    tolerance: f32,
) {
    let start = (f64::from(at.0 as f32), f64::from(at.1 as f32));
    let (x1, y1) = (f64::from(p1.0 as f32), f64::from(p1.1 as f32));
    let (x2, y2) = (f64::from(p2.0 as f32), f64::from(p2.1 as f32));
    let normal = |x: f64, y: f64| {
        let l = x.hypot(y);
        (x / l, y / l)
    };
    let before = normal(x1 - start.0, y1 - start.1);
    let after = normal(x2 - x1, y2 - y1);
    let cosh = before.0 * after.0 + before.1 * after.1;
    let sinh = before.0 * after.1 - before.1 * after.0;
    let finite = [before.0, before.1, after.0, after.1]
        .iter()
        .all(|n| n.is_finite());
    if r == 0.0
        || (start.0 == x1 && start.1 == y1)
        || !finite
        || (sinh as f32).abs() <= 1.0 / 4096.0
    {
        line_to(path, at, p1);
        return;
    }
    let dist = (r * (1.0 - cosh) / sinh).abs() as f32;
    let (x1f, y1f) = (x1 as f32, y1 as f32);
    let corner = (x1f - dist * before.0 as f32, y1f - dist * before.1 as f32);
    let along = {
        let (ax, ay) = (after.0 as f32, after.1 as f32);
        let l = ax.hypot(ay);
        (ax * dist / l, ay * dist / l)
    };
    path.line_to(corner.0, corner.1);
    let weight = (0.5 + cosh * 0.5).sqrt() as f32;
    let end = Point::from_xy(x1f + along.0, y1f + along.1);
    conic_to(
        path,
        Point::from_xy(corner.0, corner.1),
        Point::from_xy(x1f, y1f),
        end,
        weight,
        tolerance,
    );
    *at = (f64::from(end.x), f64::from(end.y));
}

/// `ctx.ellipse(cx, cy, rx, ry, 0, 0, 2π)` then `closePath`: four quarter
/// conics from the right-hand point, clockwise, as Skia adds an oval.
fn ellipse(path: &mut PathBuilder, cx: f64, cy: f64, rx: f64, ry: f64, tolerance: f32) {
    let weight = (PI / 4.0).cos() as f32;
    let point = |x: f64, y: f64| Point::from_xy((cx + x) as f32, (cy + y) as f32);
    let mut from = point(rx, 0.0);
    path.move_to(from.x, from.y);
    for [(kx, ky), (ex, ey)] in [
        [(rx, ry), (0.0, ry)],
        [(-rx, ry), (-rx, 0.0)],
        [(-rx, -ry), (0.0, -ry)],
        [(rx, -ry), (rx, 0.0)],
    ] {
        let to = point(ex, ey);
        conic_to(path, from, point(kx, ky), to, weight, tolerance);
        from = to;
    }
    path.close();
}

/// The shape's hard shadow: its colour and the device move.
fn shadow(p: &Props, inner: Matrix) -> Result<Option<(Color, Transform)>, Refusal> {
    let Some(Value::Plain(Any::Map(shadow))) = p.raw("shadow") else {
        return Ok(None);
    };
    let number = |key: &str| match shadow.get(key) {
        Some(Any::Number(n)) if n.is_finite() => Ok(*n),
        _ => Err(Refusal::Board(format!("shape {}: shadow", p.0.id))),
    };
    if number("blur")? != 0.0 {
        return Ok(None);
    }
    let (dx, dy) = (number("offsetX")? * inner.a, number("offsetY")? * inner.a);
    if dx == 0.0 && dy == 0.0 {
        return Ok(None);
    }
    let colour = shadow.get("color").map(|c| Value::Plain(c.clone()));
    Ok(colour::resolve(colour.as_ref(), "transparent")?
        .map(|colour| (colour, Transform::from_translate(dx as f32, dy as f32))))
}

/// `renderText`: the shape's text wrapped inside its padding, aligned in
/// its box, each run of a line drawn from the line's x.
fn text(
    p: &Props,
    ctx: &Ctx,
    w: f64,
    h: f64,
    matrix: Matrix,
) -> Result<Vec<display::Item>, Refusal> {
    let Some(runs) = p.text("text")? else {
        return Ok(Vec::new());
    };
    let padding = p.numbers("padding")?.unwrap_or_else(|| vec![10.0, 20.0]);
    let [vertical_padding, horizontal_padding] = padding[..] else {
        return Err(Refusal::Board(format!("shape {}: padding", p.0.id)));
    };
    let font = Font::new(
        ctx.fonts,
        p.string("fontFamily", "blocksuite:surface:Inter")?,
        p.string("fontWeight", "400")?,
        p.string("fontStyle", "normal")? == "italic",
        p.number("fontSize", 16.0)?,
    )?;
    let metrics = font.metrics()?;
    let lines = wrapped_lines(&font, runs, w - horizontal_padding * 2.0)?;
    let text_align = p.string("textAlign", "center")?;
    let x = match text_align {
        "center" => w / 2.0,
        "right" => w - horizontal_padding,
        _ => horizontal_padding,
    };
    let step = metrics.line_height + metrics.line_gap;
    let count = lines.len() as f64;
    let top = match p.string("textVerticalAlign", "center")? {
        "center" => ((h - step * count) / 2.0).max(vertical_padding),
        "top" => vertical_padding,
        _ => h - step * count - vertical_padding,
    } + metrics.ascent
        + metrics.line_gap / 2.0;
    let colour = colour::resolve(p.raw("color"), SHAPE_TEXT)?;
    let align = Align::of(text_align);
    let mut out = Vec::new();
    for (index, line) in lines.iter().enumerate() {
        for run in line {
            let baseline = index as f64 * metrics.line_height + top;
            // 0.5: the DOM editor's padding, so the text sits where it did.
            out.extend(fill_text(
                &font,
                run,
                x + 0.5,
                baseline,
                align,
                colour,
                matrix,
            )?);
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn bounds(path: &Path) -> [f32; 4] {
        let b = path.bounds();
        [b.left(), b.top(), b.right(), b.bottom()]
    }

    #[test]
    fn a_rounded_rect_keeps_its_box_and_cuts_its_corners() {
        let mut builder = PathBuilder::new();
        rounded_rect(&mut builder, 100.0, 50.0, 0.1, 0.25);
        let path = builder.finish().unwrap();
        assert_eq!(bounds(&path), [0.0, 0.0, 100.0, 50.0]);
        // 0.1 of the shorter side: corners of radius 5 start 5 in.
        let first = path.points()[0];
        assert_eq!((first.x, first.y), (5.0, 0.0));
    }

    #[test]
    fn polygons_take_their_corners_from_the_box() {
        let mut builder = PathBuilder::new();
        let corners: Vec<[f64; 2]> = corners_of("pentagon")
            .unwrap()
            .iter()
            .map(|[fx, fy]| [fx * 100.0, fy * 50.0])
            .collect();
        polygon(&mut builder, &corners);
        let path = builder.finish().unwrap();
        assert_eq!(bounds(&path), [0.0, 0.0, 100.0, 50.0]);
        assert_eq!(path.points()[1].y, 19.0);
    }

    #[test]
    fn an_ellipse_fills_its_box() {
        let mut builder = PathBuilder::new();
        ellipse(&mut builder, 50.0, 20.0, 50.0, 20.0, 0.25);
        let path = builder.finish().unwrap();
        let [l, t, r, b] = bounds(&path);
        assert!(
            l.abs() < 0.01 && t.abs() < 0.01 && (r - 100.0).abs() < 0.01 && (b - 40.0).abs() < 0.01
        );
    }
}
