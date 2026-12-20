//! mdast to Plate nodes: `@platejs/markdown`'s deserialize rules (its
//! `defaultRules`, the indent-list branch the editor's list plugin selects) with
//! ours on top (`src/features/notes/markdown.ts`: fenced code, footnotes), on
//! markdown-rs's tree after remark-emoji's pass ([super::emoji]). Nodes are JSON
//! objects built in the key order the JS objects get, so a document serializes
//! as the editor's. Each rule names the JS it ports; what this file does not
//! say, it does as that JS does.

use markdown::mdast::{self, Node};
use serde_json::{Map, Value};

use super::{emoji, fences};

pub(super) type Object = Map<String, Value>;

/// Mark keys a text leaf carries (`deco`), in the order they were added.
type Deco = Vec<&'static str>;

pub(super) fn object(entries: Vec<(&str, Value)>) -> Value {
    Value::Object(
        entries
            .into_iter()
            .map(|(key, value)| (key.to_owned(), value))
            .collect(),
    )
}

/// `{ children, type }`.
pub(super) fn element(children: Vec<Value>, kind: &str) -> Value {
    object(vec![
        ("children", Value::Array(children)),
        ("type", kind.into()),
    ])
}

/// `{ text: '' }`.
pub(super) fn empty_leaf() -> Value {
    object(vec![("text", "".into())])
}

/// `{ ...deco, text }`, then `last` set: a leaf as the document check writes
/// it, text first (`normalizeMaterialValue`), its marks after in their order.
fn leaf(text: &str, deco: &[&'static str], last: Option<&'static str>) -> Value {
    let mut leaf = Object::new();
    leaf.insert("text".into(), text.into());
    for mark in deco.iter().copied().chain(last) {
        leaf.insert(mark.into(), true.into());
    }
    Value::Object(leaf)
}

/// `{ ...deco, [mark]: true }`.
fn with_mark(deco: &[&'static str], mark: &'static str) -> Deco {
    let mut deco = deco.to_vec();
    if !deco.contains(&mark) {
        deco.push(mark);
    }
    deco
}

pub(super) fn kind(node: &Value) -> Option<&str> {
    node.get("type").and_then(Value::as_str)
}

/// Slate's `Text.isText`: an object with a string `text`.
pub(super) fn is_text(node: &Value) -> bool {
    node.get("text").is_some_and(Value::is_string)
}

/// Slate's `Element.isElement`: an object with a `children` list.
fn is_element(node: &Value) -> bool {
    node.get("children").is_some_and(Value::is_array)
}

/// `editor.api.isInline`: the plugin set's inline elements (links, inline
/// equations, mentions), as the embed catalog lists them.
fn is_inline(node: &Value) -> bool {
    is_element(node)
        && kind(node)
            .and_then(crate::catalog::element)
            .is_some_and(|element| element.inline)
}

const HEADINGS: [&str; 6] = ["h1", "h2", "h3", "h4", "h5", "h6"];

pub(super) struct Rules<'a> {
    /// `uid(prefix)`: a fresh block id.
    pub ids: &'a mut dyn FnMut(&str) -> String,
}

impl Rules<'_> {
    /// `deserializeMd` without MDX: the root's blocks (`buildSlateRoot`), a
    /// text left at the top level in a paragraph of its own.
    pub fn root(&mut self, root: &mdast::Root) -> Result<Vec<Value>, String> {
        let mut out = Vec::new();
        for child in &root.children {
            let nodes = match child {
                // A `<br />` alone is a paragraph holding a line break, whose
                // text rule then drops it.
                Node::Html(html) if html.value == "<br />" => {
                    vec![element(vec![empty_leaf()], "p")]
                }
                _ => self.build(child, &[])?,
            };
            out.extend(nodes.into_iter().map(|node| {
                if is_text(&node) {
                    element(vec![node], "p")
                } else {
                    node
                }
            }));
        }
        Ok(out)
    }

    /// `convertNodesDeserialize`.
    fn nodes(&mut self, nodes: &[Node], deco: &[&'static str]) -> Result<Vec<Value>, String> {
        let mut out = Vec::new();
        for node in nodes {
            out.extend(self.build(node, deco)?);
        }
        Ok(out)
    }

    /// `convertChildrenDeserialize`: no children make an empty leaf.
    fn children(&mut self, nodes: &[Node], deco: &[&'static str]) -> Result<Vec<Value>, String> {
        if nodes.is_empty() {
            return Ok(vec![empty_leaf()]);
        }
        self.nodes(nodes, deco)
    }

    /// `convertTextsDeserialize`: the children with one more mark.
    fn marked(
        &mut self,
        nodes: &[Node],
        deco: &[&'static str],
        mark: &'static str,
    ) -> Result<Vec<Value>, String> {
        self.nodes(nodes, &with_mark(deco, mark))
    }

    /// `buildSlateNode`: the rule for the node's type, nothing for a type no
    /// rule reads (definitions, link and image references).
    fn build(&mut self, node: &Node, deco: &[&'static str]) -> Result<Vec<Value>, String> {
        Ok(match node {
            Node::Paragraph(paragraph) => self.paragraph(&paragraph.children, deco)?,
            Node::Heading(heading) => {
                let kind = HEADINGS[usize::from(heading.depth.clamp(1, 6)) - 1];
                vec![element(self.children(&heading.children, deco)?, kind)]
            }
            Node::ThematicBreak(_) => vec![element(vec![empty_leaf()], "hr")],
            Node::Blockquote(quote) => {
                let children = self.nodes(&quote.children, deco)?;
                vec![element(group_inline(children), "blockquote")]
            }
            Node::List(list) => self.list(list, 1, list_start(list.start), deco)?,
            Node::Code(code) => vec![fences::code(code, self.ids)?],
            Node::Math(math) => vec![equation(&math.value, "equation")],
            Node::Html(html) => vec![object(vec![(
                "text",
                html.value.replace("<br />", "\n").into(),
            )])],
            Node::FootnoteDefinition(definition) => self.footnote_definition(definition, deco)?,
            Node::Table(table) => vec![self.table(table, deco)?],
            // remark-emoji splits the text first; the text rule drops one
            // leading line break from each piece.
            Node::Text(text) => emoji::split(&text.value)
                .into_iter()
                .map(|piece| leaf(piece.strip_prefix('\n').unwrap_or(piece), deco, None))
                .collect(),
            Node::Emphasis(emphasis) => self.marked(&emphasis.children, deco, "italic")?,
            Node::Strong(strong) => self.marked(&strong.children, deco, "bold")?,
            Node::Delete(delete) => self.marked(&delete.children, deco, "strikethrough")?,
            Node::InlineCode(code) => vec![leaf(&code.value, deco, Some("code"))],
            Node::InlineMath(math) => vec![equation(&math.value, "inline_equation")],
            Node::Break(_) => vec![object(vec![("text", "\n".into())])],
            Node::Link(link) => vec![object(vec![
                (
                    "children",
                    Value::Array(self.children(&link.children, deco)?),
                ),
                ("type", "a".into()),
                ("url", link.url.clone().into()),
            ])],
            Node::Image(image) => {
                let mut img = vec![
                    ("caption", Value::Array(vec![leaf(&image.alt, &[], None)])),
                    ("children", Value::Array(vec![empty_leaf()])),
                ];
                if let Some(title) = image.title.as_deref().filter(|title| !title.is_empty()) {
                    img.push(("title", title.into()));
                }
                img.push(("type", "img".into()));
                img.push(("url", image.url.clone().into()));
                vec![object(img)]
            }
            // Ours: a reference is its label in superscript (Epo 2026-10-14).
            Node::FootnoteReference(reference) => {
                let label = reference.label.as_deref().unwrap_or(&reference.identifier);
                vec![leaf(label, deco, Some("superscript"))]
            }
            _ => Vec::new(),
        })
    }

    /// The `p` rule: images split out as blocks of their own, a zero-width
    /// space read as nothing, a line break ending the paragraph dropped. No
    /// children left make nothing.
    fn paragraph(&mut self, nodes: &[Node], deco: &[&'static str]) -> Result<Vec<Value>, String> {
        let mut children = self.children(nodes, deco)?;
        for child in &mut children {
            if child.get("text").and_then(Value::as_str) == Some("\u{200b}") {
                child["text"] = "".into();
            }
        }
        let last = children.len().saturating_sub(1);
        let many = children.len() > 1;
        let mut elements = Vec::new();
        let mut inline = Vec::new();
        for (index, child) in children.into_iter().enumerate() {
            if kind(&child) == Some("img") {
                flush(&mut inline, &mut elements);
                elements.push(child);
            } else if !(many
                && index == last
                && child.get("text").and_then(Value::as_str) == Some("\n"))
            {
                inline.push(child);
            }
        }
        flush(&mut inline, &mut elements);
        Ok(elements)
    }

    /// The `list` rule, indent-list branch (`parseListItems`): each item's
    /// first block becomes a paragraph (an image stays one) at the list's
    /// indent, its other blocks and lists one deeper. A checked item makes it
    /// and the items after it to-dos.
    fn list(
        &mut self,
        list: &mdast::List,
        indent: u64,
        start: u64,
        deco: &[&'static str],
    ) -> Result<Vec<Value>, String> {
        let mut items = Vec::new();
        let mut style = if list.ordered { "decimal" } else { "disc" };
        for (index, item) in list.children.iter().enumerate() {
            let Node::ListItem(item) = item else {
                continue;
            };
            if item.checked.is_some() {
                style = "todo";
            }
            let (first, rest) = match item.children.split_first() {
                Some((first, rest)) => (self.build(first, deco)?, rest),
                None => (vec![element(vec![empty_leaf()], "p")], &[][..]),
            };
            for (node_index, node) in first.into_iter().enumerate() {
                let mut content = into_object(node);
                // Ours: an item that opens with display math keeps its marker
                // on an empty line and the formula after it at the item's
                // indent, and a nested list's formula keeps the one marker
                // before it (Epo 2026-12-20; `listItems` in markdown.ts).
                let formula = (content.get("type").and_then(Value::as_str) == Some("equation"))
                    .then(|| content.shift_remove("texExpression"))
                    .flatten()
                    .map(|tex| {
                        object(vec![
                            ("children", Value::Array(vec![empty_leaf()])),
                            ("indent", indent.into()),
                            ("texExpression", tex),
                            ("type", "equation".into()),
                        ])
                    });
                if node_index > 0
                    && let Some(formula) = formula
                {
                    items.push(formula);
                    continue;
                }
                let kind = if content.get("type").and_then(Value::as_str) == Some("img") {
                    "img"
                } else {
                    "p"
                };
                content.insert("indent".into(), indent.into());
                content.insert("type".into(), kind.into());
                content.insert("listStyleType".into(), style.into());
                if let Some(checked) = item.checked {
                    content.insert("checked".into(), checked.into());
                }
                if list.ordered {
                    let at = start + index as u64;
                    content.insert("listStart".into(), at.into());
                    if index == 0 && node_index == 0 && at > 1 {
                        content.insert("listRestartPolite".into(), at.into());
                    }
                }
                items.push(Value::Object(content));
                items.extend(formula);
            }
            for sub in rest {
                if let Node::List(sub) = sub {
                    items.extend(self.list(sub, indent + 1, list_start(sub.start), deco)?);
                } else {
                    for node in self.build(sub, deco)? {
                        let mut node = into_object(node);
                        node.insert("indent".into(), (indent + 1).into());
                        items.push(Value::Object(node));
                    }
                }
            }
        }
        Ok(items)
    }

    /// Ours: a definition's blocks, the first led by its label in superscript.
    fn footnote_definition(
        &mut self,
        definition: &mdast::FootnoteDefinition,
        deco: &[&'static str],
    ) -> Result<Vec<Value>, String> {
        let text = definition
            .label
            .as_deref()
            .unwrap_or(&definition.identifier);
        let label = leaf(text, &[], Some("superscript"));
        let mut blocks = self.nodes(&definition.children, deco)?;
        if blocks.first().and_then(kind) == Some("p") {
            let first = &mut blocks[0];
            let mut children = vec![label, leaf(" ", &[], None)];
            if let Some(Value::Array(rest)) = first.get_mut("children") {
                children.append(rest);
            }
            first["children"] = Value::Array(children);
            return Ok(blocks);
        }
        blocks.insert(0, element(vec![label], "p"));
        Ok(blocks)
    }

    /// The `table` rule: the first row's cells are headers; a cell's inline
    /// nodes are grouped in paragraphs, its blocks (an image) kept.
    fn table(&mut self, table: &mdast::Table, deco: &[&'static str]) -> Result<Value, String> {
        let mut rows = Vec::new();
        for (row_index, row) in table.children.iter().enumerate() {
            let Node::TableRow(row) = row else {
                continue;
            };
            let mut cells = Vec::new();
            for cell in &row.children {
                let Node::TableCell(cell) = cell else {
                    continue;
                };
                let mut grouped = Vec::new();
                let mut inline = Vec::new();
                for child in self.children(&cell.children, deco)? {
                    let untyped = kind(&child).is_none_or(str::is_empty);
                    if untyped || kind(&child) == Some("inline_equation") || is_inline(&child) {
                        inline.push(child);
                    } else {
                        flush(&mut inline, &mut grouped);
                        grouped.push(child);
                    }
                }
                flush(&mut inline, &mut grouped);
                if grouped.is_empty() {
                    grouped.push(element(vec![empty_leaf()], "p"));
                }
                cells.push(element(grouped, if row_index == 0 { "th" } else { "td" }));
            }
            rows.push(element(cells, "tr"));
        }
        Ok(element(rows, "table"))
    }
}

/// `mdastNode.start || 1`.
fn list_start(start: Option<u32>) -> u64 {
    match start {
        Some(start) if start > 0 => u64::from(start),
        _ => 1,
    }
}

fn into_object(node: Value) -> Object {
    match node {
        Value::Object(object) => object,
        // Every rule makes objects.
        other => Object::from_iter([("value".to_owned(), other)]),
    }
}

/// `{ children: [{ text: '' }], texExpression, type }`.
fn equation(tex: &str, kind: &str) -> Value {
    object(vec![
        ("children", Value::Array(vec![empty_leaf()])),
        ("texExpression", tex.into()),
        ("type", kind.into()),
    ])
}

/// Inline nodes gathered so far as one paragraph.
fn flush(inline: &mut Vec<Value>, out: &mut Vec<Value>) {
    if !inline.is_empty() {
        out.push(element(std::mem::take(inline), "p"));
    }
}

/// `groupInlineChildrenIntoParagraphs` (a quote's children): blocks kept,
/// runs of inline nodes in paragraphs, nothing an empty paragraph.
fn group_inline(children: Vec<Value>) -> Vec<Value> {
    let mut elements = Vec::new();
    let mut inline = Vec::new();
    for child in children {
        if is_element(&child) && !is_inline(&child) {
            flush(&mut inline, &mut elements);
            elements.push(child);
        } else {
            inline.push(child);
        }
    }
    flush(&mut inline, &mut elements);
    if elements.is_empty() {
        elements.push(element(vec![empty_leaf()], "p"));
    }
    elements
}
