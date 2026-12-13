# Additional paper screening

Searched extracted text and OCR from [DSE247 English Core](https://dse247.com/subject/maths/) P1/P2 2012–23 and the Sample and Practice papers. Visually checked each selected page. This is a keyword sample. Missing hits do not show that a diagram never occurs. The Practice and Sample papers extend the earlier annual-paper screen.

We made nine editable planes and five extra checks for the new tools. As in
[the first sample](2026-12-13-dse-canvas.md), the Rust agent writer saved each
board, generated a WebP and reopened the Yjs update. Chromium loaded the same
update, drew the marking PNG and mounted it as a locked student question.
All fourteen reopened with identical records. All fourteen student boards had
one locked question item and no student-created item. No downloaded files
are part of the repository.

### Printed diagrams

- `bearings` — [2013 P2 Q20](https://dse247.com/wp-content/uploads/storage/Maths%20/Maths%20English%20version/DSE/2013/2013p2.pdf#page=7). Local north and east arrows, labels and triangle. This version follows the stated bearings and equal distances. The printed proportions differ.
- `phase` — [2015 P2 Q39](https://dse247.com/wp-content/uploads/storage/Maths%20/Maths%20English%20version/DSE/2015/2015p2.pdf#page=13). Bézier approximation preserves both marked roots and slope directions without storing an explicit answer equation.
- `transform` — [Practice P2 Q31](https://dse247.com/wp-content/uploads/storage/Maths%20/Maths%20English%20version/DSE/Practice%20Paper/Practice%20Paperp2.pdf#page=11). Five independent panels in 69 of 100 elements. The four distractor/answer plots share the same silhouette and differ by their axis labels. The first layout clipped the bottom graph. Moving the source to the top and the choices to two rows below fit all five. The small numbers still benefit from zoom.
- `foldpair` — [2018 P1 Q17](https://dse247.com/wp-content/uploads/storage/Maths%20/Maths%20English%20version/DSE/2018/2018p1.pdf#page=18). Flat card and folded view side by side. An edge turns from dashed to solid at a manually placed crossing. This is a fold, not a complete solid net.

### Supplementary drawings for questions printed as text

- `locus` — [2021 P1 Q13(c)](https://dse247.com/wp-content/uploads/storage/Maths%20/Maths%20English%20version/DSE/2021/2021p1.pdf#page=12). Worked construction of the bisector, circle and quadrilateral. The intersections are computed once. Use on the solution side.
- `tree` — [2015 P2 Q44](https://dse247.com/wp-content/uploads/storage/Maths%20/Maths%20English%20version/DSE/2015/2015p2.pdf#page=15). Two-stage selection, conditional fractions and repeated red/green outcomes. Solution aid.
- `map` — [2023 P2 Q12](https://dse247.com/wp-content/uploads/storage/Maths%20/Maths%20English%20version/DSE/2023/2023p2.pdf#page=5). Original scale and area with an invented airport footprint and scale bar. The ratio alone is unreliable for measuring a resizable picture. Use the bar.

### Synthetic stress cases

- `net` — Flat 4 × 3 × 2 cuboid net, six labelled faces and five dashed folds. No automatic folding.
- `venn` — Hatched triple intersection formed from three connected arcs. Complementary arcs complete the circles. The centres double as intersection points in this symmetric case. Arbitrary circle moves require recomputing their intersections.

### New tools and picture checks

The extra boards cover an open sheet folded along one edge, a tetrahedron
with an off-centre apex, a truncated pyramid entered by its remaining faces,
a pie with a right angle and two double arcs, and a triangle with a
perpendicular foot, an internal angle bisector and a point dividing the base
in the ratio 1 to 2. The cut is a static choice of faces on a rotatable model.
There is no operation that cuts or folds a supplied shape.

At 1568 × 980, count dark pixels with no dark counterpart within two pixels
using the first sample's threshold. Compression and antialiasing affect the counts.

| Board | Browser unmatched / dark | Rust unmatched / dark |
| --- | ---: | ---: |
| bearings | 4 / 4823 | 15 / 4732 |
| phase | 0 / 6099 | 10 / 6078 |
| transform | 0 / 11458 | 15 / 11338 |
| foldpair | 0 / 8091 | 0 / 8018 |
| locus | 0 / 9966 | 0 / 10068 |
| map | 0 / 12348 | 29 / 12064 |
| tree | 7 / 8288 | 50 / 7705 |
| net | 0 / 9359 | 0 / 9036 |
| venn | 0 / 13872 | 3 / 14048 |
| folded | 0 / 5766 | 0 / 5856 |
| irregular | 0 / 5684 | 0 / 5808 |
| cut | 0 / 6072 | 0 / 6228 |
| pieangles | 0 / 7371 | 0 / 7622 |
| construct | 0 / 5320 | 0 / 5500 |

All five new-tool examples had matching dark marks within that tolerance.
Both painters can still agree on incorrect input. The clipped draft showed
why the author needs to check the crop. The worked constructions and map
are teaching aids. The scale bar must resize with the map. Dense transformed
graphs should be checked at student viewing size, with each choice compared
against its own axis labels. A flat net has no folding behaviour and a Venn
region still needs an explicit contour.
