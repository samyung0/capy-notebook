//! Hand-drawn outlines: Scribbled shapes (`affine/gfx/shape/src/
//! element-renderer/shape`: `rect.ts`, `ellipse.ts`, `diamond.ts`,
//! `triangle.ts`, `polygon.ts`) and rough connectors, drawn with the
//! vendored rough.js ([generator]) and painted as `RoughCanvas.draw` paints
//! (`utils/rough/canvas.ts`).
//!
//! rough.js draws from the element's saved `seed`; a seed rough.js would
//! replace with `Math.random` (0, or any whose 32-bit integer is 0) has no
//! one picture, so it is refused.

pub mod generator;
pub mod path;

use tiny_skia::{Color, FillRule, LineCap, LineJoin, Path, PathBuilder, Stroke};
use yrs::Any;

pub use generator::{Drawable, FillStyle, Options, P};
use generator::{Op, SetKind, Shape};
use path::Segment;

use super::{Props, js};
use crate::board::Value;
use crate::display::Dash;
use crate::geometry::Matrix;
use crate::{Refusal, display};

/// "magic number" for Bézier arcs (`K_RECT`, `rect.ts`).
const K_RECT: f64 = 1.0 - 0.5522847498;

/// The options a rough call starts from, the seed checked.
pub fn options(p: &Props, roughness: f64, stroke_width: f64) -> Result<Options, Refusal> {
    // rough.js reads `seed || 0`: an absent seed is `Math.random` too.
    let seed = p.number("seed", 0.0)?;
    if !generator::seeded(seed) {
        return Err(Refusal::Unsupported(format!(
            "a hand-drawn {} without a seed",
            p.0.kind
        )));
    }
    Ok(Options::new(seed, roughness, stroke_width))
}

/// Whether a colour comes out of `getColorValue` as the word
/// `transparent`, which `RoughGenerator.path` leaves unfilled.
pub fn transparent_word(stored: Option<&Value>, fallback: &str) -> bool {
    let text = |value: Option<&Any>| match value {
        Some(Any::String(text)) if !text.is_empty() => Some(text.to_string()),
        _ => None,
    };
    let value = match stored {
        Some(Value::Plain(Any::Map(map))) => {
            if map.contains_key("dark") && map.contains_key("light") {
                text(map.get("light"))
            } else {
                text(map.get("normal"))
            }
        }
        Some(Value::Plain(Any::String(colour))) if !colour.is_empty() => Some(colour.to_string()),
        _ => None,
    }
    .unwrap_or_else(|| fallback.to_owned());
    value == "transparent" || (value.starts_with("--") && value.ends_with("transparent"))
}

/// What a drawable is painted with: its colours (None paints nothing), the
/// stroke width, the outline's dash, and the transform.
pub struct Paint {
    pub stroke: Option<Color>,
    pub fill: Option<Color>,
    pub stroke_width: f64,
    pub dash: Option<[f32; 2]>,
    pub transform: Matrix,
}

/// Ops as a canvas traces them: a point that is not finite is skipped, a
/// line or curve with no subpath starts one.
pub fn trace(ops: &[Op]) -> Option<Path> {
    let finite = |values: &[f64]| values.iter().all(|v| v.is_finite());
    let mut builder = PathBuilder::new();
    let mut open = false;
    for op in ops {
        match *op {
            Op::Move(p) if finite(&p) => {
                builder.move_to(p[0] as f32, p[1] as f32);
                open = true;
            }
            Op::Line(p) if finite(&p) => {
                if open {
                    builder.line_to(p[0] as f32, p[1] as f32);
                } else {
                    builder.move_to(p[0] as f32, p[1] as f32);
                    open = true;
                }
            }
            Op::Curve(c) if finite(&c) => {
                if !open {
                    builder.move_to(c[0] as f32, c[1] as f32);
                    open = true;
                }
                builder.cubic_to(
                    c[0] as f32,
                    c[1] as f32,
                    c[2] as f32,
                    c[3] as f32,
                    c[4] as f32,
                    c[5] as f32,
                );
            }
            _ => {}
        }
    }
    builder.finish()
}

/// A canvas keeps its line width (1 here) for one that is not above zero.
fn line_width(width: f64) -> f32 {
    if width > 0.0 { width as f32 } else { 1.0 }
}

/// `RoughCanvas.draw`: each set in order, the outline stroked (dashed when
/// asked), a solid fill filled (even-odd for paths and polygons), hachures
/// stroked in the fill colour at half the stroke width.
pub fn paint(drawable: &Drawable, paint: &Paint) -> Vec<display::Item> {
    let transform = paint.transform.transform();
    let mut out = Vec::new();
    for set in &drawable.sets {
        let Some(path) = trace(&set.ops) else {
            continue;
        };
        match set.kind {
            SetKind::Path => {
                if let Some(color) = paint.stroke {
                    out.push(display::Item::Stroke {
                        path,
                        color,
                        stroke: Stroke {
                            width: line_width(paint.stroke_width),
                            miter_limit: 10.0,
                            line_cap: LineCap::Butt,
                            line_join: LineJoin::Miter,
                            dash: None,
                        },
                        dash: paint.dash.map(|pattern| Dash::new(pattern.to_vec())),
                        transform,
                    });
                }
            }
            SetKind::FillPath => {
                if let Some(color) = paint.fill {
                    let rule = match drawable.shape {
                        Shape::Path | Shape::Polygon => FillRule::EvenOdd,
                        _ => FillRule::Winding,
                    };
                    out.push(display::Item::Fill {
                        path,
                        color,
                        rule,
                        transform,
                    });
                }
            }
            SetKind::FillSketch => {
                if let Some(color) = paint.fill {
                    out.push(display::Item::Stroke {
                        path,
                        color,
                        stroke: Stroke {
                            width: line_width(paint.stroke_width / 2.0),
                            miter_limit: 10.0,
                            line_cap: LineCap::Butt,
                            line_join: LineJoin::Miter,
                            dash: None,
                        },
                        dash: None,
                        transform,
                    });
                }
            }
        }
    }
    out
}

/// A Scribbled shape's outline and fill, in the inner frame `transform` (the
/// box inside half the stroke, `rw` × `rh`, turned): `rect` as a rounded
/// path, `ellipse` as rough's ellipse, the rest as polygons. `fill` is the
/// fill colour when the shape is filled. Its hachures are kept within the
/// `picture` (width and height in pixels) only ([generator::Cull]).
#[allow(clippy::too_many_arguments)]
pub fn shape(
    p: &Props,
    shape_type: &str,
    style: &str,
    (rw, rh): (f64, f64),
    fill: Option<Option<Color>>,
    stroke: Option<Color>,
    fill_fallback: &str,
    transform: Matrix,
    picture: [u32; 2],
) -> Result<Vec<display::Item>, Refusal> {
    let scribbled = style == "Scribbled";
    let stroke_width = p.number("strokeWidth", 4.0)?;
    let roughness = p.number("roughness", 1.4)?;
    let stroke_style = p.string("strokeStyle", "solid")?;
    // Only `rect` keeps its roughness for a style other than Scribbled.
    let roughness = if scribbled || shape_type == "rect" {
        roughness
    } else {
        0.0
    };
    let mut o = options(p, roughness, stroke_width)?;
    o.stroke = stroke_style != "none";
    o.fill = fill.map(|_| FillStyle::Hachure);
    o.fill_skipped_by_path = transparent_word(p.raw("fillColor"), fill_fallback);
    // A hachure is stroked half as wide as the outline, under the matrix.
    let scale = transform
        .a
        .hypot(transform.b)
        .max(transform.c.hypot(transform.d));
    let reach = stroke_width.abs() * scale + 2.0;
    o.cull = Some(generator::Cull {
        matrix: transform,
        area: [
            -reach,
            -reach,
            f64::from(picture[0]) + reach,
            f64::from(picture[1]) + reach,
        ],
    });
    let drawable = match shape_type {
        "rect" => {
            let radius = p.number("radius", 0.0)?;
            let r = if radius < 1.0 {
                js::min(rw * radius, rh * radius)
            } else {
                radius
            };
            let k = K_RECT * r;
            generator::path(
                &[
                    Segment::M([r, 0.0]),
                    Segment::L([rw - r, 0.0]),
                    Segment::C([rw - k, 0.0, rw, k, rw, r]),
                    Segment::L([rw, rh - r]),
                    Segment::C([rw, rh - k, rw - k, rh, rw - r, rh]),
                    Segment::L([r, rh]),
                    Segment::C([k, rh, 0.0, rh - k, 0.0, rh - r]),
                    Segment::L([0.0, r]),
                    Segment::C([0.0, k, k, 0.0, r, 0.0]),
                    Segment::Z,
                ],
                &mut o,
            )
        }
        "ellipse" => {
            o.curve_fitting = 1.0;
            generator::ellipse(rw / 2.0, rh / 2.0, rw, rh, &mut o, false)
        }
        "diamond" => generator::polygon(
            &[
                [rw / 2.0, 0.0],
                [rw, rh / 2.0],
                [rw / 2.0, rh],
                [0.0, rh / 2.0],
            ],
            &mut o,
        ),
        "triangle" => generator::polygon(&[[rw / 2.0, 0.0], [rw, rh], [0.0, rh]], &mut o),
        _ => {
            let points: Vec<P> = corners(p, shape_type)?
                .iter()
                .map(|[fx, fy]| [fx * rw, fy * rh])
                .collect();
            // rough.js throws hatching a polygon with no corners.
            if points.is_empty() && o.fill.is_some() {
                return Err(Refusal::Unsupported(
                    "a filled hand-drawn polygon without corners".into(),
                ));
            }
            generator::polygon(&points, &mut o)
        }
    };
    Ok(paint(
        &drawable,
        &Paint {
            stroke,
            fill: fill.flatten(),
            stroke_width,
            dash: (stroke_style == "dash").then_some([12.0, 12.0]),
            transform,
        },
    ))
}

/// `cornersOf`: a polygon type's corners (`POLYGON_SHAPES`), or a
/// `polygon`'s own, none when it holds no list.
pub fn corners(p: &Props, shape_type: &str) -> Result<Vec<P>, Refusal> {
    if shape_type != "polygon" {
        return super::shape::corners_of(shape_type)
            .map(<[P]>::to_vec)
            .ok_or_else(|| Refusal::Board(format!("shape {}: shapeType {shape_type}", p.0.id)));
    }
    let wrong = || Refusal::Board(format!("shape {}: corners", p.0.id));
    match p.raw("corners") {
        None => Ok(Vec::new()),
        Some(Value::Plain(Any::Array(corners))) => corners
            .iter()
            .map(|corner| match corner {
                Any::Array(pair) => match pair.as_ref() {
                    [Any::Number(fx), Any::Number(fy)] => Ok([*fx, *fy]),
                    _ => Err(wrong()),
                },
                _ => Err(wrong()),
            })
            .collect(),
        Some(_) => Err(wrong()),
    }
}
