//! A block's text as the page lays out its `rich-text` and html2canvas
//! draws it (`std/src/inline/components/v-line.ts`, `v-text.ts`,
//! `inlines/preset/src/nodes/affine-text.ts`, `shared/src/styles/text.ts`).
//!
//! Each line of the text (split at `\n`) is a `v-line` holding one
//! inline-block (`padding: 0 0.5px`), as wide as its text up to the line,
//! where the text wraps as `word-break: break-word; white-space-collapse:
//! break-spaces` wraps: at ICU's opportunities and after every space, every
//! space taking room, and between any two graphemes when nothing else fits.
//! An empty one is a line of a zero-width space. Lines are the block's
//! `line-height` apart, each run's box set in its line as Chrome sets it at
//! a device scale of 2 ([DEVICE_SCALE]).
//!
//! A tab stops every `tab-size` spaces from the row's start. A footnote is
//! its node (an atomic inline in padding), a formula its node (an
//! inline-block, [formula]), and the editor's `EmbedGap`s round them take a
//! pixel each; the line breaker reads them as Chrome's text content does
//! (an object replacement character, a zero-width space), so a formula
//! wraps as one piece. A row is the block's `line-height` tall unless a
//! formula reaches past its strut above or below its baseline: it grows to
//! hold it, its text on the one baseline.
//!
//! html2canvas then draws each run from the page's boxes: its text at the
//! box's top plus the canvas font's ascent, a `code` run's box (fill, 1px
//! border, 4px corners) and a highlighted run's fill over the box around all
//! its pieces (`getBoundingClientRect`), and no underline or strike: it
//! reads decorations from the text's own span, which has none (a link's
//! `text-decoration: none` included).

use std::ops::Range;

use ooxml_text::ShapeFeature;
use tiny_skia::{Color, FillRule};

use super::blocks::{Align, Node, Text};
use super::{Curves, Painter};
use crate::Refusal;
use crate::display::PlacedGlyph;
use crate::fonts::Fonts;
use crate::geometry::Matrix;
use crate::kinds::formula::{self, Drawn, Host, Step};
use crate::text::{Font, graphemes, line_breaks};

/// The device pixel ratio the page is laid out at: Chrome rounds font
/// metrics in device pixels, so text sits up to half a pixel from where a
/// ratio of 1 puts it. 2 is a Mac's and most phones'.
pub const DEVICE_SCALE: f64 = 2.0;
/// A note's text face (the capy style's `--font-sans`).
pub const TEXT_FAMILY: &str = "Fustat Variable";
/// Inline code's face: the open one in `--affine-font-code-family`.
const CODE_FAMILY: &str = "Liberation Mono";
/// `code`'s 1px border and 4px side padding.
const CODE_INSET: f64 = 5.0;
const CODE_RADIUS: f64 = 4.0;

/// `--affine-text-primary-color`, which `code` always takes.
pub fn text_primary() -> Color {
    Color::from_rgba8(18, 18, 18, 255)
}

/// `--affine-background-code-block` and `--affine-border-color`.
fn code_fill() -> Color {
    Color::from_rgba8(247, 248, 250, 255)
}

fn code_border() -> Color {
    Color::from_rgba8(227, 226, 228, 255)
}

/// A block's text style (`paragraph/src/styles.ts`, `list/src/styles.ts`).
#[derive(Clone, Copy, Debug)]
pub struct Style {
    pub size: f64,
    pub weight: u16,
    /// `letter-spacing` in pixels; code inherits it.
    pub letter_spacing: f64,
    pub line_height: f64,
    pub colour: Color,
    /// `affine-paragraph code` or `.hN code`: its size and bottom padding.
    pub code_size: f64,
    pub code_bottom: f64,
}

/// A length as Chrome keeps it, in 64ths of a pixel.
pub fn layout_unit(px: f64) -> f64 {
    (px * 64.0).round() / 64.0
}

/// A shaped run's width as layout takes it (`SnappedWidth`, a 64th up).
pub fn snapped(px: f64) -> f64 {
    (px * 64.0 - 1e-6).ceil() / 64.0
}

/// `font-weight: bolder` (CSS Fonts 4 §2.2).
fn bolder(weight: u16) -> u16 {
    match weight {
        0..350 => 400,
        350..550 => 700,
        550..900 => 900,
        _ => weight,
    }
}

/// Where a run's box sits in a line `line_height` tall (`InlineBoxState::
/// ComputeTextMetrics`): (its top below the line's, its height), the
/// metrics and the half-leading rounded in device pixels; and the canvas
/// font's ascent, which html2canvas puts the baseline at below the top.
pub fn run_box(fonts: &Fonts, font: &Font, line_height: f64) -> Result<(f64, f64, f64), Refusal> {
    let page = fonts.vertical_at(font.face, font.size, DEVICE_SCALE)?;
    let height = ((page.ascent + page.descent) * DEVICE_SCALE).round();
    let line = layout_unit(line_height) * DEVICE_SCALE;
    let lead = ((line - height) / 2.0).floor();
    let canvas = fonts.vertical(font.face, font.size)?;
    Ok((lead / DEVICE_SCALE, height / DEVICE_SCALE, canvas.ascent))
}

/// Where a run's baseline sits below its line's top on the page: its box's
/// top and the page's ascent, rounded in device pixels.
pub fn page_baseline(fonts: &Fonts, font: &Font, line_height: f64) -> Result<f64, Refusal> {
    let (top, ..) = run_box(fonts, font, line_height)?;
    Ok(top
        + fonts
            .vertical_at(font.face, font.size, DEVICE_SCALE)?
            .ascent)
}

/// What a piece of a `v-line` is.
enum Look {
    /// A run's text (`affine-text`, `affine-link`).
    Text,
    /// `affine-footnote-node` and its label.
    Footnote(String),
    /// `affine-latex-node` and its formula laid out in its container.
    Formula(Drawn),
    /// `EmbedGap`, and an empty formula's node, left out: room or nothing,
    /// and nothing drawn.
    Blank,
}

/// `.affine-latex`'s side margin (2px) and padding (4px) round its
/// `.latex-container`, each side (`latex-node.ts`).
const FORMULA_INSET: f64 = 6.0;

/// An inline formula's node (`affine-latex-node`, `display: inline-block`)
/// as the page lays it out: `.affine-latex`, a grid of two columns (the
/// formula's, `auto`, and the node's zero-width `v-text`, `0`) with items
/// centred; in the first, `.latex-container`, a block whose one line holds
/// the block's strut (its font and `line-height`) and KaTeX's `.katex` at
/// 1.21em. The container is the taller item, so the node is as tall as its
/// line, and the node's baseline is that line's (the grid's, from its first
/// item). KaTeX takes the board's options (`formulaOptions()`, local change
/// 95), and draws in `--affine-text-primary-color`; html2canvas draws its
/// stretched signs from their SVG alone, without katex.css's
/// `fill: currentColor`, so black. A blank formula (KaTeX's HTML empty)
/// leaves the container with no line, so the grid's row is the `v-text`'s
/// line and the node's baseline the empty container's bottom, centred in it.
/// What the formula card refuses is refused (plan §5a).
fn formula(fonts: &Fonts, latex: &str, style: &Style) -> Result<Drawn, Refusal> {
    let host = Host {
        size: style.size,
        weight: style.weight,
        letter_spacing: style.letter_spacing,
        line: Some(style.line_height),
        pad: [0.0, 0.0],
        color: text_primary(),
    };
    let mut drawn = formula::drawing_on(latex, fonts, "a formula in a note", host)?;
    if drawn.h == 0.0 {
        let line = layout_unit(style.line_height);
        drawn.h = line;
        drawn.baseline = (line / 2.0 * 64.0).floor() / 64.0;
    }
    for step in &mut drawn.steps {
        if let Step::Shape { color, .. } = step {
            *color = Color::BLACK;
        }
    }
    Ok(drawn)
}

/// A run of one `v-line` in one style.
struct Piece<'f> {
    font: Font<'f>,
    colour: Color,
    background: Option<Color>,
    code: bool,
    look: Look,
    /// Its box's top below the line's and its height; the canvas ascent.
    top: f64,
    height: f64,
    ascent: f64,
}

/// A tab's stops (`Font::TabWidth`): every `tab-size` spaces of its face,
/// each with its letter spacing, from the line's start; the next one at
/// least half a space on.
#[derive(Clone, Copy)]
struct Tab {
    stop: f64,
    least: f64,
}

impl Tab {
    fn advance(self, at: f64) -> f64 {
        let to = self.stop - at.rem_euclid(self.stop);
        if to < self.least { to + self.stop } else { to }
    }
}

/// The glyphs of one cluster and the room it takes, a code run's inset
/// before its first and after its last; a tab's room depends on where it
/// starts.
struct Cluster {
    start: usize,
    piece: usize,
    glyphs: Range<usize>,
    lead: f64,
    width: f64,
    tab: Option<Tab>,
}

/// One `v-line`: its text, runs and clusters.
struct VLine<'f> {
    /// What the line breaker reads: the runs' text, a footnote as an
    /// atomic inline and the joiner after it, a gap's zero-width space.
    text: String,
    pieces: Vec<Piece<'f>>,
    /// Each glyph and its advance.
    glyphs: Vec<(PlacedGlyph, f64)>,
    clusters: Vec<Cluster>,
}

impl VLine<'_> {
    /// How many clusters start before byte `at`.
    fn index(&self, at: usize) -> usize {
        self.clusters.partition_point(|cluster| cluster.start < at)
    }

    /// The room before each cluster in `range`, in a row that starts
    /// at it: `xs[k - from]`, and the whole row's at the end.
    fn row(&self, range: Range<usize>) -> Vec<f64> {
        let mut xs = Vec::with_capacity(range.len() + 1);
        let mut x = 0.0;
        xs.push(x);
        for cluster in &self.clusters[range] {
            x += cluster.width + cluster.tab.map_or(0.0, |tab| tab.advance(x + cluster.lead));
            xs.push(x);
        }
        xs
    }

    /// The inline-block's max-content width: its text and padding. A line
    /// with nothing in it is a plain block (`renderVElements`): none.
    fn natural(&self) -> f64 {
        if self.pieces.is_empty() {
            return 0.0;
        }
        snapped(*self.row(0..self.clusters.len()).last().expect("a start")) + 1.0
    }
}

/// `tab-size: 4` (Tailwind's preflight on `html`).
const TAB_SIZE: f64 = 4.0;
/// `.footnote-node`'s side padding and its label's disc
/// (`footnote-node.ts`).
const FOOTNOTE_PAD: f64 = 2.0;
const FOOTNOTE_DISC: f64 = 14.0;
const FOOTNOTE_SIZE: f64 = 10.0;
/// `EmbedGap`: `padding: 0 0.5px` round a zero-width space.
const GAP_PAD: f64 = 0.5;

/// `--affine-link-color` in the light palette.
fn link_colour() -> Color {
    Color::from_rgba8(30, 103, 175, 255)
}

/// `block/footnote/numberBg`, the disc of a footnote not hovered.
fn footnote_fill() -> Color {
    Color::from_rgba8(230, 230, 230, 255)
}

/// One element of a `v-line` (`VLine.renderVElements`): a run's text, an
/// embed's node (one per character), or the gap the editor puts round
/// embeds so a caret fits.
enum Element<'a> {
    Run(&'a str, &'a Text),
    Embed(&'a Text),
    Gap,
}

/// The text's `v-line`s: its runs split at `\n`, an embed run split into
/// its characters, `EmbedGap`s before an embed that starts the line and
/// after one followed by an embed or nothing.
fn v_lines<'f>(fonts: &'f Fonts, runs: &[Text], style: &Style) -> Result<Vec<VLine<'f>>, Refusal> {
    let mut lines: Vec<Vec<Element>> = vec![Vec::new()];
    for run in runs {
        for (i, part) in run.text.split('\n').enumerate() {
            if i > 0 {
                lines.push(Vec::new());
            }
            let line = lines.last_mut().expect("a line");
            if run.embed {
                line.extend(part.chars().map(|_| Element::Embed(run)));
            } else if !part.is_empty() {
                line.push(Element::Run(part, run));
            }
        }
    }
    lines
        .into_iter()
        .map(|elements| {
            let embed =
                |element: Option<&Element>| matches!(element, None | Some(Element::Embed(_)));
            let mut gapped = Vec::with_capacity(elements.len());
            for (i, element) in elements.iter().enumerate() {
                let is_embed = matches!(element, Element::Embed(_));
                if is_embed && i == 0 {
                    gapped.push(&Element::Gap);
                }
                gapped.push(element);
                if is_embed && embed(elements.get(i + 1)) {
                    gapped.push(&Element::Gap);
                }
            }
            shape_line(fonts, &gapped, style)
        })
        .collect()
}

fn off(tags: &[&[u8; 4]]) -> Vec<ShapeFeature> {
    tags.iter()
        .map(|tag| ShapeFeature {
            tag: **tag,
            value: 0,
        })
        .collect()
}

/// A cluster with no glyphs: a tab, a footnote, a gap.
fn blank(start: usize, piece: usize, glyphs: usize, lead: f64, width: f64) -> Cluster {
    Cluster {
        start,
        piece,
        glyphs: glyphs..glyphs,
        lead,
        width,
        tab: None,
    }
}

fn shape_line<'f>(
    fonts: &'f Fonts,
    elements: &[&Element],
    style: &Style,
) -> Result<VLine<'f>, Refusal> {
    let mut line = VLine {
        text: String::new(),
        pieces: Vec::new(),
        glyphs: Vec::new(),
        clusters: Vec::new(),
    };
    for (index, element) in elements.iter().enumerate() {
        let (part, run) = match element {
            Element::Run(part, run) => (*part, *run),
            Element::Embed(run) => ("", *run),
            Element::Gap => ("", &Text::default()),
        };
        // A node shows none of its run's marks (`affine-footnote-node`,
        // `affine-latex-node`); a link's colour is its own.
        let look = match (element, &run.node) {
            (Element::Run(..), _) => Look::Text,
            (Element::Embed(_), Node::Footnote(label)) => Look::Footnote(label.clone()),
            // An empty one is left out of Done's copy (`leftOutOfCopy`, Epo
            // 2026-12-11: its "Equation" placeholder shows on the canvas only),
            // its gaps kept.
            (Element::Embed(_), Node::Formula(latex)) if !latex.is_empty() => {
                Look::Formula(formula(fonts, latex, style)?)
            }
            _ => Look::Blank,
        };
        let marked = matches!(element, Element::Run(..));
        let weight = if marked && run.bold {
            bolder(style.weight)
        } else {
            style.weight
        };
        let (family, size) = if marked && run.code {
            (CODE_FAMILY, style.code_size)
        } else {
            (TEXT_FAMILY, style.size)
        };
        let font = Font::new(
            fonts,
            family,
            &weight.to_string(),
            marked && run.italic,
            size,
        )?;
        let (top, height, ascent) = run_box(fonts, &font, style.line_height)?;
        let start = line.text.len();
        let first = line.clusters.len();
        match element {
            Element::Gap => {
                line.text.push('\u{200B}');
                line.clusters.push(blank(
                    start,
                    index,
                    line.glyphs.len(),
                    GAP_PAD,
                    2.0 * GAP_PAD,
                ));
            }
            Element::Embed(_) => match &look {
                Look::Footnote(_) => {
                    // An atomic inline, then the node's zero-width joiner.
                    line.text.push_str("\u{FFFC}\u{200C}");
                    line.clusters.push(blank(
                        start,
                        index,
                        line.glyphs.len(),
                        FOOTNOTE_PAD,
                        FOOTNOTE_DISC + 2.0 * FOOTNOTE_PAD,
                    ));
                }
                // An atomic inline: its zero-width `v-text` is inside it.
                Look::Formula(drawn) => {
                    line.text.push('\u{FFFC}');
                    line.clusters.push(blank(
                        start,
                        index,
                        line.glyphs.len(),
                        FORMULA_INSET,
                        drawn.w + 2.0 * FORMULA_INSET,
                    ));
                }
                Look::Text | Look::Blank => {}
            },
            Element::Run(..) => {
                // A code link's `<code>` holds its `<a>` between two
                // newlines of the template (`affine-link.ts`), each a
                // collapsible space in the code's face, gone at the line's
                // start and end.
                let part = if run.code && run.link {
                    let lead = if index == 0 { "" } else { " " };
                    let trail = if index + 1 == elements.len() { "" } else { " " };
                    format!("{lead}{part}{trail}")
                } else {
                    part.to_owned()
                };
                // Code turns ligatures off (`font-variant-ligatures: none`);
                // Chrome turns off the optional ones in spaced-out text.
                let features = if run.code {
                    off(&[b"liga", b"clig", b"dlig", b"hlig", b"calt"])
                } else if style.letter_spacing != 0.0 {
                    off(&[b"liga", b"clig"])
                } else {
                    Vec::new()
                };
                let space = font.width(" ")?;
                let tab = Tab {
                    stop: TAB_SIZE * (space + style.letter_spacing),
                    least: space / 2.0,
                };
                line.text.push_str(&part);
                let mut offset = start;
                for (i, segment) in part.split('\t').enumerate() {
                    if i > 0 {
                        // A tab: no glyph, its room from where it starts
                        // (its stop already holds the letter spacing).
                        let mut cluster = blank(offset, index, line.glyphs.len(), 0.0, 0.0);
                        cluster.tab = Some(tab);
                        line.clusters.push(cluster);
                        offset += 1;
                    }
                    if segment.is_empty() {
                        continue;
                    }
                    for (at, glyph, advance) in font.clusters(segment, &features)? {
                        let at = offset + at;
                        let id = line.glyphs.len();
                        line.glyphs.push((glyph, advance));
                        match line.clusters.last_mut() {
                            Some(cluster) if cluster.start == at && cluster.piece == index => {
                                cluster.glyphs.end = id + 1;
                                cluster.width += advance;
                            }
                            // Letter spacing follows every cluster.
                            _ => line.clusters.push(Cluster {
                                start: at,
                                piece: index,
                                glyphs: id..id + 1,
                                lead: 0.0,
                                width: advance + style.letter_spacing,
                                tab: None,
                            }),
                        }
                    }
                    offset += segment.len();
                }
                if run.code && line.clusters.len() > first {
                    line.clusters[first].lead += CODE_INSET;
                    line.clusters[first].width += CODE_INSET;
                    line.clusters.last_mut().expect("a cluster").width += CODE_INSET;
                }
            }
        }
        let colour = match look {
            Look::Text if run.link => link_colour(),
            Look::Text if run.code => text_primary(),
            Look::Text => run.color.unwrap_or(style.colour),
            _ => text_primary(),
        };
        line.pieces.push(Piece {
            font,
            colour,
            background: if marked && !run.code {
                run.background
            } else {
                None
            },
            code: marked && run.code,
            look,
            top,
            height,
            ascent,
        });
    }
    Ok(line)
}

/// Chrome's breaks for this text in `room`: the furthest opportunity whose
/// text fits, else the furthest grapheme boundary (one grapheme at least).
fn wrap(line: &VLine, room: f64) -> Vec<Range<usize>> {
    let len = line.text.len();
    let breaks = line_breaks(&line.text);
    let clusters = graphemes(&line.text);
    let mut out = Vec::new();
    let mut start = 0;
    while start < len {
        let from = line.index(start);
        // Measure only this row. Recomputing the whole suffix for each
        // wrap makes a narrow card quadratic in the paragraph length.
        let after = |stops: &[usize]| stops.partition_point(|&at| at <= start);
        let remaining = &clusters[after(&clusters)..];
        let mut x = 0.0;
        let mut pos = from;
        let mut fit = start;
        for &stop in remaining {
            let to = line.index(stop);
            for c in &line.clusters[pos..to] {
                x += c.width + c.tab.map_or(0.0, |tab| tab.advance(x + c.lead));
            }
            if snapped(x) > room {
                break;
            }
            fit = stop;
            pos = to;
        }
        let end = match breaks.partition_point(|&at| at <= fit) {
            n if n > 0 && breaks[n - 1] > start => breaks[n - 1],
            _ if fit > start => fit,
            _ => remaining.first().copied().unwrap_or(len),
        };
        out.push(start..end);
        start = end;
    }
    out
}

/// The text's widest `v-line` unwrapped, padding included: its max-content
/// width.
pub fn max_content(fonts: &Fonts, runs: &[Text], style: &Style) -> Result<f64, Refusal> {
    Ok(v_lines(fonts, runs, style)?
        .iter()
        .map(VLine::natural)
        .fold(0.0, f64::max))
}

/// One placed piece of a run: its row's top as the block's strut has it
/// (its baseline less the strut's share above it), its left and right, its
/// clusters.
type Placed = (f64, f64, f64, Range<usize>);

/// How far a formula's node reaches above and below its row's baseline.
fn formula_extent(line: &VLine, clusters: Range<usize>) -> (f64, f64) {
    clusters
        .filter_map(|k| match &line.pieces[line.clusters[k].piece].look {
            Look::Formula(drawn) => Some((drawn.baseline, drawn.h - drawn.baseline)),
            _ => None,
        })
        .fold((0.0, 0.0), |(above, below), (a, b)| {
            (f64::max(above, a), f64::max(below, b))
        })
}

/// Lays the text out in a box `width` wide at (x, y) and paints it; returns
/// its height.
pub fn lay_out(
    fonts: &Fonts,
    runs: &[Text],
    style: &Style,
    align: Align,
    [x, y, width]: [f64; 3],
    painter: &mut Painter,
) -> Result<f64, Refusal> {
    let line_height = layout_unit(style.line_height);
    // The strut's share of a row above and below its baseline.
    let above = page_baseline(fonts, &line_font(fonts, style)?, style.line_height)?;
    let below = line_height - above;
    let mut top = y;
    for line in v_lines(fonts, runs, style)? {
        // The inline-block: as wide as its text, or as the line.
        let block = line.natural().min(width);
        let left = x + align.offset(width - block);
        // An empty line is one row (its zero-width space).
        let rows = if line.text.is_empty() {
            vec![Range { start: 0, end: 0 }]
        } else {
            wrap(&line, block - 1.0)
        };
        let mut placed: Vec<Vec<Placed>> = line.pieces.iter().map(|_| Vec::new()).collect();
        // Each cluster's left: a tab's room depends on where it starts.
        let mut starts = vec![0.0; line.clusters.len()];
        for range in &rows {
            let (from, to) = (line.index(range.start), line.index(range.end));
            // A formula past the strut grows its row: the strut's top moves
            // down as far as the formula reaches above it.
            let (up, down) = formula_extent(&line, from..to);
            let line_top = top + (up - above).max(0.0);
            top = line_top + above + down.max(below);
            // A note with no inner width still needs the measured height
            // for connectors. Its content cannot paint through the clip.
            if width <= 0.0 {
                continue;
            }
            let xs = line.row(from..to);
            // Tabs stop from the row's start, before it is aligned.
            let pen = left + 0.5 + align.offset(block - 1.0 - xs[to - from]);
            for k in from..to {
                let (start, end) = (pen + xs[k - from], pen + xs[k + 1 - from]);
                starts[k] = start;
                let own = &mut placed[line.clusters[k].piece];
                match own.last_mut() {
                    Some(piece) if piece.0 == line_top => {
                        piece.2 = end;
                        piece.3.end = k + 1;
                    }
                    _ => own.push((line_top, start, end, k..k + 1)),
                }
            }
        }
        for (piece, placed) in line.pieces.iter().zip(&placed) {
            match &piece.look {
                Look::Text => paint(&line, piece, placed, &starts, style, painter),
                Look::Footnote(label) => {
                    for (line_top, left, ..) in placed {
                        footnote(
                            fonts,
                            label,
                            [left + FOOTNOTE_PAD, line_top + above],
                            painter,
                        )?;
                    }
                }
                Look::Formula(drawn) => {
                    for (line_top, left, ..) in placed {
                        let at = Matrix::IDENTITY
                            .translate(left + FORMULA_INSET, line_top + above - drawn.baseline);
                        draw_formula(fonts, drawn, at, painter)?;
                    }
                }
                Look::Blank => {}
            }
        }
    }
    Ok(top - y)
}

/// A formula's steps at `at`, as html2canvas draws KaTeX's HTML: its text
/// with `fillText`, whose baselines Chrome's canvas snaps to the copy's
/// pixels as on a formula card.
fn draw_formula(
    fonts: &Fonts,
    drawn: &Drawn,
    at: Matrix,
    painter: &mut Painter,
) -> Result<(), Refusal> {
    painter.items.extend(formula::replay(drawn, at, fonts)?);
    Ok(())
}

/// The block's own font, whose baseline the line's boxes sit on.
fn line_font<'f>(fonts: &'f Fonts, style: &Style) -> Result<Font<'f>, Refusal> {
    Font::new(
        fonts,
        TEXT_FAMILY,
        &style.weight.to_string(),
        false,
        style.size,
    )
}

/// `.footnote-content-default` with its left at `x` on a line whose
/// baseline is `baseline`: an inline-block 14px square on the baseline
/// (its one line's), lifted `translateY(-0.2em)`, its fill round (50%
/// corners, as html2canvas curves them) and its label centred, or from
/// its left when wider. Every note text's line is taller than the disc
/// above and below its baseline, so it never moves a line.
fn footnote(
    fonts: &Fonts,
    label: &str,
    [x, baseline]: [f64; 2],
    painter: &mut Painter,
) -> Result<(), Refusal> {
    // Fustat, as the board's CSS pins it (Epo 2026-12-10): AFFiNE's stack
    // drew each device's own face.
    let font = Font::new(fonts, TEXT_FAMILY, "400", false, FOOTNOTE_SIZE)?;
    let (top, _, ascent) = run_box(fonts, &font, FOOTNOTE_DISC)?;
    let disc = baseline - page_baseline(fonts, &font, FOOTNOTE_DISC)? - 0.2 * FOOTNOTE_SIZE;
    let curves = Curves::new(
        [x, disc, FOOTNOTE_DISC, FOOTNOTE_DISC],
        FOOTNOTE_DISC / 2.0,
        0.0,
    );
    if let Some(path) = curves.border_box() {
        painter.fill(path, footnote_fill(), FillRule::Winding);
    }
    let (glyphs, width) = font.shape(label)?;
    let left = x + ((FOOTNOTE_DISC - snapped(width)) / 2.0).max(0.0);
    fill_text(
        &font,
        text_primary(),
        glyphs,
        [left, disc + top + ascent],
        painter,
    );
    Ok(())
}

/// Shaped glyphs drawn from (x, baseline), as `fillText` draws them.
pub fn fill_text(
    font: &Font,
    colour: Color,
    glyphs: Vec<PlacedGlyph>,
    [x, baseline]: [f64; 2],
    painter: &mut Painter,
) {
    let glyphs = glyphs
        .into_iter()
        .map(|glyph| PlacedGlyph {
            x: (x + f64::from(glyph.x)) as f32,
            y: (baseline + f64::from(glyph.y)) as f32,
            ..glyph
        })
        .collect();
    painter.glyphs(font, colour, glyphs);
}

/// One run as html2canvas paints its element: the fill (and a code run's
/// border) over the box around all its pieces, then its glyphs.
fn paint(
    line: &VLine,
    piece: &Piece,
    placed: &[Placed],
    starts: &[f64],
    style: &Style,
    painter: &mut Painter,
) {
    let (Some(first), Some(last)) = (placed.first(), placed.last()) else {
        return;
    };
    let left = placed.iter().map(|p| p.1).fold(f64::MAX, f64::min);
    let right = placed.iter().map(|p| p.2).fold(f64::MIN, f64::max);
    let (top, bottom) = (first.0 + piece.top, last.0 + piece.top + piece.height);
    if piece.code {
        // The border box: a 1px border round the text and its bottom padding.
        let rect = [
            left,
            top - 1.0,
            right - left,
            bottom - top + style.code_bottom + 2.0,
        ];
        let curves = Curves::new(rect, CODE_RADIUS, 1.0);
        if let Some(path) = curves.border_box() {
            painter.fill(path, code_fill(), FillRule::Winding);
        }
        for side in 0..4 {
            curves.solid_side(side, code_border(), painter);
        }
    } else if let Some(background) = piece.background
        && let Some(path) =
            Curves::new([left, top, right - left, bottom - top], 0.0, 0.0).border_box()
    {
        painter.fill(path, background, FillRule::Winding);
    }
    let mut glyphs = Vec::new();
    for (line_top, _, _, clusters) in placed {
        let baseline = line_top + piece.top + piece.ascent;
        for k in clusters.clone() {
            let cluster = &line.clusters[k];
            let mut x = starts[k] + cluster.lead;
            for (glyph, advance) in &line.glyphs[cluster.glyphs.clone()] {
                glyphs.push(PlacedGlyph {
                    x: (x + f64::from(glyph.x)) as f32,
                    y: (baseline + f64::from(glyph.y)) as f32,
                    ..*glyph
                });
                x += advance;
            }
        }
    }
    painter.glyphs(&piece.font, piece.colour, glyphs);
}

/// A list's number (`affine-list-block__numbered`): `text` in `style` at
/// (x, y) on a line `style.line_height` tall; returns its width.
pub fn label(
    fonts: &Fonts,
    text: &str,
    style: &Style,
    [x, y]: [f64; 2],
    painter: &mut Painter,
) -> Result<f64, Refusal> {
    let font = Font::new(
        fonts,
        TEXT_FAMILY,
        &style.weight.to_string(),
        false,
        style.size,
    )?;
    let (top, _, ascent) = run_box(fonts, &font, style.line_height)?;
    let mut pen = x;
    let mut glyphs = Vec::new();
    for (_, glyph, advance) in font.clusters(text, &[])? {
        glyphs.push(PlacedGlyph {
            x: (pen + f64::from(glyph.x)) as f32,
            y: (y + top + ascent + f64::from(glyph.y)) as f32,
            ..glyph
        });
        pen += advance;
    }
    painter.glyphs(&font, style.colour, glyphs);
    Ok(snapped(pen - x))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fonts() -> Fonts {
        Fonts::load().unwrap()
    }

    fn plain(text: &str) -> Text {
        Text {
            text: text.to_owned(),
            ..Text::default()
        }
    }

    /// A paragraph's text: Fustat 500 at 15px on 22.8px lines.
    fn paragraph() -> Style {
        Style {
            size: 15.0,
            weight: 500,
            letter_spacing: 0.0,
            line_height: 22.8,
            colour: text_primary(),
            code_size: 12.0,
            code_bottom: 2.0,
        }
    }

    fn line<'f>(fonts: &'f Fonts, text: &str) -> VLine<'f> {
        let run = plain(text);
        shape_line(fonts, &[&Element::Run(text, &run)], &paragraph()).unwrap()
    }

    /// Where each byte's cluster starts in `line` laid out unwrapped.
    fn x_at(line: &VLine, at: usize) -> f64 {
        line.row(0..line.clusters.len())[line.index(at)]
    }

    /// The text of each line Chrome breaks `text` into in a block `width`
    /// wide.
    fn rows(fonts: &Fonts, text: &str, width: f64) -> Vec<String> {
        let line = line(fonts, text);
        let block = line.natural().min(width);
        wrap(&line, block - 1.0)
            .into_iter()
            .map(|range| line.text[range].to_owned())
            .collect()
    }

    #[test]
    fn a_zero_width_paragraph_still_counts_each_row() {
        assert_eq!(rows(&fonts(), &"x".repeat(4000), 0.0), vec!["x"; 4000]);
    }

    /// Chrome's lines at these widths (/dev/drawing, a 15px paragraph's
    /// range rects; its canvas gives W("aaa") = 24.51, W("aaa ") = 27.885,
    /// the static face's whole-unit advances a little wider): a space that
    /// doesn't fit wraps alone, a word no line holds breaks between letters,
    /// a hyphen is an opportunity.
    #[test]
    fn breaks_as_chrome_breaks_spaces_and_words() {
        let fonts = fonts();
        let w = |text: &str| x_at(&line(&fonts, text), text.len());
        assert!((w("aaa") - 24.51).abs() < 0.02, "{}", w("aaa"));
        assert!((w("aaa ") - 27.885).abs() < 0.02, "{}", w("aaa "));
        assert_eq!(
            rows(&fonts, "aaa bbb", w("aaa") + 3.0),
            ["aaa", " ", "bb", "b"]
        );
        assert_eq!(rows(&fonts, "aaa bbb", w("aaa ") + 1.5), ["aaa ", "bbb"]);
        assert_eq!(
            rows(&fonts, "aaa   bbb", w("aaa ") + 1.5),
            ["aaa ", "  ", "bbb"]
        );
        assert_eq!(
            rows(&fonts, "aaa bbb ccc", w("aaa bbb") + 1.3),
            ["aaa ", "bbb ", "ccc"]
        );
        assert_eq!(
            rows(&fonts, "non-profit word", w("non-") + 2.0),
            ["non-", "profi", "t ", "wor", "d"]
        );
        assert_eq!(
            rows(&fonts, "Supercalifragilistic", 60.0),
            ["Superca", "lifragilisti", "c"]
        );
    }

    /// A 15px line's box starts half a pixel down its 22.8px line at a
    /// device scale of 2, 21.5px tall (Chrome's range rects); a heading's
    /// sits up its line, as h1 to h3 measured.
    #[test]
    fn run_boxes_sit_where_chrome_sets_them() {
        let fonts = fonts();
        let at = |size: f64, weight: &str, line: f64| {
            let font = Font::new(&fonts, TEXT_FAMILY, weight, false, size).unwrap();
            run_box(&fonts, &font, line).unwrap()
        };
        assert_eq!(at(15.0, "500", 22.8), (0.5, 21.5, 15.0));
        assert_eq!(at(28.0, "700", 36.0), (-2.0, 40.0, 28.0));
        assert_eq!(at(26.0, "600", 36.0), (-0.5, 37.0, 26.0));
        assert_eq!(at(24.0, "600", 32.0), (-1.0, 34.0, 24.0));
        assert_eq!(at(14.0, "500", 22.8), (1.0, 20.0, 14.0));
    }

    fn heading() -> Style {
        Style {
            size: 28.0,
            weight: 700,
            letter_spacing: -0.56,
            line_height: 36.0,
            colour: text_primary(),
            code_size: 25.0,
            code_bottom: 0.0,
        }
    }

    fn footnote_run(label: &str) -> Text {
        Text {
            text: " ".into(),
            node: Node::Footnote(label.into()),
            embed: true,
            ..Text::default()
        }
    }

    fn formula_run(latex: &str) -> Text {
        Text {
            text: " ".into(),
            node: Node::Formula(latex.into()),
            embed: true,
            ..Text::default()
        }
    }

    /// Tabs stop every four spaces (3.375px) from the row's start, a
    /// heading's every four of its spaces with their letter spacing (Chrome
    /// on /dev/drawing: its variable face's space is 3.377, so 13.508).
    #[test]
    fn tabs_stop_every_four_spaces() {
        let fonts = fonts();
        let at = |text: &str, c: char| {
            let line = line(&fonts, text);
            x_at(&line, text.rfind(c).unwrap())
        };
        assert!((at("a\tb", 'b') - 13.508).abs() < 0.02);
        assert!((at("\tx\ty", 'x') - 13.508).abs() < 0.02);
        assert!((at("\tx\ty", 'y') - 27.008).abs() < 0.02);
        assert!((at("abcdefghij\tz", 'z') - 81.008).abs() < 0.02);
        let run = plain("H\tx");
        let line = shape_line(&fonts, &[&Element::Run("H\tx", &run)], &heading()).unwrap();
        assert!((x_at(&line, 2) - 24.641).abs() < 0.03, "{}", x_at(&line, 2));
    }

    /// A footnote is 18px of node (its disc in 2px of padding); the editor
    /// puts a 1px gap before one that starts a line and after one followed
    /// by another or by nothing; a formula is its node, an atomic inline, and
    /// an empty one nothing (Chrome's rects on /dev/drawing).
    #[test]
    fn footnotes_and_formulas_take_their_nodes_and_gaps() {
        let fonts = fonts();
        let first_line = |runs: &[Text]| v_lines(&fonts, runs, &paragraph()).unwrap().remove(0);
        let line = first_line(&[
            plain("www"),
            footnote_run("3"),
            footnote_run("4"),
            plain("x"),
        ]);
        let (one, two) = (
            line.text.find('\u{FFFC}').unwrap(),
            line.text.rfind('\u{FFFC}').unwrap(),
        );
        assert_eq!(x_at(&line, two) - x_at(&line, one), 19.0);
        assert_eq!(x_at(&line, line.text.len() - 1) - x_at(&line, two), 18.0);
        let line = first_line(&[footnote_run("1"), plain("a")]);
        assert_eq!(x_at(&line, line.text.find('a').unwrap()), 19.0);
        let line = first_line(&[plain("Area "), formula_run("x"), plain(" done")]);
        assert_eq!(line.text, "Area \u{FFFC} done");
        let line = first_line(&[plain("H "), formula_run("x"), formula_run("y")]);
        assert_eq!(line.text, "H \u{FFFC}\u{200B}\u{FFFC}\u{200B}");
        // An empty one is left out of Done's copy, its gaps kept.
        let line = first_line(&[plain("Area "), formula_run(""), plain(" done")]);
        assert_eq!(line.text, "Area  done");
        let line = first_line(&[plain("H "), formula_run("")]);
        assert_eq!(line.text, "H \u{200B}");
        assert_eq!(first_line(&[]).natural(), 0.0);
    }

    /// The disc sits down its line, less its 2px lift, 2px past the text
    /// before it (Chrome: 32.5 from the text's box; 3 down in the device's
    /// face, 3.5 in Fustat's taller ascent, which the board now pins); a
    /// link's text takes the link colour over its own.
    #[test]
    fn a_footnote_disc_and_a_link_sit_as_chrome_draws_them() {
        let fonts = fonts();
        let link = Text {
            link: true,
            color: Some(Color::from_rgba8(198, 34, 34, 255)),
            ..plain(" site")
        };
        let mut painter = Painter::default();
        let runs = [plain("Fact"), footnote_run("1"), link];
        lay_out(
            &fonts,
            &runs,
            &paragraph(),
            Align::Left,
            [0.0, 0.0, 400.0],
            &mut painter,
        )
        .unwrap();
        let disc = painter
            .items
            .iter()
            .find_map(|item| match item {
                crate::display::Item::Fill { path, .. } => Some(path.bounds()),
                _ => None,
            })
            .unwrap();
        assert!((disc.left() - 32.5).abs() < 0.05, "{disc:?}");
        assert!((disc.top() - 3.5).abs() < 0.01, "{disc:?}");
        assert_eq!((disc.width(), disc.height()), (14.0, 14.0));
        let colours: Vec<_> = painter
            .items
            .iter()
            .filter_map(|item| match item {
                crate::display::Item::Glyphs(run) => Some(run.color),
                _ => None,
            })
            .collect();
        assert_eq!(colours.last(), Some(&link_colour()));
    }

    /// An inline formula's node is its container's line, the block's strut
    /// and KaTeX's together: (width, height, baseline) of `.latex-container`
    /// as Chrome lays it out on /dev/drawing.
    #[test]
    fn a_formula_is_its_containers_line() {
        let fonts = fonts();
        for (tex, [w, h, baseline]) in [
            (r"\frac{1}{2}bh", [28.953, 23.797, 16.0]),
            (
                r"x=\frac{-b\pm\sqrt{b^2-4ac}}{2a}",
                [114.109, 26.672, 18.875],
            ),
            (r"m=\dfrac{\Delta y}{\Delta x}", [69.984, 37.125, 24.688]),
            (r"\sqrt{2}", [24.188, 24.266, 16.469]),
            (r"\int_0^1 x^2\,dx=\tfrac13", [97.781, 26.109, 18.312]),
        ] {
            let drawn = formula(&fonts, tex, &paragraph()).unwrap();
            let ours = [drawn.w, drawn.h, drawn.baseline];
            for (ours, chrome) in ours.iter().zip([w, h, baseline]) {
                assert!((ours - chrome).abs() < 0.05, "{tex}: {ours} / {chrome}");
            }
        }
        // A blank one is KaTeX's empty HTML: the node is its `v-text`'s line,
        // on the empty container's bottom halfway down (Chrome: 11.391).
        let blank = formula(&fonts, " ", &paragraph()).unwrap();
        assert_eq!(
            (blank.w, blank.h, blank.baseline, blank.steps.len()),
            (0.0, 22.796875, 11.390625, 0)
        );
        assert_eq!(
            formula(&fonts, "\\text{\u{5D0}}", &paragraph()).err(),
            Some(Refusal::Character('\u{5D0}'))
        );
    }

    /// A row grows to hold a formula reaching past its strut, and a formula
    /// wraps as one piece (Chrome's line boxes on /dev/drawing: p4, l2, n1
    /// and p6 of `note-latex`).
    #[test]
    fn formula_rows_grow_and_wrap_whole() {
        let fonts = fonts();
        let height = |runs: &[Text], width: f64| {
            let mut painter = Painter::default();
            lay_out(
                &fonts,
                runs,
                &paragraph(),
                Align::Left,
                [0.0, 0.0, width],
                &mut painter,
            )
            .unwrap()
        };
        let p4 = [
            plain("When "),
            formula_run(r"a \ne 0"),
            plain(", the solutions of "),
            formula_run("ax^2+bx+c=0"),
            plain(" are "),
            formula_run(r"x=\frac{-b\pm\sqrt{b^2-4ac}}{2a}"),
            plain(", found by completing the square on both sides of the equation."),
        ];
        // 23.797 + 26.672 + 22.797.
        assert!((height(&p4, 500.0) - 73.266).abs() < 0.01);
        let l2 = [
            formula_run(r"\sqrt{2}"),
            formula_run(r"\approx 1.414"),
            plain(" two in a row"),
        ];
        assert!((height(&l2, 476.0) - 24.266).abs() < 0.01);
        // "A long line wraps before", the formula and " as one", "piece.".
        let n1 = [
            plain("A long line wraps before "),
            formula_run(r"\int_0^1 x^2\,dx=\tfrac13"),
            plain(" as one piece."),
        ];
        assert!((height(&n1, 200.0) - 71.703).abs() < 0.01);
        // An empty formula takes nothing; a blank one's node reaches 11.406
        // below the baseline (Chrome's 26.797 px line; the strut's share
        // above is 0.109 more here, as on every plain line).
        let p6 = [
            plain("An empty "),
            formula_run(""),
            plain(" formula and a blank "),
            formula_run(" "),
            plain(" one draw nothing."),
        ];
        assert!((height(&p6, 500.0) - 26.797).abs() < 0.15);
    }
}
