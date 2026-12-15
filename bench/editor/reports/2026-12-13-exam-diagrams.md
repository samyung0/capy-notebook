# Drawing exam diagrams on a canvas

## What the examples show

The Antigravity session “Capy MCP Canvas Diagram Testing” reported 23 attempts
from a sample of 2022 and 2023 HKDSE Core, M1 and M2 questions. This review
compares its eight retained image pairs with the editor, collaboration writer
and Rust picture code on 4b808a653. It does not estimate a coverage percentage
or claim all the papers were reproduced. The two chart examples were made from
tables. No papers or crops are included here.

For a printed question the first goal is an editable drawing that preserves
the maths, wording and visual distinctions in the original. Check that a
student can read it in the answer area and a marker can read it in the saved
picture. Score print resemblance and 3D rotation separately. For example, a
2D projection of a tetrahedron can meet the printed question's needs.

| Comparison | What to check | Smallest useful change |
| --- | --- | --- |
| 01 · Core 2023 P2 Q38 | The tangents meet, but the placement of U, Q and T differs and the second tangent is nearly vertical. | Keep the existing constructions. Check measured proportions, point order and labels against a rendered preview. |
| 02 · Core 2022 P2 Q40 | A cube has dashed hidden edges **and** dotted diagonals. | Keep automatic hidden edges. Give added segments Auto, Solid, Dashed and Dotted styles. A dash switch alone misses the distinction. |
| 03 · M2 2023 Q6b | The sphere and cylinder section works as a projection. Blue fill loses the water pattern and the caption changed. | Clip hatching to a bounded region and check the wording in monochrome. Rotation of nested solids is separate work. |
| 04 · Core 2023 P2 Q16 | A polygon fills the wrong part of the lune and adds false chords. | Let two directed circle arcs enclose a fill without stroking their chords. Keep the boundary attached to the circles. |
| 05 · Core 2023 P2 Q18 | Parallelism needs chevrons. The right angle must survive resizing. | Add one to three centred chevrons with stable orientation. Keep perpendicular construction distinct from its square mark. |
| 06 · Core 2023 P1 Q17b | The tetrahedron works well as a 2D projection with one hidden diagonal. | Document the construction. Add an arbitrary polyhedron only if the question needs rotation or editable faces. |
| 07 · Core 2023 P2 Q29 | The box plot has two sets of ticks and little stroke contrast. | Separate grid, axis and number visibility. Add a small set of line weights and an editable five-number example. |
| 08 · M1 density curve | Uniform scale flattens the curve. Changing the formula changes the question. | Independent Cartesian Y scale, a selectable horizontal axis, movable labels and a region under the actual curve over an interval. |

Other attempts included trapezia, parallelograms, intersections, inclined
planes, a dihedral angle, a stacked frustum, stem-and-leaf, bars, pie,
linear programming, polar rotation, asymptotes, tangents, vectors and an
incentre. Most need better construction guidance and a visual check first.
For an internal section, draw two perpendiculars from a common foot on the
intersection and mark their angle. A rectangular pyramid or a flipped
cone would not have solved the inclined card or tetrahedron examples.

## Suggested order

1. **See what the model drew.** Question and member drawings already have
   images on MCP fetch. A workspace canvas currently returns records to
   the model. Its MCP App view is visible to a person. Add an opt-in preview
   of selected records or a bounded rectangle at the read version. Show the
   actual crop bounds and report unsupported items by id. Never silently
   omit a card from a preview presented as complete. Use existing draw
   admission, source ownership and size limits. Keep the preview ephemeral.
   A workspace can exceed the question frame and contains unsupported kinds,
   so sending a whole workspace through the question renderer is insufficient.
2. **Scale and notation.** Expose grid, individual axes, numbers and independent
   Cartesian scales on planes, retaining equal units for polar plots. The
   graph engine already has separate scales. Test pan, zoom, snap, circle
   geometry, ticks, cache keys and reopening, including the current uniform
   scale when no new fields exist. Add parallel marks and solid segment
   styles from 02 and 05, plus label positioning. Avoid doubling a mesh
   edge when a coincident construction adds a decoration. Suppress marks
   too short to read when rotated. Use the existing Rust expression parser
   to diagnose new invalid agent rows without preventing a person from
   saving a draft or editing a different row.
3. **Regions.** Support bounded fills between two arcs and under or between
   expression rows over a fixed interval. Split at discontinuities. Bound
   contour samples and hatch lines. Test both themes, print contrast, edits
   to the source curves and loss of a referenced point. Existing polygons
   cover specified linear regions. General inequality solving can wait.
4. **Statistics and solids.** Give agents tested constructions for box plots,
   keyed stems, frequency polygons, ogives and histograms with unequal class
   widths, whose heights are frequency densities. Preserve editable data
   where the teacher needs to change the table. Check pie angle marks and
   repeated arcs. Prioritize native solids where rotation changes what the
   student can understand.

Start a regression set with independently authored versions of the examples,
then hold out new papers and include bearings, loci, maps, nets, section
views, graph transformations, trees, vectors and Venn diagrams. Record
authorship time, mathematical checks, readability, geometry after edits,
render time and peak memory separately. Compare the live editor, Done and
the Rust picture. Neither pixel agreement nor accepted JSON alone proves
that a diagram says what the question asks.

## Renderer boundary

Keep BlockSuite for live selection, text, hit testing and interaction. Keep
the Rust picture library for bounded static output. Share document rules,
frame and limits through the generated board catalog. The Rust library
already separates board reading, layout, display list, paint and encode,
and accepts fonts and image bytes from its caller. It can therefore be
tested in a native viewer without taking the collaboration server along.
Its fonts, Yrs, raster libraries and WebP encoder still need a target build
and a memory check before shipping on mobile.

For a new feature, add a small cross-renderer example with expected bounds
and styles before implementing the two painters. Extend the existing row
parity and picture comparison suites. If measured drift persists in geometry,
extract only that pure projection or layout routine into a portable module
and measure startup and edit latency before considering a browser WASM
dependency. A full interactive renderer rewrite has no measured benefit yet.
