#![allow(clippy::unwrap_used)] // Tests panic on a broken corpus.
//! Agent markdown through the Rust import against the editor's own import
//! (`convertAgentMarkdown`) on the parity corpus: `fixtures/markdown/
//! results.json.gz`, the JS import's answers written by `pnpm run
//! gen:markdown-parity` (synthetic sources of every construct, hostile ones
//! the pre-scan lets through, and real repository pages). Every answer is
//! the same JSON, key order included, but for the errors whose wording comes
//! from another parser ([REWORDED]). Element ids are random on both sides
//! and compared by first occurrence.

use std::collections::HashMap;
use std::io::Read;
use std::time::Instant;

use notes::markdown::{MAX_INPUT_BYTES, MarkdownError, convert};
use notes::prescan;
use serde_json::Value;

/// Errors the JS import words through a parser the Rust import does not
/// share (yaml, `JSON.parse`, zod): the same error up to the parser's own
/// message (the prefix here), which differs.
const REWORDED: &[(&str, &str)] = &[
    ("bad quiz yaml", "fence 1 (quiz) is not YAML: "),
    (
        "quiz duplicate keys",
        "fence 1 (quiz) is not YAML: Map keys must be unique",
    ),
    (
        "quiz two documents",
        "fence 1 (quiz) is not YAML: Source contains multiple documents; please use YAML.parseAllDocuments()",
    ),
    ("cards not yaml", "fence 1 (flashcards) is not YAML: "),
    ("html embed not yaml", "An html-embed fence is not YAML: "),
    ("chart not json", ""),
    ("chart invalid", ""),
];

/// Sources the JS import takes that the Rust import refuses: the
/// pre-scan's nesting past 32 on a line (`notes::prescan`), the parsed
/// tree's depth (128), and inline nodes past a note's 10,000 (which the
/// server refuses after the JS import).
const REFUSED: &[(&str, &str)] = &[
    (
        "lists and quotes alternate",
        "markdown line 1 nests more than 32 lists",
    ),
    ("emphasis nesting", "markdown nests more than 128 levels"),
    ("big paragraph", "markdown makes at least 15000 nodes"),
];

fn cases() -> Vec<Value> {
    let path = format!(
        "{}/fixtures/markdown/results.json.gz",
        env!("CARGO_MANIFEST_DIR")
    );
    let mut text = String::new();
    flate2::read::GzDecoder::new(std::fs::File::open(path).unwrap())
        .read_to_string(&mut text)
        .unwrap();
    serde_json::from_str::<Vec<Value>>(&text).unwrap()
}

/// Block ids as `uid` makes them, counted.
fn ids() -> impl FnMut(&str) -> String {
    let mut next = 0;
    move |prefix| {
        next += 1;
        format!("{prefix}_{next}")
    }
}

/// Element ids renamed by first occurrence in document order, as the
/// generator renames them.
fn normalize(nodes: &mut [Value], ids: &mut HashMap<String, String>) {
    for node in nodes {
        let Some(map) = node.as_object_mut() else {
            continue;
        };
        if !map.get("children").is_some_and(Value::is_array) {
            continue;
        }
        if let Some(Value::String(id)) = map.get_mut("id") {
            let next = format!("id{}", ids.len());
            *id = ids.entry(id.clone()).or_insert(next).clone();
        }
        if let Some(Value::Array(children)) = map.get_mut("children") {
            normalize(children, ids);
        }
    }
}

fn answer(source: &str) -> Value {
    match convert(source, &mut ids()) {
        Ok(converted) => {
            let mut value = serde_json::to_value(converted).unwrap();
            normalize(
                value["document"]["value"].as_array_mut().unwrap(),
                &mut HashMap::new(),
            );
            value
        }
        Err(error) => serde_json::json!({ "error": error.to_string() }),
    }
}

#[test]
fn markdown_matches_the_editors_import() {
    let cases = cases();
    let mut failures = Vec::new();
    let started = Instant::now();
    let mut bytes = 0;
    for case in &cases {
        let name = case["name"].as_str().unwrap();
        let source = case["source"].as_str().unwrap();
        bytes += source.len();
        let expected = &case["result"];
        let ours = answer(source);
        if let Some((_, says)) = REFUSED.iter().find(|(refused, _)| *refused == name) {
            if !ours["error"]
                .as_str()
                .is_some_and(|error| error.starts_with(says))
            {
                failures.push(format!("{name}: not refused as {says:?}: {ours}"));
            }
            continue;
        }
        if let Some((_, prefix)) = REWORDED.iter().find(|(reworded, _)| *reworded == name) {
            let theirs = expected["error"].as_str().unwrap_or_default();
            let mine = ours["error"].as_str().unwrap_or_default();
            if !(theirs.starts_with(prefix) && mine.starts_with(prefix) && !mine.is_empty()) {
                failures.push(format!("{name}: error {mine:?}, JS {theirs:?}"));
            }
            continue;
        }
        let (ours, expected) = (ours.to_string(), expected.to_string());
        if ours != expected {
            let at = ours
                .bytes()
                .zip(expected.bytes())
                .position(|(a, b)| a != b)
                .unwrap_or(ours.len().min(expected.len()));
            let from = at.saturating_sub(150);
            let window = |text: &str| {
                let start = (from..=at)
                    .find(|i| text.is_char_boundary(*i))
                    .unwrap_or(at);
                let end = (start + 400).min(text.len());
                let end = (end..=text.len())
                    .find(|i| text.is_char_boundary(*i))
                    .unwrap();
                text[start..end].to_owned()
            };
            failures.push(format!(
                "{name} (at byte {at}):\n  rust {}\n  js   {}",
                window(&ours),
                window(&expected)
            ));
        }
    }
    eprintln!(
        "markdown parity: {} sources, {bytes} bytes, converted in {:?}",
        cases.len(),
        started.elapsed()
    );
    assert!(
        failures.is_empty(),
        "{} of {} differ:\n{}",
        failures.len(),
        cases.len(),
        failures.join("\n")
    );
}

fn strip_ids(value: &mut Value) {
    match value {
        Value::Object(map) => {
            map.remove("id");
            map.values_mut().for_each(strip_ids);
        }
        Value::Array(items) => items.iter_mut().for_each(strip_ids),
        _ => {}
    }
}

/// Images in agent markdown (notes keep assets only, Epo 2026-10-10): a
/// library figure stays an image whose assetId names it until Go stores it
/// as the note's own asset; any other image becomes a paragraph holding a
/// link, its URL cleared when it is not a valid link. The store takes the
/// note.
#[test]
fn agent_images_keep_figures_and_link_the_rest() {
    let source = [
        "![A leaf](figure:fig_1)",
        "![Tangent figure](https://cdn.example/t.png)",
        "![dot](data:image/png;base64,iVBORw0KGgo=) and ![x](javascript:alert(1))",
        "- ![i](diagram.png)",
        "> ![q](https://x.test/q.png)",
    ]
    .join("\n\n");
    let converted = convert(&source, &mut ids()).unwrap();
    notes::material::assert_canonical(&converted.document.value, "note").unwrap();
    let mut value = serde_json::to_value(&converted.document.value).unwrap();
    strip_ids(&mut value);
    assert_eq!(
        value[0],
        serde_json::json!({
            "assetId": "figure:fig_1",
            "caption": [{ "text": "A leaf" }],
            "children": [{ "text": "" }],
            "type": "img",
        })
    );
    let text = value.to_string();
    assert_eq!(text.matches(r#""type":"img""#).count(), 1, "{text}");
    assert!(!text.contains(r#""url":"data:"#), "{text}");
    assert!(!text.contains(r#""url":"javascript:"#), "{text}");
}

/// A ```table-view fence (an MCP note write, Epo 2026-12-05) and a ```graph
/// fence become the blocks their JSON describes, which the store takes.
#[test]
fn table_view_and_graph_fences_become_their_blocks() {
    let table = serde_json::json!({
        "title": "Reading list",
        "columns": [
            { "id": "book", "name": "Book", "kind": "title" },
            { "id": "pages", "name": "Pages", "kind": "number" },
        ],
        "rows": [{ "id": "r1", "book": "Dune", "pages": 412 }],
        "views": [{ "id": "table", "name": "All", "kind": "table" }],
    });
    let graph = serde_json::json!({
        "type": "graph", "width": 480, "height": 320, "description": "y = x²",
        "board": { "bbox": [-4, 9, 4, -1], "axis": true, "grid": true },
        "elements": [
            { "id": "f", "type": "expression", "latex": "y=x^{2}" },
            { "id": "A", "type": "point", "coords": [1, 1], "name": "A" },
        ],
    });
    let source = format!("# Books\n\n```table-view\n{table}\n```\n\n```graph\n{graph}\n```\n");
    let converted = convert(&source, &mut ids()).unwrap();
    notes::material::assert_canonical(&converted.document.value, "note").unwrap();
    let value = &converted.document.value;
    assert_eq!(value[1]["type"], "table_view");
    assert_eq!(value[1]["block"], table);
    assert_eq!(value[2]["type"], "graph");
    assert_eq!(value[2]["block"], graph);
}

#[test]
fn input_past_the_limit_is_refused() {
    let too_large = "a".repeat(MAX_INPUT_BYTES + 1);
    assert!(matches!(
        convert(&too_large, &mut ids()),
        Err(MarkdownError::TooLarge { bytes }) if bytes == MAX_INPUT_BYTES + 1
    ));
    convert(&"a".repeat(MAX_INPUT_BYTES), &mut ids()).unwrap();
    // A multi-byte character ending exactly at the limit.
    let edge = format!("{}é", "a".repeat(MAX_INPUT_BYTES - 2));
    convert(&edge, &mut ids()).unwrap();
}

/// The review's pathological sources fail in the pre-scan (a linear scan),
/// before the parse.
#[test]
fn the_prescan_refuses_pathological_sources_at_once() {
    let mb = 1_000_000;
    let cases = [
        ("200k quote markers", ">".repeat(200_000) + " x", "quotes"),
        (
            "800 KB wide table",
            format!("|{}\n|{}\n", "a|".repeat(200_000), "-|".repeat(200_000)),
            "nodes",
        ),
        (
            "a row of 1M empty cells",
            format!("|a|\n|-|\n{}", "|".repeat(mb)),
            "nodes",
        ),
        (
            "500k rows without pipes",
            format!("a|b\n-|-\n{}", "a\n".repeat(mb / 2)),
            "nodes",
        ),
        ("100k fences", "```\na\n```\n".repeat(mb / 10), "nodes"),
        ("250k rules", "***\n".repeat(mb / 4), "nodes"),
        ("1M open brackets", "[".repeat(mb), "link brackets"),
        ("250k headings", "# h\n".repeat(mb / 4), "nodes"),
        ("333k emphasis openers", "*a ".repeat(mb / 3), "emphasis"),
    ];
    for (name, source, says) in cases {
        let refused = prescan::prescan(&source).unwrap_err();
        assert!(refused.contains(says), "{name}: {refused}");
        assert!(
            matches!(convert(&source, &mut ids()), Err(MarkdownError::Invalid(m)) if m == refused),
            "{name}"
        );
    }
    // Just under each limit passes the scan.
    for source in [
        format!("{} x", ">".repeat(16)),
        "# h\n".repeat(5_000),
        "[".repeat(10_000),
        format!("{}\n", "a|".repeat(1_000))
            + &format!("{}\n", "-|".repeat(1_000))
            + &"x|".repeat(1_000).repeat(2),
    ] {
        prescan::prescan(&source).unwrap();
    }
    // Raw HTML blocks of types 1-5 run to their end marker and the import
    // keeps them as one text, so what they hold is not counted (notes
    // REVIEW2 S5): many blank-separated lines, or a line of quote markers.
    let lines = |n: usize| (0..n).map(|i| format!("line {i}\n\n")).collect::<String>();
    for source in [
        format!("<pre>\n{}</pre>\n", lines(5_001)),
        format!("<pre>\n{} x\n</pre>\n", ">".repeat(20)),
        format!("<!--\n{} x\n-->\n", ">".repeat(20)),
        format!("<script>\n{}</script>\n", lines(5_001)),
        format!("<?php\n{} x\n?>\n", ">".repeat(20)),
        format!("<![CDATA[\n{} x\n]]>\n", ">".repeat(20)),
    ] {
        prescan::prescan(&source).unwrap_or_else(|refused| panic!("{refused}"));
    }
    // A closed block does not hide what follows it.
    let after = format!("<pre>x</pre>\n{} x", ">".repeat(20));
    assert!(prescan::prescan(&after).unwrap_err().contains("quotes"));
    // Types 6-7 (a block tag, a lone complete tag) run to a blank line.
    for source in [
        format!("<div>\n{} x\n</div>\n", ">".repeat(20)),
        format!("<DIV class=\"a\">\n{} x\n", ">".repeat(20)),
        format!("<custom-tag>\n{} x\n", ">".repeat(20)),
    ] {
        prescan::prescan(&source).unwrap_or_else(|refused| panic!("{refused}"));
    }
    let after_blank = format!("<div>\n\n{} x", ">".repeat(20));
    assert!(
        prescan::prescan(&after_blank)
            .unwrap_err()
            .contains("quotes")
    );
}

fn refused(source: &str) -> String {
    match convert(source, &mut ids()) {
        Err(MarkdownError::Invalid(message)) => message,
        other => panic!("{other:?}"),
    }
}

/// The scan bounds what the parse holds, on every line, code and HTML
/// included: what a line nests (lists, quotes and footnotes, two columns of
/// indentation as one level, a lone CR ending a line as it does for the
/// parse) and the list items and footnotes a source opens. Each takes its
/// limit and refuses one past it. Emphasis delimiters and link brackets are
/// no longer counted past Epo's 10,000 a paragraph (Epo 2026-12-11): the
/// 2026-12-11 review's false refusals pass.
#[test]
fn the_prescan_bounds_the_parse() {
    let lists = |n: usize| format!("{}x", "- ".repeat(n));
    let indented = |n: usize| {
        (0..n)
            .map(|i| format!("{}- x\n", "  ".repeat(i)))
            .collect::<String>()
    };
    let marks = |paragraphs: usize| vec!["*a* ".repeat(500); paragraphs].join("\n\n");
    let brackets = |paragraphs: usize| vec!["[a]".repeat(5_000); paragraphs].join("\n\n");
    let table = (0..300)
        .map(|row| format!("| **term_{row}** | *meaning {row}* |\n"))
        .collect::<String>();
    for source in [
        lists(32),
        format!("- {}x", "> - ".repeat(15)),
        indented(32),
        format!("{}x", "[^a]: ".repeat(32)),
        format!("```yaml\n{}- deep\n```", " ".repeat(60)),
        "- - - - x\n".repeat(2_500),
        marks(21),
        brackets(3),
        format!("{}*a*", "*a* ".repeat(500)),
        format!("| a | b |\n|---|---|\n{table}"),
        format!("```c\n{}\n```", "*p ".repeat(1_001)),
    ] {
        prescan::prescan(&source).unwrap_or_else(|refused| panic!("{refused}"));
    }
    let cr = (1..=33).map(lists).collect::<Vec<_>>().join("\r");
    for (source, says) in [
        (
            lists(33),
            "line 1 nests more than 32 lists, quotes or footnotes",
        ),
        (
            format!("- {}x", "> - ".repeat(16)),
            "line 1 nests more than 32",
        ),
        (indented(33), "line 33 nests more than 32"),
        (
            format!("{}x", "[^a]: ".repeat(33)),
            "line 1 nests more than 32",
        ),
        (
            format!("```yaml\n{}- deep\n```", " ".repeat(64)),
            "line 2 nests more than 32",
        ),
        (cr, "line 1 nests more than 32"),
        (
            "- - - - x\n".repeat(2_500) + "- x",
            "more than 10000 list items and footnotes by line 2501",
        ),
    ] {
        let refused = prescan::prescan(&source).unwrap_err();
        assert!(refused.contains(says), "{says}: {refused}");
    }
}

/// Emphasis nesting past the tree's depth limit (within the pre-scan's
/// bounds) is refused before the rules recurse; just under it converts on a
/// 2 MiB thread, a quarter of the conversion child's main thread.
#[test]
fn deep_trees_are_refused_before_the_rules() {
    let nested = |levels: usize| format!("{}x{}", "*a ".repeat(levels), " a*".repeat(levels));
    let small_stack = |source: String| {
        std::thread::Builder::new()
            .stack_size(2 << 20)
            .spawn(move || {
                convert(&source, &mut ids())
                    .map(|_| ())
                    .map_err(|e| e.to_string())
            })
            .unwrap()
            .join()
            .unwrap()
    };
    prescan::prescan(&nested(500)).unwrap();
    assert!(
        small_stack(nested(500))
            .unwrap_err()
            .starts_with("markdown nests more than 128 levels"),
        "500 levels"
    );
    small_stack(nested(120)).unwrap();
}

/// Output nesting past what serde_json read back of the JS import's answer
/// (a quiz fence's YAML nesting 130 lists) is invalid input naming the depth
/// limit.
#[test]
fn deep_output_is_invalid_input() {
    let source = format!(
        "```quiz\nquestions: {}1{}\n```",
        "[".repeat(130),
        "]".repeat(130)
    );
    assert_eq!(
        refused(&source),
        "the converted note or a fence in it nests more than 127 levels of JSON"
    );
}

/// Setext underlines beside definitions, headings, rules and containers
/// (the 2026-12-11 final review: markdown-rs 1.0.0 panicked on
/// `[1]: x\n---\nS\n---`, about 1 in 300 such documents): 10,000 seeded
/// ones convert or refuse, never panic.
#[test]
fn setext_underlines_never_panic() {
    const UNDERLINES: &[&str] = &[
        "=", "==", "===", "-", "--", "---", "-------", "  ---", "   ===", "---  ", "\t---",
        "    ---",
    ];
    const OTHERS: &[&str] = &[
        "[a]: b",
        "[1]: https://a.test",
        "[c]:d",
        "[^a]: note",
        "a",
        "Title",
        "*em*",
        "a | b",
        "<b>",
        "```",
        "- a",
        "1. a",
        "[a]",
        "_",
        "",
    ];
    const PREFIXES: &[&str] = &["> ", ">", "- ", "  ", "1. ", ">> ", "   ", "    "];
    let mut state: u64 = 0x2026_1211;
    let mut pick = |n: usize| {
        state ^= state << 13;
        state ^= state >> 7;
        state ^= state << 17;
        (state % n as u64) as usize
    };
    for _ in 0..10_000 {
        let lines = 2 + pick(8);
        let mut source = String::new();
        for line in 0..lines {
            if line > 0 {
                source.push('\n');
            }
            if pick(5) < 2 {
                source.push_str(PREFIXES[pick(PREFIXES.len())]);
            }
            source.push_str(if pick(2) == 0 {
                UNDERLINES[pick(UNDERLINES.len())]
            } else {
                OTHERS[pick(OTHERS.len())]
            });
        }
        let _ = convert(&source, &mut ids());
    }
}

#[test]
fn film_fence_links_an_uploaded_file() {
    let converted = convert(
        r#"```film
{"fileId":"f_wave","transparent":true,"hideControls":false}
```"#,
        &mut ids(),
    )
    .unwrap();
    notes::material::assert_canonical(&converted.document.value, "note").unwrap();
    let block = &converted.document.value[0];
    assert_eq!(block["type"], "film");
    assert_eq!(block["fileId"], "f_wave");
    assert_eq!(block["transparent"], true);
    assert_eq!(block["hideControls"], false);
}
