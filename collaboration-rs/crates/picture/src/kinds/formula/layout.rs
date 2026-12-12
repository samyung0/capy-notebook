//! `layOut` (`graph/formula.ts`): where the page puts KaTeX's glyphs, rules,
//! strokes and stretched signs, read off KaTeX's HTML tree (from katex-rs)
//! by laying it out as Chrome lays out `katex.css` 0.19.1 in `layOut`'s
//! host, then walked as `layOut` walks the page.
//!
//! KaTeX writes every vertical place as ems (vlists: a `pstrut` sets each
//! row's baseline, `top` moves it) and leaves widths to the fonts, so the
//! layout is: text advances from the same font files, ems in Chrome's
//! `LayoutUnit` (1/64 px), line boxes from each font's rounded ascent and
//! descent and floored half-leading, inline-blocks and inline-tables on
//! their baselines, borders snapped to whole pixels. Chrome on a Mac lays
//! out so at any device scale (`truths-app.json` was taken at 2); where it
//! zooms for the device scale (Windows, Android) it rounds in device pixels
//! instead, up to half a pixel from this.
//!
//! Only KaTeX's own classes are laid out; any other structure is refused.

use katex::dom_tree::{DomSpan, HtmlDomNode, SvgChildNode, SvgNode, SymbolNode};
use katex::types::CssProperty;
use tiny_skia::Color;

use super::svg::{self, Aspect};
use super::{Drawn, Step};
use crate::colour;
use crate::fonts::{Face, Fonts};
use crate::text::{self, laid};
use crate::{Refusal, display::PlacedGlyph};

/// `layOut`'s host: `font-size: 24px`, padding a third of it above and
/// below and 2px at the sides.
pub const FONT_SIZE: f64 = 24.0;
/// `.katex { font: 1.21em KaTeX_Main; line-height: 1.2 }`.
const KATEX_SCALE: f64 = 1.21;
const LINE_HEIGHT: f64 = 1.2;
/// KaTeX's size classes (`sizeN`, `reset-sizeN`) in ems.
const SIZES: [f64; 11] = [0.5, 0.6, 0.7, 0.8, 0.9, 1.0, 1.2, 1.44, 1.728, 2.074, 2.488];

/// The page `layOut` runs in: what its host's own line and boxes take from
/// the page's CSS.
#[derive(Clone, Copy, Debug)]
pub struct Page {
    /// The host's font (the body's), a board family [Fonts::face] knows, at
    /// 24px.
    pub family: &'static str,
    /// The host's line-height as a multiple of its size; None for `normal`.
    pub line_height: Option<f64>,
    /// Whether every box is `box-sizing: border-box` (the app's base CSS).
    pub border_box: bool,
}

/// The app: capy's body font (Fustat Variable, at the host's weight 400),
/// Tailwind's `line-height: 1.5`, `* { box-sizing: border-box }`.
pub const APP: Page = Page {
    family: "Fustat Variable",
    line_height: Some(1.5),
    border_box: true,
};

/// A board sticky note (`.affine-note-container`): Google Sans Flex Soft,
/// Tailwind's `line-height: 1.5`, `* { box-sizing: border-box }`.
pub const NOTE: Page = Page {
    family: "Google Sans Flex Soft",
    line_height: Some(1.5),
    border_box: true,
};

/// The element KaTeX renders into: its own font and line, which the
/// formula's ems and its first line's strut come from, its padding, and the
/// colour KaTeX's text takes from it.
#[derive(Clone, Copy, Debug)]
pub struct Host {
    pub size: f64,
    pub weight: u16,
    /// Its `letter-spacing` in pixels, which KaTeX's text inherits.
    pub letter_spacing: f64,
    /// Its `line-height` in pixels; None takes the page's.
    pub line: Option<f64>,
    /// Padding at the sides and above and below.
    pub pad: [f64; 2],
    pub color: Color,
}

/// `layOut`'s host (`formula.ts`): 24px at weight 400, padding a third of it
/// above and below and 2px at the sides, black.
pub const CARD: Host = Host {
    size: FONT_SIZE,
    weight: 400,
    letter_spacing: 0.0,
    line: None,
    pad: [2.0, FONT_SIZE / 3.0],
    color: Color::BLACK,
};

/// Lays `root` (`katex.render`'s tree) out in `host` on `page` and walks it
/// into `layOut`'s steps, in CSS pixels from the host's top left.
pub fn lay_out(root: &DomSpan, fonts: &Fonts, page: Page, host: Host) -> Result<Drawn, Refusal> {
    let walker = Walker { fonts, page, host };
    walker.host(root)
}

struct Walker<'a> {
    fonts: &'a Fonts,
    page: Page,
    host: Host,
}

/// `text-align`, inherited.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Align {
    Left,
    Center,
    Right,
}

/// The inherited style at a node.
#[derive(Clone, Debug)]
struct Style {
    size: f64,
    family: &'static str,
    weight: u16,
    italic: bool,
    /// `color`; None is transparent.
    color: Option<Color>,
    align: Align,
    /// `line-height` as a multiple of the size (`katex-smash` sets 0).
    line_height: f64,
    /// The family a child span takes (`.delimsizing.mult .delim-sizeN >
    /// span`).
    child_family: Option<&'static str>,
    /// `letter-spacing` in pixels, inherited from the host (a heading's).
    letter_spacing: f64,
}

/// Steps. A text's y is its baseline, as `layOut` reads it off its range's
/// box with the canvas font's ascent and descent, which are the page's.
type Steps = Vec<Step>;

/// A box laid out: its advance (margin box), how far it reaches above and
/// below its baseline in the line around it, and what it draws, from its
/// left edge and baseline.
#[derive(Default)]
struct Laid {
    w: f64,
    above: f64,
    below: f64,
    steps: Steps,
    /// Stretched signs: `layOut` draws them after everything else.
    shapes: Steps,
    /// Whether it puts anything on a line (text, an atomic inline, an
    /// inline box with sides): an inline-block without is empty and sits on
    /// its bottom edge.
    lines: bool,
}

impl Laid {
    fn shift(mut self, dx: f64, dy: f64) -> Laid {
        for step in self.steps.iter_mut().chain(self.shapes.iter_mut()) {
            step.translate(dx, dy);
        }
        self
    }

    /// Adds `other` placed at `x` on this one's line (baselines together).
    fn place(&mut self, other: Laid, x: f64) {
        self.above = self.above.max(other.above);
        self.below = self.below.max(other.below);
        self.lines |= other.lines;
        let other = other.shift(x, 0.0);
        self.steps.extend(other.steps);
        self.shapes.extend(other.shapes);
    }
}

/// An element's sides: border widths (snapped) and whether dashed, top,
/// right, bottom, left.
#[derive(Clone, Copy, Debug, Default)]
struct Sides {
    width: [f64; 4],
    dashed: [bool; 4],
    color: Option<Color>,
    background: Option<Color>,
}

/// Rounds to Chrome's `LayoutUnit` (1/64 px), toward zero, as a CSS length
/// becomes one.
fn lu(value: f64) -> f64 {
    (value * 64.0).trunc() / 64.0
}

fn lu_floor(value: f64) -> f64 {
    (value * 64.0).floor() / 64.0
}

fn lu_ceil(value: f64) -> f64 {
    (value * 64.0).ceil() / 64.0
}

fn unsupported(what: &str) -> Refusal {
    Refusal::Unsupported(format!("this formula ({what})"))
}

/// The parts of a span or a symbol with its own span the layout reads.
#[derive(Clone, Copy)]
enum El<'t> {
    Span(&'t DomSpan),
    Symbol(&'t SymbolNode),
}

/// A node an element holds, as the page has it.
enum Child<'t> {
    Text(&'t str),
    El(El<'t>),
    Svg(&'t SvgNode),
}

impl<'t> El<'t> {
    fn has(self, class: &str) -> bool {
        match self {
            El::Span(span) => span.classes.contains(class),
            El::Symbol(symbol) => symbol.classes.contains(class),
        }
    }

    fn classes(self) -> Vec<&'t str> {
        match self {
            El::Span(span) => span.classes.iter().collect(),
            El::Symbol(symbol) => symbol.classes.iter().collect(),
        }
    }

    /// An inline style; a symbol's italic correction is its first
    /// `margin-right`, as `SymbolNode` writes it.
    fn style(self, property: CssProperty) -> Option<String> {
        match self {
            El::Span(span) => span.style.get(property).map(str::to_owned),
            El::Symbol(symbol) => symbol.style.get(property).map(str::to_owned).or_else(|| {
                (property == CssProperty::MarginRight && symbol.italic > 0.0)
                    .then(|| katex::units::make_em(symbol.italic))
            }),
        }
    }

    fn children(self) -> Result<Vec<Child<'t>>, Refusal> {
        match self {
            El::Symbol(symbol) => Ok(vec![Child::Text(&symbol.text)]),
            El::Span(span) => {
                let mut out = Vec::new();
                children(&span.children, &mut out)?;
                Ok(out)
            }
        }
    }
}

/// Nodes as the page holds them: a fragment's children in its place, a
/// symbol without classes or style as bare text.
fn children<'t>(nodes: &'t [HtmlDomNode], out: &mut Vec<Child<'t>>) -> Result<(), Refusal> {
    for node in nodes {
        match node {
            HtmlDomNode::DomSpan(span) => out.push(Child::El(El::Span(span))),
            HtmlDomNode::Symbol(symbol) => {
                let bare =
                    symbol.italic <= 0.0 && symbol.classes.is_empty() && symbol.style.is_empty();
                out.push(if bare {
                    Child::Text(&symbol.text)
                } else {
                    Child::El(El::Symbol(symbol))
                });
            }
            HtmlDomNode::SvgNode(svg) => out.push(Child::Svg(svg)),
            HtmlDomNode::Fragment(fragment) => children(&fragment.children, out)?,
            HtmlDomNode::Anchor(_) => return Err(unsupported("a link")),
            HtmlDomNode::Img(_) => return Err(unsupported("a picture")),
            HtmlDomNode::MathML(_) => return Err(unsupported("MathML")),
        }
    }
    Ok(())
}

/// `katex.css`'s font rules in stylesheet order (a later rule wins), as
/// (class, family, italic, bold).
#[allow(clippy::type_complexity)]
const FONT_RULES: &[(&str, Option<&str>, Option<bool>, Option<bool>)] = &[
    ("textbf", None, None, Some(true)),
    ("textit", None, Some(true), None),
    ("textrm", Some("KaTeX_Main"), None, None),
    ("textsf", Some("KaTeX_SansSerif"), None, None),
    ("texttt", Some("KaTeX_Typewriter"), None, None),
    ("mathnormal", Some("KaTeX_Math"), Some(true), None),
    ("mathit", Some("KaTeX_Main"), Some(true), None),
    ("mathrm", None, Some(false), None),
    ("mathbf", Some("KaTeX_Main"), None, Some(true)),
    ("boldsymbol", Some("KaTeX_Math"), Some(true), Some(true)),
    ("amsrm", Some("KaTeX_AMS"), None, None),
    ("mathbb", Some("KaTeX_AMS"), None, None),
    ("textbb", Some("KaTeX_AMS"), None, None),
    ("mathcal", Some("KaTeX_Caligraphic"), None, None),
    ("mathfrak", Some("KaTeX_Fraktur"), None, None),
    ("textfrak", Some("KaTeX_Fraktur"), None, None),
    ("mathboldfrak", Some("KaTeX_Fraktur"), None, Some(true)),
    ("textboldfrak", Some("KaTeX_Fraktur"), None, Some(true)),
    ("mathtt", Some("KaTeX_Typewriter"), None, None),
    ("mathscr", Some("KaTeX_Script"), None, None),
    ("textscr", Some("KaTeX_Script"), None, None),
    ("mathsf", Some("KaTeX_SansSerif"), None, None),
    ("textsf", Some("KaTeX_SansSerif"), None, None),
    ("mathboldsf", Some("KaTeX_SansSerif"), None, Some(true)),
    ("textboldsf", Some("KaTeX_SansSerif"), None, Some(true)),
    ("mathsfit", Some("KaTeX_SansSerif"), Some(true), None),
    ("mathitsf", Some("KaTeX_SansSerif"), Some(true), None),
    ("textitsf", Some("KaTeX_SansSerif"), Some(true), None),
    ("mainrm", Some("KaTeX_Main"), Some(false), None),
];

/// Classes that make a span an inline-block (`katex.css`).
const INLINE_BLOCKS: &[&str] = &[
    "katex-base",
    "katex-strut",
    "mspace",
    "nulldelimiter",
    "frac-line",
    "overline-line",
    "underline-line",
    "katex-hline",
    "katex-hdashline",
    "katex-rule",
    "vertical-separator",
    "arraycolsep",
];

/// Classes `layOut`'s page draws that this layout does not: refused.
const REFUSED: &[(&str, &str)] = &[
    ("reflectbox", "\\reflectbox"),
    ("cd-vert-arrow", "a commutative diagram"),
    ("cd-label-left", "a commutative diagram"),
    ("cd-label-right", "a commutative diagram"),
    ("mtr-glue", "an equation tag"),
    ("katex-tag", "an equation tag"),
    ("eqn-num", "an equation number"),
];

/// A CSS length in pixels: `em` of `size`, `px`, or 0.
fn length(value: &str, size: f64) -> Option<f64> {
    let value = value.trim();
    if let Some(em) = value.strip_suffix("em") {
        return em.parse::<f64>().ok().map(|n| n * size);
    }
    if let Some(px) = value.strip_suffix("px") {
        return px.parse::<f64>().ok();
    }
    value.parse::<f64>().ok().filter(|n| *n == 0.0)
}

impl Walker<'_> {
    /// A length style of `el` at its own font size, as a `LayoutUnit`.
    fn style_length(
        &self,
        el: El,
        property: CssProperty,
        style: &Style,
    ) -> Result<Option<f64>, Refusal> {
        match el.style(property) {
            None => Ok(None),
            Some(value) => length(&value, style.size)
                .map(|v| Some(lu(v)))
                .ok_or_else(|| unsupported(&format!("{property} {value}"))),
        }
    }

    /// The face a run draws with; a bold the family lacks is refused.
    fn face(&self, style: &Style) -> Result<Face, Refusal> {
        self.fonts.katex(style.family, style.weight, style.italic)
    }

    /// The face whose metrics a box's line takes: the primary font, which
    /// Chrome would embolden, has the same metrics unemboldened.
    fn metrics_face(&self, style: &Style) -> Result<Face, Refusal> {
        self.face(style)
            .or_else(|_| self.fonts.katex(style.family, 400, style.italic))
    }

    /// A box's own line share (`InlineBoxState::ComputeTextMetrics`): its
    /// font's ascent and descent rounded to pixels, the leading split with
    /// the half above floored to a pixel (`CalculateLeadingSpace`).
    fn strut(&self, style: &Style) -> Result<(f64, f64), Refusal> {
        let face = self.metrics_face(style)?;
        let v = self.fonts.vertical(face, style.size)?;
        let line = lu_floor(style.line_height * style.size);
        Ok(half_leading(v.ascent, v.descent, line))
    }

    /// The style a node takes from `parent` and its classes and styles.
    fn derive(&self, parent: &Style, el: El) -> Result<Style, Refusal> {
        let mut style = parent.clone();
        if let Some(family) = style.child_family.take()
            && matches!(el, El::Span(_))
        {
            style.family = family;
        }
        for (class, what) in REFUSED {
            if el.has(class) {
                return Err(unsupported(what));
            }
        }
        let classes = el.classes();
        // `.katex-sizing.reset-sizeR.sizeS`: the size from R to S, as the
        // stylesheet writes it (ten decimals).
        if el.has("katex-sizing") || el.has("fontsize-ensurer") {
            let index = |prefix: &str| {
                classes.iter().find_map(|class| {
                    class
                        .strip_prefix(prefix)
                        .and_then(|n| n.parse::<usize>().ok())
                        .filter(|n| (1..=11).contains(n))
                })
            };
            if let (Some(reset), Some(size)) = (index("reset-size"), index("size")) {
                let ratio = SIZES[size - 1] / SIZES[reset - 1];
                style.size *= (ratio * 1e10).round() / 1e10;
            }
        }
        if el.has("vlist-s") {
            style.size = 1.0;
        }
        for (class, family, italic, bold) in FONT_RULES {
            if el.has(class) {
                if let Some(family) = family {
                    style.family = family;
                }
                if let Some(italic) = italic {
                    style.italic = *italic;
                }
                if let Some(bold) = bold {
                    style.weight = if *bold { 700 } else { 400 };
                }
            }
        }
        if el.has("delimsizing") {
            for (n, family) in ["KaTeX_Size1", "KaTeX_Size2", "KaTeX_Size3", "KaTeX_Size4"]
                .iter()
                .enumerate()
            {
                if el.has(&format!("size{}", n + 1)) {
                    style.family = family;
                }
            }
        }
        if el.has("delim-size1") {
            style.child_family = Some("KaTeX_Size1");
        }
        if el.has("delim-size4") {
            style.child_family = Some("KaTeX_Size4");
        }
        if el.has("op-symbol") {
            if el.has("small-op") {
                style.family = "KaTeX_Size1";
            }
            if el.has("large-op") {
                style.family = "KaTeX_Size2";
            }
        }
        for (class, align) in [
            ("msupsub", Align::Left),
            ("mfrac", Align::Center),
            ("op-limits", Align::Center),
            ("katex-accent", Align::Center),
            ("col-align-c", Align::Center),
            ("col-align-l", Align::Left),
            ("col-align-r", Align::Right),
            ("svg-align", Align::Left),
            ("x-arrow", Align::Center),
            ("mover", Align::Center),
            ("munder", Align::Center),
        ] {
            if el.has(class) {
                style.align = align;
            }
        }
        if el.has("katex-smash") {
            style.line_height = 0.0;
        }
        // An invalid colour is dropped as CSS drops it: the parent's stays.
        if let Some(value) = el.style(CssProperty::Color)
            && let Ok(color) = colour::parse(&value)
        {
            style.color = color;
        }
        Ok(style)
    }

    /// Margins left and right, `LayoutUnit`s.
    fn margins(&self, el: El, style: &Style) -> Result<(f64, f64), Refusal> {
        let (mut left, mut right) = (0.0, 0.0);
        let em = |value: f64| lu(value * style.size);
        if el.has("katex-root") {
            (left, right) = (em(0.2777777778), em(-0.5555555556));
        }
        if el.has("cancel-lap") {
            (left, right) = (em(-0.2), em(-0.2));
        }
        if let Some(margin) = el.style(CssProperty::Margin) {
            // `margin: 0 X`: the sides X.
            let parts: Vec<&str> = margin.split_whitespace().collect();
            let side = match parts.as_slice() {
                [all] | [_, all] => *all,
                _ => return Err(unsupported(&format!("margin {margin}"))),
            };
            let value =
                length(side, style.size).ok_or_else(|| unsupported(&format!("margin {margin}")))?;
            (left, right) = (lu(value), lu(value));
        }
        if let Some(value) = self.style_length(el, CssProperty::MarginLeft, style)? {
            left = value;
        }
        if let Some(value) = self.style_length(el, CssProperty::MarginRight, style)? {
            right = value;
        }
        Ok((left, right))
    }

    /// Padding left and right (KaTeX pads only sideways).
    fn paddings(&self, el: El, style: &Style) -> Result<(f64, f64), Refusal> {
        let em = |value: f64| lu(value * style.size);
        let (mut left, mut right) = (0.0, 0.0);
        for (class, l, r) in [
            ("x-arrow-pad", 0.5, 0.5),
            ("cd-arrow-pad", 0.27778, 0.55556),
            ("boxpad", 0.3, 0.3),
            ("cancel-pad", 0.2, 0.2),
            ("anglpad", 0.03889, 0.03889),
        ] {
            if el.has(class) {
                (left, right) = (em(l), em(r));
            }
        }
        if let Some(value) = self.style_length(el, CssProperty::PaddingLeft, style)? {
            left = value;
        }
        Ok((left, right))
    }

    /// Border widths snapped as Chrome snaps them ([snap_border]), styles,
    /// colours and the background.
    fn sides(&self, el: El, style: &Style) -> Result<Sides, Refusal> {
        let mut width = [0.0f64; 4];
        let mut dashed = [false; 4];
        let mut drawn = [false; 4];
        let em = |value: f64| value * style.size;
        const TOP: usize = 0;
        const RIGHT: usize = 1;
        const BOTTOM: usize = 2;
        const LEFT: usize = 3;
        let solid = |sides: &mut [bool; 4], which: &[usize]| {
            for &i in which {
                sides[i] = true;
            }
        };
        if el.has("frac-line")
            || el.has("overline-line")
            || el.has("underline-line")
            || el.has("katex-hline")
        {
            solid(&mut drawn, &[BOTTOM]);
        }
        if el.has("katex-hdashline") {
            solid(&mut drawn, &[BOTTOM]);
            dashed[BOTTOM] = true;
        }
        if el.has("katex-sout") {
            solid(&mut drawn, &[BOTTOM]);
            width[BOTTOM] = em(0.08);
        }
        if el.has("fbox") || el.has("fcolorbox") {
            solid(&mut drawn, &[TOP, RIGHT, BOTTOM, LEFT]);
            width = [em(0.04); 4];
        }
        if el.has("angl") {
            solid(&mut drawn, &[TOP, RIGHT]);
            (width[TOP], width[RIGHT]) = (em(0.049), em(0.049));
        }
        if el.has("katex-rule") {
            drawn = [true; 4];
            width = [0.0; 4];
        }
        let px = |property: CssProperty| -> Result<Option<f64>, Refusal> {
            match el.style(property) {
                None => Ok(None),
                Some(value) => length(&value, style.size)
                    .map(Some)
                    .ok_or_else(|| unsupported(&format!("{property} {value}"))),
            }
        };
        if let Some(value) = px(CssProperty::BorderWidth)? {
            width = [value; 4];
        }
        if let Some(value) = px(CssProperty::BorderTopWidth)? {
            width[TOP] = value;
        }
        if let Some(value) = px(CssProperty::BorderRightWidth)? {
            width[RIGHT] = value;
        }
        if let Some(value) = px(CssProperty::BorderBottomWidth)? {
            width[BOTTOM] = value;
        }
        let line_style = |value: &str| -> Result<(bool, bool), Refusal> {
            match value.trim() {
                "solid" => Ok((true, false)),
                "dashed" => Ok((true, true)),
                "none" | "hidden" => Ok((false, false)),
                other => Err(unsupported(&format!("a {other} border"))),
            }
        };
        if let Some(value) = el.style(CssProperty::BorderStyle) {
            let (on, dash) = line_style(&value)?;
            drawn = [on; 4];
            dashed = [dash; 4];
        }
        if let Some(value) = el.style(CssProperty::BorderRightStyle) {
            (drawn[RIGHT], dashed[RIGHT]) = line_style(&value)?;
        }
        for i in 0..4 {
            width[i] = if drawn[i] { snap_border(width[i]) } else { 0.0 };
        }
        let color = match el.style(CssProperty::BorderColor) {
            Some(value) => colour::parse(&value).unwrap_or(style.color),
            None => style.color,
        };
        let background = match el.style(CssProperty::BackgroundColor) {
            Some(value) => colour::parse(&value).unwrap_or(None),
            None => None,
        };
        Ok(Sides {
            width,
            dashed,
            color,
            background,
        })
    }

    // The host -------------------------------------------------------------

    /// The host: its padding, the `.katex` span in it, a line of bases per
    /// top-level `\\`; its size is `getBoundingClientRect`'s.
    fn host(&self, root: &DomSpan) -> Result<Drawn, Refusal> {
        let Host {
            size,
            weight,
            letter_spacing,
            line,
            pad: [pad_x, pad_y],
            color,
        } = self.host;
        let host_face = self.fonts.face(self.page.family, weight, false)?;
        let v = self.fonts.vertical(host_face, size)?;
        let host_line = match (line, self.page.line_height) {
            (Some(px), _) => lu_floor(px),
            (None, Some(multiple)) => lu_floor(multiple * size),
            (None, None) => v.ascent + v.descent + v.line_gap,
        };
        let host_strut = half_leading(v.ascent, v.descent, host_line);
        let katex = Style {
            size: size * KATEX_SCALE,
            family: "KaTeX_Main",
            weight: 400,
            italic: false,
            color: Some(color),
            align: Align::Left,
            line_height: LINE_HEIGHT,
            child_family: None,
            letter_spacing,
        };
        let katex_strut = self.strut(&katex)?;
        let html = match root.children.as_slice() {
            [HtmlDomNode::DomSpan(html)] if html.classes.contains("katex-html") => html,
            _ => return Err(unsupported("its root")),
        };
        // Bases, split into lines at each top-level newline.
        let mut lines: Vec<(Vec<Laid>, f64)> = vec![(Vec::new(), 0.0)];
        let mut nodes = Vec::new();
        children(&html.children, &mut nodes)?;
        for node in nodes {
            match node {
                Child::El(El::Span(span)) if span.classes.contains("katex-newline") => {
                    let gap = self
                        .style_length(El::Span(span), CssProperty::MarginTop, &katex)?
                        .unwrap_or(0.0);
                    lines.push((Vec::new(), gap));
                }
                Child::El(el) if el.has("katex-base") => {
                    let line = &mut lines.last_mut().expect("a line").0;
                    line.push(self.atomic(el, &katex)?);
                }
                _ => return Err(unsupported("its top level")),
            }
        }
        let mut steps = Vec::new();
        let mut shapes = Vec::new();
        let (mut width, mut top) = (0.0f64, pad_y);
        let mut first = None;
        for (bases, gap) in lines {
            top += gap;
            if bases.is_empty() {
                continue;
            }
            let mut line = Laid {
                above: host_strut.0.max(katex_strut.0),
                below: host_strut.1.max(katex_strut.1),
                ..Laid::default()
            };
            let mut x = 0.0;
            for base in bases {
                let w = base.w;
                line.place(base, x);
                x += w;
            }
            width = width.max(x);
            let baseline = top + line.above;
            first.get_or_insert(baseline);
            let line_steps = line.shift(pad_x, baseline);
            steps.extend(line_steps.steps);
            shapes.extend(line_steps.shapes);
            top = baseline + line_steps.below;
        }
        steps.extend(shapes);
        Ok(Drawn {
            w: width + 2.0 * pad_x,
            h: top + pad_y,
            baseline: first.unwrap_or(pad_y),
            steps,
        })
    }

    // Inline formatting -----------------------------------------------------

    /// An inline formatting context's content, from the line's start, with
    /// `style`'s own line share (its strut).
    fn flow(&self, nodes: &[Child], style: &Style) -> Result<Laid, Refusal> {
        let (above, below) = self.strut(style)?;
        let mut laid = Laid {
            above,
            below,
            ..Laid::default()
        };
        let mut x = 0.0;
        for node in nodes {
            let child = match node {
                Child::Text(text) => self.text(text, style)?,
                Child::El(el) => self.inline_level(*el, style)?,
                Child::Svg(_) => return Err(unsupported("a picture in a line")),
            };
            let w = child.w;
            laid.place(child, x);
            x += w;
        }
        laid.w = x;
        Ok(laid)
    }

    /// A text node: its advance (`ShapeResult::SnappedWidth`, a ceiled
    /// `LayoutUnit`) and one step at the baseline. Zero-width characters
    /// draw nothing and are left out of the step.
    fn text(&self, text: &str, style: &Style) -> Result<Laid, Refusal> {
        let drawn: String = text.chars().filter(|c| !invisible(*c)).collect();
        let mut laid = Laid {
            lines: !text.is_empty(),
            ..Laid::default()
        };
        if drawn.is_empty() {
            return Ok(laid);
        }
        let face = self.face(style)?;
        let chain = self.fonts.katex_chain(face, style.weight, style.italic)?;
        let step = |text: String, x: f64| {
            style.color.map(|color| Step::Text {
                face,
                family: style.family,
                weight: style.weight,
                italic: style.italic,
                size: style.size,
                color,
                text,
                x,
                y: 0.0,
            })
        };
        if style.letter_spacing == 0.0 {
            let (_, advance) = shape(self.fonts, &chain, &drawn, style.size)?;
            laid.w = lu_ceil(advance);
            // A whitespace-only text is no step (`layOut` trims it).
            if !drawn.trim().is_empty() {
                laid.steps.extend(step(drawn, 0.0));
            }
            return Ok(laid);
        }
        // Spaced out (a heading's), each character takes the spacing after
        // it, and html2canvas draws each at its own place.
        let mut x = 0.0;
        let mut start = 0;
        for end in text::graphemes(&drawn) {
            let cluster = &drawn[start..end];
            let (_, advance) = shape(self.fonts, &chain, cluster, style.size)?;
            if !cluster.trim().is_empty() {
                laid.steps.extend(step(cluster.to_owned(), x));
            }
            x += advance + style.letter_spacing;
            start = end;
        }
        laid.w = lu_ceil(x);
        Ok(laid)
    }

    /// A span on a line: an inline box, an inline-block or an inline-table.
    fn inline_level(&self, el: El, parent: &Style) -> Result<Laid, Refusal> {
        if is_stretched(el) {
            return Err(unsupported("a stretched sign out of place"));
        }
        if el.has("vlist-t")
            || el.has("katex-vbox")
            || INLINE_BLOCKS.iter().any(|class| el.has(class))
        {
            return self.atomic(el, parent);
        }
        if ["llap", "rlap", "clap"].iter().any(|class| el.has(class)) {
            return self.lap(el, parent, false);
        }
        if [
            "katex-inner",
            "katex-fix",
            "katex-overlay",
            "katex-newline",
            "katex-thinbox",
        ]
        .iter()
        .any(|class| el.has(class))
        {
            return Err(unsupported("a lap out of place"));
        }
        self.inline_box(el, parent)
    }

    /// An inline box: its margins and padding around its content on the
    /// line, its strut joining the line's.
    fn inline_box(&self, el: El, parent: &Style) -> Result<Laid, Refusal> {
        let style = self.derive(parent, el)?;
        let (ml, mr) = self.margins(el, &style)?;
        let (pl, pr) = self.paddings(el, &style)?;
        let sides = self.sides(el, &style)?;
        if sides.background.is_some() || sides.width.iter().any(|w| *w > 0.0) {
            return Err(unsupported("an inline box with sides"));
        }
        let content = self.flow(&el.children()?, &style)?;
        let mut laid = Laid {
            w: ml + pl + content.w + pr + mr,
            above: content.above,
            below: content.below,
            lines: content.lines || ml != 0.0 || mr != 0.0 || pl != 0.0 || pr != 0.0,
            ..Laid::default()
        };
        let content = content.shift(ml + pl, 0.0);
        laid.steps = content.steps;
        laid.shapes = content.shapes;
        let shift = self.vertical_align(el, &style)?;
        laid.above -= shift;
        laid.below += shift;
        let (dx, dy) = self.relative(el, &style)?;
        Ok(laid.shift(dx, dy + shift))
    }

    /// `vertical-align: <length>` as a move down.
    fn vertical_align(&self, el: El, style: &Style) -> Result<f64, Refusal> {
        Ok(-self
            .style_length(el, CssProperty::VerticalAlign, style)?
            .unwrap_or(0.0))
    }

    /// `position: relative`'s move: `left`, and `top`, else `bottom` up.
    fn relative(&self, el: El, style: &Style) -> Result<(f64, f64), Refusal> {
        let left = self
            .style_length(el, CssProperty::Left, style)?
            .unwrap_or(0.0);
        let down = match self.style_length(el, CssProperty::Top, style)? {
            Some(top) => top,
            None => -self
                .style_length(el, CssProperty::Bottom, style)?
                .unwrap_or(0.0),
        };
        Ok((left, down))
    }

    // Atomic inlines ----------------------------------------------------------

    /// An inline-block (or a vlist's table, or a lap): laid out on its own
    /// line, sitting on its baseline: its last line's, or its bottom edge
    /// when it has no line or hides its overflow.
    fn atomic(&self, el: El, parent: &Style) -> Result<Laid, Refusal> {
        let style = self.derive(parent, el)?;
        if el.has("vlist-t") {
            let table = self.table(el, &style)?;
            let (ml, mr) = self.margins(el, &style)?;
            let mut laid = table.shift(ml, 0.0);
            laid.w += ml + mr;
            return Ok(laid);
        }
        if el.has("katex-vbox") {
            return self.lap_box(el, &style);
        }
        let (ml, mr) = self.margins(el, &style)?;
        let (pl, pr) = self.paddings(el, &style)?;
        let sides = self.sides(el, &style)?;
        let [bt, br, bb, bl] = sides.width;
        let nodes = el.children()?;
        let mut svgs = Vec::new();
        let mut flowing = Vec::new();
        let mut overlay = None;
        for node in nodes {
            match node {
                Child::Svg(svg) => svgs.push(svg),
                Child::El(child) if child.has("katex-overlay") => overlay = Some(child),
                other => flowing.push(other),
            }
        }
        let content = match overlay {
            Some(overlay) if flowing.is_empty() && svgs.is_empty() => {
                return self.overlaid(el, overlay, &style);
            }
            Some(_) => return Err(unsupported("an accent beside other things")),
            None => self.flow(&flowing, &style)?,
        };
        let border_box = self.border_box(el);
        let sides_x = pl + pr + bl + br;
        let sides_y = bt + bb;
        let mut cw = match self.css_width(el, &style)? {
            Some(width) if border_box => (width - sides_x).max(0.0),
            Some(width) => width,
            None => content.w,
        };
        if let Some(min) = self.min_width(el, &style)? {
            let min = if border_box { min - sides_x } else { min };
            cw = cw.max(min);
        }
        let mut ch = match self.style_length(el, CssProperty::Height, &style)? {
            Some(height) if border_box => (height - sides_y).max(0.0),
            Some(height) => height,
            None if content.lines => content.above + content.below,
            None => 0.0,
        };
        if MIN_HEIGHT.iter().any(|class| el.has(class)) {
            let min = 1.0;
            ch = ch.max(if border_box { min - sides_y } else { min });
        }
        // The border box from the baseline.
        let hides = el.has("pstrut");
        let top = if content.lines && !hides {
            -(bt + content.above)
        } else {
            -(bt + ch + bb)
        };
        let border = [ml, top, bl + pl + cw + pr + br, bt + ch + bb];
        let mut laid = Laid {
            w: ml + border[2] + mr,
            above: -top,
            below: top + border[3],
            lines: true,
            ..Laid::default()
        };
        laid.steps = box_steps(&sides, border);
        let content_x = ml + bl + pl;
        let line_y = top + bt + content.above;
        let content = content.shift(content_x, line_y);
        laid.steps.extend(content.steps);
        laid.shapes = content.shapes;
        // Its pictures, absolutely placed at its content box's corner.
        let content_box = [content_x, top + bt, cw, ch];
        for svg in svgs {
            self.svg(svg, &style, content_box, content_box, None, &mut laid)?;
        }
        let shift = self.vertical_align(el, &style)?;
        laid.above -= shift;
        laid.below += shift;
        let (dx, dy) = self.relative(el, &style)?;
        Ok(laid.shift(dx, dy + shift))
    }

    /// Whether the box's `width` and `height` take in its padding and
    /// border: the page's, or `katex.css`'s for boxes.
    fn border_box(&self, el: El) -> bool {
        self.page.border_box || el.has("fbox") || el.has("fcolorbox") || el.has("angl")
    }

    /// A width `katex.css` or a style gives the box.
    fn css_width(&self, el: El, style: &Style) -> Result<Option<f64>, Refusal> {
        if let Some(width) = self.style_length(el, CssProperty::Width, style)? {
            return Ok(Some(width));
        }
        if el.has("nulldelimiter") {
            return Ok(Some(lu(0.12 * style.size)));
        }
        if el.has("accent-body") && !el.has("accent-full") {
            return Ok(Some(0.0));
        }
        Ok(None)
    }

    fn min_width(&self, el: El, style: &Style) -> Result<Option<f64>, Refusal> {
        let mut min = self.style_length(el, CssProperty::MinWidth, style)?;
        if el.has("vertical-separator") {
            min = Some(min.unwrap_or(0.0).max(1.0));
        }
        Ok(min)
    }

    /// `accent-body` holding a `katex-overlay` (a block of the style's size
    /// holding the sign's picture): no line, so it sits on its bottom edge.
    fn overlaid(&self, el: El, overlay: El, style: &Style) -> Result<Laid, Refusal> {
        let inner = self.derive(style, overlay)?;
        let h = self
            .style_length(overlay, CssProperty::Height, &inner)?
            .unwrap_or(0.0);
        let w = self
            .style_length(overlay, CssProperty::Width, &inner)?
            .unwrap_or(0.0);
        let (ml, mr) = self.margins(el, style)?;
        let width = self.css_width(el, style)?.unwrap_or(w);
        let mut laid = Laid {
            w: ml + width + mr,
            above: h,
            below: 0.0,
            lines: true,
            ..Laid::default()
        };
        let mut svgs = Vec::new();
        for node in overlay.children()? {
            match node {
                Child::Svg(svg) => svgs.push(svg),
                _ => return Err(unsupported("an accent's content")),
            }
        }
        let content_box = [ml, -h, w, h];
        for svg in svgs {
            // Its containing block is `accent-body` (`position: relative`).
            self.svg(
                svg,
                &inner,
                content_box,
                [ml, -h, width, h],
                None,
                &mut laid,
            )?;
        }
        let (dx, dy) = self.relative(el, style)?;
        Ok(laid.shift(dx, dy))
    }

    /// `\mathrlap`, `\mathllap`, `\mathclap` and `\not`: a zero-width
    /// `katex-vbox` (inline-flex, on its item's baseline) around a
    /// `katex-thinbox` (inline-flex, width 0) around the lap, a block there.
    fn lap_box(&self, el: El, style: &Style) -> Result<Laid, Refusal> {
        fn only<'t>(el: El<'t>) -> Result<El<'t>, Refusal> {
            match el.children()?.as_slice() {
                [Child::El(child)] => Ok(*child),
                _ => Err(unsupported("a lap's parts")),
            }
        }
        let thin = only(el)?;
        let thin_style = self.derive(style, thin)?;
        self.lap(only(thin)?, &thin_style, true)
    }

    /// An `llap`/`rlap`/`clap` (a block in a lap's thinbox, or inline as
    /// `\vphantom` leaves it): its line of `katex-strut` and `katex-fix`, its
    /// content (`katex-inner`, absolutely placed) left of the place for
    /// llap, right for rlap, centred for clap. A block's content sits at its
    /// static place, its line's top; inline, on the line's baseline.
    fn lap(&self, el: El, parent: &Style, block: bool) -> Result<Laid, Refusal> {
        let style = self.derive(parent, el)?;
        let side = ["llap", "rlap", "clap"]
            .into_iter()
            .find(|side| el.has(side))
            .ok_or_else(|| unsupported("a lap's parts"))?;
        let (above, below) = self.strut(&style)?;
        let mut laid = Laid {
            above,
            below,
            lines: true,
            ..Laid::default()
        };
        let mut inner = None;
        for node in el.children()? {
            match node {
                Child::El(child) if child.has("katex-inner") => inner = Some(child),
                Child::El(child) if child.has("katex-fix") || child.has("katex-strut") => {
                    let part = self.atomic(child, &style)?;
                    laid.above = laid.above.max(part.above);
                    laid.below = laid.below.max(part.below);
                }
                _ => return Err(unsupported("a lap's parts")),
            }
        }
        let inner = inner.ok_or_else(|| unsupported("a lap's parts"))?;
        let inner_style = self.derive(&style, inner)?;
        let content = self.flow(&inner.children()?, &inner_style)?;
        let x = match side {
            "llap" => -content.w,
            "clap" => -lu(content.w / 2.0),
            _ => 0.0,
        };
        let dy = if block {
            content.above - laid.above
        } else {
            0.0
        };
        let content = content.shift(x, dy);
        laid.steps = content.steps;
        laid.shapes = content.shapes;
        Ok(laid)
    }

    // Vlists -----------------------------------------------------------------

    /// `vlist-t` (an inline-table): a first row of the `vlist` cell (its
    /// `height`, rows at `top` under a `pstrut`, content at the cell's
    /// bottom) and Safari's 2px `vlist-s`; a second row of the depth. Its
    /// baseline is the first row's bottom; `vlist-t2`'s `margin-right:
    /// -2px` takes the 2px back.
    fn table(&self, el: El, style: &Style) -> Result<Laid, Refusal> {
        let rows: Vec<El> = el
            .children()?
            .into_iter()
            .map(|row| match row {
                Child::El(row) if row.has("vlist-r") => Ok(row),
                _ => Err(unsupported("a vlist's rows")),
            })
            .collect::<Result<_, _>>()?;
        let (first, depth) = match rows.as_slice() {
            [first] => (*first, None),
            [first, second] => (*first, Some(*second)),
            _ => return Err(unsupported("a vlist's rows")),
        };
        let row_style = self.derive(style, first)?;
        let mut cells = Vec::new();
        for cell in first.children()? {
            match cell {
                Child::El(cell) if cell.has("vlist") || cell.has("vlist-s") => cells.push(cell),
                _ => return Err(unsupported("a vlist's cells")),
            }
        }
        let (list, strut) = match cells.as_slice() {
            [list] => (*list, None),
            [list, strut] if strut.has("vlist-s") => (*list, Some(*strut)),
            _ => return Err(unsupported("a vlist's cells")),
        };
        let list_style = self.derive(&row_style, list)?;
        let height = self
            .style_length(list, CssProperty::Height, &list_style)?
            .unwrap_or(0.0);
        let mut laid = self.cell(list, &list_style)?;
        let mut above = height;
        if let Some(strut) = strut {
            let strut_style = self.derive(&row_style, strut)?;
            let line = self.flow(&strut.children()?, &strut_style)?;
            above = above.max(line.above + line.below);
            // Its 2px, taken back by `vlist-t2`'s margin.
            laid.w += 2.0;
            if el.has("vlist-t2") {
                laid.w -= 2.0;
            }
        }
        let below = match depth {
            None => 0.0,
            Some(row) => {
                let row_style = self.derive(style, row)?;
                match row.children()?.as_slice() {
                    [Child::El(cell)] if cell.has("vlist") => {
                        let cell_style = self.derive(&row_style, *cell)?;
                        self.style_length(*cell, CssProperty::Height, &cell_style)?
                            .unwrap_or(0.0)
                    }
                    _ => return Err(unsupported("a vlist's depth")),
                }
            }
        };
        laid.above = above;
        laid.below = below;
        laid.lines = true;
        Ok(laid)
    }

    /// The `vlist` cell: each row a zero-height block at the cell's bottom
    /// (the table's baseline) holding a `pstrut` and an inline-block; the
    /// row's line's baseline is its tallest part's height below, the
    /// `pstrut`'s, moved by the row's `top`. Rows as wide as the widest,
    /// each set by `text-align`; a stretched sign is as wide as its row.
    fn cell(&self, list: El, style: &Style) -> Result<Laid, Refusal> {
        struct Row<'t> {
            style: Style,
            elem: El<'t>,
            /// Laid out, or a stretched sign waiting for the row's width.
            laid: Option<Laid>,
            ml: f64,
            mr: f64,
            baseline: f64,
            /// Its width, a stretched sign's least.
            w: f64,
        }
        let mut rows = Vec::new();
        for wrapper in list.children()? {
            let Child::El(wrapper) = wrapper else {
                return Err(unsupported("a vlist row"));
            };
            let wstyle = self.derive(style, wrapper)?;
            let parts = wrapper.children()?;
            let (strut, elem) = match parts.as_slice() {
                [] => continue,
                [Child::El(strut), Child::El(elem)] if strut.has("pstrut") => (*strut, *elem),
                _ => return Err(unsupported("a vlist row")),
            };
            let strut_style = self.derive(&wstyle, strut)?;
            let pstrut = self
                .style_length(strut, CssProperty::Height, &strut_style)?
                .unwrap_or(0.0);
            let (ml, mr) = self.margins(wrapper, &wstyle)?;
            let top = self.relative(wrapper, &wstyle)?.1;
            let (laid, w, elem_above) = if is_stretched(elem) {
                let estyle = self.derive(&wstyle, elem)?;
                let min = self.min_width(elem, &estyle)?.unwrap_or(0.0);
                (None, min, self.stretched_height(elem, &estyle)?)
            } else {
                let laid = self.atomic(elem, &wstyle)?;
                let (w, above) = (laid.w, laid.above);
                (Some(laid), w, above)
            };
            let (strut_above, _) = self.strut(&wstyle)?;
            let line_above = pstrut.max(strut_above).max(elem_above);
            rows.push(Row {
                style: wstyle,
                elem,
                laid,
                ml,
                mr,
                baseline: line_above + top,
                w,
            });
        }
        let width = rows
            .iter()
            .map(|row| row.ml + row.w + row.mr)
            .fold(0.0f64, f64::max);
        let mut cell = Laid::default();
        for row in rows {
            let block = width - row.ml - row.mr;
            let laid = match row.laid {
                Some(laid) => {
                    let start = row.ml + align_offset(row.style.align, block - laid.w);
                    laid.shift(start, row.baseline)
                }
                None => self
                    .stretched(row.elem, &row.style, block)?
                    .shift(row.ml, row.baseline),
            };
            cell.steps.extend(laid.steps);
            cell.shapes.extend(laid.shapes);
        }
        cell.w = width;
        Ok(cell)
    }

    /// A stretched sign's border-box height: its `height` (or none) and its
    /// sides, at least the `min-height` of a rule.
    fn stretched_height(&self, el: El, style: &Style) -> Result<f64, Refusal> {
        let sides = self.sides(el, style)?;
        let [bt, _, bb, _] = sides.width;
        let border_box = self.border_box(el);
        let mut h = match self.style_length(el, CssProperty::Height, style)? {
            Some(height) if border_box => height.max(bt + bb),
            Some(height) => height + bt + bb,
            None => bt + bb,
        };
        if MIN_HEIGHT.iter().any(|class| el.has(class)) {
            let min = 1.0;
            h = if border_box {
                h.max(min)
            } else {
                h.max(min + bt + bb)
            };
        }
        Ok(h)
    }

    /// A stretched sign in a vlist row `width` wide, on its bottom edge: a
    /// rule (fraction and over/underlines, `\hline`, `\hdashline`, `\sout`)
    /// or a box (`\boxed`, `\colorbox`, `\fcolorbox`), as wide as the row;
    /// or a picture (roots, wide accents, arrows, braces, `\cancel`), in a
    /// span as wide as the row when positioned (`hide-tail`,
    /// `katex-stretchy`, which clip it), else empty, the picture then as
    /// wide as the row from where `text-align` puts the span.
    fn stretched(&self, el: El, parent: &Style, width: f64) -> Result<Laid, Refusal> {
        let style = self.derive(parent, el)?;
        let sides = self.sides(el, &style)?;
        let h = self.stretched_height(el, &style)?;
        let positioned = el.has("katex-stretchy") || el.has("hide-tail");
        let own = if positioned || is_line_class(el) {
            width
        } else {
            self.min_width(el, &style)?.unwrap_or(0.0)
        };
        let x = align_offset(style.align, width - own);
        let border = [x, -h, own, h];
        let mut laid = Laid {
            w: width,
            above: h,
            lines: true,
            ..Laid::default()
        };
        laid.steps = box_steps(&sides, border);
        let clip = positioned.then_some(border);
        // A positioned span holds its pictures; else the row does.
        let holder = if positioned {
            border
        } else {
            [0.0, -h, width, h]
        };
        for node in el.children()? {
            match node {
                Child::Svg(svg) => {
                    self.svg(svg, &style, [x, -h, own, h], holder, clip, &mut laid)?;
                }
                Child::El(part) => {
                    // `halfarrow-*` and `brace-*`: absolutely placed shares of
                    // the stretchy span, each clipping its picture.
                    let pstyle = self.derive(&style, part)?;
                    let ph = self
                        .style_length(part, CssProperty::Height, &pstyle)?
                        .unwrap_or(h);
                    let share = |percent: f64| lu(own * percent / 100.0);
                    let (left, w) = if part.has("halfarrow-left") {
                        (0.0, share(50.2))
                    } else if part.has("halfarrow-right") {
                        (own - share(50.2), share(50.2))
                    } else if part.has("brace-left") {
                        (0.0, share(25.1))
                    } else if part.has("brace-center") {
                        (share(25.0), share(50.0))
                    } else if part.has("brace-right") {
                        (own - share(25.1), share(25.1))
                    } else {
                        return Err(unsupported("a stretched sign's part"));
                    };
                    let part_box = [x + left, -h, w, ph];
                    for node in part.children()? {
                        let Child::Svg(svg) = node else {
                            return Err(unsupported("a stretched sign's part"));
                        };
                        self.svg(svg, &pstyle, part_box, part_box, Some(part_box), &mut laid)?;
                    }
                }
                Child::Text(_) => return Err(unsupported("text in a stretched sign")),
            }
        }
        Ok(laid)
    }

    /// An absolutely placed `<svg>` (`.katex svg`: `width: 100%` of its
    /// containing block `holder`, `height: inherit`) at its static place
    /// `at`: KaTeX's paths as one stretched shape, or `\cancel`'s lines as
    /// strokes (`lineStep`).
    fn svg(
        &self,
        svg: &SvgNode,
        style: &Style,
        at: [f64; 4],
        holder: [f64; 4],
        clip: Option<[f64; 4]>,
        laid: &mut Laid,
    ) -> Result<(), Refusal> {
        let attr = |name: &str| svg.attributes.get(name).map(String::as_str);
        let own_width = match attr("style") {
            Some(css) => match css.trim().trim_end_matches(';').split_once(':') {
                Some(("width", value)) => Some(
                    length(value, style.size)
                        .map(lu)
                        .ok_or_else(|| unsupported("a picture's width"))?,
                ),
                _ => return Err(unsupported("a picture's style")),
            },
            None => None,
        };
        let w = own_width.unwrap_or(holder[2]);
        let h = if at[3] > 0.0 {
            at[3]
        } else {
            attr("height")
                .and_then(|value| length(value, style.size))
                .map_or(0.0, lu)
        };
        let frame = [at[0], at[1], w, h];
        let Some(color) = style.color else {
            return Ok(());
        };
        let mut paths = Vec::new();
        for child in &svg.children {
            match child {
                SvgChildNode::Path(path) => {
                    let data = match &path.alternate {
                        Some(data) => data.clone(),
                        None => katex::svg_geometry::PATH_MAP
                            .get(path.path_name.as_str())
                            .map(|data| (*data).to_owned())
                            .ok_or_else(|| unsupported("an unknown sign"))?,
                    };
                    paths.push(data);
                }
                SvgChildNode::Line(line) => {
                    let get = |name: &str| line.attributes.get(name).map_or("0", String::as_str);
                    let stroke = line
                        .attributes
                        .get("stroke-width")
                        .and_then(|value| length(value, style.size))
                        .ok_or_else(|| unsupported("a stroke's width"))?;
                    let along = |value: &str, start: f64, size: f64| -> Result<f64, Refusal> {
                        let value = value.trim();
                        let n = match value.strip_suffix('%') {
                            Some(percent) => percent.parse::<f64>().map(|p| p / 100.0 * size),
                            None => value.trim_end_matches("px").parse::<f64>(),
                        };
                        n.map(|n| start + n)
                            .map_err(|_| unsupported("a stroke's end"))
                    };
                    laid.steps.push(Step::Line {
                        color,
                        width: stroke,
                        x1: along(get("x1"), frame[0], frame[2])?,
                        x2: along(get("x2"), frame[0], frame[2])?,
                        y1: along(get("y1"), frame[1], frame[3])?,
                        y2: along(get("y2"), frame[1], frame[3])?,
                    });
                }
            }
        }
        if paths.is_empty() {
            return Ok(());
        }
        let view_box = attr("viewBox")
            .and_then(svg::view_box)
            .ok_or_else(|| unsupported("a picture without a viewBox"))?;
        laid.shapes.push(Step::Shape {
            color,
            paths,
            view_box,
            aspect: Aspect::parse(attr("preserveAspectRatio")),
            x: frame[0],
            y: frame[1],
            w: frame[2],
            h: frame[3],
            clip,
        });
        Ok(())
    }
}

/// Where `text-align` starts a line with `free` room over: a `LayoutUnit`
/// halved toward zero for `center`.
fn align_offset(align: Align, free: f64) -> f64 {
    match align {
        Align::Left => 0.0,
        Align::Center => lu(free / 2.0),
        Align::Right => free,
    }
}

/// Classes with `min-height: 1px`.
const MIN_HEIGHT: &[&str] = &[
    "frac-line",
    "overline-line",
    "underline-line",
    "katex-hline",
    "katex-hdashline",
    "katex-rule",
];

/// Rules as wide as their row (`width: 100%`).
fn is_line_class(el: El) -> bool {
    [
        "frac-line",
        "overline-line",
        "underline-line",
        "katex-hline",
        "katex-hdashline",
    ]
    .iter()
    .any(|class| el.has(class))
}

/// Whether a vlist row's element takes its width from the row: a
/// `width: 100%` class, or a span with no width holding a picture.
fn is_stretched(el: El) -> bool {
    if is_line_class(el) || el.has("katex-stretchy") || el.has("hide-tail") {
        return true;
    }
    match el {
        El::Span(span) => {
            span.style.get(CssProperty::Width).is_none()
                && span
                    .children
                    .iter()
                    .any(|child| matches!(child, HtmlDomNode::SvgNode(_)))
        }
        El::Symbol(_) => false,
    }
}

/// `CalculateLeadingSpace`: the line share above and below a box's
/// baseline, the half-leading above floored to a pixel.
fn half_leading(ascent: f64, descent: f64, line: f64) -> (f64, f64) {
    let leading = lu(line - (ascent + descent));
    let above = ascent + lu(leading / 2.0).floor();
    (above, line - above)
}

/// Chrome's used border width: under a pixel is one, else whole pixels
/// down, at any device scale.
fn snap_border(width: f64) -> f64 {
    if width <= 0.0 {
        0.0
    } else if width < 1.0 {
        1.0
    } else {
        width.floor()
    }
}

/// Characters that draw nothing and take no room: left out of a text.
fn invisible(c: char) -> bool {
    matches!(c, '\u{200B}'..='\u{200D}' | '\u{2060}' | '\u{FEFF}')
}

/// `boxSteps` (`formula.ts`): an element's background, then its sides, the
/// top and bottom across, the left and right between; a dashed side as
/// dashes (`dashes`). `border` is its border box.
fn box_steps(sides: &Sides, [x, y, w, h]: [f64; 4]) -> Steps {
    let mut steps = Vec::new();
    if let Some(color) = sides.background {
        steps.push(Step::Rule { color, x, y, w, h });
    }
    let Some(color) = sides.color else {
        return steps;
    };
    let [top, right, bottom, left] = sides.width;
    let edges = [
        (true, 0, [x, y, w, top]),
        (true, 2, [x, y + h - bottom, w, bottom]),
        (false, 3, [x, y + top, left, h - top - bottom]),
        (false, 1, [x + w - right, y + top, right, h - top - bottom]),
    ];
    for (across, side, [ex, ey, ew, eh]) in edges {
        if ew <= 0.0 || eh <= 0.0 {
            continue;
        }
        if !sides.dashed[side] {
            steps.push(Step::Rule {
                color,
                x: ex,
                y: ey,
                w: ew,
                h: eh,
            });
            continue;
        }
        let (length, thickness) = if across { (ew, eh) } else { (eh, ew) };
        for (start, dash) in dashes(length, thickness) {
            steps.push(if across {
                Step::Rule {
                    color,
                    x: ex + start,
                    y: ey,
                    w: dash,
                    h: eh,
                }
            } else {
                Step::Rule {
                    color,
                    x: ex,
                    y: ey + start,
                    w: ew,
                    h: dash,
                }
            });
        }
    }
    steps
}

/// `dashes` (`formula.ts`): dashes three times the thickness, the gaps about
/// as long, stretched so the side begins and ends with a dash; one when too
/// short for two.
fn dashes(length: f64, thickness: f64) -> Vec<(f64, f64)> {
    let dash = thickness * 3.0;
    let count = ((length + dash) / (2.0 * dash)).round();
    if count < 2.0 {
        return vec![(0.0, length)];
    }
    let gap = (length - count * dash) / (count - 1.0);
    (0..count as usize)
        .map(|i| (i as f64 * (dash + gap), dash))
        .collect()
}

/// A text shaped along `chain` at `size` (as the page and a canvas shape
/// it, HarfBuzz's defaults): its glyphs from the origin and its advance. A
/// character the KaTeX face lacks is drawn in the next face that has it
/// (CJK in `\text` in Noto Sans TC, where Chrome takes the device's face);
/// one a board may not hold and the KaTeX face lacks is refused (plan §5a).
/// The source was checked against the table (`drawing_in`), so what is left
/// is what KaTeX writes from its own face (`\not`'s slash, which `\ne`
/// draws, in private use; `\breve`'s ˘), which the browser draws there too.
pub fn shape(
    fonts: &Fonts,
    chain: &[Face],
    text: &str,
    size: f64,
) -> Result<(Vec<PlacedGlyph>, f64), Refusal> {
    if let Some(&katex) = chain.first() {
        for c in text.chars() {
            if !crate::drawable(c) && !fonts.covers(katex, c)? {
                return Err(Refusal::Character(c));
            }
        }
    }
    Ok(laid(text::shape_held(fonts, chain, text, size, &[])?))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dashes_as_the_browser_spaces_them() {
        assert_eq!(dashes(5.0, 1.0), vec![(0.0, 5.0)]);
        let even = dashes(20.0, 1.0);
        assert_eq!(even.len(), 4);
        assert_eq!(even.last().map(|(start, dash)| start + dash), Some(20.0));
    }

    #[test]
    fn half_leading_floors_above() {
        // KaTeX_Main at 29.04px: 26 + 8, line 34.84375.
        assert_eq!(
            half_leading(26.0, 8.0, lu_floor(1.2 * 29.04)),
            (26.0, 8.84375)
        );
        assert_eq!(snap_border(0.6), 1.0);
        assert_eq!(snap_border(2.32), 2.0);
    }
}
