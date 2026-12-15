# Review E: the solid (3D figure) editor and its geometry

Worktree `/Users/sam/.codex/worktrees/canvas-next/capy-notebook`, `git diff 1e50eb26f HEAD`.
Method: I read the full current files (figure.ts, construction.ts, deform.ts, moveSurface.ts, net.ts, surface.ts, roundSection.ts, sectionMeasure.ts, planeMarks.ts, form.ts marks/checks, the mesh build, boardSolidEditor.ts in full, solidConstruction/solidPlanes/solidDivision/solidNet/solidLabels/solidRoundCut, SurfaceEditor.tsx, boardSolid.ts, boardEditorShell.ts, the vendored hook, the CSS diff). I traced calls into unchanged code where behaviour depends on it (Yjs keyed marks, shell undo, mesh normals, catch.ts).
I ran one temporary single-file vitest (`src/features/solid/zzReviewE.test.ts`, now deleted) for the numeric checks marked "ran".
`git status --short` is empty. For a short time it listed a change to `collaboration-rs/crates/server/src/board_agent/solid.rs` that I did not make; it has since gone.

## Confirmed defects

### 1. HIGH: Angle → Two planes always draws the angle of 90° or less, reverses the arm away from the picked point and disagrees with Dihedral angle on the same faces
- `src/features/solid/figure.ts:428-433` (`planeBend`):
  `const end = dot(unit(first), unit(second)) < -1e-12 ? sub(middle, second) : add(middle, second);`
  The Rust mirror does the same at `collaboration-rs/crates/picture/src/kinds/solid/figure.rs:360+`. `src/features/solid/planeMarks.test.ts:132-133` asserts this behaviour on purpose: a D on the other side gives the same bend.
- How the arm is chosen: both arms start as the perpendiculars from the shared line towards C and towards D. When their dot product is negative, the second arm is negated. The picked points therefore decide the *planes* but not the *half-planes*. For an obtuse dihedral the second arm points away from D, lies in the other half of plane ABD and leaves the solid. The 90° limit is decided only here. The value shown (`solidPlanes.ts:237`, `degreesAt(bend.middle, ...bend.arms)`) and the drawing (`figure.ts:1335-1350`) both follow from it.
- Reproducer (ran): a right square pyramid with base 5 and AB∶AV = 5∶4 (h = √3.5).
  - `planeBend(V, B, A, C)` gives **50.13°**. The second arm's dot product with (C − foot) is **−15.2**, so it points away from C.
  - `facesBend(ABV, BCV)` on the same pair gives **129.87°**, which matches HKDSE 2023 P2 Q40's cos θ = −25/39.
- Expected: the HKDSE convention for "the angle between plane ABV and plane BCV" is the angle between the half-planes that hold the picked points, so 129.9° here. The arms should stay on the picked points' sides, inside the solid. Actual: 50.1°, with one arm drawn outside.
- Who is affected: students see θ marked at the supplementary angle on a question diagram. Teachers get two tools that answer one question differently.
- The choice is recorded only in the pane text (`drawing_board_planes_points_help`: "The smaller angle is shown"), the MCP guide (`server/internal/mcpserver/guides/canvas-geometry.md:263`, "the smaller angle up to 90°") and openwiki. No `human/` decision records it. The 2026-12-14 decision says only "one point per plane, with automatic perpendiculars".
- Fix direction (needs Epo's call): keep `second` un-negated so the arms follow the picked points (same as `facesBend`), or offer both. The same change is needed in Rust, the guide and the test.

### 2. MEDIUM: Cutting a solid and keeping Side 1 or Side 2 throws away the corner letters; saved vertices carry floating-point noise
- `src/features/solid/construction.ts:432-436` (`half` re-indexes the survivors by sorted original index). Corner letters come from the index (`mesh.ts:507-525`, `LETTERS[letter++]`). Apply writes a new part id (`boardSolidEditor.ts:2569-2571`), so the teacher's name marks are hidden as well.
- Reproducer (ran): a pyramid with base 10 and h 14.55, cut through B, C and 72% of A→V.
  - The positive half keeps `[B, C, V, cut, cut]`, which become A, B, C, D, E. The preset's own V becomes C.
  - Saved vertices include `-1.3999999999999995`, `3.2010000000000014` and `-1.4000000000000004`.
  - The section area is 78.568, which is correct.
- Expected: surviving corners keep their letters or names (old index to new index is known inside `half`). Actual: re-lettered from A, and the teacher must rename every corner.
- The noise comes from `locationOf` at `construction.ts:396`. Net poses already round with `toFixed(10)` (`net.ts:129`), but cuts do not round. The noise shows in **Edit as text** and roughly triples each vertex's bytes in every form write.

### 3. MEDIUM: **Edit as text** keeps the part id while vertices and faces are deleted or reordered, so marks silently point at different vertices
- `boardSolidEditor.ts:2463-2468` calls `writeForm([{ ...next, id: part.id }])` whatever the topology change. By contrast, `writeMove` (`boardSolidEditor.ts:1379-1380`) gives a new id whenever the faces change, which hides the old marks.
- Reproducer (code trace): on a custom solid, rename D to β (stored as `nameId(part, kind, 3)`). Then Edit as text and delete vertex row C.
  - The old E becomes index 3 and is now labelled β.
  - Points, angles, `{face,u,v}` refs and length labels on later vertices or faces move the same way.
  - Indices past the end are dropped quietly (`pointOf` returns null, `mesh.ts:649-668`), so nothing crashes. But in-range refs silently point at the wrong place.
- The only guard is the hint text "Keep marked vertices and faces in order" (`drawing_board_solid_surface_hint`; openwiki line ~6476). This conflicts with the brief's rule that a missing referent must not silently point at another vertex. It also goes against the spirit of the 2026-12-06 "no mark is re-keyed" decision.
- Lazy fix: give a new part id (so marks hide until Undo, as `writeMove` does) when the vertex count or the face list changes.

### 4. MEDIUM: Free text placed in the editor lands elsewhere on the board card, the student's copy and the marking image, and drifts when the editor zooms
- `boardSolidEditor.ts:837-863`: the solid is ball-fitted inside `view.frame(available, pad)`, which follows zoom and pan. Then `projected.frame = available`.
- Free text is stored as fractions of `p.frame` (`solidLabels.ts:35-44`; drawn at `figure.ts:1155-1169`), so its position is relative to the whole room minus the panel, not to the solid.
- The card draws with a `'box'` fit over the card's own frame (`figure.ts:1598-1616`).
- Results:
  - (a) Zooming the editor scales the solid but not the free text, so text placed beside an edge moves off it.
  - (b) A wide editor room against a 300×250 card puts the same fractions at different places relative to the solid.
- Manual offsets (`labelOffset`, in pixels, `solidLabels.ts:65-69`) are clamped to different frames in the editor and on the card, so they differ the same way, though less.
- Confirmed by code; I did not measure how large the effect is. The Preview button (`previewCard`) lets a teacher check, but what the editor shows does not match what students get.

### 5. MEDIUM (AGENTS.md rule): new solid-editor inputs use native `<select>` and raw inputs instead of the existing components with react-hook-form and zod; about 30 new hint strings
- The solid editor's native `<select>` count went from 3 to 23:
  - `boardSolidEditor.ts` ×6, `solidConstruction.ts` ×8, `solidRoundCut.ts` ×3, `solidPlanes.ts` ×2, `solidDivision.ts` ×2, `solidNet.ts` ×1, `solidLabels.ts` ×1
  - Plus about 20 raw `type="number"` fields with hand parsing (for example `solidDivision.ts:157`, `solidConstruction.ts:594`, `solidRoundCut.ts:180`).
- On the same branch, `StatisticsEditor.tsx:15-20,457` uses `@/components/ui/Select` with RHF, and `SurfaceEditor.tsx` shows that React components can be mounted from the Lit host.
- About 30 new hint and help strings in `.capy-reshape-hint` rows, including `drawing_board_angle_pick_help` and `drawing_board_label_drag_hint`. `human/` records requests for only two: the custom-solid coordinate explanation (2026-12-13) and the drag-hint row (2026-12-14).

### 6. MEDIUM (AGENTS.md rule): new and changed container queries override larger screens with smaller-screen styles (desktop-first)
- `src/features/blocksuite/drawingBoard.css:3015` `(420px <= width < 660px)`
- `drawingBoard.css:3068` (changed from `width < 380px`), `:3237`, `:3379`, `:3586` `(width < 420px)`
- AGENTS.md requires base styles for phones, with larger screens overriding them.

### 7. LOW-MEDIUM: On non-convex custom solids, the arms of line-to-face and face-to-face angles get the wrong dashing
- Face normals are pointed away from the part's centroid (`mesh.ts:384-399`, `:423-428`).
- Ran: an L-shaped prism from the drawn base (0,0)…(3,0)(3,1)(1,1)(1,3)(0,3). The two notch faces `2-3-9-8` and `3-4-10-9` get normals `+z` and `−x`, where outward is `−z` and `+x`.
- Surface edges and segments use the occlusion masks (`figure.ts:930-966`, `:1097`, `:1289`), which handle either side of a face, so they are unaffected.
- But `lineFace` and `faceAngle` arms call `lineLook` (`figure.ts:1367`, `:1399`), which reads `p.shown` and ignores occlusion. An arm lying in a visible notch face is dashed, and an arm hidden behind another part of a non-convex solid is drawn solid.
- L-shaped prisms are common in exam questions. Arms of three-point and plane angles go through the masks and are correct, so the two kinds of arm disagree on one solid.

### 8. LOW: Constrained vertex moves skip the self-intersection check that Free deform applies
- `moveSurface.ts:65-66`: the non-free branch returns `validSurface(...) ? {...} : null` and never calls `intersects()`. `deformed` does call it (`deform.ts:165-167`).
- Ran: a custom pyramid (`fromPreset`) with the apex moved by [0,−6,0], which is 12 presses of the −0.5 Y step button (`boardSolidEditor.ts:2673-2686`). `translated` returns a valid surface, `intersects()` is **true**, and all four sides lie on the base. [1,−6,0.5] gives the same result.
- The editor then saves a degenerate solid with no warning.

### 9. LOW: Sizes are rounded only for display, and different panels round the same quantity differently
- `setSize` stores the typed value at full precision (`boardSolidEditor.ts:2199-2211`, `value` saved as typed). The field shows `shownLength`, which rounds to 2 dp (`:286`, `:2232`). So 3.742 is saved, and 3.74 is shown.
- `step=0.5` on that field (`:2230`) makes 3.742 a browser step mismatch, so the field is `:invalid` and the spinner snaps to multiples of 0.5.
- One edge of 3.742 reads:
  - "3.74 cm" from Label (`shownLength`, `:1218-1220`)
  - "3.742 cm" in Divide edge (`rounded`, 3 dp, `solidDivision.ts:202,204`)
  - "Length 3.742" in the edge inspector (`:2760`)
  - 2 dp half-up in section labels (`measurementText.ts`)

### 10. LOW (i18n): the Divide edge panel builds units and separators in code
- Unit label `'cm'` (`solidDivision.ts:188`) and text such as `rounded(choice.length) + ' cm'` and `` `${start} → ${end} · … cm` `` (`:202,204`) bypass paraglide.
- Every new `m.*` key used in this surface exists in both `messages/en.json` and `messages/zh.json`. I checked by script: all 347 new en keys are in zh, and no used key is missing. The three keys the branch removed are no longer referenced.

### 11. LOW: Nets of pentagonal and hexagonal prisms are refused
- `fitsNet` (`net.ts:28-33`) caps the flat net at `SOLID_VERTICES_MAX` = 16 vertices, counted as 2 + Σ(n−2).
- A pentagonal prism needs 18 and a hexagonal prism 22, so both show "net too large". Cube 14, triangular prism 10 and pyramid 8 fit. This limit is worth confirming with Epo.

## Questions (not settled)

- **Q1 (low): the vendored shape hook drops the whole update when a size is refused.** At `vendor/blocksuite/affine/blocks/surface/src/extensions/crud-extension.ts:141-145`, when `resize(..., true)` refuses, `surface.updateElement(id, props)` is skipped for all props, not only `xywh`. If a formatting or auto-fit caller sends `xywh` together with other props (for example font size and text), those other changes are lost with no message. To settle: list the callers of `crud.updateElement` that pass `xywh` with other props.
- **Q2 (low): tap tolerance on phones.** Edges, dots and hinge picks use `NEAR = 8` px (`catch.ts:29`, older than this branch), and frame corners use the shared `GRAB`. A tap on an edge at 360 px may be hard to hit. I could not test at 360 px (no browser allowed). To settle, run the 360 px e2e cases or test on the reference phone.
- **Q3: whole-form writes lose a peer's edit.** Granularity: `form` is one whole-JSON field (`boardSolid.ts:204-205`) holding sizes, custom vertices and faces, the net layout and its open %, and the cut result. Two peers editing at once lose one edit: for example one types width and the other height, or one applies a net while the other drags a vertex. Open drafts do reset correctly on stale (`boardSolidEditor.ts:766-799`). Marks are one Y.Map entry each (`boardSolid.ts:80`, `writeElements`), so a concurrent drag and rename of one label also lose one edit. This is in line with the 2026-12-05 "last edit wins accepted in most cases"; listed so Epo can confirm that the form is included.

## Checked and looks right

- **Two planes on a cube.** Diagonal FH with points A and E gives 54.7°, as in the trial. Existing unit tests cover the 2022 P2 cube (45°, 90°). The angle between a line and a face is correct: cube AG to the base gives 35.26° (ran). A point on the shared line gives null (ran), and the editor refuses it (`solidPlanes.ts:216-224`).
- **Round sections (ran).**
  - Cylinder r3 h10 at 30° tilt: area 32.648 = πr²/cos 30°.
  - Cone r3 h6 cut halfway: r 1.5 and slant 3.354, both exact.
  - I checked the profile and range maths and the Gauss–Legendre integration by hand.
- **Three-point cross-sections.**
  - Collinear picks, a plane that misses the solid and a plane along a face return null.
  - A plane through a vertex reuses the vertex.
  - Area and distance readings are correct (78.57 for the trial pyramid).
  - Parallel cuts store the typed quantity (`solidConstruction.ts:133-148`).
- **Face indices.** Preset and custom face indices line up for all six flat presets (ran), so `sectionLabel.base` and face refs from the preset's custom-solid copy are valid.
- **Edge division.**
  - 5∶3 is stored as `t = 0.625` along the 3D edge (`solidDivision.ts:26-39`). It stays at 62.5% through resize, rotation and planar vertex moves, because the ref is an edge fraction.
  - A deformation that splits faces gives a new part id, which hides the point until Undo. This is documented.
- **Attachments.**
  - Prisms and pyramids are attached only on a supporting face, so they cannot pass through the solid.
  - The inset footprint's homothety centre must be strictly inside the face, which keeps the ring panels convex and coplanar.
  - Inverted pyramids and offset apexes work.
  - Attachments merge into one custom solid (no parent to remove). Stacked tops dropped by a restack show a toast.
- **Nets.**
  - Layout search is bounded.
  - Flat panels are checked for overlap with a separating-axis test, and every pose is checked with `intersects`.
  - Saved layouts are found again by their parents on reopen (`solidNet.ts:44-95`).
  - Playback runs in the editor's own animation frame, which is cancelled on leave.
- **Undo.**
  - One action is one step for: cut, highlight with shading and labels (one `writeMarks`), shade, convert, net Apply, attach, label drag, size drag, typed angle names (joined) and step buttons.
  - The turn is written outside history on leave, and only if turned there.
  - Yjs map semantics keep a peer's newer value when undoing.
- **Locked solids and students.**
  - Double click opens no editor (`boardSolid.ts:279-281`), and the toolbar switches to the locked flavour.
  - Look around writes nothing (`boardSolidEditor.ts:3200-3329`).
  - Inside the editor, the shape, label-drag, round-cut, plane and divide writes re-check lock and readonly.
- **Persistence.** Renamed names, label offsets and sizes, explicit segment styles, net layout and open %, cut results and section marks all come from the saved element. The turn is saved on leave. Zoom and pan are local by design.
- **Performance (ran).**
  - `figureOf` with 32 marks takes about 0.30 ms per frame on a cube and 0.33 ms on a 16-vertex custom prism. A cylinder + cone stack (99 faces) takes 0.07 ms. All on the M1 under node.
  - Redraws are coalesced to animation frames.
  - No Yjs write happens per pointer move: vertex, label, size and raise drags all write on release.
  - Listeners, `ResizeObserver`s, subscriptions and the animation frame are released on leave.
  - Only waste: label layout still runs while rotating and is thrown away by `whileTurning`, which is negligible at these costs.
- **Saved size.** Largest custom solid with a net: about 2.5–3 KB per form write (about 1 KB of that is vertex noise from cuts). Each mark write is about 0.2 KB, with up to 128 marks kept.
- **Code rules.** No `any`, no imports from `api/gen/model`, no `tabular-nums`, no chevron icons. Comments are concise.
- **Vendored hook.** Local change 99 is intact in `crud-extension.ts`, `element-view.ts` and `shape.ts`, and the README records it. The main merge correctly renumbered it from 98 to 99 in all four places and kept main's #98 note-bold entry. The `human/` merge kept both sides' decisions.
- **Duplicated logic.** The editor's previews and Apply use the same `planeMark`, `planeBend`, `sliceSolid`, `figureOf` and `project`, so preview and result cannot drift. Duplicates that already behave differently are listed above: #1 (two plane-angle answers), #7 (`lineLook` against the occlusion masks) and #9 (three roundings of one length).

## `human/` decisions this branch recorded (solid-related), pass/fail

| Decision | Result |
|---|---|
| 12-13 Auto/solid/dashed/dotted segments | PASS |
| 12-13 Triangular/rectangular pyramids with editable sizes | PASS |
| 12-13 Custom polyhedra and open surfaces with automatic hidden edges | PASS (but see #7 for angle arms) |
| 12-13 Labels, dimension arrows, leaders (solid part) | PASS |
| 12-13 Solid names clear of edges; face marks centred; chevrons on visible spans | PASS (by code) |
| 12-13 Explaining coordinate directions and face entry | PASS |
| 12-13 Editing custom vertices and faces in the pane, coordinate labels, text entry, no on-shape axes | PASS (see #3 for text entry) |
| 12-13 Polygon bases, rigid folding, snapping guides, three-point sections and truncation | PASS |
| 12-13 Hide labels while rotating, zoom, coordinate system | PASS |
| 12-14 Visible arms for three-point angles | PASS |
| 12-14 Main drawing as the text editor's preview; typed rotation saved on Done | PASS |
| 12-14 Attaching to faces, including an inverted pyramid | PASS |
| 12-14 Off-centre apexes, oblique prisms, partial-face attachments | PASS |
| 12-14 Hidden dividing lines around insets; dragging apex or base | PASS |
| 12-14 Opt-in free deformation with splitting, axis locks, multi-select | PASS (constrained mode see #8) |
| 12-14 Three-point section highlighted on the intact solid | PASS |
| 12-14 Saved shading; stationary view while picking | PASS (fixed panel heights) |
| 12-14 Interactive nets, hinge timing, edge matching, letters, thumbnails, play/pause | PASS (limit #11) |
| 12-14 Perpendicular projections, line-to-plane and dihedral angles, dimension arrows | PASS |
| 12-14 Tapped dimension labels stay editable | PASS (e2e present) |
| 12-14 Parallel cuts; curved sections | PASS (numbers verified) |
| 12-14 Section measurements | PASS (numbers verified) |
| 12-14 Guided face angles, angle label field with Greek letters, label scale | PASS |
| 12-14 Label edge-click measure, free text, attachments | PASS (placement mismatch #4) |
| 12-14 Saved label sizes and text | PASS |
| 12-14 Dragging labels incl. vertex names | PASS |
| 12-14 Drag-hint row reserved | PASS |
| 12-14 Exact point on an edge | PASS (rounding #9, i18n #10) |
| 12-14 Leaders and equal-length ticks | PASS |
| 12-14 **Angles between arbitrary planes from a shared line and one point per plane** | **FAIL** (#1): the picked points do not set the arms' sides, and the ≤90° choice is not recorded |

The older decisions still hold: turn written on leave only if turned, marks keyed by part id and kind, Clear all, and the 12-07 dashing rule (presets). The 12-06 "no mark is re-keyed" decision is undermined by #3.

## Test gaps

- No unit or e2e test of an obtuse plane angle. The only obtuse-direction test (`planeMarks.test.ts:132-133`) asserts the reversal.
- The Side 1/2 e2e (`drawing-board.spec.ts:5049-5054`) checks only the kind, not corner names or saved vertex values.
- No test saves, reopens and compares the editor with the card for free text, label offsets, a renamed β, a net or a cut. No two-peer test for solids, and no undo-after-peer test.
- No test that Edit as text keeps or hides marks when rows are removed.
- No test for non-convex custom solids (normals, angle-arm dashing).
- No e2e for a student and a locked question solid: Look around writes nothing, and the editor does not open.
- No perf budget or `bench:canvas` case for the solid editor; `openwiki/editor-perf.md` is unchanged.

## Not covered

- I did not run Playwright or the browser, so the 360 px layout, panel overlap and touch reachability are unverified; Q2 rests on reading the code.
- I did not compare Rust rendering line by line; I noted where Rust mirrors #1.
- I did not check `boardTools.ts` and `drawingBoard.ts` hunks unrelated to solids: statistics, copy/paste and the board catalog belong to other reviewers.
