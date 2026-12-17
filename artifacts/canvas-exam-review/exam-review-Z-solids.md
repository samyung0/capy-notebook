# Review Z: solids, angle marks, connectors, protocol 57 (codex/canvas-exam, ff831909e)

Diff `f41980b6b...codex/canvas-exam`. Read-only. All paths relative to the worktree
`/Users/sam/.codex/worktrees/canvas-exam/capy-notebook`.

## Runs

- `cd collaboration-rs && CARGO_INCREMENTAL=0 cargo test -p items -j 2`: all green (parity.rs 2/2, quiz.rs 58/58, flashcards_parity 2/2, the rest green).
- `vitest run src/features/quizzes/parity.test.ts src/features/solid/figure.test.ts src/features/solid/paint.test.ts src/features/blocksuite/solidConstruction.test.ts src/features/graph/draw.test.ts`: 5 files, 90 tests passed. The parity corpora are current.
- `cargo test -p picture --lib -- solid connector plane`: 65 passed.
- `cargo test -p picture --test compare` (macOS arm64): 9 passed, including `fixtures_draw_as_done` with the new `exam-print` fixture.

## Findings, by severity

### 1. Medium: the dotted cutaway (`discarded`) is not kept in step with later edits of the cut solid

`discarded` is stored on the surface part as absolute XYZ pairs (`src/features/solid/surface.ts:27`, written by `outcome` in `src/features/blocksuite/solidConstruction.ts:194-203`). After the cut is applied, `startReshape()` reopens the reshape tools on that surface, so all of the following are one click away:

- **Plain move / free deform keep stale lines.** `translated` and `deformed` spread the old surface (`src/features/solid/moveSurface.ts:67`, `src/features/solid/deform.ts:166`: `{ ...s, vertices }`). Only `vertices` and `faces` change, and `discarded` is left as it was. Example: cut a cuboid at 50% with Dotted cutaway on and keep the base side. Then plain-move one rim corner up 0.5. The kept edges follow the corner, but the dotted edge still starts at the corner's old position, leaving a dotted line that touches nothing. Both renderers re-centre `discarded` by the mean of the kept vertices (`mesh.ts:280`, `mesh.rs:332`). The whole dotted set moves with the centre but never follows the moved corner.
- **Edit as text silently drops it.** The text editor rebuilds the part as `{ faces, kind: 'surface', vertices }` (`src/features/blocksuite/SurfaceEditor.tsx:86`), and `editFaces` writes `[{ ...next, id }]` (`src/features/blocksuite/boardSolidEditor.ts:2564`). Opening Edit as text and saving without any change keeps the part id (the `same` branch) but removes the dotted outline.
- **Crease, fold, raise and a second cut also drop it.** Each builds a fresh `checked(...)` surface. A net drops it too; that one is documented in canvas-geometry.md ("A net cannot also store a cutaway").

Undo is fine because the form is one Yjs value. Corner letters are unaffected: `discarded` vertices are pushed after `shape.corners` in both meshes, and the TS test asserts `names` = 8 for the frustum. Kept corners keep their names, as checked in 2026-12-15 fix 4.

No test covers any of these. Possible fixes: on any edit that moves vertices, either carry `discarded` along with the vertices it touches or clear it, and have Edit as text keep the field when it is unchanged. The choice between those needs a decision.

### 2. Low (P8, REPEATED): the angle scale set is hand-copied in six places, not taken from the catalog

`[0.5, 1, 1.5, 2, 3]` is a literal in each of these places:

- `src/features/graph/angleStyle.ts:2`
- `server/internal/questions/questions.go:1209`
- `collaboration-rs/crates/notes/src/questions.rs:611`
- `collaboration-rs/crates/picture/src/kinds/plane/graph.rs:229`
- `collaboration-rs/crates/picture/src/kinds/solid/form.rs:693`
- `collaboration-rs/crates/server/src/board_agent/solid.rs:280`

The error text "0.5, 1, 1.5, 2 or 3" is also copied, and the MCP guides spell the values out by hand (canvas-geometry.md:263, canvas-math.md:26). None of these is in `server/internal/boardcatalog` / `board.generated.ts` / `board-catalog`. Today all six copies agree; the risk is that they drift later. The brief asked for the bound to come from the catalog. It does not.

### 3. Low (P2/P10, partly REPEATED): no drawn fixture for the cutaway or plane angle scaling, and the e2e does not check what is stored

- `collaboration-rs/crates/picture/fixtures/exam-print.json` covers a solid `planeAngle` with `arcScale`/`labelDistance` 1.5 and a `strokeStyle: "dot"` connector. No fixture has a surface with `discarded`, and no plane angle uses `arcScale`/`labelDistance`.
- Rust plane angle scaling (`plane/elements.rs:808-876`) has no test at all; only TS `draw.test.ts` covers it.
- The Rust cutaway test `dotted_cut_edges_survive_projection_without_becoming_faces` only counts lines.
- The e2e (`e2e/editor/drawing-board.spec.ts` ~4914) ticks Dotted cutaway and checks the box stays ticked across Base/Far side. It never applies the cut or checks `form[0].discarded`.

Reading the code, the two painters agree (details under P2 below). Nothing compares their pixels for these two features.

### 4. Nit: in rough mode, dotted connectors draw as short ticks, not dots

Plain dotted connectors use round caps in the canvas (`element-renderer.ts:165`), DOM (`dom-renderer.ts:173`), board preview SVG and Rust `round_stroke`. With `[1, 2w+2]` that gives round dots everywhere. In rough mode, rough.js strokes with the default butt cap and Rust `rough::paint` uses `LineCap::Butt` (`rough/mod.rs:139`). Each dot is then 1 px long and w px wide: a small tick across the line. The two renderers agree, so this is purely cosmetic and only applies to `rough: true` connectors.

## Checks that came out clean

**Angle arcs, plane.** Both renderers compute radius = `ANGLE_RADIUS * arcScale`, and the right-angle square side is scaled the same way (`draw.ts:978-1026`, `elements.rs:826-876`). The label distance is `labelDistance * (reflex ? outer*1.6 : min(max(70, outer*1.6), max(outer*1.6, 15/tan(half))))`. With no keys, `outer ≤ 24+2·4 = 32`, so `outer·1.6 ≤ 51.2 < 70` and the formula reduces to the old `min(70, …)`. Old boards draw exactly as before, in both renderers. The hit test (`marks.ts:259`) scales the radius. The graph text syntax keeps both keys (`graphSyntax.ts:818`). The Rust notes fence shape accepts them (`fences.rs:328`).

**Angle arcs, solid.** `angleArc` (TS `figure.ts:373-396`) and `angle_arc` (Rust `figure.rs:403-433`) agree: rho × arcScale, label at rho·1.9·labelDistance. Both apply to angle, lineFace and faceAngle/planeAngle. Defaults are 1, so old boards are unchanged. The validators all limit these keys to the four angle kinds: TS `form.ts:772-785`, Rust picture `form.rs:685-706`, board_agent `solid.rs:277-305`. The Two planes half-plane (0–180°) and L-prism tests in `figure.test.ts` still pass.

**Cutaway geometry.** `splitPlane().discarded` (`construction.ts:451-463`) clips each original edge to the removed side and never dots the new rim. Edges with one end on the plane are kept whole. The number of lines is at most the source's edge count, which is at most `SOLID_EDGES_MAX`. The dotted part draws with the dotted pattern `[1,5]` (TS `paint.ts:135,219`, Rust `solid.rs:181`), and the kept part's hidden edges are dashed `[6,5]`. `hiddenEdges` has only dashed/hidden/shown, so a hidden edge can never look like the cutaway. The fit includes the dotted points (the test checks they stay inside the 20 px card margin). The storage rules match in TS (`form.ts:591-595`, `surface.ts:46-56`) and Rust (`surface.rs:133-148`): a `net` or a `discarded`, never both; 1..`SOLID_EDGES_MAX` lines; coordinates within ±`SOLID_SIZE_MAX`; no zero-length line. Go has no solid validator; that is by design, since Rust checks and new canvases are preflighted through Rust `/check`.

**Dotted connectors.**
- The canvas, DOM and Rust plain-line renderers and the board preview SVG all use `[1, strokeWidth*2+2]` (`element-renderer.ts:92`, `dom-renderer.ts:379`, `connector/mod.rs:288-292`, `boardPreview.ts:555-560`).
- Shapes and note borders are unchanged. The panel's default `lineStyles` still leaves Dot out (`line-styles-panel.ts:105-109`); only the connector toolbar passes Dot (`config.ts:212`); shape renderers are untouched.
- The shape `strokeStyle` enum stays {dash, none, solid}. Connectors get their own `connectorStrokeStyle` {dash, dot, none, solid} in the Go, Rust and TS catalogs, so it is validated in TS `boardRules` and Rust `rules.rs` from the catalog.
- README local change 100 is recorded.

**Validators for angle keys.**
- TS `validation.ts:187-326` (graph) and `form.ts` (solid).
- Go `questions.go:1146,1207-1213` (plus `testdata/graph-geometry-marks.json`).
- Rust `notes/questions.rs:600-617`, `picture/plane/graph.rs:224-371`, `picture/solid/form.rs` and `board_agent/solid.rs`.
- The items parity corpora carry `arcScale: 2, labelDistance: 0.5` in both rust.json and ts.json, with the same Yjs float32 encoding, and are current (tests green).

**UI (P4) in scope.**
- The solid angle selects use the shared `selectField` (`solidLabels.ts:142-154`). The graph bar uses the shared `SelectField` (`GraphToolBars.tsx:620-640`).
- The Dotted cutaway checkbox is a lit `<input type=checkbox>`, exactly like the existing Shade section checkbox next to it. It follows the current pattern and is not a new deviation.
- New strings go through paraglide (`graph_angle_radius`, `graph_angle_distance`, `drawing_board_cutaway`, in en and zh). There is no new hint text. The connector tooltip "Dotted" is English inside vendor, like the existing "Solid"/"Dash"/"None" there.
- The solid resize callback deletes the key when the value is 1, and so does `restyled` for plane angles. Choosing 100% stores nothing, so the default stays canonical.

**Protocol 56 → 57 (P1).** `CLIENT_PROTOCOL` = `MIN_MATERIAL` = 57 in `protocol.rs:172-175` and `protocol.ts:214`, and the outdated test is extended (56 is now outdated). New stored keys in the whole diff, each with its validators:

| Where | Keys | TS | Rust | Go |
| --- | --- | --- | --- | --- |
| Plane record | `axisArrows`, `borderless`, `darkHatch`, `denseHatch`, `outsideTicks`, `thickHatch`, `xTicks`, `yTicks` (optional booleans, default false) | catalog | catalog | catalog, in sync |
| Graph angle element (plane and question graphs) | `arcScale`, `labelDistance` | see above | see above | see above |
| Solid angle marks (angle/lineFace/planeAngle/faceAngle) | `arcScale`, `labelDistance` | `form.ts` | picture `form.rs`, board_agent | none (Rust checks) |
| Solid surface part | `discarded` | `form.ts`, `surface.ts` | `surface.rs` | none (Rust checks) |
| Connector | `strokeStyle: "dot"` | catalog | catalog | catalog |
| Statistics `data` | `borderless` (every kind); box: `boldBox`, `noCaps`, `noFill`, `shallowBox`, `titleAtEnd`; examBars: `barWidth` (narrow/wide), `darkHatch`, `denseHatch`, `thickHatch`; cumulativeFrequency: `straight`; stemLeaf: `headings{stem, leaves}`, and `key` now optional | `statisticsData.ts` zod | `picture/statistics.rs` (via the `statisticsData` rule) | none, as before |

All of them are covered by the 57 bump.

## Patterns

- **P1 Protocol:** NOT REPEATED. Every new key is covered by 57, every relevant validator accepts it, and bad values are refused (tests `figure.test.ts` arcScale 99, Rust board_agent, Go testdata).
- **P2 Browser vs Rust:** NOT REPEATED in behaviour (traced above; the compare harness passes for the exam-print fixture). PARTLY REPEATED in coverage: no fixture for the cutaway or plane arcScale (finding 3).
- **P3 Exam convention:** NOT REPEATED. The removed part is dotted and distinct from dashed hidden edges, and only original edges are dotted, not the new rim. Arc sizes are a scale on the old default.
- **P4 UI rules:** NOT REPEATED (shared selects; the checkbox matches the existing sibling; paraglide).
- **P7 Stale generated files:** NOT REPEATED for the parity corpora (cargo and vitest green). Catalog TS, Go and Rust are consistent for the plane and connector keys.
- **P9 Stored identity:** NOT REPEATED for marks and letters. Cutaway lines are not identities, but they go stale on a move (finding 1).
- **P10 Tests:** PARTLY REPEATED. The cutaway has unit tests but none for move or Edit as text, and the e2e never checks the stored value. Rust plane angle scaling has no test (findings 1 and 3).
- **Also P8:** REPEATED (finding 2).
