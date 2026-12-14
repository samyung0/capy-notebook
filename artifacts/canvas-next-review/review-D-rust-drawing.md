# Review D: the Rust picture renderer compared with the browser painters

Worktree `/Users/sam/.codex/worktrees/canvas-next/capy-notebook`, diff `1e50eb26f..HEAD` (5e3d54b05). Read-only: I ran no cargo. I wrote a pure-Python copy of `compare.rs`'s `differing()` to the scratchpad and ran it on the reference PNGs. My counts match the budgets minus 16: frequencies 2971/2987, exam-grids 1813/1829, exam-regions 1782/1798, statistics 745/761, solids 494/510. `git status --short` is clean.

How it was checked: I read Rust and TS side by side for every hunk on this surface: statistics, solids (mesh, figure, form, surface, round_section, measurement, paint) and chart pie angles. A subagent read the planes, graphs, marks and images with the same brief. Its result is summarised under "Agrees", and I spot-checked its robustness claims.

## Summary

The Rust picture is a close port. For every construct the developer listed, the two sides compute the same numbers and take the same branches:
- projection and hidden-edge decisions;
- planeBend, facesBend and lineFace;
- edge ratios;
- round sections and their measures, measurement text and its rounding;
- nets and labels: placement, manual offsets, sizes and leaders;
- right-angle squares, chevrons and ticks, dimension arrows;
- all statistics layouts, including the cumulative curve;
- pie angle marks.

String widths use UTF-16 counts on both sides. `js::hypot` copies V8's, so the validation and placement maths should round the same way.

I found no reachable disagreement that changes a figure, and no reachable panic. The open items are a latent label-avoidance difference that cannot be reached today, CI and cost risks, and maths that both sides share and Epo may want to rule on.

## Confirmed defects

**D1 (low, confirmed by reading; not reachable today).** Rust avoids the sphere outline for more labels than the browser does.
- Where: `collaboration-rs/crates/picture/src/kinds/solid/figure.rs:1288-1309` builds `rim` when the card has a measured section **or any text mark**. `figure.rs:1319-1326` then passes it to every `LabelSpace`, including text and section-label placement.
- Browser: `src/features/solid/figure.ts:1139-1150` adds the outline only when there is a measured section. It passes `measurementRuns` only to the `section` case. Text and section labels get `runs` only (`figure.ts:1171-1186`, `1231-1238`).
- Effect: a text label attached to a point near a sphere's outline could be moved in Rust and not in the browser.
- Why it is not reachable: a sphere has no edges or flats, so a sphere's text mark can only be free-placed, and free-placed text is never moved. A ball cannot be stacked, and section labels go only on polyhedra.
- Fix: pick one rule before text on spheres becomes possible.

## Questions (plausible, not settled)

**Q1 (medium). The Linux x86_64 comparison has not been run, and the references only freeze today's difference.**
- What the test does (`tests/compare.rs`, unchanged on this branch):
  - Each fixture's Done budget is its count when the references were made plus `KEPT_BUDGET = 16`.
  - The `.drawn.png` check allows 16 moved pixels.
  - CI runs the whole workspace on `ubuntu-latest` (`.github/workflows/ci.yml:235`), so the compare test does run on Linux.
- Risks:
  - All references were made on Apple Silicon. Solids and curves call std `sin`/`cos`/`atan2` (about 50 call sites under `kinds/solid`, `statistics.rs` and `kinds/plane`). Hatching paints about 1000 lines per region. On x86_64 a few antialiased edge pixels can move, and more than 16 in one fixture fails CI.
  - Within a passing run, a change of 16 pixels or fewer is invisible to both checks: one 6 px tick, a small dot, or a single 1 px dash.
- What I checked myself:
  - The diff maps for frequencies, exam-grids, exam-regions, statistics and solids. Every differing pixel is text antialiasing, CJK glyph shapes, or the antialiasing of 1 px lines that fall between two pixels. Examples: the exam-grids 160 gridline is (169, 169) in the browser and (183, 183) in Rust; a whole line in the solids cube differs only by antialiasing.
  - I did not diff exam and exam-constructions. Viewed by eye, they look identical.
  - So the budgets were set by measuring, not loosened to hide a disagreement. But a disagreement already present when the references were made would also have been frozen in.
- To settle: one CI run on this branch.

**Q2 (low–medium, cost). Each hatched element paints a mask the size of the whole picture.**
- Rust: `plane/canvas.rs:411-449` emits one `ClipPath` per hatch. `paint.rs:1271-1288` allocates a 1568 × 980 mask for it and, inside an outer clip, multiplies every pixel. Exam bars and statistics use one each.
- Planes allow up to 2 × `QUESTION_GRAPH_ELEMENTS_MAX` elements with `hatch: true`. Several such planes on one board could approach the child's 5 s deadline (`server/src/pictures.rs:44`). The board's picture would then be refused for marking and MCP.
- To settle: time `render` on such a board. A fix would size each mask to the clip's bounds.

**Q3 (medium, a student leak in the data, not the picture). A regular-scale box plot keeps its exact five values in the board.**
- What decides the shape: `positions` means schematic. `values` with `axis` means a regular scale, with no values printed. `values` alone prints the five numbers.
  - Rust: `statistics.rs:135-185`, `409-411`. Browser: `statisticsPaint.ts:36-43`, `75`.
  - Both renderers pick the same shape from the same keys. Neither picture prints values in the regular-scale or schematic shapes.
- The leak: the regular-scale shape ("read Q1 off the grid", fixture exam-regions top-left) stores the exact `values`. The 2026-12-13 rule "store visual positions for unknowns without solved values" was applied to the schematic shape only.
  - A student who receives the question board can read the answer from the data, even though the editor hides the data pane.
- To settle: check whether question boards sent to students carry `statistics.data` (outside my surface: question delivery and MCP fetch).

**Q4 (low, maths both sides share; for Epo).**
- Histograms always plot frequency density, at `n × 1e10 / width` in thousandths. With equal bins of width w, the axis shows frequency ÷ w. That is only right if the y label says density, and the label is free text (the editor hint says "Frequency density").
- Frequency polygons plot raw counts at class midpoints even with unequal widths. Fixture `frequencies` bottom-left has class widths 5, 4, 12, 4 and 15, and exam convention would need density there.
- Both renderers agree (`statistics.rs:620-631`, `statisticsPaint.ts:281-288`).

**Q5 (low). Text width decides whether bar names are angled.**
- `exam_bars` angles the names when the longest category is wider than 512/n − 3 (`statistics.rs:476`, `statisticsPaint.ts:121`). That width is measured with each side's fonts: the browser's Arial and CJK fallback, and Liberation Sans plus the server's CJK face.
- A category near the threshold could be angled on one side and level on the other. The 24-bar CJK fixture agrees.

## Answers to the developer's questions

1. **Mathematical agreement.** Same formulas and branches. Where it matters, the Rust tests' expected values were produced by running the TS.
   - **Projection and hidden edges**
     - `turned`/`project` agree, and so does `line_look` (`figure.rs:211-243` vs `figure.ts:276-303`).
     - Panel joins: Rust clears an edge's faces where TS deletes the edge. Every reader filters on that, so the effect is the same (`mesh.rs:654-695` vs `mesh.ts:132-162`, 486-487).
     - Custom solids use the occluder spans (`surface.rs:202-274` vs `surface.ts:110-156`).
     - A flat net dashes its two-face folds. Original letters show only with `showLabels`.
     - Pyramids: all three bases, apex at the base centroid, apex named V.
   - **`planeAngle`:** the bend at the shared foot or at t = 0.5, with clipped arms, and the second ray reversed when the angle is obtuse (smaller angle, up to 90°). For F, H, A, E on a cube this gives arctan √2 = 54.74°. The label is the stored text; neither picture computes degrees.
   - **`faceAngle`** (the inside fold) and **lineFace** agree.
   - **Measurement text:** `floor(v·100 + 0.5 + 1e-9)/100`, "< 0.01" for zero (`measurement.rs:15-35` vs `measurementText.ts`).
   - **Edge ratios:** `lerp` by the stored t on both sides, so 5∶3 stays at 62.5% after deformation.
   - **Round sections:** the same clipping, the same 64 cosine-spaced samples, the same 24-node Gauss–Legendre area, and the same slant and distance lines (`round_section.rs` vs `roundSection.ts` and `sectionMeasure.ts`).
   - **Marks:**
     - Right-angle squares, chevrons and ticks (`segment_marks`), dimension arrows with their gap and caption.
     - Leaders are drawn past 28 px for measured labels and always for name and point leaders.
     - Label placement candidates and manual offsets, clamped to the card. Saved sizes go to the font.
     - Pens: widths are divided by the card scale, and dashes [6,5] and dots [1,5] are scaled too.
   - **Statistics:** the exam grid's thousandths arithmetic and label skipping; all three box-plot shapes and the crowded-label spreading pass (identical code); stem-and-leaf scaling; histogram density with ticks in 1e-7 units; polygon midpoints.
   - **Cumulative curve:** the same Bézier through the same points. Each control point uses the smaller adjacent slope, so both stay inside their interval's y range. The curve is therefore monotone and cannot rise above the total or dip.
   - **Pie angle marks:** a square for slices within 1e-8 of 90°, otherwise 1–3 arcs at r·(0.2 + 0.045j).
   - **Planes** (subagent): independent X/Y ticks and the grid, axis and number switches; polar planes use equal units; geometry planes draw paper only; line styles and weights; arrows; chevrons; leaders; label offsets; function fills; arc and segment region walks; hatch spacing, slope and opacity. All agree.
2. **Robustness.**
   - I found no reachable panic. Indexing is guarded by the parsers:
     - Statistics: at least 1 bin, at least 2 for a polygon; edges strictly increasing in thousandths; at least one positive count; a non-zero span.
     - Custom solid faces: convex, at least 3 corners, no repeated vertices. Net label indexes are validated.
     - Every figure line has at least 2 points.
   - Font sizes stay positive at the catalog limits (6-character categories, 24 bars, 16 rows, 32 leaves). The smallest is a bar label of about 2 px.
   - Float-noise vertices round the same way on both sides, because Rust uses `js::hypot` and the dot and cross products in the same order.
   - Collinear section or shade points are rejected by `convex`/`planarConvex` on both sides, so nothing is drawn. A zero-height pyramid is ruled out by `SOLID_SIZE_MIN = 1`. An off-centre apex is a custom surface.
   - **Panic containment:**
     - Drawing runs in a child process per draw (`server/src/pictures.rs`), for questions, previews and MCP alike. A panic fails only that request, as `Outcome::Failed` and a 5xx.
     - A panic that repeats on a board the teacher can save would still mean that board never gets a marking or MCP picture.
     - The in-process validators (`valid_statistics`, `valid_surface`, `valid_section`, `valid_solid_text`, `unbounded`) run in `spawn_blocking` or a `tokio::spawn`'d request. The release profile is `panic = "unwind"`, so a panic there costs one request, not a room or the process.
3. **Cost.**
   - Solids are bounded by the limits (16 vertices, 24 faces, 48 edges), so the occluder spans cost at most edges × faces × corners, which is tiny.
   - Statistics loops are at most 60 grid lines plus 100 exam intervals.
   - `chain()`'s `insert(0)` is quadratic only in run length (at most a few hundred).
   - The only per-pixel work driven by element count is Q2.
4. **Reference tests.** See Q1.
   - New fixtures: exam (105), exam-constructions (88), exam-regions (1798), exam-grids (1829), frequencies (2987), statistics (761).
   - The only existing fixture changed is solids (budget 449 → 510). Its done and drawn references both changed by about 2100 and 1700 pixels: corner names moved off edges, which matches the 2026-12-13 decision.
   - I viewed every pair:
     - Each pair agrees.
     - Hidden edges are dashed correctly.
     - No text is clipped. The angled CJK names stay inside the card.
     - No labels overlap, except the cube's italic "90°" crossing edge EF in solids, which is the same on both sides (angle captions have no collision avoidance by design).
     - Box-plot shapes leak no values in the student-facing shapes.
5. **Student leaks.** The pictures print only what the shape says (see Q3). Exam bars store visual heights plus typed labels, so no solved value is stored there.

## Decisions in `human/` that touch this surface

All pass for both renderers:
- Cartesian Y scaling and switches; polar units stay equal; geometry planes stay blank.
- Exam notation: dotted lines, chevrons, weights, label positioning, curved fills and hatching.
- Solid segments: Auto, solid, dashed or dotted.
- Statistics: editable box plots, unequal histograms, stem-and-leaf, frequency polygons, cumulative frequency, blank exam grids, the three box-plot shapes.
- Arc and segment hatching; angling crowded bar names (45° on both sides, inside the "about 30–45°" range).
- Custom polyhedra with automatic hidden edges.
- Names moved clear of edges, custom face marks centred (`surface_frame`), chevrons on the visible span.
- Visible arms for three-point angles; dividing lines around inset attachments hidden.
- Saved shading (alpha 0.22); nets showing original letters and decluttered.
- Parallel cuts, curved sections and their measurements; labels sized with the card.
- Saved label sizes, offsets and leaders; equal-length ticks; plane angles.

## Test gaps

- No fixture or unit test on either side for crowded box-plot label spreading. The fixtures' values (2, 5, 8, 9, 16 and 7, 15, 23, 37, 49) never trigger it.
- No test for the bar-angling threshold near its boundary, or for emoji or CJK width parity (see Q5).
- Linux compare not yet run (Q1). A change of 16 pixels or fewer per fixture goes unnoticed by both checks.
- No Rust test pins the browser's rule for when the sphere outline is avoided (D1).

## Not covered

- Plane, mark and image internals I did not re-read myself. The subagent found no disagreement; its only question is Q2 and the low-severity Q2b below.
- Q2b (low): arc-region fills use a tolerance in pixels, 0.5/max(ppu). The card and the server picture use the same ppu, but the MCP list preview (`boardPreview.ts`) scales ppu by k ≥ 0.5, so a region near the tolerance can fill differently there.
- `settle.rs`/`write.rs`: construction refusal and recomputation on resize (another reviewer's surface).
- Whether students receive `statistics.data` (Q3).
- Timing the hatch cost (Q2). Diffing exam and exam-constructions with the script (viewed by eye only).
