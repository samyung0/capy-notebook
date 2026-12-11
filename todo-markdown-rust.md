# Agent markdown in Rust, V8 out of collab

Epo 2026-12-11 (`human/frontend/plate-editor.md`, last entry): the agent
markdown import is ported to Rust (markdown-rs for the parse, Plate's per-node
rules and ours ported), held to the editor's import by a parity corpus; collab
drops V8 once parity holds. Supersedes the 2026-10-07/08 V8 decisions.

Status: built on `claude/epic-robinson-d80644`, not committed, for review.
Parity holds (below); V8 is removed. Reviewed 2026-12-11 (§9): the parser's
causes fixed in a vendored markdown-rs, each conversion in a child process
(Epo: decision 1 B, decision 2 A). Rechecked the same day (§9, second
review): its findings fixed, and Epo's limits of 15 children at 32 MiB built
(§8, §10 decision 5).

## 1. What the JS import does (the inventory ported)

`convertAgentMarkdown` (`src/features/notes/markdownConvert.ts`):

- **remark** (`markdownImport.ts`, `PLAIN`): remark-gfm 4.0.1 (tables, task
  lists, `~one~` strikethrough, autolink literals, footnotes), remark-math
  6.0.0 (`$x$`, `$$…$$`), remark-emoji 5.0.2 (defaults: no padding, no
  emoticons, not accessible); remark-mdx dropped (`withoutMdx`), no
  frontmatter, no mention.
- **Plate's deserializer rules** (`@platejs/markdown` 53.3.3) for the nodes
  `StaticMaterialKit` holds: text (one leading newline dropped), paragraph
  (images split out as blocks, `​` emptied, a trailing newline text
  dropped), h1–h6, thematic break, blockquote (inline runs grouped into
  paragraphs), lists as indent lists (`listStyleType`, `listStart`,
  `listRestartPolite`, sticky `todo` after a checked item, nested lists one
  indent deeper, other blocks in an item indented), math and inline math,
  html (text, `<br />` a newline, alone an empty paragraph), emphasis, strong
  and delete as marks, inline code, break, link (title dropped), image,
  tables (first row `th`), and references and definitions dropped.
- **Ours**: `noteMarkdownPlugin` (`code_block`: embed fences to blocks,
  footnote references and definitions as text), `customBlockNode` (quiz and
  flashcards references with `pending`, chart/plot/graph through
  `questionBlockSchema` with zod's key order and trims, html-embed YAML,
  mermaid, table-view), `agentImages`, `clampIndents`,
  `createMaterialDocument` (ids, then `assertWritable`), `sanitizeLinks`
  (`encodeUrlIfNeeded`, `validateUrl`, `isUrl`), the html-embed fence count,
  and `parseEmbeddedFence` for the drafts.

## 2. Crates

| Crate | Version | Licence | Upkeep | For |
|---|---|---|---|---|
| `markdown` (markdown-rs) | 1.0.0, vendored (`collaboration-rs/vendor/markdown-rs`) | MIT | wooorm, micromark's author; no release since 2025-04; one dependency (`unicode-id`) | the parse to mdast |
| `saphyr-parser` | 0.4.1 | MIT OR Apache-2.0 | the saphyr project (yaml-rust's successor); `arraydeque`, `thiserror` | fence YAML as events |

The emoji table is emojilib 2.4.0 (MIT), the names node-emoji gives
remark-emoji, generated into `crates/notes/src/markdown/emoji_names.rs`
(1,570 names).

markdown-rs's mdast is remark's on the corpus, with one difference matched
in our code (micromark reads U+0000 as U+FFFD) and four fixed in the vendored
copy (§9). Vendored: 1.0.0 plus the first six commits of upstream issue
#227's linear-time branch and six local changes, each with its reason in
`vendor/markdown-rs/README.md` (with drafts for upstream, not opened).

## 3. Design

`crates/notes/src/markdown.rs` (`convert(source, ids)`) and its modules:
`rules.rs` (Plate's rules and ours on mdast), `fences.rs` (embed fences,
drafts, zod's output shape), `yaml.rs` (saphyr events read as eemeli/yaml's
`YAML.parse`: core schema, unique keys, one document, yaml's alias count),
`json.rs` (`JSON.parse` numbers and JS key order), `links.rs`, `document.rs`
(ids and the write check, from the embed catalog), `emoji.rs`. Block ids come
from the caller: the server makes `{prefix}_{11 base-36}`, the editor's `uid`
shape. Route, request and answers are unchanged (`/internal/markdown/convert`).

## 4. Parity corpus

`crates/notes/fixtures/markdown/`: `results.json.gz`, the JS import's answer
to 147 sources (106 synthetic: every node, mark, fence, URL rule, emoji form,
MDX block Plate writes, every graph element, hostile input, both reviews'
inputs; 41 repository pages frozen from the old Node corpus in
`documents.json.gz`). `pnpm run gen:markdown-parity`
(`scripts/markdown-parity.ts`, `src/features/notes/markdownParity.testing.ts`)
writes it and `emoji_names.rs`; `markdownParity.test.ts` fails when either is
stale; `crates/notes/tests/markdown.rs` compares JSON text, key order
included, ids renamed by first occurrence. The every-element graph is JSON
text, so the formatter cannot sort its keys (finding 9).

Result: 137 identical; 7 the same error up to another parser's message
(`REWORDED`: YAML, `JSON.parse`, zod; decision 2 A keeps ours); 3 refused
(`REFUSED`): line nesting past 32, tree depth past 128, and inline nodes
past a note's 10,000 (the server refuses that document after the JS
import). The review's sets against JS: headings 11/11, list panics 7/7,
autolinks 8/8 and 22/22, its own 110 101/110 (7 wordings, YAML
`"\ud83d\ude00"` escapes refused by saphyr, `>\tq` keeping its tab), the
combined review's 180 line-ending variants 168/180 (each difference listed
here or in the vendor README, and one more, documented, not fixed: a quiz
or flashcards fence with bare-CR line endings, which yaml refuses, "Nested
mappings are not allowed in compact mappings", and saphyr reads as YAML
1.2's line breaks, creating the set),
realistic 22/23 (§5), repository pages 378/380 (Epo's node limit), 24,000
fuzz inputs with no panic in release and debug builds (same answers). C
(§6) changed no answer.

## 5. Limits

Kept: input over 1 MiB, and the pre-scan's note limits (Epo 2026-10-08: 16
quotes, 10,000 nodes, 10,000 brackets and runs a paragraph). Added by the
port, counted on every line, code and HTML included:

| Bound | Limit | Without it (1 MiB worst, 2026-12-11) |
|---|---:|---|
| lists, quotes, footnotes nested on a line (indent ÷ 2 counts) | 32 | 0.86 s, 1,033 MB (`- - - …`) |
| list items and footnote definitions | 10,000 | 131,072 definitions convert to as many blocks, 1.3 s, 430 MB |
| parsed tree depth | 128 | the rules' recursion |
| inline nodes past a note's 10,000 | 10,000 | a 1.8 KB-a-node document |

Dropped (Epo 2026-12-11): 1,000 emphasis delimiters between blank lines,
20,000 in all, 20,000 link brackets. With the parse linear they bounded no
time, and sources inside every bound reached as much memory.

Fixed in the node count (second review, N4): a table row counted its
header's cells, and a row with no pipe ended the scan's table, so
`|a|\n|-|\n` and a row of 1M pipes (1.5 GB) or 500k rows of plain text
(1.34 GB) passed. A row now counts every cell it holds (`|` alone, or no
pipe, is one), the table running to a blank line, a quote change or a line
that starts another block, as micromark's does. Fences and thematic breaks
counted their block but never checked the total (100k fences, 263 MiB).

The realistic set (the review's 23 pages JS converts in 4–94 ms) now loses
one: a YAML block nested 36 levels inside a code fence, refused by the
32-a-line nesting count, which counts code too (a block the scan misreads
must hide nothing). The six tables and lists the 1,000-delimiter count
refused convert.

## 6. Measurements (2026-12-11, release)

C (Epo 2026-12-11, decision 1 below): `u32` points (an event of 32 bytes,
48 before) and subcontent divided by ranges, every edit map building its
result in place (vendor README changes 2–4).

The review's 1 MiB inputs, Mac (allocator-live peak / RSS), and the data
cap each needs on Linux (`RLIMIT_DATA`, glibc set as collab's compose sets
it, bisected to the MiB):

| Input | Review (1.0.0) | Before C | After C | Linux cap needed |
|---|---|---|---|---|
| `$a$ ` repeated | 1.4 s, 1.14 GB | 0.22 s, 252 / 342 MB | 0.17 s, 168 / 182 MB | 174 MiB |
| `` `a` `` repeated | 1.0 s, 993 MB | 252 / 342 MB | 168 / 182 MB | — |
| `\!` repeated | 0.2 s, 725 MB | 302 / 294 MB | 134 / 102 MB | 130 MiB |
| `<b>` repeated | 0.6 s, 574 MB | 150 / 198 MB | 136 / 163 MB | — |
| `*a `×120, `\!`…, ` a*`×120 | 1.1 s, 963 MB | 352 / 294 MB | 134 / 103 MB | — |
| 300-row table, 1.6 KB cells | 0.25 s, 544 MB | 198 / 233 MB | 184 / 158 MB | — |
| 1 MiB of `a` lines (one paragraph) | 370 s, 612 MB | 0.65 s, 377 / 500 MB | 0.52 s, 252 / 444 MB | 270 MiB |
| 1 MiB of `a\` lines (hard breaks) | 144 s, 1.28 GB | 354 / 669 MB | 268 / 413 MB | — |
| list or quote lines × 65,536 | 3.6 s | 78–110 / 101–127 MB | 60 / 67 MB | — |
| `> > > > x` × 104,857 lines | — | 434 / 622 MB | 182 / 173 MB | 177 MiB |
| YAML, 130,000 keys (block / flow) | 23.3 s / 54.6 s | 86–102 / 120 MB | 55–102 / 73–119 MB | — |
| YAML alias chain, 94 KB | 523 MB | refused at once | refused at once | — |

So every hostile 1 MiB source above stops at the 32 MiB cap ("stopped at
the 32 MiB memory limit; send the markdown in smaller parts"), as it
should. The worst sources known inside every bound (Linux cap needed, after
the second review's fixes): paragraphs of emphasis each just under the
10,000-mark count, 395 MiB; hard breaks 287 MiB; one 262,144-line paragraph
or lazy quote 270 MiB; indented code 260 MiB; 252 MiB and 181 MiB for
emphasis past the depth limit; image runs 188 MiB; a 1 MiB table of wide
cells 180 MiB; nested quotes 177 MiB. So 180–395 MiB, which the cap refuses.

Real pages:

| Input | V8 (second run) | Before C (live / RSS) | After C | Linux cap needed (VmHWM) |
|---|---|---|---|---|
| test-catalog.md, 554 KB (tables) | 248 ms, 198 MB | 23 / 64 MB | 8.7 MB, 39 ms | 10 MiB (13 MB) |
| bench page, 956 KB | 321 ms, 164 MB | 8.9 / 27 MB | — | 12 MiB (15 MB) |
| a 4,999-item list (realistic set) | — | 13.7 MB | 13.7 MB | 15 MiB (18 MB) |
| largest repository page (mcp.md, 131 KB) | — | — | — | 5 MiB (9 MB) |
| corpus, 133 sources | — | at most 23 MB, 371 ms in all | at most 8.7 MB, 251 ms | — |
| 380 repository pages | — | at most 6.7 MB | at most 6.7 MB, 0.8 s in all | — |

Rechecked on Linux after the second review's fixes, at the 32 MiB cap
(`rust:1.98-bookworm`, production's `MALLOC_*`, bisected): the 1 MiB quiz
and the 4,999-item list 15 MiB (VmHWM 16–18 MB), 1 MiB of prose 14 MiB, the
bench page 12 MiB, test-catalog and 1,500 items with links 10 MiB, the 1 MiB
code fence 10 MiB, display math 8 MiB, the largest repository page 5 MiB,
the other realistic pages 1–5 MiB; all convert at 32 MiB.

The largest real page needs 15 MiB of the 32 MiB cap. The release child
itself (`capy-collaboration markdown`, macOS RSS, whose allocator keeps
more resident than glibc's): a small note 8.7 MB in under 10 ms,
test-catalog 32.5 MB, the bench page 30.7 MB, the 4,999-item list 35 MB.

Server binary: 77.8 MB as built without V8 (151.2 MB with), 57.3 MB
stripped.

### What sets the memory floor now

Every event is held until the tree is built, and beside the tree while it
is: for `$a$` 84 MB of events and 80 MB of tree. The follow-up after
shipping (Epo: "we can continue rewriting later on after we ship this"):

**D. Events as packed columns.** About 12 bytes an event (kind and name, a
`u32` index; line and column found from the bytes when the tree needs
them), links in a side table, and events dropped as the tree takes them.
Every construct and the compiler read events, so it is a rewrite of
markdown-rs's core (much of its 43,600 lines). Estimate: events
60% smaller; the worst 1 MiB sources at 50–110 MiB (the tree then
dominates: 80 MB for `$a$`), real pages a few MiB.

## 7. Removed

`v8` and `deno_core_icudata` (and their tree: bindgen, clang-sys, paste,
whose `deny.toml` exception went); `crates/notes/markdown` (the bundle
package), its `pnpm-workspace.yaml` entry and lockfile importer; the
Dockerfile's node build stage, bundle copy and `COLLABORATION_MARKDOWN_BUNDLE`;
CI's rusty-v8 cache and bundle build; `test:collaboration`'s bundle build;
the server's `markdown_bundle` config and its V8 converter (`App.markdown`
is now the child processes'); the old corpus's markdown family. Kept:
`markdownConvert.ts` (paste, `.md` preview) and the generator.

## 8. Child process (Epo 2026-12-11, decision 1 B)

`crates/server/src/markdown.rs`. Each conversion is `capy-collaboration
markdown`, spawned per conversion (the Office engine pool keeps processes and
their memory, so it does not fit). One child converts all of a write's
markdown (Epo 2026-12-11, "sure recommended": one slot wait, one deadline
and one cap an edit): Go sends every `insert_markdown` and `replace_block`
of an edit in one request (`{"markdown": [...]}`, at the first one the edit
reaches), the child reads them as a JSON array on stdin and writes their
answers in order as a JSON array on stdout (exit 0), each the converted
document or `{"refused": message}`, which fails that command with the same
text as when each converted alone. At most
`COLLABORATION_MARKDOWN_PROCESSES` run. A conversion waits up to
`COLLABORATION_MARKDOWN_WAIT_MS` for a slot, then is refused busy; once
started it has its whole `COLLABORATION_MARKDOWN_DEADLINE_MS`, so "stopped
after" always means the markdown itself (Epo 2026-12-11, "Yes, both"; it was
one deadline counting the wait, as V8's). Past the deadline or when the
request is dropped the child is killed; a request dropped while it waits
leaves the queue. A command's markdown past the import's 1 MiB is refused
before it waits ("markdown is N bytes, over the 1048576-byte limit"; each
command's, decision 8: the child's cap guards the edit's total). The worst
case is 5 + 10 s an edit, under Go's 20 s (timeouts below). The child gets none of collab's environment
(`DATABASE_URL`, `COLLABORATION_SECRET`, …) but `MALLOC_*` and its cap, as
the Office engines (final review). On Linux the child's data is capped
(`RLIMIT_DATA` = `COLLABORATION_MARKDOWN_MEMORY_LIMIT_BYTES`), it runs at
nice 19, the lowest CPU priority, so a burst leaves live editing smooth
(the third review: 15 children at nice 10 left a server busy on two cores
46% of them, at nice 19 91%), and it is at `oom_score_adj` 1000. A child
that cannot apply all three (or has no cap) converts nothing: it exits 3
with the reason, answered as a failed conversion (final review; checked as
`nobody` under a non-dumpable parent in Docker: all three apply). After
them it takes the Office engines' sandbox (`sources::engine::sandbox::
restrict`, the combined review): Landlock (no file but its own `/proc`
entries, no TCP), seccomp (no other socket, process or exec),
no_new_privs, 64 descriptors, no core file; not their parent-death signal,
which fires when the thread that spawned the process exits, as a tokio
worker may (the server kills its children; they end with its container).
A child that cannot take it also exits 3. All four values are required, no
default. Answers:

- converted: 200 with the child's JSON;
- a command refused (a fence, a limit): 200, its answer `{"refused": …}`;
- the whole refused (a command past 1 MiB): 400 `invalid_input`, the
  message as is;
- no slot free within the wait (never started): memory admission's
  busy refusal, 503 `collaboration_busy` "collaboration server busy;
  nothing was applied" (`edits::MEMORY_BUSY`, todo-collab-memory.md
  rule 3), logged at info (second review, N3);
- past the deadline once started: 400 "markdown conversion stopped after
  10 s";
- past the cap (Rust's allocation failure): 400 "markdown conversion
  stopped at the 32 MiB memory limit; send the markdown in smaller parts";
- anything else (a crash, a spawn error, limits not applied, an answer
  that does not parse or does not answer each command): 503 "markdown
  conversion failed", reported with the child's stderr.

Go reads the answer up to the child's 32 MiB cap (`markdownAnswerLimit`):
the child holds its whole answer under the cap, so no answer it can produce
is cut, whatever the number of commands or fences (four alias-expanded quiz
fences in one command answer 13.5 MB; the recheck, R3). Converting saves
nothing, so Go answers any conversion
that failed (the 503, an answer it cannot read, the service out of reach)
as a refusal, `unavailable_target` "markdown conversion failed; nothing
was changed" (Epo 2026-12-11, "Yes, your wording": the agent reads "Could
not edit the document: markdown conversion failed; nothing was changed",
or "Could not create the note: …"), never as an unknown outcome the
pipeline retries (the combined review). Collab reports a failed child to
Sentry with its stderr; Go only logs the cause (the recheck, R2).

What the agent reads of a refusal (pipeline `tools.py` `_post_operation`):
"Could not edit the document: <message>" for `insert_markdown` and
`replace_block`, "Could not create the note: <message>" for a note. Go
maps the busy refusal (503 `collaboration_busy`, `ErrCollaborationBusy`) to
Epo's text (2026-12-11, human/mcp.md): the model reads "Could not edit the
document: The server is busy; nothing was changed. Try again in a minute."
(or "Could not create the note: …"), never retried.

Timeouts (final review; one child an edit, Epo 2026-12-11). Go waits 20 s
on the conversion call. The chat pipeline waits 25 s on a note create and
on a note, quiz or flashcards edit or create without images (60 s with
them; `_MARKDOWN_POST_TIMEOUT`), then tries the same operation again. A
note create converts once and a note edit converts all its markdown
commands (up to 20, the tool schema) in one child, so either takes at most
5 s waiting for a slot plus 10 s running: 15 s, under both. Real pages
convert in tens of milliseconds; only a burst (the wait) or hostile
markdown (the deadline) gets near 15 s. Quiz and flashcards writes convert
nothing.

Values (Epo 2026-12-11, "Yes, build it", after "32MiB and like 10-15 if its
right", and "Yes, both"; prod and UAT, rendered by `scripts/env/config.py`):
15 processes, a 5 s wait, 10 s, 32 MiB. Each running child counts at its
cap for admission
(todo-collab-memory.md rule 3): 480 MiB when all 15 run; a real page uses
1–15 MiB of its 32. More children add no throughput on prod's 4 vCPUs but
keep a slow conversion from holding up quick ones.

## 9. Review (2026-12-11): causes and fixes

1. **Unbounded concurrency, 1 GB peaks.** Cause: `spawn_blocking` per
   request; markdown-rs's 80-byte events, a doubled buffer and its copy
   (about 3× the events), then a 1.8 KB-a-node document. Fix: the child
   process (§8); events boxed to 48 bytes and moved, not copied (about 2×);
   inline nodes past the note's 10,000 refused before the document is built.
2. **Quadratic paragraph lines.** Cause: markdown-rs rescans containers per
   line and its edit map inserts in the middle (#227). Fix: #227's branch
   (six commits). 370 s → 0.65 s.
3. **Quadratic YAML key check.** Fix: keys hashed as yaml compares them
   (`===` on scalars; alias and collection keys never equal). 54.6 s → 0.14 s.
4. **Alias expansion.** Cause: an alias's weight fixed at its anchor, values
   copied. Fix: yaml's `getAliasCount` at the first use, and expanded bytes
   counted: past 12 MiB (what Go reads of the answer) refused.
5. **`#` dropped from heading text.** markdown-rs's resolver (#276); fixed in
   the vendored copy as micromark resolves it.
6. **Nested links from URL link text.** markdown-rs starts literals inside
   labels; fixed as micromark (none inside a label), plus a port of
   mdast-util-gfm-autolink-literal for literals in unresolved brackets, and
   no `mailto:`/`xmpp:` prefixes.
7. **List panics.** `list_item_ends` joined items across unclosed raw text;
   an item now ends at its own exit.
8. **1,000-delimiter false refusals.** The count is dropped, with the
   20,000-delimiter and 20,000-bracket ones (Epo): the realistic set now
   refuses 1 of 23 (§5).
9. **Parity test stale after formatting.** The graph is JSON text now.
10. Nits fixed: html leaf key order (`shift_remove`), YAML tags (`!!float 3`
    a string, `!!binary` a Buffer, `!!set`/`!!omap` `{}`), alias keys,
    `[www.x.test]` leaves. Not fixed: `>\tq` keeps its tab (markdown-rs's
    virtual spaces), saphyr refuses surrogate-pair escapes, error wordings
    (decision 2 A).
11–13. Docs' numbers, the bundle's leftovers and the depth message.

**Second review (2026-12-11, the same reviewer).** 1–13 confirmed fixed
except:

- **N1, indented ATX headings** (`  ## Setup` an h1 "## Setup"): change 5
  assumed the opening sequence came first; it now skips up to three spaces
  of indentation. The corpus holds indented headings, in items and quotes.
- **N2, one alias too many**: yaml's `toJS` counts an anchor itself, so a
  scalar anchor takes 99 aliases, not 100; the count now starts at 1.
- **N3, a queue wait reported as a slow conversion**: never started is now
  busy (§8), and the wait still counts in the deadline.
- **N4, the worst-case figure and the table count**: §5 and §6.
- **N5, parity gaps**: emphasis beside an emoji (micromark classifies UTF-16
  code units, so an astral character is never punctuation; vendor change
  9); a quote's or item's lazy last line (`> quote\n<`, change 10). Found
  while adding the cases: table heads and rows starting `*`, `_`, `#`, `$`,
  `` ` ``, `~`, `e`, `i` or `{` without a pipe first
  (`**Name** | **Value**`) were paragraphs (change 11). Documented, not
  fixed (vendor README, "Still upstream's"): nested image alt text, a
  leading BOM, junk autolinks, tab-only lines after unclosed fences in
  items.
- **10's two left**: `>\tq` keeps its tab (and `-\n\to` keeps `\to`);
  a YAML `"\ud83d\ude00"` escape is refused by saphyr. Both stay
  (vendor README, §4).
- **11, 12**: the figures above; `bench/collaboration/scripts/material-memory`
  drops the bundle and the no-converter idle run.

The review sets against JS after these fixes: its N1 headings 10/10 (2/10
before), its fuzz sets 18,410/20,000 and 18,409/20,000 (17,695 and 17,681),
3,905/4,000 and 19,544/20,000 (3,870, 19,413), the upstream-differing
inputs 11,537/12,493 (9,237); 6 fuzz inputs that matched now differ, each
the known gap of a table-head-like line in a list item before lazy HTML,
now reached by `*` lines too.

**Third review (2026-12-11).** No important findings; five nits:

1. **1 MiB of short-line text in one block is refused.** Hard-wrapped text
   with no blank line or bullet, which the browser converts to a note of
   one or two nodes, passes the 32 MiB cap (Linux, measured by the
   reviewer): one paragraph of 25–35 columns a line is refused, of 45, 55
   or 60 needs 30, 28 or 28 MiB; one quote of 25–50 columns is refused, of
   55 needs exactly 32 MiB; one list item of 25–35 columns is refused, of 45
   needs 31 MiB; the 128 KB `soft_65536` is refused; a 727 KB paragraph of
   40,000 vocabulary lines needs 27 MiB. The cost follows lines, not bytes,
   and jumps with vector doubling (79 columns needs 16 MiB, 60 needs 28).
   Rare (a pasted poem, lyrics, word list or log near 1 MiB in one block);
   the refusal tells the agent to send smaller parts. Kept.
2. **Nice 10 left a busy server half its cores**: the children run at 19.
3. **The wait counted in the deadline**: the 5 s wait and full 10 s run
   above (Epo, "Yes, both").
4. **Inline code or math padded by a line ending kept its padding**
   (`` ` a\n` `` gave ` a\n`, JS `a`; crates.io 1.0.0 too, and change 10
   made `>$ |\n$` reach it): fixed at its cause, vendor change 12.
5. **Change 10 widened a lazy-line bug**: after a setext heading in a quote
   or item, a last line `_`, `` ` ``, `~` or `<` stayed inside
   (`>e\n>-\n_`); letters did upstream already (`>a\n>-\nb`). Fixed at its
   cause, vendor change 13: an underline takes a lazy line only when the
   content above may be definitions alone.

The corpus holds 4 and 5's inputs. Against JS after 12 and 13, nothing that
matched regressed: its table fuzz 9,990/10,000 and 9,984/10,000 (9,858,
9,873), block fuzz 18,398 and 18,429/20,000 (18,396, 18,427), the earlier
fuzz sets 18,415, 18,412, 19,550/20,000 (18,410, 18,409, 19,544).

**Final review (2026-12-11, a fresh reviewer).** Important:

1. **Setext underlines under definitions or another heading panicked**
   (`[1]: https://a.test\n---\nSummary\n---`, `Chapter 1\n===\n---\n
   Section\n---`; 1.0.0 too), failing the whole write: vendor change 14
   (a thematic break or text, as micromark; the panic's cause fixed) and
   change 13 made exact (the content above parsed as definitions, not
   guessed from a `[`; content before the newest container left out). On
   800,000 seeded underline-heavy documents: 1,344 panics in 400,000 before,
   none in 800,000 now; against JS 36,631 and 36,603 of 40,000 identical
   (34,777 and 34,696 before), one accidental match lost (the indented-code
   gap below); every earlier set as before or better (table fuzz 9,992 and
   9,988 of 10,000). The corpus has the reviewer's inputs (147 sources: 106
   synthetic), and `setext_underlines_never_panic` runs 10,000 documents,
   39 of which panicked before.
2. **The child inherited collab's environment**: now cleared but
   `MALLOC_*` and its cap (§8).
3. **Vendor change 3's `unsafe`** is now named in the README with why it is
   sound; its one unproven invariant (each shared buffer inserted exactly
   once) is asserted in every build, and CI runs the vendor's tests in
   release.

Nits: the parity gaps the reviewer found (indented code opening a container
after a paragraph, a lazy `<br>` line, a lone `-` after a container with
indented code) and every tab difference are in the vendor README's "Still
upstream's"; the child fails closed (§8); a source past 1 MiB is refused
before it waits; a running child's kill on a dropped request is tested;
the pipeline's timeout comment says what it covers. An edit of many
markdown commands could outlast the chat's 25 s (each converted in turn):
now one child an edit (decision 7, §8).

**Combined final review (port and memory, 2026-12-11).**
- Go read a write's answers up to 12 MiB in all; four alias-expanded quiz
  fences answer 13.5 MB (a 500, a report, three retries). Go now reads up
  to the child's 32 MiB cap (§8; the recheck's R3: one command can hold
  several fences). A failed child is reported once, by collab (R2).
- Collab passed the child's answer on unchecked, and Go read a failed
  conversion as an unknown outcome: the pipeline retried, then told the
  model it "might have been saved". Collab now checks the answer parses
  and answers each command; Go answers any failed conversion as a refusal
  (§8).
- The child now takes the Office engines' sandbox (§8).
- Bare-CR quiz and flashcards fences: a parity gap, documented (§4).
- `bench/collaboration/scripts/admission-latency/Cargo.lock` no longer
  lists V8.
- The 1 MiB input limit counted an edit's total since decision 7; it is
  each command's again (decision 8): two 600 KB commands convert, one of
  1 MiB + 1 byte is refused before the wait.

## 10. Decisions (Epo 2026-12-11, human/frontend/plate-editor.md)

1. Memory: C now (§6), D after shipping.
2. Children: 5 at 100 MiB, 10 s, each counted at its cap.
3. Pre-scan: the emphasis and bracket counts dropped; 32 a line and 10,000
   list items/footnotes kept.
4. The new refusal texts stand as drafted.
5. Limits ("Yes, build it"): each child capped at 32 MiB, at most 15 at
   once (480 MiB counted at their caps), the children at a lower CPU
   priority than collab, and the memory refusal "markdown conversion
   stopped at the 32 MiB memory limit; send the markdown in smaller
   parts". Replaces 2.
6. The wait ("Yes, both"): up to 5 s for a slot, then busy; once started
   the full 10 s.
7. One child an edit ("sure recommended"): all of an edit's markdown in one
   conversion, one slot wait, one 10 s run and one 32 MiB cap; past the cap
   the existing "send the markdown in smaller parts".
8. The input limit ("Yes, your picks", after the combined review found
   decision 7 made it count an edit's total): 1 MiB a command, checked
   before the slot wait, its message unchanged; the child's 32 MiB cap
   guards the edit's total.
