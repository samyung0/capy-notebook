# Review G: exam figures rebuilt in the editor against HKDSE papers (main session)

Tree: `codex/canvas-next` at `5e3d54b05` (after merging `claude/coding-program-style`), dev drawing board at `/dev/drawing`, Chromium 1340 × 900. Papers from dse247.com (2012 P1, 2018 P2, 2019 P1, 2023 P2), kept outside Git.

## Reproduced correctly

- 2023 P2 Q29 (box-and-whisker on a regular scale, no values printed): `{kind:'box', values:[10,20,30,60,80], axis:{min:0,max:90,step:10,divisions:1}}` draws dotted guides every 10 and prints only the scale. The quartile is not printed.
- 2012 P1 Q7 (box-and-whisker with unknowns a and b): schematic box with `positions` and `labels ['a','12.1','13.2','b','18.1']` and an axis label.
- 2012 P1 Q18 Fig. 5(a): square pyramid at half scale (w 10, h 14.55); VD, AD, DC dash; corners A B C D V.
- 2012 P1 Q18 Fig. 5(b): Cross-section → Three points with B, C and a point 72% along A→V gives PBCQ with PQ ∥ BC; area 78.57 matches a hand calculation ((10 + 2.8)/2 × 12.276). Side 2 keeps the model ABCD-PQ with correct hidden edges.
- Cube, Angle → Two planes, F, H, A, E: 54.7° (handoff's claim holds).

## Findings

1. **Two planes marks the supplementary angle on a real exam question** (medium–high; decision needed). 2023 P2 Q40: right pyramid VABCD, AB∶AV = 5∶4, θ between △ABV and △BCV, answer cos θ = −25/39 (θ ≈ 129.9°). In the editor (pyramid w 10, h 3.74): Angle → Dihedral angle on ABV and BCV reads 129.9° (right). Angle → Two planes with line V–B and points A, C reads 50.1° and draws the arc on the supplementary side, with one arm extended outside the solid away from C. The pane says "The smaller angle is shown"; `guides/canvas-geometry.md:263` documents "the smaller angle up to 90°". No `human/` decision records the choice. A teacher who picks the two faces by their points gets a figure that disagrees with the paper. Cause: `src/features/solid/figure.ts:429-433` (`planeBend`): "Planes are unoriented. Reverse the second ray when its angle is obtuse" replaces `middle + second` with `middle − second`, so the arm leaves the picked half-plane.
- Edge division: Divide edge A → B by ratio 5∶3 stores `{edge:[0,1], t:0.625}` (parametric), so it holds through resizing.
2. **Histogram with equal class widths plots frequency density under a "Frequency" label** (medium). Edges 0, 10, 20, 30, 40 with frequencies 8, 13, 12, 7 draws heights 0.8, 1.3, 1.2, 0.7. Exam and textbook histograms with equal widths plot frequency.
3. **Frequency polygon floats** (medium; convention). It joins class mid-points only and is not closed to the axis at the mid-points of the empty neighbouring classes (Hong Kong textbook convention). With unequal widths it plots raw frequencies.
4. **A cut renames surviving corners** (low–medium). Side 1 of the Q18 cut relabels B, C, V as A, B, C; the teacher's names are lost and must be retyped. Side 2 keeps A–D and names the new corners E, F (the paper has P, Q; renaming is possible).
5. **Removed part cannot be shown dotted** (known gap, stated in the author's report): Fig. 5(b) prints the cut-off pyramid in dotted lines.
6. **Stem-and-leaf has no header row** (low): the DSE layout prints "Stem (tens) | Leaf (units)" above the rows (2012 P1 Q10); the editor offers a free-text key below.
7. **Schematic box labels treated as crowded when they are not** (low): labels at positions 22 and 35 get a slanted leader.
8. **Cut solids save float noise** (low): vertices such as `-1.4000000000000004`.
9. A size typed as 3.742 shows as 3.74 (question: rounded on save or on display?).
10. UI rules: the solid pane shows hint text and native selects (for the solid-editor reviewer).

## Tests run on the merged tree

- Vitest over `src/features/{blocksuite,solid,graph,questions,quizzes,films,canvas}`: 145 files, 1,556 tests pass.
- `pnpm gen:api:full`: no drift. `gen:mcp-viewer`: rebuilt (the merge's only conflict).
- Pre-commit hook on the merge commit: passed (`typecheck:board` 0 errors, 118 in vendor).
