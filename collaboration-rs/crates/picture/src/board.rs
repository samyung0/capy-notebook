//! A board's Yjs document read as BlockSuite reads it.
//!
//! BlockSuite stores a board in the `blocks` root: block id to a map of
//! `sys:flavour`, `sys:children` (ids) and `prop:*` keys. The canvas's
//! elements are the surface block's `prop:elements`, a boxed map
//! `{type, value: element id -> element map}`. Elements and blocks on the
//! canvas share one z-order (`LayerManager`): their `index`, a fractional
//! key, with a group before what it holds and grouped items ordered by their
//! outermost differing group (`compare`, `std/src/utils/layer.ts`). The
//! layers are runs of canvas elements and runs of blocks in that order, as
//! Done draws them (`drawingBoard.ts` `drawLayers`).
//!
//! The raw stored props are kept (stroke points and seeds included), as the
//! agent-facing records of collab's `board_agent` drop some of them.

use std::cmp::Ordering;
use std::collections::{BTreeMap, HashMap, HashSet};

use yrs::types::text::YChange;
use yrs::{Any, Array, Map, MapRef, Out, ReadTxn, Text, TextRef};

use crate::Refusal;

/// The Yjs root holding the blocks.
pub const BOARD_ROOT: &str = "blocks";
/// A question board's answer area (`boardGeometry.ts`): its size, from the
/// top left the page block keeps as `prop:area`.
pub const AREA_W: f64 = crate::catalog::limits::ANSWER_AREA_WIDTH as f64;
pub const AREA_H: f64 = crate::catalog::limits::ANSWER_AREA_HEIGHT as f64;
/// BlockSuite's z-order key of a model without one (a block's `index`
/// default, as collab's records read an element's too).
const FIRST_INDEX: &str = "a0";

/// A stored value: a plain value (bytes included), a text's runs, a map,
/// an array, or another Yjs type.
#[derive(Clone, Debug, PartialEq)]
pub enum Value {
    Plain(Any),
    /// A text's runs (`toDelta`'s inserts), split where formats change.
    Text(Vec<String>),
    /// A note block's text: its runs with their formats (`toDelta`).
    Rich(Vec<Run>),
    /// A note's blocks in order: its `sys:children` read through.
    Blocks(Vec<Block>),
    Map(BTreeMap<String, Value>),
    Array(Vec<Value>),
    Other,
}

/// A run of a note block's text and its formats (a delta insert's
/// `attributes`).
#[derive(Clone, Debug, PartialEq)]
pub struct Run {
    pub text: String,
    pub formats: BTreeMap<String, Any>,
}

/// A block inside a note (a paragraph, a list item, a picture): its flavour,
/// its stored keys without `prop:` (its text as [Value::Rich]) and its own
/// blocks.
#[derive(Clone, Debug, PartialEq)]
pub struct Block {
    pub id: String,
    pub flavour: String,
    pub props: BTreeMap<String, Value>,
    pub children: Vec<Block>,
}

/// One element of the canvas or one block standing on it. A note's blocks
/// are its `sys:children` key, as [Value::Blocks].
#[derive(Clone, Debug)]
pub struct Item {
    pub id: String,
    /// The element's `type`, or the block's flavour.
    pub kind: String,
    pub block: bool,
    /// Its stored keys; a block's without `prop:`.
    pub props: BTreeMap<String, Value>,
    /// Locked itself or by a group holding it (BlockSuite's `isLocked`).
    pub locked: bool,
    pub index: String,
    /// The groups holding it, nearest first.
    pub groups: Vec<String>,
}

impl Item {
    pub fn get(&self, key: &str) -> Option<&Value> {
        self.props.get(key)
    }
}

/// A run of canvas elements or of blocks, items by their place in
/// [Read::items].
#[derive(Clone, Debug, PartialEq)]
pub enum Layer {
    Canvas(Vec<usize>),
    Blocks(Vec<usize>),
}

/// A board as read: its answer area's top left, its items and its layers.
#[derive(Debug)]
pub struct Read {
    pub area: [f64; 2],
    pub items: Vec<Item>,
    pub layers: Vec<Layer>,
}

fn value<T: ReadTxn>(txn: &T, out: Out) -> Value {
    match out {
        Out::Any(any) => Value::Plain(any),
        Out::YText(text) => {
            let mut runs = Vec::new();
            for diff in text.diff(txn, YChange::identity) {
                match diff.insert {
                    Out::Any(Any::String(run)) => runs.push(run.to_string()),
                    _ => return Value::Other,
                }
            }
            Value::Text(runs)
        }
        Out::YMap(map) => Value::Map(map_values(txn, &map)),
        Out::YArray(array) => Value::Array(array.iter(txn).map(|item| value(txn, item)).collect()),
        _ => Value::Other,
    }
}

fn map_values<T: ReadTxn>(txn: &T, map: &MapRef) -> BTreeMap<String, Value> {
    map.iter(txn)
        .map(|(key, out)| (key.to_owned(), value(txn, out)))
        .collect()
}

fn string<'a>(props: &'a BTreeMap<String, Value>, key: &str) -> Option<&'a str> {
    match props.get(key) {
        Some(Value::Plain(Any::String(text))) => Some(text),
        _ => None,
    }
}

fn children(props: &BTreeMap<String, Value>) -> Vec<String> {
    match props.get("sys:children") {
        Some(Value::Array(items)) => items
            .iter()
            .filter_map(|item| match item {
                Value::Plain(Any::String(id)) => Some(id.to_string()),
                _ => None,
            })
            .collect(),
        _ => Vec::new(),
    }
}

fn bad(reason: &str) -> Refusal {
    Refusal::Board(reason.to_owned())
}

/// The board's items in z-order, its layers and its answer area.
pub fn read<T: ReadTxn>(txn: &T) -> Result<Read, Refusal> {
    let root = txn.get_map(BOARD_ROOT).ok_or_else(|| bad("no blocks"))?;
    let blocks: HashMap<String, BTreeMap<String, Value>> = root
        .iter(txn)
        .filter_map(|(id, out)| match out {
            Out::YMap(block) => Some((id.to_owned(), map_values(txn, &block))),
            _ => None,
        })
        .collect();
    let mut pages = blocks
        .iter()
        .filter(|(_, block)| string(block, "sys:flavour") == Some("affine:page"));
    let (page_id, page) = pages.next().ok_or_else(|| bad("no page"))?;
    if pages.next().is_some() {
        return Err(bad("two pages"));
    }
    let surface_id = children(page)
        .into_iter()
        .find(|id| {
            blocks
                .get(id)
                .is_some_and(|block| string(block, "sys:flavour") == Some("affine:surface"))
        })
        .ok_or_else(|| bad("no canvas"))?;
    let elements = match blocks[&surface_id].get("prop:elements") {
        Some(Value::Map(boxed)) => match boxed.get("value") {
            Some(Value::Map(elements)) => elements,
            _ => return Err(bad("no element map")),
        },
        _ => return Err(bad("no element map")),
    };

    let mut items = Vec::new();
    for (id, element) in elements {
        let Value::Map(props) = element else {
            continue;
        };
        items.push(Item {
            id: id.clone(),
            kind: string(props, "type").unwrap_or_default().to_owned(),
            block: false,
            index: string(props, "index").unwrap_or(FIRST_INDEX).to_owned(),
            locked: matches!(
                props.get("lockedBySelf"),
                Some(Value::Plain(Any::Bool(true)))
            ),
            props: props.clone(),
            groups: Vec::new(),
        });
    }
    // The blocks on the canvas: notes under the page, pictures and cards
    // under the surface. A note shown only in the document is not on it.
    // Each block is read once, wherever else a child list names it again.
    let mut read_once = HashSet::from([page_id.clone(), surface_id.clone()]);
    for parent in [page_id, &surface_id] {
        for id in children(&blocks[parent]) {
            if !read_once.insert(id.clone()) {
                continue;
            }
            let Some(stored) = blocks.get(&id) else {
                continue;
            };
            let mut props: BTreeMap<String, Value> = stored
                .iter()
                .filter_map(|(key, value)| {
                    Some((key.strip_prefix("prop:")?.to_owned(), value.clone()))
                })
                .collect();
            let kind = string(stored, "sys:flavour").unwrap_or_default().to_owned();
            if kind == "affine:note" && string(&props, "displayMode") == Some("doc") {
                continue;
            }
            if kind == "affine:note" {
                let mut walk = Walk {
                    path: vec![id.clone()],
                    read_once: &mut read_once,
                    count: 0,
                };
                props.insert(
                    "sys:children".to_owned(),
                    Value::Blocks(note_blocks(txn, &root, stored, &mut walk)?),
                );
            }
            items.push(Item {
                id,
                kind,
                block: true,
                index: string(&props, "index").unwrap_or(FIRST_INDEX).to_owned(),
                locked: matches!(
                    props.get("lockedBySelf"),
                    Some(Value::Plain(Any::Bool(true)))
                ),
                props,
                groups: Vec::new(),
            });
        }
    }
    group_items(&mut items);

    // Each list sorted as the layer manager sorts it (stable, from id order),
    // then merged into layers.
    items.sort_by(|a, b| a.id.cmp(&b.id));
    let mut canvas: Vec<usize> = (0..items.len()).filter(|&i| !items[i].block).collect();
    let mut on_blocks: Vec<usize> = (0..items.len()).filter(|&i| items[i].block).collect();
    let order = Order::of(&items);
    canvas.sort_by(|&a, &b| order.compare(a, b));
    on_blocks.sort_by(|&a, &b| order.compare(a, b));
    let layers = layers(&order, &on_blocks, &canvas);

    Ok(Read {
        area: area(page),
        items,
        layers,
    })
}

/// The deepest a note's blocks nest below it, as deep as collab reads a
/// block's subtree and any room nests a type (`ydoc::MAX_DEPTH`); a stored
/// board may name children deeper, which this walk would follow by recursion.
const NOTE_DEPTH: usize = crate::catalog::limits::NOTE_DEPTH_MAX as usize;
const _: () = assert!(NOTE_DEPTH <= ydoc::MAX_DEPTH as usize);
const NOTE_BLOCKS_MAX: usize = crate::catalog::limits::NOTE_BLOCKS_MAX as usize;

/// A note's walk: the blocks above (`path`, the note first), every block
/// read so far on the board, and how many the note holds.
struct Walk<'a> {
    path: Vec<String>,
    read_once: &'a mut HashSet<String>,
    count: usize,
}

/// A note's blocks (or a block's), read with their texts' formats, as the
/// note's view renders them from the store. A loop of children is refused
/// rather than followed, as is nesting past [NOTE_DEPTH] and a note of more
/// than `NOTE_BLOCKS_MAX` blocks (a board the server draws, Epo
/// 2026-12-12); a block a second child list names is drawn once, where it
/// is first met.
fn note_blocks<T: ReadTxn>(
    txn: &T,
    root: &MapRef,
    parent: &BTreeMap<String, Value>,
    walk: &mut Walk,
) -> Result<Vec<Block>, Refusal> {
    let mut out = Vec::new();
    for id in children(parent) {
        if walk.path.contains(&id) {
            return Err(bad("a note's blocks hold themselves"));
        }
        if !walk.read_once.insert(id.clone()) {
            continue;
        }
        if walk.path.len() > NOTE_DEPTH {
            return Err(bad(&format!(
                "a note's blocks nest more than {NOTE_DEPTH} deep"
            )));
        }
        walk.count += 1;
        if walk.count > NOTE_BLOCKS_MAX {
            return Err(bad(&format!(
                "a note holds more than {NOTE_BLOCKS_MAX} blocks"
            )));
        }
        let Some(Out::YMap(map)) = root.get(txn, &id) else {
            return Err(bad("a note's block is missing"));
        };
        let stored = map_values(txn, &map);
        let mut props = BTreeMap::new();
        for (key, out) in map.iter(txn) {
            let Some(name) = key.strip_prefix("prop:") else {
                continue;
            };
            let value = match out {
                Out::YText(text) => rich(txn, &text),
                out => value(txn, out),
            };
            props.insert(name.to_owned(), value);
        }
        walk.path.push(id.clone());
        let children = note_blocks(txn, root, &stored, walk)?;
        walk.path.pop();
        out.push(Block {
            flavour: string(&stored, "sys:flavour")
                .unwrap_or_default()
                .to_owned(),
            id,
            props,
            children,
        });
    }
    Ok(out)
}

/// A text's delta with its formats; [Value::Other] when it holds an embed.
fn rich<T: ReadTxn>(txn: &T, text: &TextRef) -> Value {
    let mut runs = Vec::new();
    for diff in text.diff(txn, YChange::identity) {
        let Out::Any(Any::String(run)) = diff.insert else {
            return Value::Other;
        };
        let formats = diff
            .attributes
            .map(|formats| {
                formats
                    .iter()
                    .map(|(name, value)| (name.to_string(), value.clone()))
                    .collect()
            })
            .unwrap_or_default();
        runs.push(Run {
            text: run.to_string(),
            formats,
        });
    }
    Value::Rich(runs)
}

/// The answer area's top left (`boardGeometry.ts` `areaBox`): the page's
/// `prop:area` pair, (0, 0) without one.
fn area(page: &BTreeMap<String, Value>) -> [f64; 2] {
    match page.get("prop:area") {
        Some(Value::Plain(Any::Array(at))) => match at.as_ref() {
            [Any::Number(x), Any::Number(y)] => [*x, *y],
            _ => [0.0, 0.0],
        },
        _ => [0.0, 0.0],
    }
}

/// Each item's holding groups (a group's `children` keys, nearest first) and
/// the locks they pass down.
fn group_items(items: &mut [Item]) {
    let mut parent: HashMap<String, String> = HashMap::new();
    let mut locked_groups = HashSet::new();
    // Ids in order, so a child two groups claim takes the first.
    let mut groups: Vec<&Item> = items
        .iter()
        .filter(|item| matches!(item.kind.as_str(), "group" | "mindmap") && !item.block)
        .collect();
    groups.sort_by(|a, b| a.id.cmp(&b.id));
    for group in groups {
        if group.locked {
            locked_groups.insert(group.id.clone());
        }
        if let Some(Value::Map(held)) = group.get("children") {
            for child in held.keys() {
                parent
                    .entry(child.clone())
                    .or_insert_with(|| group.id.clone());
            }
        }
    }
    for item in items.iter_mut() {
        let mut at = item.id.clone();
        let mut met = HashSet::from([at.clone()]);
        while let Some(up) = parent.get(&at) {
            if !met.insert(up.clone()) {
                break;
            }
            item.groups.push(up.clone());
            at = up.clone();
        }
        item.locked |= item
            .groups
            .iter()
            .any(|group| locked_groups.contains(group));
    }
}

/// The items' z-order: BlockSuite's `compare`, each element's `index` found
/// by its id.
struct Order<'a> {
    items: &'a [Item],
    index: HashMap<&'a str, &'a str>,
}

impl<'a> Order<'a> {
    fn of(items: &'a [Item]) -> Order<'a> {
        // An element's id, as a group names what it holds (the first of
        // two that share one, as `find` met it).
        let mut index = HashMap::new();
        for item in items.iter().filter(|item| !item.block) {
            index.entry(item.id.as_str()).or_insert(item.index.as_str());
        }
        Order { items, index }
    }

    /// A group before what it holds, else the indexes of the outermost
    /// groups that differ (or the items themselves).
    fn compare(&self, a: usize, b: usize) -> Ordering {
        let (a, b) = (&self.items[a], &self.items[b]);
        if b.groups.contains(&a.id) {
            return Ordering::Less;
        }
        if a.groups.contains(&b.id) {
            return Ordering::Greater;
        }
        let shared = a
            .groups
            .iter()
            .rev()
            .zip(b.groups.iter().rev())
            .take_while(|(x, y)| x == y)
            .count();
        let index_of = |item: &'a Item| -> &'a str {
            match item.groups.iter().rev().nth(shared) {
                Some(group) => self
                    .index
                    .get(group.as_str())
                    .copied()
                    .unwrap_or(FIRST_INDEX),
                None => &item.index,
            }
        };
        index_of(a).cmp(index_of(b))
    }
}

/// The layer manager's merge of the sorted blocks and canvas elements:
/// runs of each, a tie going to the run open.
fn layers(order: &Order, blocks: &[usize], canvas: &[usize]) -> Vec<Layer> {
    let mut layers: Vec<Layer> = Vec::new();
    let push = |layers: &mut Vec<Layer>, block: bool, item: usize| match (layers.last_mut(), block)
    {
        (Some(Layer::Blocks(run)), true) | (Some(Layer::Canvas(run)), false) => run.push(item),
        (_, true) => layers.push(Layer::Blocks(vec![item])),
        (_, false) => layers.push(Layer::Canvas(vec![item])),
    };
    let (mut b, mut c) = (0, 0);
    loop {
        match (blocks.get(b), canvas.get(c)) {
            (None, None) => break,
            (Some(&block), None) => {
                push(&mut layers, true, block);
                b += 1;
            }
            (None, Some(&element)) => {
                push(&mut layers, false, element);
                c += 1;
            }
            (Some(&block), Some(&element)) => {
                let takes_block = match order.compare(block, element) {
                    Ordering::Less => true,
                    Ordering::Greater => false,
                    Ordering::Equal => !matches!(layers.last(), Some(Layer::Canvas(_))),
                };
                if takes_block {
                    push(&mut layers, true, block);
                    b += 1;
                } else {
                    push(&mut layers, false, element);
                    c += 1;
                }
            }
        }
    }
    layers
}
