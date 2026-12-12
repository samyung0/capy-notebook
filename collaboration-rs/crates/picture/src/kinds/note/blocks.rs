//! A note's blocks as the editor renders them (`affine/blocks/paragraph`,
//! `affine/blocks/list`, `affine/blocks/image`): their kinds, their text's
//! runs with the formats the board's inline specs draw, the numbers and
//! bullets lists take from their place, and what a collapsed block hides.
//! Anything else is refused by name: a flavour, a type or a format the
//! renderer does not draw.
//!
//! A run's look is the spec that matches it last in the paragraph's list
//! (`DefaultInlineManagerExtension`; `InlineManager.getRenderer` tries them
//! back to front): a footnote, else a link, else a formula, else the text
//! with its marks. A footnote or formula run is an embed either way
//! (`embedChecker`), one node per character.

use std::collections::BTreeMap;

use tiny_skia::Color;
use yrs::Any;

use crate::board::{Block, Run, Value};
use crate::{Refusal, catalog, colour};

/// A paragraph's type (`ParagraphType`).
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Paragraph {
    Text,
    Quote,
    /// `h1` to `h6`.
    Heading(u8),
}

/// A list item's type (`ListType`).
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum List {
    Bulleted,
    Numbered,
    Todo,
    Toggle,
}

/// `textAlign`, which a block's container sets and its own blocks inherit.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Align {
    Left,
    Center,
    Right,
}

impl Align {
    /// Where a box `extra` narrower than its line starts.
    pub fn offset(self, extra: f64) -> f64 {
        match self {
            Align::Left => 0.0,
            Align::Center => extra / 2.0,
            Align::Right => extra,
        }
    }
}

/// A list item as its prefix shows it.
#[derive(Clone, Debug, PartialEq)]
pub struct ListItem {
    pub list: List,
    pub checked: bool,
    /// Its children hidden, a toggle item's icon turned right.
    pub collapsed: bool,
    /// A numbered item's prefix (`getNumberPrefix`).
    pub number: String,
    /// Lists above it in an unbroken line (`getListDeep`).
    pub depth: usize,
}

#[derive(Clone, Debug, PartialEq)]
pub enum Kind {
    Paragraph(Paragraph),
    List(ListItem),
    Image {
        source: String,
        /// `width` and `height` when both are set (`_normalizeImageSize`).
        width: Option<f64>,
        /// Its caption when it has one (`BlockCaptionEditor` shows none
        /// for an empty one in a board that isn't being edited).
        caption: Option<String>,
    },
}

/// What a run's node shows in place of its text.
#[derive(Clone, Debug, Default, PartialEq)]
pub enum Node {
    /// The text, through `affine-text` or `affine-link`.
    #[default]
    Text,
    /// `affine-footnote-node`: its label in a disc
    /// (`_FootNoteDefaultContent`).
    Footnote(String),
    /// `affine-latex-node`: its LaTeX laid out by KaTeX (`inline` draws
    /// it).
    Formula(String),
}

/// One run of a block's text with what its formats change.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Text {
    pub text: String,
    pub bold: bool,
    pub italic: bool,
    pub code: bool,
    /// `affine-link`: the link colour over any other.
    pub link: bool,
    pub color: Option<Color>,
    pub background: Option<Color>,
    pub node: Node,
    /// A footnote's or formula's run: each character a node of its own
    /// between `EmbedGap`s.
    pub embed: bool,
}

/// A block as drawn: hidden ones are left out.
#[derive(Clone, Debug, PartialEq)]
pub struct NoteBlock {
    pub kind: Kind,
    pub runs: Vec<Text>,
    pub align: Align,
    /// Its own blocks, none while collapsed.
    pub children: Vec<NoteBlock>,
    /// Whether its `affine-block-children-container` shows (24px of left
    /// padding, even empty): not while collapsed, never for a picture.
    pub container: bool,
    /// The toggle button a collapsed block shows at its left
    /// (`blocksuite-toggle-button` with `data-collapsed`).
    pub toggle: bool,
}

/// The formats the board's inline specs read (`InlineSpecExtensions`).
/// Underline and strike change nothing in the picture: html2canvas reads a
/// text's decoration from its own span, which has none (see `inline`).
const FORMATS: &[&str] = &[
    "bold",
    "italic",
    "underline",
    "strike",
    "code",
    "color",
    "background",
    "link",
    "footnote",
    "latex",
];

/// A footnote's label as its node shows it (`FootNoteSchema`, read by the
/// spec's schema; `_FootNoteDefaultContent` shows `doc-3` and
/// `attachment-3` as `3`). The editor drops a footnote it can't read and
/// shows the run's text instead, so one that isn't a footnote's shape is
/// refused.
fn footnote(value: &Any) -> Result<String, Refusal> {
    let unread = || Refusal::Unsupported("footnotes the editor can't read".into());
    let Any::Map(map) = value else {
        return Err(unread());
    };
    let (Some(Any::String(label)), Some(Any::Map(reference))) =
        (map.get("label"), map.get("reference"))
    else {
        return Err(unread());
    };
    if !matches!(
        reference.get("type"),
        Some(Any::String(kind)) if matches!(&**kind, "url" | "doc" | "attachment")
    ) {
        return Err(unread());
    }
    let numbered = ["doc-", "attachment-"].iter().find_map(|prefix| {
        label
            .strip_prefix(prefix)
            .filter(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
    });
    Ok(numbered.unwrap_or(label).to_owned())
}

fn wrong(block: &Block, key: &str) -> Refusal {
    Refusal::Board(format!("{} {}: {key}", block.flavour, block.id))
}

fn string<'a>(block: &'a Block, key: &str) -> Result<Option<&'a str>, Refusal> {
    match block.props.get(key) {
        None | Some(Value::Plain(Any::Undefined | Any::Null)) => Ok(None),
        Some(Value::Plain(Any::String(text))) => Ok(Some(text)),
        Some(_) => Err(wrong(block, key)),
    }
}

fn boolean(block: &Block, key: &str) -> Result<bool, Refusal> {
    match block.props.get(key) {
        None | Some(Value::Plain(Any::Undefined | Any::Null)) => Ok(false),
        Some(Value::Plain(Any::Bool(value))) => Ok(*value),
        Some(_) => Err(wrong(block, key)),
    }
}

fn number(block: &Block, key: &str) -> Result<Option<f64>, Refusal> {
    match block.props.get(key) {
        None | Some(Value::Plain(Any::Undefined | Any::Null)) => Ok(None),
        Some(Value::Plain(Any::Number(n))) if n.is_finite() => Ok(Some(*n)),
        Some(Value::Plain(Any::BigInt(n))) => Ok(Some(*n as f64)),
        Some(_) => Err(wrong(block, key)),
    }
}

/// A colour a format holds: `var(--name)` from the highlight menu, or a
/// colour as it is, in the light palette.
fn format_colour(value: &str) -> Result<Option<Color>, Refusal> {
    let name = value
        .trim()
        .strip_prefix("var(")
        .and_then(|rest| rest.strip_suffix(')'))
        .map(str::trim);
    let stored = Value::Plain(Any::from(name.unwrap_or(value)));
    if name.is_some_and(|name| !name.starts_with("--") || name.contains(',')) {
        return Err(Refusal::Colour(value.to_owned()));
    }
    colour::resolve(Some(&stored), "transparent")
}

/// A block's text as runs, each format read through its spec's schema
/// (`inline-spec.ts`): a flag counts when it is `true`, a colour when it is
/// a string; any other format is refused.
fn runs(block: &Block) -> Result<Vec<Text>, Refusal> {
    let delta: &[Run] = match block.props.get("text") {
        None | Some(Value::Plain(Any::Undefined | Any::Null)) => &[],
        Some(Value::Rich(runs)) => runs,
        Some(Value::Other) => {
            return Err(Refusal::Unsupported("objects inside note text".into()));
        }
        Some(_) => return Err(wrong(block, "text")),
    };
    delta
        .iter()
        .map(|run| {
            if let Some(key) = run
                .formats
                .keys()
                .find(|key| !FORMATS.contains(&key.as_str()))
            {
                return Err(Refusal::Unsupported(format!("the {key} format in notes")));
            }
            let flag = |key: &str| matches!(run.formats.get(key), Some(Any::Bool(true)));
            let colour = |key: &str| match run.formats.get(key) {
                Some(Any::String(value)) if !value.is_empty() => format_colour(value),
                _ => Ok(None),
            };
            let footnote = match run.formats.get("footnote") {
                None | Some(Any::Null | Any::Undefined) => None,
                Some(value) => Some(footnote(value)?),
            };
            let link = matches!(run.formats.get("link"), Some(Any::String(url)) if !url.is_empty());
            let formula = match run.formats.get("latex") {
                Some(Any::String(latex)) => Some(latex.to_string()),
                _ => None,
            };
            let embed = footnote.is_some() || formula.is_some();
            let node = match (footnote, formula) {
                (Some(label), _) => Node::Footnote(label),
                (None, _) if link => Node::Text,
                (None, Some(latex)) => Node::Formula(latex),
                (None, None) => Node::Text,
            };
            Ok(Text {
                text: run.text.clone(),
                bold: flag("bold"),
                italic: flag("italic"),
                code: flag("code"),
                link,
                color: colour("color")?,
                background: colour("background")?,
                embed,
                node,
            })
        })
        .collect()
}

fn align(block: &Block, inherited: Align) -> Result<Align, Refusal> {
    Ok(match string(block, "textAlign")? {
        None => inherited,
        Some("left") => Align::Left,
        Some("center") => Align::Center,
        Some("right") => Align::Right,
        Some(_) => return Err(wrong(block, "textAlign")),
    })
}

fn paragraph_type(block: &Block) -> Result<Paragraph, Refusal> {
    Ok(match string(block, "type")?.unwrap_or("text") {
        "text" => Paragraph::Text,
        "quote" => Paragraph::Quote,
        heading @ ("h1" | "h2" | "h3" | "h4" | "h5" | "h6") => {
            Paragraph::Heading(heading.as_bytes()[1] - b'0')
        }
        other => return Err(Refusal::Unsupported(format!("{other} paragraphs in notes"))),
    })
}

fn list_type(block: &Block) -> Result<List, Refusal> {
    Ok(match string(block, "type")?.unwrap_or("bulleted") {
        "bulleted" => List::Bulleted,
        "numbered" => List::Numbered,
        "todo" => List::Todo,
        "toggle" => List::Toggle,
        other => return Err(Refusal::Unsupported(format!("{other} lists in notes"))),
    })
}

/// `number2letter`: 0 is a, 25 z, 26 aa.
fn letters(mut n: i64) -> String {
    let mut out = Vec::new();
    while n >= 0 {
        out.push(b'a' + n.rem_euclid(26) as u8);
        n = n.div_euclid(26) - 1;
    }
    out.reverse();
    String::from_utf8(out).unwrap_or_default()
}

/// `number2roman`.
fn roman(mut n: i64) -> String {
    const LOOKUP: [(&str, i64); 13] = [
        ("M", 1000),
        ("CM", 900),
        ("D", 500),
        ("CD", 400),
        ("C", 100),
        ("XC", 90),
        ("L", 50),
        ("XL", 40),
        ("X", 10),
        ("IX", 9),
        ("V", 5),
        ("IV", 4),
        ("I", 1),
    ];
    let mut out = String::new();
    for (key, value) in LOOKUP {
        while n >= value {
            out.push_str(key);
            n -= value;
        }
    }
    out
}

/// `getNumberPrefix(order, depth)` as `getListIcon` calls it: `1.` for an
/// order of 0, which it reads as none.
pub fn number_prefix(order: i64, depth: usize) -> String {
    if order == 0 {
        return "1.".to_owned();
    }
    let prefix = match depth % 3 {
        0 => order.to_string(),
        1 => letters(order - 1),
        _ => roman(order),
    };
    format!("{prefix}.")
}

/// Each numbered item's order among its siblings, as the editor leaves it:
/// a stored whole number stays, and one without
/// (`correctNumberedListsOrderToPrev`, run as each item connects, in order)
/// follows the numbered item before it, or starts at 1, and renumbers the
/// numbered items right after it.
fn orders(blocks: &[Block]) -> Result<Vec<Option<i64>>, Refusal> {
    let numbered = |block: &Block| -> Result<bool, Refusal> {
        Ok(block.flavour == "affine:list" && list_type(block)? == List::Numbered)
    };
    let mut orders: Vec<Option<i64>> = Vec::with_capacity(blocks.len());
    for block in blocks {
        let order = match numbered(block)? {
            true => number(block, "order")?.filter(|n| n.fract() == 0.0),
            false => None,
        };
        // A board the server draws numbers from 0 to LIST_ORDER_MAX, so the
        // numbers that follow stay whole and a roman one short.
        if order.is_some_and(|n| !(0.0..=catalog::limits::LIST_ORDER_MAX as f64).contains(&n)) {
            return Err(wrong(block, "order"));
        }
        orders.push(order.map(|n| n as i64));
    }
    for i in 0..blocks.len() {
        if !numbered(&blocks[i])? || orders[i].is_some() {
            continue;
        }
        let previous = match i.checked_sub(1) {
            Some(p) if numbered(&blocks[p])? => {
                // `if (!previousSibling.props.order) previousSibling.props.order = 1`
                let before = orders[p].filter(|&n| n != 0).unwrap_or(1);
                orders[p] = Some(before);
                Some(before)
            }
            _ => None,
        };
        let order = previous.map_or(1, |before| before + 1);
        orders[i] = Some(order);
        let after = blocks.iter().zip(orders.iter_mut()).skip(i + 1);
        for (next, (block, slot)) in (order + 1..).zip(after) {
            if !numbered(block)? {
                break;
            }
            *slot = Some(next);
        }
    }
    Ok(orders)
}

/// The siblings a collapsed heading hides (`calculateCollapsedSiblings`):
/// those after it up to the next heading of its level or above.
fn collapsed_siblings(blocks: &[Block], at: usize, level: u8) -> Result<usize, Refusal> {
    let mut end = blocks.len();
    for (i, block) in blocks.iter().enumerate().skip(at + 1) {
        if block.flavour == "affine:paragraph"
            && let Paragraph::Heading(other) = paragraph_type(block)?
            && other <= level
        {
            end = i;
            break;
        }
    }
    Ok(end - at - 1)
}

/// A note's blocks (or a block's) as drawn. `list_depth` counts the list
/// items right above; `inherited` is the text-align they pass down.
pub fn read(
    blocks: &[Block],
    list_depth: usize,
    inherited: Align,
) -> Result<Vec<NoteBlock>, Refusal> {
    let orders = orders(blocks)?;
    // A collapsed heading's hiding style holds whether or not it is shown.
    let mut hidden = vec![false; blocks.len()];
    for (i, block) in blocks.iter().enumerate() {
        if block.flavour == "affine:paragraph"
            && let Paragraph::Heading(level) = paragraph_type(block)?
            && boolean(block, "collapsed")?
        {
            let count = collapsed_siblings(blocks, i, level)?;
            hidden[i + 1..=i + count].fill(true);
        }
    }
    let mut out = Vec::new();
    for (i, block) in blocks.iter().enumerate() {
        if hidden[i] {
            continue;
        }
        // A picture aligns by its own `textAlign` alone (`align-items`).
        let align = if block.flavour == "affine:image" {
            align(block, Align::Center)?
        } else {
            align(block, inherited)?
        };
        let read_children = |depth: usize| read(&block.children, depth, align);
        let drawn = match block.flavour.as_str() {
            "affine:paragraph" => {
                let kind = paragraph_type(block)?;
                // Only a heading collapses: the editor clears any other's flag.
                let (collapsed, toggle) = match kind {
                    Paragraph::Heading(level) if boolean(block, "collapsed")? => {
                        (true, collapsed_siblings(blocks, i, level)? > 0)
                    }
                    _ => (false, false),
                };
                NoteBlock {
                    kind: Kind::Paragraph(kind),
                    runs: runs(block)?,
                    align,
                    children: if collapsed {
                        Vec::new()
                    } else {
                        read_children(0)?
                    },
                    container: !collapsed,
                    toggle,
                }
            }
            "affine:list" => {
                let list = list_type(block)?;
                let collapsed = boolean(block, "collapsed")?;
                NoteBlock {
                    kind: Kind::List(ListItem {
                        list,
                        checked: list == List::Todo && boolean(block, "checked")?,
                        collapsed,
                        number: number_prefix(orders[i].unwrap_or(0), list_depth),
                        depth: list_depth,
                    }),
                    runs: runs(block)?,
                    align,
                    children: if collapsed {
                        Vec::new()
                    } else {
                        read_children(list_depth + 1)?
                    },
                    container: !collapsed,
                    toggle: collapsed && !block.children.is_empty(),
                }
            }
            "affine:image" => {
                let width = match (number(block, "width")?, number(block, "height")?) {
                    (Some(w), Some(h)) if w != 0.0 && h != 0.0 => Some(w),
                    _ => None,
                };
                NoteBlock {
                    kind: Kind::Image {
                        source: string(block, "sourceId")?.unwrap_or_default().to_owned(),
                        width,
                        caption: string(block, "caption")?
                            .filter(|caption| !caption.is_empty())
                            .map(str::to_owned),
                    },
                    runs: Vec::new(),
                    align,
                    // A picture renders none of its own blocks.
                    children: Vec::new(),
                    container: false,
                    toggle: false,
                }
            }
            other => return Err(Refusal::Unsupported(format!("{other} blocks in notes"))),
        };
        out.push(drawn);
    }
    Ok(out)
}

/// The note's own blocks from its read props.
pub fn of_note(props: &BTreeMap<String, Value>) -> Result<Vec<NoteBlock>, Refusal> {
    match props.get("sys:children") {
        Some(Value::Blocks(blocks)) => read(blocks, 0, Align::Left),
        _ => Ok(Vec::new()),
    }
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;

    use super::*;

    fn list(id: &str, kind: &str, order: Option<f64>) -> Block {
        let mut props = BTreeMap::new();
        props.insert("type".to_owned(), Value::Plain(Any::from(kind)));
        if let Some(order) = order {
            props.insert("order".to_owned(), Value::Plain(Any::Number(order)));
        }
        Block {
            id: id.to_owned(),
            flavour: "affine:list".to_owned(),
            props,
            children: Vec::new(),
        }
    }

    /// `getNumberPrefix`: numbers, then letters, then roman numerals by depth.
    #[test]
    fn number_prefixes_by_depth() {
        assert_eq!(number_prefix(1, 0), "1.");
        assert_eq!(number_prefix(10, 0), "10.");
        assert_eq!(number_prefix(1, 1), "a.");
        assert_eq!(number_prefix(2, 1), "b.");
        assert_eq!(number_prefix(27, 1), "aa.");
        assert_eq!(number_prefix(1, 2), "I.");
        assert_eq!(number_prefix(4, 2), "IV.");
        assert_eq!(number_prefix(14, 2), "XIV.");
        assert_eq!(number_prefix(4, 3), "4.");
        assert_eq!(number_prefix(0, 1), "1.");
    }

    /// An agent's numbered items carry no order: the editor numbers each on
    /// from the one before (`correctNumberedListsOrderToPrev`), renumbering
    /// the run after it, and a whole stored order stands otherwise.
    #[test]
    fn numbered_items_without_orders_count_on() {
        let blocks = [
            list("a", "numbered", None),
            list("b", "numbered", Some(9.0)),
            list("c", "numbered", None),
            list("d", "bulleted", None),
            list("e", "numbered", Some(4.0)),
            list("f", "numbered", Some(2.5)),
        ];
        assert_eq!(
            orders(&blocks).unwrap(),
            vec![Some(1), Some(2), Some(3), None, Some(4), Some(5)]
        );
        let read = read(&blocks, 0, Align::Left).unwrap();
        let numbers: Vec<_> = read
            .iter()
            .filter_map(|block| match &block.kind {
                Kind::List(item) => Some(item.number.as_str()),
                _ => None,
            })
            .collect();
        assert_eq!(numbers, ["1.", "2.", "3.", "1.", "4.", "5."]);
    }

    /// A paragraph of one run with `formats`, read.
    fn one_run(formats: Vec<(&str, Any)>) -> Result<Vec<NoteBlock>, Refusal> {
        let mut props = BTreeMap::new();
        props.insert(
            "text".to_owned(),
            Value::Rich(vec![Run {
                text: " ".into(),
                formats: formats
                    .into_iter()
                    .map(|(key, value)| (key.to_owned(), value))
                    .collect(),
            }]),
        );
        let block = Block {
            id: "p".into(),
            flavour: "affine:paragraph".into(),
            props,
            children: Vec::new(),
        };
        read(&[block], 0, Align::Left)
    }

    fn footnote_of(label: &str) -> Any {
        let reference: HashMap<String, Any> = [("type".to_owned(), Any::from("url"))].into();
        Any::from(HashMap::from([
            ("label".to_owned(), Any::from(label)),
            ("reference".to_owned(), Any::from(reference)),
        ]))
    }

    /// A run shows the spec that matches it last (`getRenderer`): a
    /// footnote over a link, a link over a formula, which stays an embed; a
    /// `doc-3` label shows its number. A format no spec of the board's
    /// reads is refused, and colours from the highlight menu resolve.
    #[test]
    fn runs_show_the_last_spec_that_matches() {
        let run = |formats| one_run(formats).unwrap()[0].runs[0].clone();
        let link = || ("link", Any::from("https://capy.study"));
        let shown = run(vec![link(), ("footnote", footnote_of("doc-3"))]);
        assert_eq!(
            (shown.node, shown.embed),
            (Node::Footnote("3".into()), true)
        );
        let shown = run(vec![link(), ("latex", Any::from("x^2"))]);
        assert_eq!(
            (shown.node, shown.link, shown.embed),
            (Node::Text, true, true)
        );
        let shown = run(vec![("latex", Any::from("x^2"))]);
        assert_eq!(
            (shown.node, shown.embed),
            (Node::Formula("x^2".into()), true)
        );
        assert_eq!(
            one_run(vec![("mention", Any::from("u1"))]),
            Err(Refusal::Unsupported("the mention format in notes".into()))
        );
        assert_eq!(
            format_colour("var(--affine-text-highlight-foreground-red)").unwrap(),
            Color::from_rgba8(198, 34, 34, 255).into()
        );
    }
}
