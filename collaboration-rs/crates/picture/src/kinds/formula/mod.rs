//! Formulas (plan §5): the board's formula cards (`boardFormula.ts`) and
//! formulas on planes (`graph/draw.ts`), drawn as the browser draws them.
//!
//! katex-rs (vendored, `vendor/katex-rs`) builds KaTeX's HTML tree with the
//! board's options; [layout] lays it out as the page lays out KaTeX's HTML
//! (`formula.ts` `layOut`) into [Drawn] steps; [replay] draws the steps
//! under a card's matrix (`replay`), stretched signs fitted as `svg.ts` fits
//! them. A formula KaTeX refuses, or one past the 2,000 characters a board
//! holds, is refused (plan §5a: no fallbacks).

mod layout;
mod svg;
#[cfg(test)]
mod tests;

use katex::dom_tree::DomSpan;
use katex::macro_expander::MacroMap;
use katex::macros::MacroDefinition;
use katex::types::{OutputFormat, StrictMode, StrictSetting, TrustSetting};
use katex::{KatexContext, Settings};
use tiny_skia::{Color, FillRule, LineCap, LineJoin, PathBuilder, Rect, Stroke};

use super::{Ctx, Props};
use crate::board::Item;
use crate::display::{self, GlyphRun};
use crate::fonts::{Face, Fonts};
use crate::geometry::Matrix;
use crate::{Refusal, display::PlacedGlyph};
pub use layout::Host;
use layout::{APP, CARD, FONT_SIZE, NOTE, Page};
use svg::Aspect;

thread_local! {
    /// katex-rs's functions, symbols and metrics, built once per thread.
    static KATEX: KatexContext = KatexContext::default();
}

/// A plane formula's size without one (`FORMULA_SIZE`).
pub const FORMULA_SIZE: f64 = 18.0;

/// The longest LaTeX a formula card or a plane formula holds (the board
/// catalog's `LATEX_MAX`, as `QUESTION_GRAPH_LATEX_MAX`), in UTF-16 units as
/// every layer counts a formula (Epo 2026-12-11, plan §12).
const LATEX_MAX: usize = crate::catalog::limits::LATEX_MAX as usize;

/// `KATEX_OPTIONS` (`graph/katexOptions.ts`): what MathLive writes that
/// KaTeX has no command for.
const MACROS: [(&str, &str); 4] = [
    ("\\differentialD", "\\mathrm{d}"),
    ("\\exponentialE", "\\mathrm{e}"),
    ("\\imaginaryI", "\\mathrm{i}"),
    ("\\placeholder", "\\square"),
];

/// `formulaOptions()`: the board's options for one formula, its own macros
/// so a `\gdef` changes no other, refusing what KaTeX can't read.
fn settings() -> Settings {
    let mut macros = MacroMap::default();
    for (name, body) in MACROS {
        macros.insert(name.to_owned(), MacroDefinition::String(body.to_owned()));
    }
    Settings::builder()
        .macros(macros)
        .max_expand(500)
        .max_size(12.0)
        .output(OutputFormat::Html)
        .trust(TrustSetting::Bool(false))
        .throw_on_error(true)
        // KaTeX's 'warn' only logs what LaTeX itself would reject; the
        // server keeps quiet, accepting and refusing the same.
        .strict(StrictSetting::Mode(StrictMode::Ignore))
        .build()
}

/// KaTeX's HTML tree for `latex` (`katex.render` with `formulaOptions()`),
/// or its error's message when it refuses it.
fn tree(latex: &str) -> Result<DomSpan, String> {
    KATEX.with(|ctx| {
        katex::render_to_html_tree(ctx, latex, &settings()).map_err(|error| error.to_string())
    })
}

/// One step of drawing a formula (`formula.ts` `Step`), in CSS pixels from
/// its laid-out box's top left.
#[derive(Clone, Debug, PartialEq)]
pub enum Step {
    /// A run of text on its baseline at `y`, in one face.
    Text {
        face: Face,
        /// The canvas font's family, weight and style, as `layOut` reads
        /// them from the page.
        family: &'static str,
        weight: u16,
        italic: bool,
        size: f64,
        color: Color,
        text: String,
        x: f64,
        y: f64,
    },
    /// A filled rectangle: a rule, a box's side or fill, a dash.
    Rule {
        color: Color,
        x: f64,
        y: f64,
        w: f64,
        h: f64,
    },
    /// A stroke (`\cancel`).
    Line {
        color: Color,
        width: f64,
        x1: f64,
        y1: f64,
        x2: f64,
        y2: f64,
    },
    /// A stretched sign: KaTeX's paths in their viewBox fitted to the box as
    /// `aspect` says, cut to the box and to `clip`.
    Shape {
        color: Color,
        paths: Vec<String>,
        view_box: [f64; 4],
        aspect: Aspect,
        x: f64,
        y: f64,
        w: f64,
        h: f64,
        clip: Option<[f64; 4]>,
    },
}

impl Step {
    fn translate(&mut self, dx: f64, dy: f64) {
        match self {
            Step::Text { x, y, .. } | Step::Rule { x, y, .. } => {
                *x += dx;
                *y += dy;
            }
            Step::Line { x1, y1, x2, y2, .. } => {
                *x1 += dx;
                *x2 += dx;
                *y1 += dy;
                *y2 += dy;
            }
            Step::Shape { x, y, clip, .. } => {
                *x += dx;
                *y += dy;
                if let Some(clip) = clip {
                    clip[0] += dx;
                    clip[1] += dy;
                }
            }
        }
    }
}

/// A formula as glyphs, rules, strokes and stretched signs (`Drawn`): its
/// laid-out box (at [FONT_SIZE] in a card's host), its first line's
/// baseline from the box's top, and the steps that draw it.
#[derive(Clone, Debug, PartialEq)]
pub struct Drawn {
    pub w: f64,
    pub h: f64,
    pub baseline: f64,
    pub steps: Vec<Step>,
}

/// `drawing(latex)`: the formula laid out, or refused: past [LATEX_MAX], a
/// character a board may not hold in its source, what KaTeX refuses (its
/// 32-level nesting guard among it), or what the layout or the faces cannot
/// draw. `what` names it in a refusal.
pub fn drawing(latex: &str, fonts: &Fonts, what: &str) -> Result<Drawn, Refusal> {
    drawing_in(latex, fonts, what, APP, CARD)
}

/// The same laid out in `host` on a board sticky note's page: an inline
/// formula in a note (`kinds::note`).
pub fn drawing_on(latex: &str, fonts: &Fonts, what: &str, host: Host) -> Result<Drawn, Refusal> {
    drawing_in(latex, fonts, what, NOTE, host)
}

fn drawing_in(
    latex: &str,
    fonts: &Fonts,
    what: &str,
    page: Page,
    host: Host,
) -> Result<Drawn, Refusal> {
    if latex.encode_utf16().count() > LATEX_MAX {
        return Err(Refusal::Board(format!(
            "{what}: LaTeX past {LATEX_MAX} characters"
        )));
    }
    // The browser checks the source against the table, as any text.
    if let Some(c) = crate::refused(latex) {
        return Err(Refusal::Character(c));
    }
    let root = tree(latex).map_err(|message| Refusal::Board(format!("{what}: {message}")))?;
    layout::lay_out(&root, fonts, page, host)
}

/// `replay`: the steps under `matrix` (from the formula's laid-out units to
/// device pixels), as a canvas draws them: text with `fillText` on its
/// baseline, rules with `fillRect`, strokes with butt ends, and each
/// stretched sign as its picture would draw, inside its box and clip.
pub fn replay(drawn: &Drawn, matrix: Matrix, fonts: &Fonts) -> Result<Vec<display::Item>, Refusal> {
    let transform = matrix.transform();
    let mut items = Vec::new();
    for step in &drawn.steps {
        match step {
            Step::Text {
                face,
                weight,
                italic,
                size,
                color,
                text,
                x,
                y,
                ..
            } => {
                let chain = fonts.katex_chain(*face, *weight, *italic)?;
                let (glyphs, _) = layout::shape(fonts, &chain, text, *size)?;
                items.push(display::Item::Glyphs(GlyphRun {
                    size: *size as f32,
                    color: *color,
                    transform,
                    snap: matrix.axis_aligned(),
                    glyphs: glyphs
                        .into_iter()
                        .map(|glyph| PlacedGlyph {
                            x: (x + f64::from(glyph.x)) as f32,
                            y: (y + f64::from(glyph.y)) as f32,
                            ..glyph
                        })
                        .collect(),
                }));
            }
            Step::Rule { color, x, y, w, h } => {
                if let Some(rect) = Rect::from_xywh(*x as f32, *y as f32, *w as f32, *h as f32) {
                    items.push(display::Item::Fill {
                        path: PathBuilder::from_rect(rect),
                        color: *color,
                        rule: FillRule::Winding,
                        transform,
                    });
                }
            }
            Step::Line {
                color,
                width,
                x1,
                y1,
                x2,
                y2,
            } => {
                let mut path = PathBuilder::new();
                path.move_to(*x1 as f32, *y1 as f32);
                path.line_to(*x2 as f32, *y2 as f32);
                if let Some(path) = path.finish() {
                    items.push(display::Item::Stroke {
                        path,
                        color: *color,
                        stroke: Stroke {
                            width: *width as f32,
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
            Step::Shape {
                color,
                paths,
                view_box,
                aspect,
                x,
                y,
                w,
                h,
                clip,
            } => {
                let frame = [*x, *y, *w, *h];
                let Some(fit) = svg::fit(*view_box, *aspect, frame) else {
                    continue;
                };
                let shape_transform = matrix.multiply(fit).transform();
                let mut fills = Vec::new();
                for data in paths {
                    let path = svg::path(data)
                        .ok_or_else(|| Refusal::Unsupported("a stretched sign's path".into()))?;
                    fills.push(display::Item::Fill {
                        path,
                        color: *color,
                        rule: FillRule::Winding,
                        transform: shape_transform,
                    });
                }
                // The picture shows only its own box, and its clip's.
                let cut = clip.map_or(frame, |clip| intersect(frame, clip));
                items.extend(clipped(cut, matrix, fills));
            }
        }
    }
    Ok(items)
}

fn intersect(a: [f64; 4], b: [f64; 4]) -> [f64; 4] {
    let left = a[0].max(b[0]);
    let top = a[1].max(b[1]);
    let right = (a[0] + a[2]).min(b[0] + b[2]);
    let bottom = (a[1] + a[3]).min(b[1] + b[3]);
    [left, top, (right - left).max(0.0), (bottom - top).max(0.0)]
}

/// `items` cut to the box `[x, y, w, h]` under `matrix`: a device rectangle
/// when the matrix keeps axes, else the turned box's outline.
fn clipped(cut: [f64; 4], matrix: Matrix, items: Vec<display::Item>) -> Option<display::Item> {
    let [x, y, w, h] = cut;
    if w <= 0.0 || h <= 0.0 || items.is_empty() {
        return None;
    }
    let corners =
        [(x, y), (x + w, y), (x + w, y + h), (x, y + h)].map(|(px, py)| matrix.apply(px, py));
    if matrix.axis_aligned() {
        let (l, r) = (
            corners[0].0.min(corners[2].0),
            corners[0].0.max(corners[2].0),
        );
        let (t, b) = (
            corners[0].1.min(corners[2].1),
            corners[0].1.max(corners[2].1),
        );
        let rect = Rect::from_ltrb(l as f32, t as f32, r as f32, b as f32)?;
        return Some(display::Item::Clip { rect, items });
    }
    let mut outline = PathBuilder::new();
    outline.move_to(corners[0].0 as f32, corners[0].1 as f32);
    for &(cx, cy) in &corners[1..] {
        outline.line_to(cx as f32, cy as f32);
    }
    outline.close();
    Some(display::Item::ClipPath {
        path: outline.finish()?,
        items,
    })
}

/// `formulaBox`: where a formula sits at `size` pixels, centred on (x, y):
/// its corner and scale.
pub fn formula_box(drawn: &Drawn, x: f64, y: f64, size: f64) -> (f64, f64, f64) {
    let scale = size / FONT_SIZE;
    let (w, h) = (drawn.w * scale, drawn.h * scale);
    (x - w / 2.0, y - h / 2.0, scale)
}

/// A formula card (`boardFormula.ts` `formulaRenderer`): its formula laid
/// out, turned about the card's middle and stretched to the card's box, in
/// KaTeX's black on the light picture.
pub fn draw(item: &Item, ctx: &Ctx) -> Result<Vec<display::Item>, Refusal> {
    let p = Props(item);
    let latex = p.string("latex", "")?;
    let [x, y, w, h] = p.xywh()?;
    let rotate = p.number("rotate", 0.0)?;
    // Never empty: the host's padding is in its box.
    let drawn = drawing(latex, ctx.fonts, &format!("formula {}", item.id))?;
    let matrix = ctx
        .frame
        .origin(x, y)
        .translate(w / 2.0, h / 2.0)
        .rotate(rotate)
        .translate(-w / 2.0, -h / 2.0)
        .multiply(Matrix {
            a: w / drawn.w,
            d: h / drawn.h,
            ..Matrix::IDENTITY
        });
    replay(&drawn, matrix, ctx.fonts)
}
