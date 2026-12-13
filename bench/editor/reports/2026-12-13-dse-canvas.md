# Can a student still answer the same question?

**Start with box plots.** In [2017 Core P2 Q29](https://dse247.com/wp-content/uploads/storage/Maths%20/Maths%20English%20version/DSE/2017/2017p2.pdf#page=10)
the student has to read the lower quartile. The locked question card prints
15 directly below it. Both marking images agree. Hiding the editor's data
pane leaves the labels visible. A separate drawing with a numbered grid
preserved the reading task on a similar 2021 question.

## Sample and method

At `10d92bce5` we screened page thumbnails from DSE247's English
[Core P1 and P2](https://dse247.com/subject/maths/) for 2012–23 inclusive
and [M1](https://dse247.com/subject/m1/) and [M2](https://dse247.com/subject/m2/)
for 2019, 2021 and 2023. The second reviewer screened 18 of those 30 papers.
We enlarged selected pages, then chose examples to stress different drawing
constraints. The sample favours difficult figures and cannot estimate the
fraction of a paper the editor supports.

We made 24 boards covering 20 question or subquestion references. Eighteen
references have printed diagrams. Two are extra calculus sketches. Some
boards test alternative presentations of the same figure. The trials focus
on mathematical marks, labels and what students can infer. Line thickness,
typeface, captions, illustrative proportions and some orientations differ.
No source papers, images or generated board files are in this report.

1. Build one editable card per board with the operations in the canvas math
   and geometry guides. Run the Rust board writer from the empty question
   state, draw the server picture and read the saved Yjs update back.
   Compare the records exactly. This exercises the operation parser and
   writer locally, without a remote MCP session.
2. Pass that update to the development drawing board in Chromium at
   1340 × 900. Capture the teacher view and Done's pre-compression PNG.
   Mount a fresh answering board with the update as its question. Check
   that the supplied element is locked and the student's own canvas list
   is empty. Inspect the student view separately from the marking output.
3. Compare the matching Rust WebP and browser PNG at 1568 × 980. Composite
   on white, mark pixels with mean RGB below 160, and count those with no
   dark counterpart within two pixels in each direction. This tolerates
   antialiasing and compression. It misses light colours and cannot detect a
   shared mathematical error. Compare the paper separately by eye.

All 24 saved boards round-tripped and passed the student checks. In a separate
input check the numeric bar chart rejected a letter as a value. A full-size
pyramid also exceeded the 20-unit limit. We used uniform scaling for that test.

| Direction | Dark pixels | Without a nearby match |
| --- | ---: | ---: |
| Browser to Rust | 215,703 | 6 |
| Rust to browser | 214,122 | 214 |

Fifteen pairs had zero unmatched dark pixels in either direction. The highest
one-way share was 84 of 7,732 (1.09%) on the stem-and-leaf card. Repeated
leaves and letters remained legible. These observations cover one Chromium
environment and the local Rust build. They give no timing or memory estimate.

## Statistics · 8 boards

| Core reference | Boards | Result |
| --- | ---: | --- |
| 2017 P2 Q29 | 1 | The five-value axis prints the requested quartile. Use a scale of 0–60, labels every 10 and guides every 5. |
| 2021 P2 Q29 | 2 | The native card prints both quartiles. A plane with an age axis from 20 to 44, labels every 4 and dotted guides every 2 preserves the task. |
| 2012 P1 Q7 | 1 | A schematic box with two letter labels keeps both quantities unknown. |
| 2013 P2 Q29 | 1 | The four answer choices need shapes alone. A plane lets all four share the same width without numeric labels. |
| 2021 P1 Q9 | 1 | Hatched rectangles and separate text preserve a symbolic bar. Its height is schematic. The numeric chart requires a number. |
| 2019 P1 Q12 | 1 | Native stem-and-leaf rows preserve repeats and letters. The units appear below the rows. |
| 2019 P1 Q8 | 1 | A plane supplies the right-angle square and arc marks on the pie. Directions follow the given angles. |

Other examples from screening include scaled boxes in 2013 P1 Q15 and
2015 P2 Q29, placeholders in 2018 P1 Q10 and two unknown bars in
2016 P1 Q12. Both [browser](../../../src/features/blocksuite/statisticsPaint.ts)
and [Rust](../../../collaboration-rs/crates/picture/src/kinds/statistics.rs)
derive the box axis from the observations. The author needs independent
control of the printed scale and labels.

## Plane geometry · 5 boards

| Core reference | Result |
| --- | --- |
| 2023 P2 Q16 | Two arcs with shared endpoints hatch the crescent without false chords. |
| 2023 P2 Q18 | Matched chevrons, a right angle and four labelled angles fit on one plane. |
| 2021 P2 Q20 | Setting vertices from the ratio and perpendicularity gives a consistent triangle inside a square. |
| 2019 P2 Q38 | The shaded boundary follows a circle and two lines. Using the larger of the line functions for the lower boundary works. Edits must also update that formula. |
| 2016 P2 Q19 | Two concentric arcs end on different points. Turning the figure upright and splitting it into three function fills reproduces the region schematically. |

## Solids · 7 boards

| Core reference | Boards | Result |
| --- | ---: | --- |
| 2012 P1 Q18, Fig. 5(a) | 2 | The square pyramid fits at half scale. Changing yaw updates which edges are hidden. |
| 2012 P1 Q18, Fig. 5(b) | 2 | A rotating model can mark the section but keeps the original edges. A fixed view can dot the removed portions separately from the dashed hidden edges. |
| 2018 P2 Q41 | 1 | Renamed upper corners and a dotted segment to a point on a hidden edge work on the cuboid. |
| 2019 P1 Q18 | 1 | A fixed tetrahedron preserves the dashed diagonal and dotted construction lines. The symmetric preset imposes extra constraints. |
| 2021 P1 Q18(b) | 1 | A fixed drawing preserves the folded sheet with three hidden edges meeting at one interior point. |

Screening also found off-centre and folded solids in 2014 P1 Q17, 2015 P1
Q19, 2016 P1 Q19 and 2018 P1 Q17. A mark on a solid cannot change which
pieces of an existing edge survive a cut. Editing the style of added segments
alone cannot solve that.

## Calculus and sections · 4 boards

| Reference | Result |
| --- | --- |
| 2023 M2 Q6(a) | A bounded function fill between a circular branch and a horizontal level produces the cap. |
| 2023 M2 Q6(b) | Two fixed sections and three fills keep water outside the sphere. Hatching stands in for waves. |
| 2023 M1 Q12(c) | Extra rate sketch with independent scales. The signed area crosses the time axis and the peak fits after adjusting the vertical range. |
| 2019 M2 Q10(b) | Extra integrand sketch with a restricted domain and shading to the horizontal axis. |

## Proposed sequence

1. Give teachers independent box-plot presentation choices for a regular
   scale, individual labels or no axis. Keep convenient value labels for
   worked solutions. For unknowns in boxes and bars store a visual position
   and the printed letter without putting an inferred answer in the student
   board. Check both the locked view and marking images.
2. Let authors hatch a closed path made of segments and directed arcs.
   Reuse existing points so editing a boundary keeps its fill attached.
   Try the 2016 annular sector and the 2019 mixed boundary first.
3. Keep fixed projections for irregular exam solids. If rotation is needed,
   first test splitting and styling portions of existing edges on the 2012
   pyramid. Edge styling alone would still leave the original faces intact.
4. Keep comparing saved boards across renderers. Include checks for labels
   that must be absent and for expected mathematical marks. A pixel
   comparison cannot tell when both renderers give the answer away.
