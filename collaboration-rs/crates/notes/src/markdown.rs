//! Agent markdown to a material document, ported from the editor's own
//! import (`src/features/notes/markdownConvert.ts`'s `convertAgentMarkdown`:
//! Plate's markdown deserializer on remark with GFM, math and emoji, read
//! without MDX, our rules and the agent's image and link handling), so the
//! nodes match what a paste gives (Epo 2026-12-11; todo-markdown-rust.md).
//! markdown-rs parses (its mdast is remark's), [rules] ports Plate's rules
//! and ours, [fences] the embed fences, [links] the images and links,
//! [document] the document check. `tests/markdown.rs` holds it to the JS
//! import's answers over the parity corpus (`fixtures/markdown`, written by
//! `pnpm run gen:markdown-parity`).
//!
//! Limits: input over [MAX_INPUT_BYTES] is refused, so is what the pre-scan
//! (`crate::prescan`) finds past the note limits or its cost bounds, a
//! parsed tree deeper than [MAX_TREE_DEPTH] and more inline nodes than a
//! note holds. Each is a [MarkdownError]; the caller fails the edit, no
//! retry (Epo 2026-10-07). markdown-rs is vendored for linear-time parsing
//! (`vendor/markdown-rs/README.md`); the server runs each conversion in a
//! child process with a deadline and a memory cap (`server/src/markdown.rs`).

mod autolink;
mod document;
mod emoji;
mod fences;
mod json;
mod links;
mod rules;
mod yaml;

use std::borrow::Cow;

use markdown::mdast::Node;
use markdown::{Constructs, ParseOptions};
use serde::ser::SerializeMap;
use serde::{Deserialize, Serialize};
use serde_json::Value;

pub use crate::plate::Content;

/// Input over this many bytes (UTF-8) is refused: 1 MiB.
pub const MAX_INPUT_BYTES: usize = 1 << 20;

/// The JSON nesting the converted result may reach: the JS import's answer
/// was read back by serde_json, which stops at 128 levels, so a deeper one
/// was refused as too deep for a note.
const MAX_JSON_DEPTH: usize = 127;

/// A quiz or flashcard set a fence describes. Serialized with the JS
/// object's keys in its order.
#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Embedded {
    Quiz { questions: Vec<Value> },
    Flashcards { cards: Vec<Card> },
}

impl Serialize for Embedded {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut map = serializer.serialize_map(Some(2))?;
        match self {
            Embedded::Quiz { questions } => {
                map.serialize_entry("kind", "quiz")?;
                map.serialize_entry("questions", questions)?;
            }
            Embedded::Flashcards { cards } => {
                map.serialize_entry("cards", cards)?;
                map.serialize_entry("kind", "flashcards")?;
            }
        }
        map.end()
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Card {
    pub back: String,
    pub front: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Converted {
    pub document: Content,
    /// A quiz or flashcard set per fence, in depth-first document order.
    pub embedded: Vec<Embedded>,
}

#[derive(Debug, thiserror::Error)]
pub enum MarkdownError {
    #[error("markdown is {bytes} bytes, over the {MAX_INPUT_BYTES}-byte limit")]
    TooLarge { bytes: usize },
    /// What the import refuses (a fence that does not parse names itself
    /// here), or the pre-scan.
    #[error("{0}")]
    Invalid(String),
}

/// GFM, math (`$x$`, `$$…$$`) and nothing else: no MDX, no frontmatter.
fn options() -> ParseOptions {
    ParseOptions {
        constructs: Constructs {
            math_flow: true,
            math_text: true,
            ..Constructs::gfm()
        },
        ..ParseOptions::gfm()
    }
}

/// `/^\s*`{3,}html-embed\b/gm` matches: lines whose first non-blank
/// characters open an `html-embed` fence, counted wherever they sit.
fn html_embed_fences(source: &str) -> usize {
    source
        .split(['\n', '\r', '\u{2028}', '\u{2029}'])
        .filter(|line| {
            let line = line.trim_start_matches(crate::questions::js_whitespace);
            let ticks = line.len() - line.trim_start_matches('`').len();
            ticks >= 3
                && line[ticks..]
                    .strip_prefix("html-embed")
                    .is_some_and(|rest| {
                        !rest
                            .bytes()
                            .next()
                            .is_some_and(|b| b.is_ascii_alphanumeric() || b == b'_')
                    })
        })
        .count()
}

/// `clampIndents`: an indent past [crate::catalog::LIST_INDENT_MAX] set to
/// it (Epo 2026-10-19), at any depth.
fn clamp_indents(nodes: &mut [Value]) {
    for node in nodes {
        let Value::Object(map) = node else {
            continue;
        };
        if let Some(Value::Array(children)) = map.get_mut("children") {
            clamp_indents(children);
        }
        let max = crate::catalog::LIST_INDENT_MAX as f64;
        if map
            .get("indent")
            .and_then(Value::as_f64)
            .is_some_and(|indent| indent > max)
        {
            map.insert("indent".into(), crate::catalog::LIST_INDENT_MAX.into());
        }
    }
}

/// The deepest nesting of arrays and objects in `value`, itself counted.
fn depth(value: &Value) -> usize {
    let mut deepest = 0;
    let mut stack = vec![(value, 1)];
    while let Some((value, level)) = stack.pop() {
        let children: Box<dyn Iterator<Item = &Value>> = match value {
            Value::Array(items) => Box::new(items.iter()),
            Value::Object(map) => Box::new(map.values()),
            _ => continue,
        };
        deepest = deepest.max(level);
        stack.extend(children.map(|child| (child, level + 1)));
    }
    deepest
}

/// The parsed tree past [MAX_TREE_DEPTH].
fn tree_too_deep() -> MarkdownError {
    MarkdownError::Invalid(format!(
        "markdown nests more than {MAX_TREE_DEPTH} levels (each list, list item, quote, \
         emphasis and link is one); a note nests at most {}",
        crate::limits::MAX_DEPTH
    ))
}

/// The converted result past [MAX_JSON_DEPTH].
fn result_too_deep() -> MarkdownError {
    MarkdownError::Invalid(format!(
        "the converted note or a fence in it nests more than {MAX_JSON_DEPTH} levels of JSON"
    ))
}

/// A lower bound of the nodes the rules make from the tree's inline content
/// (a note holds [crate::limits::MAX_NODES], and writes past it are refused):
/// each text, code span, HTML, line break and footnote reference makes a
/// leaf, inline math and an image two nodes, a link one besides what it
/// holds (a leaf when it holds nothing), and nothing removes them but the
/// line break a paragraph ends with. Link and image references make
/// nothing.
fn inline_nodes(root: &Node) -> u64 {
    let mut count: u64 = 0;
    let mut paragraphs: u64 = 0;
    let mut stack = vec![root];
    while let Some(node) = stack.pop() {
        count += match node {
            Node::LinkReference(_) | Node::ImageReference(_) | Node::Definition(_) => continue,
            Node::Text(text) => u64::from(!text.value.is_empty()),
            Node::InlineCode(_) | Node::Html(_) | Node::Break(_) | Node::FootnoteReference(_) => 1,
            Node::InlineMath(_) | Node::Image(_) => 2,
            Node::Link(link) => 1 + u64::from(link.children.is_empty()),
            Node::Paragraph(_) => {
                paragraphs += 1;
                0
            }
            _ => 0,
        };
        if let Some(children) = node.children() {
            stack.extend(children);
        }
    }
    count.saturating_sub(paragraphs)
}

/// The parsed tree, its depth checked before the rules recurse through it
/// and dropped without recursing (the pre-scan bounds nesting by what it
/// counts; this holds whatever it misread to the thread's stack).
struct Tree(Node);

/// mdast nesting the rules walk: past any note's (sixteen lists are 32
/// levels, a list and its item each) and within a 2 MiB thread's stack even
/// unoptimized (about 7 KB a level); the server's conversion child runs on
/// its 8 MiB main thread.
const MAX_TREE_DEPTH: usize = 128;

impl Tree {
    fn depth(&self) -> usize {
        let mut deepest = 0;
        let mut stack = vec![(&self.0, 1)];
        while let Some((node, level)) = stack.pop() {
            deepest = deepest.max(level);
            if let Some(children) = node.children() {
                stack.extend(children.iter().map(|child| (child, level + 1)));
            }
        }
        deepest
    }
}

impl Drop for Tree {
    fn drop(&mut self) {
        let mut stack = match self.0.children_mut() {
            Some(children) => std::mem::take(children),
            None => return,
        };
        while let Some(mut node) = stack.pop() {
            if let Some(children) = node.children_mut() {
                stack.append(children);
            }
        }
    }
}

/// `{ document: { schemaVersion, value }, embedded: [{ kind, … }] }`: the
/// nesting the converted result's JSON reaches.
fn result_depth(value: &[Value], embedded: &[Embedded]) -> usize {
    let nodes = value.iter().map(depth).max().unwrap_or(0);
    let drafts = embedded
        .iter()
        .map(|draft| match draft {
            Embedded::Quiz { questions } => questions.iter().map(depth).max().unwrap_or(0) + 1,
            Embedded::Flashcards { cards } => usize::from(!cards.is_empty()) + 1,
        })
        .max()
        .map_or(0, |draft| draft + 1);
    // The result, `document` and `value`; the result, `embedded` and a draft.
    (3 + nodes).max(2 + drafts)
}

/// `convertAgentMarkdown(source)`: the document and a draft per quiz or
/// flashcards fence. `ids` makes a block id with a prefix (`uid`).
pub fn convert(
    source: &str,
    ids: &mut dyn FnMut(&str) -> String,
) -> Result<Converted, MarkdownError> {
    if source.len() > MAX_INPUT_BYTES {
        return Err(MarkdownError::TooLarge {
            bytes: source.len(),
        });
    }
    crate::prescan::prescan(source).map_err(MarkdownError::Invalid)?;
    let invalid = MarkdownError::Invalid;
    // The document check refuses more without saying why; name the rule here.
    let embeds = html_embed_fences(source);
    let most = crate::catalog::HTML_EMBED_MAX_COUNT;
    if embeds > most {
        return Err(invalid(format!(
            "A note holds at most {most} html-embed fences, not {embeds}."
        )));
    }
    // micromark reads U+0000 as U+FFFD (CommonMark's rule); markdown-rs
    // keeps it.
    let source = if source.contains('\0') {
        Cow::Owned(source.replace('\0', "\u{FFFD}"))
    } else {
        Cow::Borrowed(source)
    };
    let mut tree =
        Tree(markdown::to_mdast(&source, &options()).map_err(|error| invalid(error.to_string()))?);
    if tree.depth() > MAX_TREE_DEPTH {
        return Err(tree_too_deep());
    }
    autolink::transform(&mut tree.0);
    // Refused before the rules build what no note may hold.
    let nodes = inline_nodes(&tree.0);
    let most = crate::limits::MAX_NODES;
    if nodes > most {
        return Err(invalid(format!(
            "markdown makes at least {nodes} nodes (text runs, links, images, code and math); \
             a note holds at most {most}"
        )));
    }
    let Node::Root(root) = &tree.0 else {
        return Err(invalid("markdown parsed to no document".into()));
    };
    let mut value = rules::Rules { ids }.root(root).map_err(invalid)?;
    drop(tree);
    value = links::agent_images(value);
    clamp_indents(&mut value);
    value = document::normalize(value, ids);
    document::check(&value).map_err(invalid)?;
    value.iter_mut().for_each(links::sanitize);
    value = document::normalize(value, ids);
    document::check(&value).map_err(invalid)?;
    let mut embedded = Vec::new();
    let mut stack: Vec<&Value> = value.iter().rev().collect();
    while let Some(node) = stack.pop() {
        if node.get("type").and_then(Value::as_str) == Some(crate::material::MATERIAL_REF_TYPE)
            && let Some(body) = node.get("pending").and_then(Value::as_str)
        {
            let kind = node
                .get("refKind")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let draft = fences::embedded(kind, body).map_err(|message| {
                invalid(format!("fence {} ({kind}) {message}", embedded.len() + 1))
            })?;
            embedded.push(draft);
        }
        if let Some(Value::Array(children)) = node.get("children") {
            stack.extend(children.iter().rev());
        }
    }
    if result_depth(&value, &embedded) > MAX_JSON_DEPTH {
        return Err(result_too_deep());
    }
    Ok(Converted {
        document: Content {
            schema_version: 1,
            value,
        },
        embedded,
    })
}

#[cfg(test)]
mod tests {
    use super::{depth, html_embed_fences};

    #[test]
    fn embed_fences_count_as_the_regex_counts_them() {
        let source = "```html-embed\nx\n```\n  ````html-embed x\n```html-embedded\n> ```html-embed\n\u{a0}```html-embed-x";
        assert_eq!(html_embed_fences(source), 3);
    }

    /// serde_json reads 127 levels and refuses 128: the limit the JS
    /// import's answers met.
    #[test]
    fn the_depth_limit_is_serde_jsons() {
        let nested = |n: usize| format!("{}{}", "[".repeat(n), "]".repeat(n));
        let read = |n: usize| serde_json::from_str::<serde_json::Value>(&nested(n));
        assert_eq!(
            depth(&read(super::MAX_JSON_DEPTH).unwrap()),
            super::MAX_JSON_DEPTH
        );
        assert!(read(super::MAX_JSON_DEPTH + 1).is_err());
    }
}
