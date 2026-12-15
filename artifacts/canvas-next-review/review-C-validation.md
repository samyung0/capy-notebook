# Review C: board validation (browser / Go / Rust room) and what the MCP guides promise

Worktree `/Users/sam/.codex/worktrees/canvas-next/capy-notebook`, HEAD 5e3d54b05, diff `1e50eb26f..HEAD`.

Checks I ran:
- `go test ./internal/boardcatalog` passed. It includes `TestGeneratedFilesAreCurrent`, so the generated TS and Rust files match the Go catalog.
- Go `./internal/questions` passed (`-run 'Fixture|Testdata|Graph'`). These tests do not need the database.
- Vitest passed for `quizzes/parity.test.ts` (it checks rust.json), `questions/validation.test.ts`, `graph/rules.test.ts` and `questions/graphSyntax.test.ts` (275 tests).
- `cargo test -p server --bin capy-collaboration board_agent` on the merged HEAD: 86 passed, 2 ignored.
- `cargo test -p notes`: I ran this without a filter by mistake. Every binary that finished passed: lib (20), admission_parity, admit_cost, bound, bound_cost, catalog, collected_neighbours, edits, figure_map and figure_parity. I stopped it there.
- Two temporary tests, both deleted afterwards (`git status --short` is clean):
  - a Vitest file that cuts a cube with `sliceSolid`;
  - a Rust test in `board_agent/solid.rs`, restored with `git checkout`.

---

## Confirmed defects

### C1. medium: the collaboration protocol is not bumped for this branch's new stored shapes, so older tabs on 54 can silently erase a co-editor's new fields

- **Where:**
  - `collaboration-rs/crates/server/src/protocol.rs:172-175` (`CLIENT_PROTOCOL = 54`, `MIN_MATERIAL = 54`)
  - `src/features/collaboration/protocol.ts:214` (`CLIENT_PROTOCOL = 54`)
  - The canvas branch never changed either file (`git log 635b085a5..08490387f` touches neither). After the merge, both branches ship as 54.
- **Rule broken:** openwiki/frontend/plate-editor.md "When to bump" lists two **must bump** cases:
  - "item document shapes an older item editor would rewrite";
  - "a new element type an older editor would normalize or misplace".
- **This branch adds:**
  - new keys on stored elements in the material family: pie `spokes[].arcs`; plane `ppuY` and `hide*`; solid `surface`/`net` and new mark types and keys;
  - new graph element keys in quiz items: `weight`, `dash:"dotted"`, `parallel`, `labelOffset`, `leader`, `arrow:"both"`, `hatch`, `fillTo`, `fillRange`;
  - new point-rule kinds: `parallel`, `perpendicular`, `foot`, `bisector`, `divide`.
- **Reproducer (traced in code):**
  1. A tab built from `claude/coding-program-style` (protocol 54, so not refused) has a workspace canvas open.
  2. A canvas-next peer marks a pie slice with `"arcs": 2`.
  3. The old tab's `spokeFits` (`git show 1e50eb26f:src/features/blocksuite/boardRules.ts`, line 326) ignores unknown keys, so the chart loads as a normal chart, not a placeholder.
  4. The old tab changes that slice's fill. `filled()` (`1e50eb26f:src/features/blocksuite/boardChartEditor.ts:97`) rebuilds the spoke as `{angle, id[, fill]}`.
  5. The co-editor's `arcs` is deleted with no warning.
- **Quizzes:** an older tab's strict `graphElementSchema` rejects the new keys, so `graph.ts:60` throws `GraphError` on those figures. That failure is loud, not silent.
- **Expected:** `CLIENT_PROTOCOL` 55 and `MIN_MATERIAL` 55 after the merge, so stale tabs are sent to reload.
- **Actual:** both stay at 54.
- **Who is affected:** co-editors on UAT between the coding deploy and the canvas deploy. This breaks Epo's rule "never silently delete a peer's content".
- **Status:** confirmed by reading the code and the rule. I did not run it live.

### C2. medium (`human/` rule): approved wording for the picture limit was changed without a recorded Epo decision

- **Decision lines removed** from `human/question-bank.md` (they existed at 1e50eb26f and at 635b085a5, and were removed on the canvas branch, not by the merge):
  - Dec 11: Epo asked for wording covering pictures and films (a pending proposal).
  - Dec 11: approved texts. People: "A drawing can hold at most 10 pictures and films. Remove one to add another." Agents: "a question's canvas holds at most 10 pictures and films together".
  - Dec 11: approved Go refusal "picture X is one too many; a question's canvas holds at most 10 pictures and films together".
- **What the code says now:**
  - `server/internal/boardcatalog/drawn.go:45`: "a question's canvas holds at most %d pictures"
  - `collaboration-rs/crates/notes/src/server_drawn.rs:69-71`: the same words
  - `messages/en.json`: `drawing_pictures_and_films_too_many` removed
- **Why it is a finding:** the new line, Epo (2026-12-13) "keeps live Manim films in notes and workspace canvases only", explicitly supersedes the two Dec 10 film lines, so removing those passes. It does not approve the new texts. Under the human skill, a reworded approved text needs Epo's sign-off and a recorded line.
- **The code itself is consistent:** films can no longer be placed on question boards, so "pictures" alone is accurate.
- **Fix:** one line from Epo approving the new wording.
- **Status:** confirmed.

### C3. low: the geometry guide says "must", but the writer accepts degenerate plane angles and the renderer then draws nothing

- **Guide:** `canvas-geometry.md` says of `planeAngle`: "C and D must be off the line and the four points must be noncoplanar". It says of `shade` and `sectionLabel`: "Use a flat, convex polygon".
- **Writer:** `board_agent/solid.rs:350` (`"planeAngle" => keys && Refs::list(at, 4, point)`) checks only keys and references.
- **Renderer:** `picture/src/kinds/solid/figure.rs:1519` (`plane_bend(..)` gives None, so `continue`) skips the mark.
- **Reproducer:** an agent writes `planeAngle` with `at` = corners [0, 1, 2, 3] of one cube face (coplanar). The write succeeds, and on a question canvas the redraw succeeds too. The mark never draws, and the agent gets no refusal or warning.
- **Expected:** a refusal naming the rule, as `check_solid_mark` gives for other rules, or the guide saying such marks are not drawn.
- **Who:** an outside agent.
- **Status:** confirmed by reading the code.

### C4. low: limits copied by hand as literals outside the catalog (drift risk)

The generated files are current, so the rest of question 2 passes. These copies are maintained by hand in each language:

- **Label offset 512:**
  - `src/features/graph/model.ts:17`
  - `server/internal/questions/questions.go:1177`
  - `collaboration-rs/crates/notes/src/questions.rs:463`
  - `collaboration-rs/crates/server/src/board_agent/solid.rs:264`
  - `collaboration-rs/crates/picture/src/kinds/solid/form.rs:669`
  - It is in neither the catalog nor `fieldlimits`.
- **`fillRange` ±1e12:**
  - `src/features/questions/validation.ts:197`
  - `questions.go:1182`
  - `questions.rs:483`
  - The value equals the catalog's `NUMBER_MAX` and `fieldlimits.QuestionChartValue`, but is written as a literal.
- **Net `open` 1..100:** `src/features/solid/form.ts:632` and `picture/src/kinds/solid/surface.rs:68`.
- **`MARK_PARTS_MAX` 3, and 8 corners / 6 faces for preset parts:** `form.ts:320,661` and `board_agent/solid.rs:126,234`.

Today every copy agrees. Status: confirmed.

### C5. low: the guide says "characters" where the validators count UTF-16 units

- **Guide:** `canvas-geometry.md` near the end says "Text is up to {{SOLID_TEXT_MAX}} characters". The `text` and `section` paragraphs, and openwiki/mcp.md, say UTF-16 units.
- **Validators:** both count UTF-16 units (`form.ts:652` `.length`; `board_agent/solid.rs` `is_text` uses `js_length`).
- **Example:** an agent writing a 9-emoji name (18 units) is refused with "at most 16 characters".
- **Status:** confirmed.

---

## Questions

### Q1. low, existing design: restrictions on student answer boards are browser-only

- **How answers are saved:** they are not live rooms. They are saved over HTTP, and Go checks only the outline, size, depth and text (`server/internal/boardjson/boardjson.go:1-6`, `server/internal/httpapi/drawings.go:276`). This follows Epo's Dec 12 decision. Collab never validates a student answer.
- **Browser-only rules:**
  - films off answers: the catalog's question board has no material or picture embeds, and no mind map;
  - statistics data pane hidden: `drawingBoard.ts:792-826` (`author` is false when answering);
  - question elements locked: `questionLock.ts`.
- **What a direct HTTP client can do:** a student can store any board that passes the outline check.
  - The teacher's browser refuses to open a question-board misfit, loudly (`boardLoad.ts:92-94` throws `BoardLoadError`).
  - A changed copy of a locked question element would load as stored.
- **What would settle it:** confirm whether an answer board stores its own copy of the question's elements or overlays them from the canvas when viewed.
- This is not a regression from this branch. The answer picture is uploaded by the student's browser anyway.

### Q2. low: possible silent loss when an agent resizes a shape

- A resize now settles the shape's marks (`write.rs:715` `resize`) and runs `check_foot_reach` (`settle.rs:1124`).
- That check also runs when settling changed nothing (`after.as_deref().unwrap_or(&elements)`).
- An existing free point already outside the reach that feeds a foot would refuse an unrelated agent edit. Stored points are clipped to the reach, so I expect this cannot happen, but I did not prove it.
- The browser's `feetFit` (`graph/tools.ts:242`) only runs on its own gestures, so the two agree in practice.

---

## Test gaps

- **Agent-written boards loaded by the browser:** `collaboration-rs/crates/server/fixtures/agent-boards.json`, checked by `boardAgentWrites.test.ts`, holds one histogram and a cuboid with a pyramid using older mark types. It has no:
  - `surface` or `net` solids;
  - `text`, `section`, `sectionLabel`, `planeAngle` or `shade` marks;
  - mark `size`, `labelOffset` or `leader`;
  - segment `style`, `weight`, `ticks` or `parallel`, or length `dimension`;
  - other statistics kinds;
  - pie `arcs`;
  - exam notation in shape marks.
- **No shared accept/reject corpus for statistics and solid rules:** `statisticsData.ts` and `statistics.rs`, and `form.ts`/`surface.ts` and `board_agent/solid.rs`, mirror each other line by line, but only separate unit tests hold them together. Graph elements do have one (`server/internal/questions/testdata`).
- **No test that the noisy vertices a cut produces pass the Rust rules.** I confirmed it ad hoc (see question 1 below).
- **Not run by me:** Rust items parity (`-p items` is outside my allowance). The TS side of parity passes.

---

## Answers to the developer's questions

### 1. Parity

Every field the branch added agrees across the browser and the Rust room. Go does not validate board elements: it supplies the catalog and validates question graphs.

- **Statistics:** `statisticsData.ts` against `picture/src/kinds/statistics.rs` `parse`, which the agent writer calls through `rules.rs:466`. They agree on:
  - kinds;
  - exact key sets (zod `strictObject` on one side, `map.len()` checks on the other);
  - three-decimal quantities with magnitude at most 1e6 (same formula; JS `Math.round` and Rust `round` cannot differ on a value that passes);
  - whole frequencies;
  - strictly increasing edges;
  - bins 1–24, or 2–24 for a frequency polygon;
  - the exam-grid span/step/divisions check in integer thousandths;
  - the three box-plot forms (values alone, values with axis, schematic positions with optional labels and axisLabel);
  - exam bars 0–100;
  - stem-and-leaf rows 1–16;
  - text: code points ≤ max, control characters and U+2028/2029 refused, the same trim set;
  - required and optional labels.
- **Solids:** `form.ts` `isSolidForm`/`isSolidMark` and `surface.ts` `validSurface`, against `board_agent/solid.rs` and `picture/src/kinds/solid/{surface,form}.rs`. They agree on:
  - stacks, sizes 1–20, ids;
  - surfaces: 3–16 vertices with |n| ≤ 20, 1–24 faces of 3–8 corners, planarity and strict convexity at EPS 1e-6, no duplicates, edges ≤ 48 used at most twice;
  - net: keys, origins, parents with one root, `open` 1–100, `labels` A–Z, `showLabels`;
  - marks: name, point, text, shade, section, sectionLabel, segment style/weight/ticks/parallel, planeAngle, length dimension, leader, labelOffset ±512, size 8–96;
  - custom-part limits of 16 corners and 24 faces.
- **Other kinds:** pie `arcs` 1–3 agree. Plane keys come from the catalog, and in both renderers polar ignores `ppuY`.
- **Graph elements (TS, Go, Rust questions):** the new keys, the `arrow:"both"`/`dash:"dotted"` exceptions and the new point rules agree. Shared fixtures pass in TS and Go.
- **The vertex-noise lead:**
  - A real `sliceSolid` cut gives vertices such as `-0.9100000000000006`, `-0.7699999999999996` and `1.470000000000001`.
  - The browser accepts the result (`isSolidForm`, Vitest), and so does the Rust room (`is_solid_form`, temporary cargo test).
  - No layer rounds surface vertices. Comparisons use only `samePlace`/`same_place` with EPS 1e-6.
  - Board JSON keeps the shortest round-trip representation (`board_json.rs` `number()`).
  - The only three-decimal rule is the statistics one.

### 2. Generated files

`board.generated.ts` and `board-catalog/src/lib.rs` are generated and current; the Go test compares them byte for byte. The Rust catalog moved from `crates/server/src/board_catalog.rs` into its own crate. `notes` used to include it by `#[path]` and now depends on the crate. The copies kept by hand are listed under C4.

### 3. Bounds

Validation rejects NaN, ±Infinity and 1e308 everywhere it matters (finite checks and magnitude caps), and -0 is harmless.

- **Statistics:** spans and widths are always above zero, so no division by zero. `tick_step` loops about 16 times at most, and minor lines are at most about 600. Exam-grid intervals are at most 100 per axis, and text is bounded.
- **Solids:** sizes are at least 1, and degenerate faces are refused by the convexity check. Small mesh limits keep the occlusion work small.
- **Degenerate plane-angle and section marks** are skipped by the renderer (C3).
- **Room work:** the board room does not validate content (it is a bytes room), so the new kinds add no room-side work. The draw's 5-second limit and the board byte caps cover the renderer. On server-drawn boards and previews, `ppuY` is checked against the catalog's RANGES (`bounds.rs:63`). On workspace canvases any positive `ppuY` passes in both layers alike; I did not test extreme values in the browser grid.

### 4. Merge integrity

For `questions.rs`, `validation.ts`, `questions.go` and `coding.go`, the canvas change from 1e50eb26f to HEAD is identical to the change from 635b085a5 to 08490387f. The coding change from 08490387f to HEAD is identical to the change from 635b085a5 to 1e50eb26f. Both sets of rules are present:
- `program` as a literal `true` in TS (`validation.ts`), `coding_field "program"` in Rust and `coding.go` in Go;
- the canvas validators.

`human/question-bank.md`:
- every coding line (lines 259–282) is intact;
- 3 lines added (all Epo, 2026-12-13);
- 5 lines removed: the two Dec 10 film lines, which pass because they were superseded explicitly; and three Dec 11 wording lines, which fail as described in C2.

### 5. Kinds per board

- **Question board** (question canvas, drawn sample and student answer alike): brush, highlighter, shape, connector, text, group, plane, chart, statistics, formula, solid, and note/paragraph/list/image blocks.
- **Workspace only:** mind maps, link, material (films) and picture embeds.
- **Enforcement:**
  - Agent writes are refused in collab (`board_agent/server_drawn.rs`).
  - Teacher saves go through Go's outline check and are drawn by collab at publish, which refuses anything it cannot draw.
  - Student answers are checked only in the browser (see Q1).

### 6. Guides

Every documented field, unit and range matches the writer, except C3 and C5. The worked numbers check out:
- plane angle 54.7° (atan √2);
- AP:PB = 5:3 gives t = 0.625;
- divide [2, 3] gives t = 0.4, and the bisector follows PA:PB;
- histogram densities 3 and 2;
- triangle 200 × 119 gives base angles atan(1.19) ≈ 49.96°;
- hexagon box 115 × 100;
- the exam-grid and box-axis examples are valid;
- the custom sheet example is planar and convex, and folds along BC;
- `fillTo` takes up to 11 ids, 12 edges with the starting arc.

The guides leave out no significant writer feature.

### 7. Protocol version

After the merge the constants agree: 54 in TS and Rust (Go has none). This branch still needs its own bump to 55 for the material family (C1).
