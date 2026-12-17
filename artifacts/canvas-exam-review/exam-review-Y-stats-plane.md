# Review Y: statistics and plane print controls (codex/canvas-exam, ff831909e)

Scope: StatisticsEditor / statisticsPaint / statisticsData, graph draw/hatch/model/marks/planeEditing, boardPlane(+Editor), boardPreview, GraphEditor / GraphToolBars / graphSyntax / validation, picture crate statistics.rs, plane.rs + plane/*, rough/mod.rs, kinds/mod.rs, lib.rs, exam-print fixture, board catalogs, messages, e2e and openwiki statistics/plane parts.

Read-only. Nothing in the worktree was changed.

Ran:
- vitest `statisticsPaint`, `statisticsData`, `oneRenderer`, `graph/draw`: 62/62 passed.
- vitest `boardPreview`, `questions/graphSyntax`: 85/85 passed.
- `cargo test -p picture --test compare`: see the end of this file.

## Verdict on the specific questions

- **Stem-and-leaf headings and optional key: FIXED, same in both painters.**
  - Headings are a separate pair, `headings: {stem, leaves}`. Each side is required and non-blank, up to `STATS_LABEL_MAX` (32). The rows' 6-character stem limit no longer applies to them: TS `statisticsData.ts:261-267`, Rust `statistics.rs:298-333`.
  - The key is optional on both sides.
  - Both painters handle headings the same way:
    - they add the headings as row 0 and measure them with the rows;
    - they draw a rule under the headings from `split - stems*scale - 26` to `split + leaves*scale + 26`;
    - without a key, the table takes 336 px instead of 288 + 48 (TS `statisticsPaint.ts:423-463`, Rust `statistics.rs:932-984`).
  - The `exam-print` fixture covers headings with no key: `Stem (tens) | Leaves (units)`, an empty row and borderless. `exam-print.done.png` looks right.
- **Box: no caps, shallow, bold, no fill, title at end: same logic in both painters. F3 is NOT reintroduced.**
  - Both painters now use `half()` (4.25 px per character) for schematic and numeric labels: TS `statisticsPaint.ts:102`, Rust `statistics.rs:538`.
  - `room`, the font shrink and the title position (`558-room, 270` on a grid; `high+14, 252` on a schematic) match line for line.
  - The fixture covers shallow + bold + noFill + noCaps + borderless on a values box. It does not cover `titleAtEnd` (see Y2).
- **Bar spacing: same in both painters.** Narrow is `min(52, 0.35·pitch)`, standard `min(88, 0.6·pitch)`, wide `min(128, 0.85·pitch)`. Bar centres do not move. No picture fixture (Y2).
- **Straight cumulative frequency polygon: correct convention.**
  - `values` starts at `[0]` and `xs` are the edges, so the first point is `(lowest lower boundary, 0)` on the axis. The next points are the running totals at the upper boundaries, joined by `lineTo`. Code: TS `statisticsPaint.ts:198-223, 337-340`; Rust `frequency_line` uses `matches!(plot, Plot::Cumulative{straight:false})`.
  - The test checks that the straight version's points equal the smooth curve's points, with no Bézier.
  - A `straight` flag on a histogram or polygon is refused on both sides: TS refine at `statisticsData.ts:129-133`; Rust leaves the key unconsumed, so the length check fails.
- **Histogram and polygon fix (2026-12-15): NOT regressed.**
  - Density is used only for unequal widths, on both sides (`statisticsPaint.ts:329-331`, `statistics.rs:739-742`).
  - The polygon still gets an empty class at each end and closes on the axis.
  - The `frequencies.*` fixtures are unchanged on this branch.
- **Borderless, ticks, arrows, hatching on planes: same in both painters.**
  - The following match one to one between `draw.ts:244-336` and `plane/grid.rs:145-235`: `showX`/`showY`, arrows through the shared `strokeLine`/`stroke_line` (positive ends only), centred ±3 or outward 0..6 ticks, the origin tick skipped when both axes show, ticks under the arrowhead skipped, and y numbers moved to 10 px with outward y ticks.
  - Polar ignores ticks and arrows in both: `planePaper` forces them off, and Rust takes the `Grid::Polar` path.
  - The hatch rules match: step `max(6|10, span/1024)`, alpha 1 or 0.65, width 2 or 1 (`hatch.ts`, `canvas.rs:hatch_style`).
  - The combination borderless + hideGrid + hideNumbers + ticks + arrows is in the fixture and looks right: open axes with arrowheads, outward ticks and no frame. Combinations are reasonable. One cosmetic point: x numbers sit at axisY+14 at 12 px, about 2 px below the end of an outward tick, and the number halo may cover the tick's end. Not a defect.
- **UI: NOT REPEATED (P4).**
  - `StatisticsEditor` uses the shared `Select` through `Controller` for bar width and the shared `CheckRow` through `Controller` for the flags. Validation still runs through the same zod `checked()` as save.
  - The plane menu reuses `Switch` rows (extracted into `PlaneToggle`). The angle sizes use the shared `SelectField`.
  - No new hint or placeholder strings. Every new string goes through paraglide; all keys are in en and zh.
  - `cn()` and no template-string classes.
  - The layout is narrow first: the base is `contents`, and `md:` turns it into a sticky flex column. At 360 px (author screenshots `stats-*-360.png`) the options sit after the fields in two columns without overflow.
  - `drawingBoard.css` is not touched.

## Pattern verdicts

| Pattern | Verdict |
|---|---|
| P2 browser vs Rust | Code NOT REPEATED: every new option is drawn identically. Fixture coverage REPEATED (Y2): `titleAtEnd`, `barWidth`, exam-bar hatch styles, straight cumulative joins and plane hatch styles have no picture fixture or Rust drawing test. |
| P3 exam convention | NOT REPEATED for stem headings, caps, bar spacing, straight CF (first point on the axis) and histogram/polygon. Minor naming point Y3. |
| P4 UI rules | NOT REPEATED (see above). |
| P5 decisions | NOT REPEATED. Both `human/frontend/plate-editor.md` entries record the approval (2026-12-15). Defaults are unchanged: caps, fill, standard bar width, smooth curve and the frame stay as before. Note: the two new entries read "Epo approved", with no quote or prompt, unlike the other entries. |
| P8 hand-copied limits | REPEATED, low (Y1). |
| P10 tests | Partly REPEATED: the same gaps as Y2. The TS painter tests cover each option. On the Rust side, the presentation fields are only tested for parse validity. |

## Findings (by severity)

### Y1. low–medium (P8): the angle size set {0.5, 1, 1.5, 2, 3} is hand-copied in five places
- TS: `src/features/graph/angleStyle.ts:2` (`ANGLE_SCALES`), used by `validation.ts:187-190`, `GraphToolBars.tsx:635` and `solidLabels.ts`.
- Rust picture: `collaboration-rs/crates/picture/src/kinds/plane/graph.rs` `angle_scale`, `matches!(n, 0.5 | 1.0 | 1.5 | 2.0 | 3.0)`.
- Rust notes: `collaboration-rs/crates/notes/src/questions.rs:609`.
- Rust board agent: `collaboration-rs/crates/server/src/board_agent/solid.rs:282`.
- Go: `server/internal/questions/questions.go:1207-1209`.
- None of them comes from `boardcatalog` or `limits.generated`.
- Concrete risk: adding 2.5 in the menu passes TS but is refused by Go, the notes crate and the picture crate, so Done's picture fails for that plane.
- The catalog's `EnumValue` has only `Int` and `Str` variants, so a float set needs either a generator addition or storage as percent integers (50, 100, 150, 200, 300).
- The TS refine also has no error message, so a bad value in "Edit as text" or a paste shows zod's generic text.

### Y2. low (P2/P10): several new print options are never compared against Rust
- `exam-print.json` is the only fixture with the new keys. Gaps:
  - **Plane hatch styles:** the plane sets `denseHatch`, `darkHatch` and `thickHatch`, but its fill (`f`: `fillTo:"g"`, `fillRange`) has no `hatch:true`. The three flags are no-ops in that fixture: `done.png` shows the grey shade. Plane hatch styling is therefore checked only by `oneRenderer.test.ts` (TS) and never in Rust.
  - **Statistics options:** no fixture or Rust drawing test for `titleAtEnd` (grid or schematic), `barWidth` narrow/wide, exam-bar `dense`/`dark`/`thickHatch`, or `straight:true`. `statistics.rs` tests check only that these parse (`presentation_fields_are_specific_to_each_diagram`).
- I traced each by hand and the code is identical today. But a later change to one painter would not fail any picture comparison.
- Fix: add `"hatch": true` to the fixture's fill, and add a numbered-grid box with `titleAtEnd`, a narrow hatched `examBars` and a straight `cumulativeFrequency` to `exam-print.json` (or a sibling fixture), then regenerate `done.png`.

### Y3. low (P3 wording): a straight cumulative graph is still titled "Cumulative frequency curve"
- `statisticsName('cumulativeFrequency')` returns `drawing_board_stats_curve`, which is the dialog title in the author's `stats-cumulativeFrequency-1180.png`. That title does not change when "Straight lines" is on.
- Hong Kong textbooks and HKDSE call the straight-segment version a cumulative frequency *polygon* and keep "curve" for the smooth one.
- Cosmetic only. The drawing is correct. Worth a one-line decision: rename to "Cumulative frequency graph", or switch the name with the flag.

### Notes (not defects)
- Exam-bar hatch flags apply only to `examBars`. The openwiki line "Statistics and plane cards can … use denser, darker or thicker hatching" is slightly broader than the code.
- Out of scope, not verified: a *rough* dotted connector uses butt caps on both sides (rough.js sets no lineCap; Rust `rough::paint` uses `LineCap::Butt`). Its dots come out as 1-unit dashes rather than round dots. A plain connector and `boardPreview.ts` use round caps.

## Cargo compare
I ran `CARGO_INCREMENTAL=0 cargo test -p picture -j 2 --test compare` after the other reviewer's cargo had finished. Result: ok, 9 passed.
- `exam-print`: 72 pixels differ (0.005%), budget 88.
- `frequencies`: 3002 pixels differ, budget 3018.

So the browser and Rust drawings agree for the covered features: stem headings with no key, the capless shallow bold outline box, and the borderless plane with ticks and arrows. They also agree on the histogram and polygon conventions. Y2 lists what this comparison does not cover.
