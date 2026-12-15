# Review F: plane/graph editor, statistics diagrams, charts, question graph editor UI

Worktree `/Users/sam/.codex/worktrees/canvas-next/capy-notebook`, range `1e50eb26f..5e3d54b05` (HEAD). Read-only. I wrote one temporary vitest (`src/features/blocksuite/zzReviewTemp.test.ts`) to print SVG output, then deleted it. At the end, `git status --short` showed two entries that are not mine: ` M collaboration-rs/crates/server/src/board_agent/solid.rs` and `?? src/features/solid/zzReviewE.test.ts`. They are another reviewer's (E, solids), in this shared worktree; I left them alone. Existing suites I ran (all pass): `statisticsData.test.ts` (9), `statisticsPaint.test.ts` (13), `graph/draw.test.ts` (25), `questions/graphSyntax.test.ts` (68).

## Confirmed defects

### F1. medium: an equal-width histogram always plots frequency density, even when the teacher labels the axis "Frequency"
- `src/features/blocksuite/statisticsPaint.ts:300` (`values.push((n * 1e10) / (milli[i + 1] - milli[i]))`) and `:336` (tick labels `/1e7`). The same code is in Rust: `collaboration-rs/crates/picture/src/kinds/statistics.rs` (`Plot::Histogram => n * 1e10 / (milli[i + 1] - milli[i])`).
- Reproducer (ran it): edges 0,10,20,30,40; frequencies 8,13,12,7; y label "Frequency". The y ticks print `0 | 0.5 | 1 | 1.5` under "Frequency", and the bars are 0.8, 1.3, 1.2, 0.7 high.
- Equal widths were not considered. No branch or setting exists. The only notice is the form hint `drawing_board_stats_histogram_hint` ("Heights show frequency divided by bin width.") and the y-label placeholder "Frequency density".
- What a teacher can do today: nothing gives a frequency axis with the right class marks. Entering edges 0,1,2,3,4 makes the heights equal the frequencies, but the x axis then prints 0–4. `examBars` has gaps between bars and a 0–100 height scale with no numbers. A blank `examGrid` has no bars.
- Affected: teachers copying HKDSE or textbook equal-width histograms, and students who then read density values under a "Frequency" title. The recorded decision covers "unequal-width frequency-density histograms", so a frequency mode for equal widths needs an Epo decision. Suggested minimal fix: plot frequency when all widths are equal (or offer a switch), in both painters.

### F2. medium: the frequency polygon floats and is not closed to the axis
- `statisticsPaint.ts:172` (`x = ys.map((_, i) => (xs[i] + xs[i + 1]) / 2)`): the polygon is drawn through the class mid-points only. Ran it: edges 0,10,20,30 with frequencies 2,5,3 gives the path `M180.7 183.6 L326 54 471.3 140.4`. Its ends hang at heights 2 and 3 and never reach the axis.
- The Hong Kong textbook and HKDSE convention joins the polygon to the horizontal axis at the mid-points of the empty classes on either side. Teachers cannot produce that: the x range is fixed to the entered edges, and an empty class row with frequency 0 at each end draws its point at the mid-point of that class, which is the convention only if the teacher adds the extra classes by hand. That workaround does work (the `positive` refine only needs one non-zero count). Say so in the form, or close the polygon automatically.
- With unequal class widths the polygon plots raw frequencies (`:302`). This is mathematically inconsistent with a density histogram of the same data. It is low impact, since exam polygons use equal widths, but the docs say "Frequency polygons ... use the same raw counts", which confirms it is by design.

### F3. low: schematic box labels use the full text width as a half-width, so labels that do not touch are spread apart with leaders
- `statisticsPaint.ts:84`: `radius = schematic ? Array.from(text).length * 8 : half(v)`. Numeric labels use `half()`, which is 4.25 px per character, so the schematic radius is about twice the real half-width. Rust mirrors it at `statistics.rs:421` (`label.chars().count() as f64 * 8.0`), so a fix must change both painters (the picture comparison would otherwise diverge).
- Ran it: positions 10,22,35,60,90 with labels a, 12.1, 13.2, b, c. "13.2" moves from x 226.8 to 235.4 and gets a slanted leader. The real gap between the two centres is 63 px; at 15 px Arial each label is about 29 px wide, so they need only about 37 px.
- Affected: teachers reproducing 2012 P1 Q7-style schematics with close quartiles. It is cosmetic, but it moves printed labels away from their ticks.

### F4. low: a full board shows "This diagram changed or was removed" and locks Save when adding a new diagram
- `boardStatistics.ts:166` returns false when `refusesAdds(gfx.doc)` (which toasts "remove only"). Then `StatisticsEditor.tsx:316` sets `stale` and shows `drawing_board_stats_stale`, and Save stays disabled until the dialog closes.
- Expected: only the board-full toast, or a message about the cap. Actual: a wrong second message and a locked form. Affected: teachers whose board is at its cap.

### F5. low: invalid ratio input in Construct → Divide gives no visible error
- `GraphConstruction.tsx:46-48, 146-150`: letters, a comma decimal, 0 or empty make `ruleFor` return null. The "invalid" alert only shows when `rule && !valid`, so the button is silently disabled.
- The fields are a plain `Input` plus `useForm` without a resolver, with a hint line (`graph_construct_ratio`) instead of a field error. It uses the shared `graphRatio` schema, so the rule itself is right; only the feedback is missing.

### F6. medium (Epo preference, AGENTS rules on reuse): new hint text and a grey preview placeholder
Epo's recorded preference (memory "fewer rounded borders, no grey previews or hint text") is broken by new muted hint paragraphs and placeholders:
- `StatisticsEditor.tsx:443` `drawing_board_exam_hint`; `:482` `exam_positions_hint`; `:547` `exam_scale_hint`; `:620` the per-kind hints (`stats_histogram_hint`, `polygon_hint`, `curve_hint`, `stem_hint`, `exam_bars_hint`); placeholders `stats_variable`, `stats_density`/`frequency`, `stats_key_example`.
- `:239`: grey "Complete the fields to preview the diagram." in an empty bordered preview box.
- `GraphStyleFields.tsx:237` `graph_mark_arc_hint` and `:327` `graph_mark_range_hint`; `GraphConstruction.tsx:133` `graph_construct_ratio`, plus placeholders that repeat the aria-labels.
- Some carry real information: `exam_scale_hint` warns that the five values remain in the board data, and the histogram hint says heights are densities. Epo should decide which, if any, stay.

### F7. low: the Y-scale control in the plane menu is hand-built, with untranslated text
- `GraphEditor.tsx:1666-1674`: a raw `<button>` with `rounded-lg border` and the literal text `Y {ratio}×`. Neither "Y" nor "×" goes through paraglide (the aria-label and title do).
- The neighbouring controls use `ToolbarButton`. Reuse `ToolbarButton` or `WordButton` (Epo: "never hand-build what exists"; fewer rounded borders).

## Questions (could not settle, or need an Epo decision)

- **Q1. Cumulative frequency: curve only.** Interpolation is correct, which I worked out from `statisticsPaint.ts:178-194`. The knot tangent is min(adjacent secants), and the first and last knots use their own secant. Each Bézier's control y values therefore stay between its end knots: s0 + s1 ≤ 2·secant < 3·secant. The curve is monotone, never rises above the total, never dips, and stays flat over runs of empty classes. I checked this on the printed path for frequencies 1,30,0,1,20. Straight segments (a "cumulative frequency polygon", which HK textbooks also accept) cannot be chosen. Decision needed if wanted.
- **Q2. Stem-and-leaf header.** The layout is not possible. A stem is limited to `STATS_STEM_MAX` = 6 characters, and `statisticsSchema` rejects "Stem (tens)", which I ran. The key is required and drawn below. Rows are literal text: no sorting, no digit check (letters, negatives "-1" and decimals are accepted as typed), repeated leaves kept, empty stems kept (`leaves` optional) with their row space preserved (`literal()`). Correctness is entirely the teacher's. That matches "keyed stem-and-leaf", but there is no way to paste raw data and get a sorted diagram.
- **Q3. "Upper edge" wording (class limits vs boundaries).** `drawing_board_stats_edge`/`interval` ("First lower edge", "Upper edge"). A teacher typing class limits (10–19, 20–29 as 10,19,29) gets unequal widths and mid-points 0.5 off (14.5 vs 15). Would "Upper class boundary" (or a limits mode) be wanted? This is a presence/meaning question only, not a translation question.
- **Q4. Data entry.** `type=number` fields (`StatisticsEditor.tsx:328-339`). Bad input (letters, "1,5", pasted "8 13 12 7") gives an empty value, which shows "Enter a number between −1000000 and 1000000…" once the field is touched, so the error is visible. Empty fields suppress their message until touched, and Save stays disabled meanwhile. Values over 1e6 or with more than 3 decimals are refused with that message. There is no bulk paste of a column, so each value is typed separately. Is a paste-a-list entry wanted?
- **Q5. Plane label nudges are one undo step per click** (`GraphStyleFields.tsx:57-61`, 4 px, Shift 1 px). Moving a label 40 px takes 10 clicks and 10 Undo steps. There is no drag for plane labels (solids got one). Acceptable?

## Answer leaks (question 2)

The board syncs every element's full JSON to every client, the student's included. Anything stored is readable in devtools or the Yjs update, whatever is drawn. Per kind:

- **examGrid:** axes only. There is no data series.
- **examBars:** heights are 0–100 drawing positions plus the printed labels. The JSON holds only what the picture shows; unknowns use approximate heights (hint says so).
- **box, values:** five values printed and stored. Intended (worked solutions).
- **box, regular axis ("grid"):** the five values are not printed but are stored exactly in `data.values`. The editor says so itself (`drawing_board_exam_scale_hint`: "Readers can still access the five values in the board data."). For 2023 P2 Q29-style "read from the graph" questions the student can get exact values, e.g. 23.5 where reading the graph gives about 23 or 24. Low to medium, depending on the question.
- **box, schematic:** stores only `positions` (0–100) and optional `labels` and `axisLabel`. It cannot inherit numbers, which I checked three ways:
  - `draftOf` (`StatisticsEditor.tsx:79-96`) gives a numeric source empty `positions` and a schematic source empty `values`.
  - `checked` (`:165-179`) builds only the chosen branch.
  - `schematicBox` is a `strictObject` (a stray `values` key is refused), and `editStatistics` replaces `data` whole (`boardStatistics.ts:157-159`).
- **histogram, polygon, cumulative:** `edges` and integer `frequencies` are stored. A question asking for a class frequency or a total can be answered exactly from the JSON (the picture shows it only up to reading accuracy).
- **stemLeaf:** literal rows. Intended.
- **Planes:** the `elements` map includes hidden elements (`hidden: true`), ruled points' `rule` and exact `coords`, and each expression's LaTeX. "Find the equation of this curve" questions leak the LaTeX to the student's client. Measures and Construct are off for students (`host.measures()`, `GraphToolBars.tsx:773`).
- **DOM:** statistics and plane cards are canvas-painted, with no text nodes, `aria-label`, `title` or data attributes carrying values. The SVG preview (`boardPreview.ts:313-322`) emits only what the painter draws. The editor's `<canvas aria-label>` exists only inside the editor dialog.
- **Who can open the data pane:** a role check, not CSS. `drawingBoard.ts:792-826`: `author = tools && !options.answering && (workspace || serverDrawn)`, and `bindStatistics` is only called for an author. Without it, `editStatistics` returns false (no opener), `canEditStatistics` hides the toolbar action, and the dialog component is never mounted. Supplied question diagrams are also locked (`target.isLocked()` refuses). The e2e `students can draw on a locked blank exam grid…` (`drawing-board.spec.ts:4050`) asserts lock plus data on the answer mount.

## Graph correctness (question 3): checked, looks right

- **Independent scales.** All constructions are computed in data space (`rules.ts:352-375`: foot projection, perpendicular direction (-dy, dx), bisector by the angle-bisector theorem PA:PB, ratio by `share`). This is consistent with the rest of the engine:
  - the right-angle square is chosen from data-space angles (`draw.ts:913-924`) and drawn from screen unit vectors, so it becomes a parallelogram on a stretched plane;
  - arcs and sectors are ellipses (`r*ppuX`, `r*ppuY`);
  - lengths and angles (`measure.ts`) are data space.
  The maths is correct; on a Y-stretched plane a perpendicular does not look perpendicular and a bisector does not look like one, which is inherent and consistent.
  - Snapping is per axis (`view.ts:81-87`).
  - Hit reach is per axis for circles (`tools.ts:2405-2410`).
  - `zoomedAt` clamps each axis (`view.ts:52-68`) and `scalePlaneY` clamps to `PLANE_ZOOM`.
  - Polar forces equal units everywhere (`planeEditing.ts:22-23`, `setPlaneScale` drops `ppuY` for polar).
  - The editor restores the Cartesian stretch after a polar round trip, within one editor session only (`GraphEditor.tsx:1194-1203`). The effect cannot reset a stretch on open, because the view is only set later by the ResizeObserver.
- **Ticks:** unchanged `axisNumber` (Intl with max fraction digits: no 0.30000000000000004; −0 prints as empty; scientific outside step 1e-5..1e7).
  - Statistics grid labels are built from integer thousandths, so they are exact.
  - Histogram densities below 1e-6 print as "5e-7" in both painters. This is intended and tested.
- **Fills:**
  - `curveRegions` (`regions.ts:94-158`) samples both curves at identical x (same lo, hi and step; domains already folded into lo/hi). Runs break at asymptotes and undefined parts (`functionRuns`), so 1/x and tan get separate contours with no vertical stroke.
  - Crossing curves give a bow-tie contour that nonzero winding fills on both sides, which is the region between the curves.
  - y is clamped to the frame ±1 px.
  - An implicit or hidden boundary gives no fill (the editor marks it "missing").
  - `arcRegion` walks connected segments and arcs by point id, so a fill follows edited points. It refuses a direction point off the circle and refuses self-references. Swap ends (`clockwise`) reverses the walk and fills the complementary arc's region consistently.
  - The hatch is capped at 1025 lines and clipped to the path.
- **Zero-width or inverted ranges** are refused in `validation.ts` (`fillRange` refine), `FunctionFill.update` (`lo < hi`), `examAxis` (thousandths span > 0) and `curveRegions` (`!(lo < hi)`).
- **fit.ts:** displaced labels are counted in pixels at the fitted scale, and offsets larger than the frame are dropped from the extent. It looks right.
- **graphSyntax.ts:** this branch only changed style keys (fills, weights, offsets, leader). The `styled` guard stops an arc boundary becoming a function fill and the reverse. The parser itself (implicit multiplication, -x^2, domains) is unchanged on this branch and I did not re-verify it.

## Persistence, collaboration, performance (questions 4–5): looks right

- **Statistics save:**
  - One write of `data`, between two `captureSync` calls, is one Undo step.
  - It is a whole-value replace guarded by a compare-and-swap: `JSON.stringify(target.data) !== before` refuses with "This diagram changed…", keeping the draft (`boardStatistics.ts:148-159`).
  - It also re-checks lock, readonly, same board and element existence before writing.
- **Plane options:**
  - `hideGrid` and the axis or number switches go through `binding.setBoard`, which writes and is undoable.
  - `ppu`/`ppuY` and the camera are written `withoutTransact` on close, like `ppu` before. An absent `ppuY` means square units.
  - Card, editor and SVG preview share `planePaper`/`viewOfPlane`.
- **Constructions:** the point and its line or segment are added with one `addAll`. A move that would clip a foot is refused as a whole (`feetFit`; `write` skips when unchanged).
- **Performance:**
  - `StatisticsEditor` calls `watch()` at the root, so each keystroke re-renders the dialog, runs one zod parse and repaints a 1200×720 canvas. That is cheap at these sizes (≤24 bins, ≤16 rows).
  - The function-fill parse is cached (`markExpression`).
  - `curveRegions` adds two `functionRuns` (≤4000 samples each) per filled function per frame, roughly tripling that row's cost. At 100 elements all filled this would be noticeable while panning; it was not measured.
  - No new global listeners are added; `StatisticsEditor` has none.
- **Pie angle marks** use the chart's existing `update({spokes: …})` write pattern. The pattern predates this branch.

## Frontend rules (question 6)

- Good:
  - Strings go through paraglide, except F7.
  - Existing `Input`, `Select`, `IconButton`, `Button`, `Switch`, `ToolbarButton`, `SelectField`/`CommitField`, `SimpleDialog` and `FormAlert` are reused.
  - Field arrays use `useFieldArray`.
  - react-hook-form `formState` is destructured (`const { isSubmitting } = formState`).
  - `cn()` is used.
  - No `tabular-nums`, chevrons, underlined buttons, `any` or `api/gen/model` imports in the new code.
  - Grids use `minmax(0,…)`, and the list pane only caps its height at `md:`, so it works at 360 px.
- Issues: F6 (hint text and a grey placeholder) and F7 (hand-built button). Statistics validation is a hand-written zod schema in `statisticsData.ts` mirroring `BOARD_CATALOG.limits`, not a generated validator; I am not flagging it, since board elements have no generated API schema.

## Merge integrity (question 7): confirmed intact

- `messages/en.json` and `zh.json`: no duplicate keys. Every key that `1e50eb26f` and `08490387f` each added or changed relative to the merge base `635b085a5` is present in HEAD with that side's value.
- 347 new keys relative to `1e50eb26f`, all present in both files with matching placeholders. All are used in `src` (`files_film_webgpu_still` in `FilmView.tsx:368`).
- Three keys were removed (`drawing_board_solid_add`, `graph_mark_dashed`, `drawing_pictures_and_films_too_many`) and none is still referenced. No key became unused because of the branch.
- `validation.ts`: the coding side's `program: z.literal(true).optional()` is present. `tooManyPictures(true)` → `tooManyPictures()` matches the branch's new zero-argument `picturesMax.ts:11`.

## Decisions (`human/frontend/plate-editor.md`, graph and statistics entries this branch recorded)

- PASS: 2026-12-05 Geometry piece, as amended 2026-12-13. Polar keeps grid and axes: `planePaper` forces them for polar. The shape editor has no grid snapping (`onGrid()`).
- PASS: independent Y scaling plus grid, X axis, Y axis and numbers switches for Cartesian planes; polar units equal (`GraphEditor.tsx:1655`, `planeEditing.ts`, `boardPlane.ts`).
- PASS: exam notation (dotted, parallel chevrons, weights, label offsets, curved fills, hatching).
- PASS: editable box plots, unequal-width density histograms, keyed stem-and-leaf. Data entry is hidden when answering (by role); supplied diagrams are locked. The equal-width frequency gap (F1) is outside this decision.
- PASS: frequency polygons and cumulative curves (conventions in F2 and Q1).
- PASS: blank exam grids without answer data.
- PASS with a note: exam box plots. Schematic positions store no solved values. The regular-axis variant stores the solved values in the JSON; this is disclosed in the editor.
- PASS: closed regions bounded by segments and directed arcs that follow their points.
- PASS: crowded bar names angled; fixed at 45°, which is inside "about 30–45".
- PASS: linked parallel and perpendicular lines, feet, internal bisectors, ratio division.
- PASS: labels, dimension arrows, leaders, pie angle marks.
- PASS: refusing a construction or move that clips a foot (`feetFit`, `newConstructionPoint`). Pie slices picked at the exact pointer angle (`pointerAngle`), spokes drawn at whole degrees (`clockAngle`).
- NOT CHECKED: recalculating linked constructions while resizing a shape (`boardShapeMarks.ts`, outside my paths).

## Bench reports

`2026-12-13-dse-canvas.md` proposed sequence:
1. Box presentations without inferred answers: built (values, grid, custom labels, shape). The grid variant still stores the values.
2. Closed-path hatching: built (`regions.ts`, `ArcBoundary`).
3. Fixed projections and edge splitting for solids: not my surface.
4. Keep comparing renderers, including absent-label checks: no absent-label assertion found in my surface's tests.

`exam-diagrams.md` item 4 (box plots, keyed stems, polygons, ogives, density histograms, pie angle marks): built. `exam-followup.md`: the construct example (foot, bisector, 1:2 ratio) is built and parity-checked by the author.

## Docs

- `openwiki/frontend/plate-editor.md` describes the statistics behaviour as the code does (density heights, raw counts for polygons and curves, schematic positions).
- `openwiki/test-catalog.md` lists `statisticsData.test.ts`, `statisticsPaint.test.ts`, the graph tests and the new drawing-board specs.

## Test gaps

- No unit test pins equal-width histogram labels (F1), polygon end anchoring (F2) or the spreading of non-touching schematic labels (F3).
- No test for `ArcBoundary` or `FunctionFill` draft behaviour (partial path, inverted range kept as a draft), or for `GraphConstruction` invalid-ratio feedback.
- `regions.test` does not exist. `curveRegions` with crossing curves or an asymptote and `arcRegion` with a clockwise arc are covered only indirectly by `draw.test.ts` and e2e.
- No test asserts the regular-axis box values are absent from what a student is sent (they are present by design, see Answer leaks).

## Not done

- Rust painter parity beyond spot reads. I confirmed that F1 and F3 are mirrored and that `js_string` matches the JS labels.
- Re-verifying the unchanged expression parser.
- Whether `setPlaneOpener(gfx, openPlane, !answering)` lets a student open a question plane's row list (which would show LaTeX).
- `boardShapeMarks.ts` resize linking.
- e2e specs: read, not run.
