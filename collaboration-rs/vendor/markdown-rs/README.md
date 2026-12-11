# markdown-rs, vendored

The parser of collab's agent markdown import (`crates/notes/src/markdown`,
todo-markdown-rust.md), which is held to the editor's import (remark,
micromark) by the parity corpus (`crates/notes/tests/markdown.rs`).

- **Source**: the crates.io package `markdown` 1.0.0 (sha256
  `a5cab8f2cadc416a82d2e783a1946388b31654d391d1c7d92cc1f03e295b1deb`), the
  same `src/` as github.com/wooorm/markdown-rs at tag 1.0.0 (`1506572`), the
  last release (2025-04-23; no upstream commit since).
- **Plus**: the first six commits of ChristianMurphy's
  `perf/parse-performance` branch (github.com/ChristianMurphy/markdown-rs,
  `1506572..4d7e73d`, `src/` only), his prototype for upstream issue #227
  ("Superlinear parsing"):
  - `cf78ad8` edit map: append edits, apply them in one pass;
  - `2c3d04a` attention: match emphasis with a delimiter stack;
  - `74df430` find Unicode punctuation with a binary search;
  - `f32281b` document: continue containers without rescanning lines;
  - `6db82a4` compile: trees and labels in linear time;
  - `4d7e73d` text: remember failed scans in inline constructs.

  Not taken: his later MDX commits (`918f67c`, `b30eb40`; the import reads
  no MDX) and per-character commits (`7611f6b`, `0f4b8bd`).
- **Licence**: MIT (`license`, the package's file).
- **Left out**: the package's tests, benches, examples, readme and
  dev-dependencies; `Cargo.toml` is rewritten (`publish = false`).

With those commits every input we measured parses in linear time: a
paragraph of 262,144 soft lines took over 6 minutes on 1.0.0 and takes
0.63 s; 65,536 lines of list items or of quotes 5.5 s → about 0.1 s.

## Local changes

1. **Event links boxed** (`event.rs`, `tokenizer.rs` `enter_impl`, the
   direct `Some(Link {..})` in `gfm_table.rs`, `heading_setext.rs` and the
   `edit_map.rs` test). `Event.link` is `Option<Box<Link>>`: only the few
   events with a link pay for one. Inline-dense input makes about 2.5 events
   a byte, so event size is most of the parse's memory.
2. **`u32` points** (`event.rs` `Point`, with `as usize` where an index
   meets a slice, `tokenizer.rs` `push`/`move_to`/`column_start`, and the
   constructs that shift points). With change 1 an event is 32 bytes, not
   80 (a compile-time assertion holds it); `parser::parse` asserts a
   document under 4 GiB.
3. **Subcontent divided by ranges, results built in place**
   (`util/edit_map.rs`, `subtokenize.rs` `divide_events`). `divide_events`
   hands the child's buffer to the edit map once (`share`) and adds a range
   of it per link (`add_range`), instead of splitting off a vector per link
   (a copy, and a vector for each line of a paragraph). `consume` builds the
   result in the largest of the events and the shared buffers, moving runs
   within it (left-moving runs front to back, then right-moving back to
   front) and the rest in, instead of a new vector beside the old one and
   all additions: the events are never held twice. This is the crate's only
   `unsafe` code (upstream has none, and the workspace's `unsafe_code =
   "deny"` does not reach a vendored crate): raw-pointer moves and drops in
   `consume`. It is sound when every event is moved exactly once: old
   events by the cursor over the sorted edits (asserted), each own addition
   by its one edit, and shared events when each buffer's ranges cover it end
   to end without overlap, which `divide_events` does by construction
   (`subtokenize.rs`, consecutive ranges per link). `consume` asserts that
   cover in every build (`shared_ranges_partition`), not only under debug
   assertions, so a broken one panics before any move instead of dropping
   an event twice. Tested against a reference model with random edits and
   shared ranges, and with a range given twice or left out (`edit_map.rs`
   tests, `cargo test -p markdown --lib --release`, in CI).
4. **Container exits at the end through the edit map**
   (`construct/document.rs` `resolve`). They were appended after the map
   sized the events exactly, which doubled the vector's capacity.
5. **ATX heading text as micromark resolves it** (`heading_atx.rs`
   `resolve`, new `text`). Upstream drops a `#` opening the text
   (`### #5 Margin banners` became `5 Margin banners`, upstream #276) and the
   last of `# a # #`. The resolver now skips the indentation (up to three
   spaces), the opening sequence and its whitespace, then trailing
   whitespace, then a closing sequence only when whitespace precedes it or
   it is all that is left, as micromark's `resolveHeadingAtx` does.
6. **A list item ends at its own exit** (`list_item.rs` `list_item_ends`).
   Upstream extends an item's end over a directly following item; when
   unclosed raw text swallowed the line ending (`1. ```\n- x`,
   `- <!-- note\n1. next`), that joined an ordered and an unordered item
   and hit `unreachable!("mismatched ListOrdered / ListUnordered")`
   (upstream #213, #291).
7. **No autolink literal inside a label** (`gfm_autolink_literal.rs`
   `outside_labels`). Upstream links `www.`/`http` text inside link text
   (`[https://a.test](https://a.test)` became a link inside a link);
   micromark-extension-gfm-autolink-literal starts none inside an
   unbalanced label (`previousUnbalanced`). Literals inside unresolved
   brackets (`[www.x.test]`) are linked after the parse by the import's
   port of mdast-util-gfm-autolink-literal
   (`crates/notes/src/markdown/autolink.rs`), as remark-gfm does.
8. **No `mailto:`/`xmpp:` literals** (`gfm_autolink_literal.rs`: every
   email is `GfmAutolinkLiteralEmail`, `peek_protocol` unused). The
   micromark version remark-gfm uses (2.1.0) has no such prefixes.
9. **Characters past U+FFFF are never punctuation** (`util/char.rs`
   `classify`). The table already holds CommonMark 0.31's punctuation and
   symbols (`\p{P}`, `\p{S}`), as micromark's `unicodePunctuation` does, but
   micromark classifies UTF-16 code units, so an emoji beside a delimiter is
   a surrogate there, never punctuation: `**Tip:**💡 use it` stays literal
   in the editor and was bold here. BMP symbols (`✓`, `€`) still count.
10. **The last line meets the end before its laziness is decided**
    (`construct/document.rs` `flow_end`). micromark writes the end of the
    document to the flow with the last line. Unfed, a last line such as `<`,
    `~` or `` ` `` waited inside a construct's attempt, so its lazy
    continuation of a quote's or item's paragraph (`> quote\n<`) was taken
    for a paragraph after the quote.
11. **A construct picked by a line's first byte falls through to tables**
    (`construct/flow.rs` `start`). After a heading, raw flow (fences,
    math), thematic break or MDX start fails, upstream went straight to
    content; micromark tries its `null` constructs, a table among them,
    after the byte's own. So a table head or row starting `*`, `_`, `#`,
    `$`, `` ` ``, `~`, `e`, `i` or `{` without a pipe first
    (`**Name** | **Value**`, `*em* row`) was a paragraph.
12. **A line ending pads inline code and math as a space does**
    (`to_mdast.rs` `on_exit_raw_text`). micromark's `resolveCodeText` strips
    one space or line ending from each side when there is data between;
    upstream stripped spaces only, so `` ` a\n` `` and `$\na\n$` kept their
    padding (`a` in micromark). Change 10 made `>$ |\n$` reach it.
13. **An underline takes a lazy line only when it is text**
    (`construct/document.rs` `underline_may_be_text`, `tokenizer.rs`
    `document_flow_start`). Upstream let any setext underline continue
    lazily, so after a heading in a quote or item the next line stayed
    inside (`>a\n>-\nb`; change 10 added `_`, `` ` ``, `~` and `<` at the
    end, `>e\n>-\n_`); micromark ends the container. An underline is text
    (change 14) when the content above it is definitions alone and it is no
    thematic break: the content's lines since the newest container opened
    are parsed as the content resolver will, when the first starts with `[`
    (`>[a]: b\n>===\nc` keeps `c` in the quote, as micromark does;
    `>>[\n>>=\ne` does not).
14. **An underline with no paragraph above is a thematic break or text**
    (`construct/heading_setext.rs` `resolve`, `is_thematic_break`). Under
    definitions alone or under another heading's underline, micromark never
    takes a line as an underline: `---` is a thematic break there, `-`,
    `--` and `=` lines are paragraph text, and a paragraph's own underline
    below makes them a heading. Upstream turned all of them into text and,
    when that text joined a paragraph that was itself underlined, found the
    paragraph's removed start and panicked ("expected text on stack";
    1.0.0: "Cannot push to non-parent"): `Chapter 1\n===\n---\nSection\n---`,
    `[1]: https://a.test\n---\nSummary\n---`, `Title\n---\n---\nIntro\n---`.
    The text now starts at the sequence (not its indent) and joins a
    paragraph behind block quote prefixes too (`>[a]: b\n> ===\n> c`).
    About 1 in 300 underline-heavy documents panicked; 800,000 seeded ones
    now convert (`crates/notes/tests/markdown.rs`
    `setext_underlines_never_panic` runs 10,000).

## Still upstream's

- The event model: every construct is a span of 32-byte events, all held
  until the tree is built, beside the tree while it is. That sets the
  memory floor: 180–395 MiB of data for the worst 1 MiB sources the
  import's pre-scan lets through (Linux, `RLIMIT_DATA`), 10–15 MiB for the
  largest real pages. Packed columns (todo-markdown-rust.md §6, option D)
  are the follow-up.
- Tabs a container leaves over are kept as text where micromark drops them:
  `>\tq` (`\tq` in the quote, micromark `q`), `-\n\to` (`\to`),
  `1. Step one\n\n\tMore detail.` (`\tMore detail.`), `- item\n\tlazy tab
  line` (`item\n\tlazy…`), and indented code in an item through `\t\t`
  (`- a\n\n\t\tcode`) loses micromark's two padding spaces (`code`, not
  `  code`). Tab-indented code inside fences matches.
- Indented code opening a container right after a paragraph or definition
  is a paragraph here: `x\n-     code`, `x\n>     code in quote`,
  `[1]: x\n>>     ---` (micromark: indented code in the item or quote).
- A lazy HTML line of kind 7 (`<br>`) after a quote's or item's paragraph
  ends the container here: `- a\n<br>\nb` and `> a\n<br>\nb` give a
  paragraph `<br>\nb` after it (micromark keeps `<br>` inside and `b`
  after).
- A lone `-` under a paragraph that follows a container ending in indented
  code, or under the text change 14 makes of an underline below a
  heading, is an empty list item here and a setext underline in micromark:
  `>     code\nabc\n-` (micromark: `abc` a heading), `=\n=\n--\n-`.
- Definitions after an `===` line under definitions: `[a]: b\n===\n[c]:
  d\nx` gives a paragraph `===`, a definition and `x`; micromark one
  paragraph `===\n[c]: d\nx` (a definition cannot follow a paragraph's
  line).
- An image inside an image's alt text: `![![a](u)](v)` gives alt text `u`
  (micromark: `a`).
- A leading U+FEFF: micromark drops it before parsing; here it stays and,
  not being whitespace to `classify`, keeps emphasis on punctuation at the
  start literal (`\u{FEFF}*:*`; `\u{FEFF}*a*` matches). Classifying U+FEFF
  as whitespace, as JavaScript's `\s` does, would fix it.
- Raw HTML of kinds 1-5 left open as a quote's or item's last block, with a
  final line ending: micromark keeps the line ending in its text.
- A line like a table head in a list item (`2) a|:-:|`) followed by a lazy
  HTML line: micromark ends the item there, this parse continues the
  paragraph.
- Junk autolinks (`[a@.c`, `[www.@.o`) and unclosed fences or math in list
  items followed by tab-only lines differ by a link or whitespace.

## Drafts for upstream (not opened)

**Issue: ATX heading drops a leading `#` of its text (#276) and a closing
`#` after text.** `### #5 Margin banners` → heading text `5 Margin
banners`; `# a # #` → `a`. CommonMark (and micromark) give `#5 Margin
banners` and `a #`. Cause: `heading_atx::resolve` treats every
`HeadingAtxSequence` as a marker. Fix: change 5 (PR below).

**Issue: panic "mismatched ListOrdered / ListUnordered" (#213, #291).**
`1. ```\n- x` (or `- <!-- note\n1. next`, `1) <!--\n-`, `1. <pre>\n- x`)
panics in `list_item_ends`. The unclosed raw text eats the line ending, so
the next item starts directly after the previous one's exit and the loop
that extends an item over its successor joins two lists of different
kinds. An item never contains its successor, so the extension can go.

**Issue: autolink literals inside link labels make nested links.**
`[https://a.test](https://a.test)` and `[www.x.com](https://www.x.com)`
give a link inside a link; micromark-extension-gfm-autolink-literal
refuses to start a literal while a label is open. Also: `mailto:` and
`xmpp:` prefixes are recognised, which the current micromark extension
does not do.

**Issue: memory of large documents.** `Event` is 80 bytes, 40 of them
`Option<Link>` that few events use, 32 of them `usize` points; subcontent
is split into a vector per link and every edit map builds a new vector
beside the old one and its additions, so the peak is about 3× the events:
629 MB for a 1 MiB paragraph of `$a$`. Changes 1–4 bring it to 168 MB, the
rest being the tree.

**Issue: emphasis beside a character past U+FFFF, a lazy last line, and
tables after a failed first-byte construct.** `**Tip:**💡 x` is bold here
and literal in micromark (which classifies UTF-16 code units); `> a\n<` at
the end of a document ends the quote here and continues its paragraph in
micromark; `**Name** | **Value**\n--- | ---` is a paragraph here and a table
in micromark. Fixes: changes 9–11.

**Issue: line-ending padding in code text; lazy lines after a setext
heading.** `` ` a\n` `` gives code ` a\n` (micromark `a`); `>a\n>-\nb`
keeps `b` in the quote (micromark puts it after). Fixes: changes 12–13.

**Issue: panic on a setext underline under definitions or another
heading.** `[1]: https://a.test\n---\nSummary\n---`,
`Chapter 1\n===\n---\nSection\n---` and `Title\n---\n---\nIntro\n---`
panic ("Cannot push to non-parent" in 1.0.0). `heading_setext::resolve`
moves an underline with no paragraph above into the following paragraph;
when that paragraph is itself underlined, the search for its start finds
the removed `Paragraph` enter and the heading wraps the wrong events. Also,
micromark never takes such a line as an underline: `---` there is a
thematic break (`[a]: b\n---` is `<hr>` in micromark, a paragraph `---`
here). Fix: change 14.

**PR: "fix ATX heading text, list item ends, autolinks in labels; smaller
events, edits in place"**: changes 1–14 with tests from the inputs above,
on top of #227's branch or rebased onto `main` (change 2 changes the public
`Point`, so upstream may prefer it behind its own PR).
