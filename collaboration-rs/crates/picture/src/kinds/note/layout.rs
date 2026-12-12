//! A note's blocks laid out as the page lays them out, top to bottom: each
//! block's margin (`blockContainerStyles`: `10px 0`, a picture's `18px 0`)
//! collapsing with its neighbours', a heading's and a quote's own
//! (`paragraph/src/styles.ts`), and through a block's children
//! (`.affine-block-children-container`, 24px in), as CSS collapses margins
//! in normal flow; the note's padding stops them, and an inline note keeps
//! none of its first block's top margins or last block's bottom ones
//! (`drawingBoard.css`).

use std::cell::RefCell;
use std::collections::HashMap;

use tiny_skia::{Color, FillRule, Path, Transform};

use super::blocks::{Kind, List, ListItem, NoteBlock, Paragraph};
use super::icons::{self, Icon, Paint};
use super::inline::{self, Style, layout_unit, text_primary};
use super::{Curves, Painter, picture, rgb};
use crate::fonts::Fonts;
use crate::{ImageSource, Refusal};

/// `.affine-note-container`'s padding on a card (`drawingBoard.css`).
const PADDING_Y: f64 = 8.0;
const PADDING_X: f64 = 10.0;
/// A paragraph's and list item's margin, a picture's.
const BLOCK_MARGIN: f64 = 10.0;
const IMAGE_MARGIN: f64 = 18.0;
/// `BLOCK_CHILDREN_CONTAINER_PADDING_LEFT`.
const INDENT: f64 = 24.0;
/// `--affine-font-base`, `--affine-font-sm`.
const BASE: f64 = 15.0;
const SMALL: f64 = 14.0;
/// The note's `line-height: var(--affine-line-height)`, `calc(1em + 8px)`
/// at its 14.8px, which its blocks inherit as pixels.
const LINE_HEIGHT: f64 = 22.8;
/// The note's text weight (`drawingBoard.css`).
const WEIGHT: u16 = 500;
/// A quote's 17px in, 10px above and below, 26px lines and 8px margin.
const QUOTE_INDENT: f64 = 17.0;
const QUOTE_PADDING: f64 = 10.0;

/// `--affine-blue-700`, the list prefixes' colour.
fn blue() -> Color {
    rgb(28, 129, 217)
}

/// `--affine-text-secondary-color`, a checked item's text.
fn secondary() -> Color {
    rgb(142, 141, 145)
}

/// `--affine-icon-color`, an unchecked box.
fn icon_grey() -> Color {
    rgb(119, 117, 125)
}

/// `CheckBoxCheckSolidIcon({ style: 'color: #1E96EB' })`.
fn checked_blue() -> Color {
    rgb(30, 150, 235)
}

/// `--affine-quote-color`.
fn quote_bar() -> Color {
    rgb(194, 193, 197)
}

/// The toggle button's icon colour (`toggle-button.ts`).
fn toggle_grey() -> Color {
    rgb(122, 122, 122)
}

/// What laying out reads, and each picture's size, read from its file's
/// header (its pixels are decoded once, when painted: [display::Picture]).
pub struct Env<'a> {
    pub fonts: &'a Fonts,
    pub images: &'a dyn ImageSource,
    sizes: RefCell<HashMap<String, Option<(u32, u32)>>>,
}

impl<'a> Env<'a> {
    pub fn new(fonts: &'a Fonts, images: &'a dyn ImageSource) -> Env<'a> {
        Env {
            fonts,
            images,
            sizes: RefCell::new(HashMap::new()),
        }
    }

    /// A picture's size in pixels, or none when the source has no file for
    /// it or the decoders can't read its header (it shows the fallback card:
    /// Epo 2026-12-10, a board never fails on a picture it can't resolve;
    /// 2026-12-11, uploads are not checked against these decoders), as an
    /// `<img>` fails on one whose size it can't read. One whose header reads
    /// but whose body does not keeps its box, empty, with its caption, as
    /// Done's copy of the note draws it (`fixtures/broken-picture.json`).
    fn picture(&self, source: &str) -> Option<(u32, u32)> {
        if let Some(found) = self.sizes.borrow().get(source) {
            return *found;
        }
        let size = self
            .images
            .image(source)
            .and_then(super::super::image::size);
        self.sizes.borrow_mut().insert(source.to_owned(), size);
        size
    }
}

/// A paragraph's text style, its wrapper's top and bottom margins and its
/// vertical padding (`.h1` to `.h6`, `.quote`).
struct ParagraphStyle {
    text: Style,
    margin_top: f64,
    margin_bottom: f64,
    padding: f64,
    indent: f64,
}

fn paragraph_style(kind: Paragraph) -> ParagraphStyle {
    let text = Style {
        size: BASE,
        weight: WEIGHT,
        letter_spacing: 0.0,
        line_height: LINE_HEIGHT,
        colour: text_primary(),
        code_size: BASE - 3.0,
        code_bottom: 2.0,
    };
    match kind {
        Paragraph::Text => ParagraphStyle {
            text,
            margin_top: 0.0,
            margin_bottom: 0.0,
            padding: 0.0,
            indent: 0.0,
        },
        Paragraph::Quote => ParagraphStyle {
            text: Style {
                line_height: 26.0,
                ..text
            },
            // `--affine-paragraph-space`.
            margin_top: 8.0,
            margin_bottom: 0.0,
            padding: QUOTE_PADDING,
            indent: QUOTE_INDENT,
        },
        Paragraph::Heading(level) => {
            // (size, weight, letter-spacing in em, line-height past 1em,
            // margin-top, code size, code's bottom padding)
            let (size, weight, spacing, extra, top, code, bottom) = match level {
                1 => (28.0, 700, -0.02, 8.0, 18.0, BASE + 10.0, 0.0),
                2 => (26.0, 600, -0.02, 10.0, 14.0, BASE + 8.0, 0.0),
                3 => (24.0, 600, -0.02, 8.0, 12.0, BASE + 6.0, 0.0),
                4 => (22.0, 600, -0.015, 8.0, 12.0, BASE + 4.0, 0.0),
                5 => (20.0, 600, -0.015, 8.0, 12.0, BASE + 2.0, 0.0),
                _ => (18.0, 600, -0.015, 8.0, 12.0, BASE, 2.0),
            };
            ParagraphStyle {
                text: Style {
                    size,
                    weight,
                    letter_spacing: spacing * size,
                    line_height: size + extra,
                    colour: text_primary(),
                    code_size: code,
                    code_bottom: bottom,
                },
                margin_top: top,
                margin_bottom: 10.0,
                padding: 0.0,
                indent: 0.0,
            }
        }
    }
}

fn list_style(checked: bool) -> Style {
    Style {
        size: BASE,
        weight: WEIGHT,
        letter_spacing: 0.0,
        line_height: LINE_HEIGHT,
        colour: if checked { secondary() } else { text_primary() },
        code_size: BASE - 3.0,
        code_bottom: 2.0,
    }
}

/// The number's style: `--affine-font-sm` in the prefix's blue.
fn number_style() -> Style {
    Style {
        size: SMALL,
        colour: blue(),
        ..list_style(false)
    }
}

/// Block flow: where the next box goes, and the margins collapsed so far
/// above it (all positive, so the largest).
struct Flow {
    y: f64,
    pending: f64,
}

impl Flow {
    fn margin(&mut self, margin: f64) {
        self.pending = self.pending.max(margin);
    }

    /// A box starts here: the margins above it are spent.
    fn place(&mut self) -> f64 {
        self.y += self.pending;
        self.pending = 0.0;
        self.y
    }
}

/// An icon on its 24-unit view box drawn `size` wide at (x, y).
pub fn icon(icon: &Icon, [x, y, size]: [f64; 3], color: Color, painter: &mut Painter) {
    let scale = (size / 24.0) as f32;
    let place = Transform::from_row(scale, 0.0, 0.0, scale, x as f32, y as f32);
    let Some(path) = icon.path().and_then(|path: Path| path.transform(place)) else {
        return;
    };
    match icon.paint {
        Paint::Fill(rule) => painter.fill(path, color, rule),
        Paint::Stroke(_) => {
            if let Some(mut stroke) = icon.stroke() {
                stroke.width *= scale;
                painter.stroke(path, color, stroke, None);
            }
        }
    }
}

/// The toggle button a collapsed block shows left of its wrapper
/// (`blocksuite-toggle-button`: `left: 0; translateX(-100%)`, `top:
/// calc((1em - 16px) / 2 + 5px)`): a top-level block's falls outside the
/// clip, a child's shows.
fn toggle_button([x, y]: [f64; 2], size: f64, painter: &mut Painter) {
    icon(
        &icons::TOGGLE_RIGHT,
        [x - 16.0, y + (size - 16.0) / 2.0 + 5.0, 16.0],
        toggle_grey(),
        painter,
    );
}

/// A list item's prefix (`getListIcon`) at the row's top left: its width
/// and height.
fn prefix(
    env: &Env,
    item: &ListItem,
    [x, y]: [f64; 2],
    painter: &mut Painter,
) -> Result<(f64, f64), Refusal> {
    Ok(match item.list {
        List::Bulleted => {
            let bullet = &icons::BULLETS[item.depth % 4];
            icon(bullet, [x, y, 24.0], blue(), painter);
            (24.0, 24.0)
        }
        // `min-width: 22px; height: 24px; margin-left: 2px`.
        List::Numbered => {
            let at = [x + 2.0, y];
            let width = inline::label(env.fonts, &item.number, &number_style(), at, painter)?;
            (2.0 + width.max(22.0), 24.0)
        }
        // A 20px box centred in 24.
        List::Todo => {
            let (shape, color) = if item.checked {
                (&icons::CHECKED_BOX, checked_blue())
            } else {
                (&icons::CHECK_BOX, icon_grey())
            };
            icon(shape, [x, y + 2.0, 20.0], color, painter);
            (24.0, 24.0)
        }
        // A 1em icon of the prefix's 14px.
        List::Toggle => {
            let shape = if item.collapsed {
                &icons::TOGGLE_RIGHT
            } else {
                &icons::TOGGLE_DOWN
            };
            icon(shape, [x, y, SMALL], blue(), painter);
            (SMALL, SMALL)
        }
    })
}

/// A picture's drawn size in a box `room` wide (`_normalizeImageSize`, the
/// image's `max-width: 100%`): its stored width or its own, its own shape.
fn picture_size((natural_w, natural_h): (u32, u32), width: Option<f64>, room: f64) -> (f64, f64) {
    let (natural_w, natural_h) = (f64::from(natural_w), f64::from(natural_h));
    let w = layout_unit(width.unwrap_or(natural_w).min(room));
    (w, layout_unit(w * natural_h / natural_w))
}

/// Lays out `blocks` in a box `width` wide at x; `first` and `last` drop the
/// first block's top margins and the last block's bottom ones.
fn blocks(
    env: &Env,
    flow: &mut Flow,
    blocks: &[NoteBlock],
    [x, width]: [f64; 2],
    [first, last]: [bool; 2],
    painter: &mut Painter,
) -> Result<(), Refusal> {
    for (i, block) in blocks.iter().enumerate() {
        let top_zero = first && i == 0;
        let bottom_zero = last && i + 1 == blocks.len();
        let keep = |margin: f64, zero: bool| if zero { 0.0 } else { margin };
        match &block.kind {
            Kind::Paragraph(kind) => {
                let style = paragraph_style(*kind);
                flow.margin(keep(BLOCK_MARGIN, top_zero));
                flow.margin(keep(style.margin_top, top_zero));
                let top = flow.place();
                let height = inline::lay_out(
                    env.fonts,
                    &block.runs,
                    &style.text,
                    block.align,
                    [x + style.indent, top + style.padding, width - style.indent],
                    painter,
                )?;
                if *kind == Paragraph::Quote {
                    // `.quote::after`: 2px wide down the text, corners 18px.
                    let bar = Curves::new([x, top + QUOTE_PADDING, 2.0, height], 18.0, 0.0);
                    if let Some(path) = bar.border_box() {
                        painter.fill(path, quote_bar(), FillRule::Winding);
                    }
                }
                if block.toggle {
                    toggle_button([x, top], style.text.size, painter);
                }
                flow.y = top + height + 2.0 * style.padding;
                flow.margin(keep(style.margin_bottom, bottom_zero));
                self::blocks(
                    env,
                    flow,
                    &block.children,
                    [x + INDENT, width - INDENT],
                    [false, false],
                    painter,
                )?;
                flow.margin(keep(BLOCK_MARGIN, bottom_zero));
            }
            Kind::List(item) => {
                flow.margin(keep(BLOCK_MARGIN, top_zero));
                let top = flow.place();
                let (prefix_w, prefix_h) = prefix(env, item, [x, top], painter)?;
                let height = inline::lay_out(
                    env.fonts,
                    &block.runs,
                    &list_style(item.checked),
                    block.align,
                    [x + prefix_w, top, width - prefix_w],
                    painter,
                )?;
                if block.toggle {
                    toggle_button([x, top], BASE, painter);
                }
                flow.y = top + height.max(prefix_h);
                self::blocks(
                    env,
                    flow,
                    &block.children,
                    [x + INDENT, width - INDENT],
                    [false, false],
                    painter,
                )?;
                flow.margin(keep(BLOCK_MARGIN, bottom_zero));
            }
            Kind::Image {
                source,
                width: set,
                caption,
            } => {
                flow.margin(keep(IMAGE_MARGIN, top_zero));
                let top = flow.place();
                let mut height = match env.picture(source) {
                    Some(natural) => {
                        let (w, h) = picture_size(natural, *set, width);
                        // A column flex box: centred, or to the side its own
                        // `textAlign` names.
                        painter.image(source, [x + block.align.offset(width - w), top, w, h]);
                        h
                    }
                    None => picture::missing(env.fonts, [x, top, width], painter)?,
                };
                if let Some(caption) = caption {
                    height +=
                        picture::caption(env.fonts, caption, [x, top + height, width], painter)?;
                }
                flow.y = top + height;
                flow.margin(keep(IMAGE_MARGIN, bottom_zero));
            }
        }
    }
    Ok(())
}

/// The note container's padding, across and down: a card's 10 by 8, none
/// on an inline note.
pub fn padding(inline: bool) -> (f64, f64) {
    if inline {
        (0.0, 0.0)
    } else {
        (PADDING_X, PADDING_Y)
    }
}

/// Lays out and paints a note's blocks in a note `width` wide; returns its
/// height.
pub fn note(
    env: &Env,
    note_blocks: &[NoteBlock],
    inline: bool,
    width: f64,
    painter: &mut Painter,
) -> Result<f64, Refusal> {
    let (pad_x, pad_y) = padding(inline);
    let mut flow = Flow {
        y: pad_y,
        pending: 0.0,
    };
    blocks(
        env,
        &mut flow,
        note_blocks,
        [pad_x, width - 2.0 * pad_x],
        [inline, inline],
        painter,
    )?;
    // The note's view holds its last margin (it is positioned: a formatting
    // context of its own).
    Ok(flow.y + flow.pending + pad_y)
}

/// The blocks' max-content width (an inline note's): the widest block with
/// its prefix and indent.
pub fn max_content(env: &Env, blocks: &[NoteBlock]) -> Result<f64, Refusal> {
    let mut widest = 0f64;
    for block in blocks {
        let own = match &block.kind {
            Kind::Paragraph(kind) => {
                let style = paragraph_style(*kind);
                style.indent + inline::max_content(env.fonts, &block.runs, &style.text)?
            }
            Kind::List(item) => {
                let mut scratch = Painter::default();
                prefix(env, item, [0.0, 0.0], &mut scratch)?.0
                    + inline::max_content(env.fonts, &block.runs, &list_style(item.checked))?
            }
            Kind::Image {
                source,
                width,
                caption,
            } => {
                let shown = match env.picture(source) {
                    Some(natural) => picture_size(natural, *width, f64::INFINITY).0,
                    None => picture::missing_width(env.fonts)?,
                };
                match caption {
                    Some(caption) => shown.max(picture::caption_width(env.fonts, caption)?),
                    None => shown,
                }
            }
        };
        // The children's container keeps its 24px with none in it.
        let children = if block.container {
            INDENT + max_content(env, &block.children)?
        } else {
            0.0
        };
        widest = widest.max(own).max(children);
    }
    Ok(widest)
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;

    use yrs::Any;

    use super::*;
    use crate::board::{Block, Run, Value};
    use crate::kinds::note::blocks::Align;
    use crate::kinds::note::blocks::read;

    fn fonts() -> Fonts {
        Fonts::load().unwrap()
    }

    fn block(flavour: &str, kind: &str, text: &str, children: Vec<Block>) -> Block {
        let mut props = BTreeMap::new();
        props.insert("type".to_owned(), Value::Plain(Any::from(kind)));
        props.insert(
            "text".to_owned(),
            Value::Rich(vec![Run {
                text: text.to_owned(),
                formats: BTreeMap::new(),
            }]),
        );
        Block {
            id: format!("{kind}-{text}"),
            flavour: flavour.to_owned(),
            props,
            children,
        }
    }

    fn p(kind: &str, text: &str) -> Block {
        block("affine:paragraph", kind, text, Vec::new())
    }

    fn l(kind: &str, text: &str, children: Vec<Block>) -> Block {
        block("affine:list", kind, text, children)
    }

    fn height(blocks: &[Block], inline: bool, width: f64) -> f64 {
        let fonts = fonts();
        let images = HashMap::<String, Vec<u8>>::new();
        let env = Env::new(&fonts, &images);
        let read = read(blocks, 0, Align::Left).unwrap();
        note(&env, &read, inline, width, &mut Painter::default()).unwrap()
    }

    /// A card 400 wide holding each kind once, as Chrome laid it out on
    /// /dev/drawing: two lines of text, h1 to h3, a quote, a bulleted item
    /// with a child, two numbered, two to-dos and a toggle, 522.391 tall.
    #[test]
    fn a_card_is_as_tall_as_chrome_lays_it_out() {
        let long = "A paragraph long enough that the card wraps it once more.";
        let blocks = [
            p("text", long),
            p("h1", "Heading one"),
            p("h2", "Heading two"),
            p("h3", "Heading three"),
            p("quote", "A quote"),
            l(
                "bulleted",
                "Bulleted",
                vec![l("bulleted", "Nested", Vec::new())],
            ),
            l("numbered", "First", Vec::new()),
            l("numbered", "Second", Vec::new()),
            l("todo", "To do", Vec::new()),
            l("todo", "Done", Vec::new()),
            l("toggle", "Toggle", Vec::new()),
        ];
        assert!((height(&blocks, false, 400.0) - 522.391).abs() < 0.01);
    }

    /// Heading sizes and lines (`paragraph/src/styles.ts`): each heading's
    /// wrapper is its line-height tall, its margin above collapsed with the
    /// block's 10px.
    #[test]
    fn headings_take_their_sizes_and_margins() {
        let expect = [
            (1, 28.0, 36.0, 18.0),
            (2, 26.0, 36.0, 14.0),
            (3, 24.0, 32.0, 12.0),
            (6, 18.0, 26.0, 12.0),
        ];
        for (level, size, line, top) in expect {
            let style = paragraph_style(Paragraph::Heading(level));
            assert_eq!(
                (style.text.size, style.text.line_height, style.margin_top),
                (size, line, top)
            );
            let kind = format!("h{level}");
            // padding 8, max(10, top), one line, 10, padding 8.
            let expected = 8.0 + top + line + 10.0 + 8.0;
            assert_eq!(height(&[p(&kind, "Title")], false, 400.0), expected);
        }
    }

    /// An inline note keeps no margin at its ends: text and a bulleted item
    /// are one line, 10px, and a 24px row; it is as wide as its text (Chrome:
    /// 101.445 by 56.797).
    #[test]
    fn an_inline_note_drops_its_end_margins() {
        let blocks = [
            p("text", "Inline note text"),
            l("bulleted", "item", Vec::new()),
        ];
        assert!((height(&blocks, true, 498.0) - 56.797).abs() < 0.01);
        let fonts = fonts();
        let images = HashMap::<String, Vec<u8>>::new();
        let env = Env::new(&fonts, &images);
        let read = read(&blocks, 0, Align::Left).unwrap();
        let widest = max_content(&env, &read).unwrap();
        assert!((widest - 101.445).abs() < 0.02, "{widest}");
    }

    fn picture(size: Option<(f64, f64)>, caption: &str) -> Block {
        let mut props = BTreeMap::new();
        props.insert("sourceId".to_owned(), Value::Plain(Any::from("checks")));
        if let Some((w, h)) = size {
            props.insert("width".to_owned(), Value::Plain(Any::Number(w)));
            props.insert("height".to_owned(), Value::Plain(Any::Number(h)));
        }
        props.insert("caption".to_owned(), Value::Plain(Any::from(caption)));
        Block {
            id: format!("picture-{caption}"),
            flavour: "affine:image".to_owned(),
            props,
            children: Vec::new(),
        }
    }

    fn laid(blocks: &[Block], images: &HashMap<String, Vec<u8>>) -> (f64, f64) {
        let fonts = fonts();
        let env = Env::new(&fonts, images);
        let read = read(blocks, 0, Align::Left).unwrap();
        let height = note(&env, &read, false, 400.0, &mut Painter::default()).unwrap();
        (height, max_content(&env, &read).unwrap())
    }

    /// A caption is a line under its picture: the textarea 4px down, as many
    /// rows of 20.3px as it wraps into, on the block's 22.8px strut; a
    /// picture whose file is gone is the 76px card, full width (Chrome on
    /// /dev/drawing: 302.484 with checks.png, 312.891 without).
    #[test]
    fn captions_and_missing_pictures_take_their_lines() {
        let blocks = [
            p("text", "Above"),
            picture(
                Some((120.0, 90.0)),
                "A caption under the picture that is long enough to wrap onto a second line maybe",
            ),
            picture(None, "Short"),
            p("text", "Below"),
        ];
        let checks =
            std::fs::read(concat!(env!("CARGO_MANIFEST_DIR"), "/fixtures/checks.png")).unwrap();
        let images = HashMap::from([("checks".to_owned(), checks)]);
        assert!((laid(&blocks, &images).0 - 302.484).abs() < 0.01);
        let blocks = [
            p("text", "Above"),
            picture(Some((120.0, 90.0)), ""),
            picture(Some((300.0, 50.0)), "Cap"),
            p("text", "Below"),
        ];
        assert!((laid(&blocks, &HashMap::new()).0 - 312.891).abs() < 0.01);
    }

    /// An empty block's children container keeps its 24px of padding in an
    /// inline note's width; a collapsed block's is hidden (Chrome: an empty
    /// paragraph 24 wide, a collapsed toggle item 14).
    #[test]
    fn an_empty_block_is_its_indent_wide() {
        let images = HashMap::new();
        assert_eq!(laid(&[p("text", "")], &images).1, 24.0);
        assert_eq!(laid(&[p("text", "a")], &images).1, 24.0);
        let mut toggle = l("toggle", "", vec![p("text", "wide wide wide wide wide")]);
        toggle
            .props
            .insert("collapsed".to_owned(), Value::Plain(Any::Bool(true)));
        assert_eq!(laid(&[toggle], &images).1, 14.0);
    }
}
