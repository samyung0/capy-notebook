# Planes, formulas and charts

## plane

A coordinate plane card with axes and a grid, drawing a graph:

```
{"type": "plane", "x": 0, "y": 0, "w": 240, "h": 200, "ppu": 40, "x0": -1, "y0": 4,
 "elements": [{"id": "A", "type": "point", "coords": [0, 0], "name": "A"},
              {"id": "B", "type": "point", "coords": [4, 0], "name": "B"},
              {"id": "C", "type": "point", "coords": [0, 3], "name": "C"},
              {"id": "ABC", "type": "polygon", "points": ["A", "B", "C"], "shade": true}]}
```

- x0 and y0 are the graph coordinates at the card's top left corner and ppu the pixels per X unit. Optional ppuY sets pixels per Y unit independently (otherwise equal units), so the card shows x from x0 to x0 + w/ppu and y from y0 down to y0 − h/ppuY. Pick x0 a little left of and y0 a little above what you draw, then w, h and ppu to fit it: the triangle above, x from 0 to 4 and y from 0 to 3, shows whole with a unit to spare on each side. A point on the card's edge is cut in half, and one past it does not show.
- For a density curve try `"ppu":40,"ppuY":400,"hideGrid":true,"hideYAxis":true` to magnify Y without changing the expression. Keep equal units when comparing lengths or angles. hideXAxis removes the horizontal axis and its values, hideYAxis the vertical axis and its values. hideNumbers leaves the lines alone. These switches are independent of the grid.
- For an exam graph use `"hideGrid":true,"hideNumbers":true,"axisArrows":true,"xTicks":true,"yTicks":true,"borderless":true`. Arrows point towards positive values. Tick marks sit at the major grid positions even if the grid or numbers are hidden. Each goes across its axis unless `"outsideTicks":true` puts it below the horizontal axis or left of the vertical one. Hiding an axis hides its ticks and arrow too.
- To suppress the frame on any plane use `"borderless":true`. For higher-contrast hatching set `"denseHatch":true` (6 px spacing), `"darkHatch":true` (opaque) or `"thickHatch":true` (2 px strokes) on the plane. Enable `"hatch":true` on each filled element.
- `"polar": true` draws rings and spokes in place of the square grid and ignores the Cartesian switches and ppuY. fit is the editor's: leave it out.
- elements: up to {{.Limit.ELEMENTS_MAX}}, each with an id unique in the plane (up to {{.GraphID}} characters). `"hidden": true` keeps one undrawn. No other keys than these:
  - expression: latex, a formula row as typed in Capy, up to {{.GraphFormula}} characters: `y=` a function of x (`y=0.5x^{2}-3`) or an equation in x and y (`x^{2}+y^{2}=4`), a restriction inside it (`"latex": "y=x^{2}\\left\\lbrace 0\\le x\\le 2\\right\\rbrace"`, each backslash doubled in JSON). Capy does not check it: a row it cannot read draws nothing.
  - point: coords `[x, y]`; name optional, up to {{.GraphName}} characters, its label; dotless: true shows the name without the dot, as exam figures print vertices; rule keeps it on a line, at a crossing, where a tangent touches, at an equal length or at an equal angle, and Capy then places it (canvas-geometry).
  - line (through two points) and segment (between them): points, two point ids; a segment's ticks (1 to 3 marks segments of equal length), arrow (true for its second point, "both" for a dimension line), label (text by its middle, up to {{.GraphName}} characters) and measure (true shows its length instead) are optional.
  - polygon: points, 3 to {{.GraphPolygon}} point ids; shade fills it.
  - circle: center, a point id, and radius, a number above 0.
  - angle: points, three point ids with the vertex in the middle, marked the way under 180° (a square at 90°); arcs (1 to 3, equal counts marking equal angles), label (text, up to {{.GraphName}} characters), measure (true shows its size in degrees) and reflex (true marks the rest of the turn) are optional. For larger angle marks use `"arcScale": 1.5`, also applied to right-angle squares. `labelDistance` multiplies the distance to the label after scaling the arc. Both values accept 0.5, 1, 1.5, 2 or 3.
  - arc and sector: center, a point id, and points, two other point ids, drawn counterclockwise from the first (clockwise: true turns it the other way), at the first point's distance from the center, the second giving only the direction where it ends; a sector may shade.
  - text: coords and text (up to {{.GraphLabel}} characters). formula: coords and latex (up to {{.GraphLatex}} characters), drawn as math. Each takes size, {{.TextMin}} to {{.TextMax}} pixels, optional.
  - polyline and curve: coords, 1 to {{.GraphPath}} points `[x, y]`; a curve's handles, optional, give each point a pair of Bézier handles `[[x, y], [x, y]]`. ellipse: center `[x, y]` and radii `[rx, ry]`.
  - dash: true draws an expression, line, segment, polygon, circle, arc, sector, polyline, curve or ellipse dashed; arrow: true puts an arrowhead at a polyline's last point.
  - The same strokes take `"dash": "dotted"` for dots and `weight` 1 (thin), 2 (normal) or 3 (bold). A segment's `parallel` 1 to 3 adds chevrons. Match counts on parallel sides. Ticks still mark equal lengths.
  - Move a point name, segment label or angle label with `"labelOffset": [12, -8]` for 12 drawing pixels right and 8 up from automatic placement. Each coordinate runs from −512 to 512. On a segment, add `"leader": true` to connect the midpoint to a displaced label. For example, `{"type":"segment","id":"width","points":["A","B"],"arrow":"both","label":"14 cm","labelOffset":[20,-28],"leader":true}` draws a labelled dimension line.
  - Use `"hatch": true` on a polygon or sector for diagonal lines in place of a tint. To fill a crescent or lens, give one arc `"fillTo": "otherArcId"`. Both arcs must pass through the same two point ids. Choose each direction independently. No chord is drawn.
  - For a mixed boundary, start on an arc. Its `fillTo` takes one id or an ordered list of edge ids (up to {{.GraphPolygon}} edges including the starting arc). Walk from the arc's **second named point back to its first** along existing segments and arcs. Either orientation of each edge works. Set `clockwise` on each arc for the sweep it should draw. Share point ids at each join, visit each vertex once and put both endpoints on each arc's circle. A hidden, disconnected or missing edge suppresses the fill. A single segment can close an arc along its chord.
  - To shade under a function use `{"id":"f","type":"expression","latex":"y=x^2","fillRange":[0,1]}`. Give it `"fillTo":"g"` to shade to a second function with id g instead of the X axis. Give an increasing interval within ±10¹². Both functions must give y from x. The fill respects their domains. Either curved fill takes `"hatch":true`. A missing or hidden boundary leaves a region empty.
- Elements name points by id, each once in a list, and only points of the same plane.

For a hatched quarter of a ring, use these elements on a plane with equal units:

```json
[
  {"type":"point","id":"O","coords":[0,0],"dotless":true},
  {"type":"point","id":"A","coords":[3,0],"dotless":true},
  {"type":"point","id":"B","coords":[0,3],"dotless":true},
  {"type":"point","id":"C","coords":[0,1],"dotless":true},
  {"type":"point","id":"D","coords":[1,0],"dotless":true},
  {"type":"arc","id":"outer","center":"O","points":["A","B"],"fillTo":["BC","inner","DA"],"hatch":true},
  {"type":"segment","id":"BC","points":["B","C"]},
  {"type":"arc","id":"inner","center":"O","points":["D","C"]},
  {"type":"segment","id":"DA","points":["D","A"]}
]
```

An edit's elements replace the list whole: send every element, changed or not.

Keys: {{.Keys.plane}}.

## formula

LaTeX drawn as math, up to {{.Limit.LATEX_MAX}} characters:

```
{"type": "formula", "latex": "A=\\frac{1}{2}bh", "x": 0, "y": 220, "w": 110, "h": 80}
```

Its glyphs stretch to fill the box, so a box of the wrong shape squashes them. The editor sizes a new one to the formula at 24 px with 8 px above and below: about 50 high for one line and 80 with a fraction, and about 15 wide for each letter or digit, 36 for each `=`, `+` or `−` with its spaces, plus 4. To make it larger, scale w and h together.

Keys: {{.Keys.formula}}.

## chart

A bar chart or a pie:

```
{"type": "chart", "kind": "bar", "x": 0, "y": 0, "w": 420, "h": 300, "axisMax": 40, "axisStep": 10,
 "bars": [{"id": "a", "value": 32, "label": "Mon", "fill": "#84cfff"},
          {"id": "b", "value": 18, "label": "Tue", "fill": "#84cfff"}]}
```

- A bar chart's bars: up to {{.Limit.BARS_MAX}}, each its id, value, label (up to {{.Limit.LABEL_LENGTH_MAX}} characters) and fill (a colour; without one the bar is not filled). axisMax is the axis's top, up to {{.Limit.AXIS_MAX}}, a taller bar stopping there, and axisStep the gap between its gridlines. The editor makes one 420 × 300.
- A pie takes up to {{.Limit.SPOKES_MAX}} spokes. Give each an id and angle in degrees clockwise from 12 o'clock. A slice runs clockwise to the next spoke, or the whole way round for a single spoke. Set fill on its starting spoke to colour the slice. The radius is half the smaller of w and h, less 14. The editor starts at 300 × 300.
- To mark a slice's central angle, set `"arcs": 1`, `2` or `3` on its starting spoke. A marked 90° slice gets a square. A whole circle or a zero-width slice gets no mark. Omit arcs for no mark. Use a separate label for any text.
- A pie's labels: up to {{.Limit.LABELS_MAX}}, each its id, text (up to {{.Limit.LABEL_LENGTH_MAX}} characters), angle and reach, its distance from the centre as a share of the radius (0.6 sits inside a slice), and size, {{.Limit.TEXT_SIZE_MIN}} to {{.Limit.TEXT_SIZE_MAX}} pixels (12 unless set).
- On `add`, send just the lists for the kind you draw. The key list below describes a stored chart. Capy supplies the other required lists empty (`spokes` and `labels` on a bar chart, `bars` on a pie).
- For a title, place a separate `text` record above the chart (canvas-shapes) and group the two so they move together.

```
{"type": "chart", "kind": "pie", "x": 0, "y": 0, "w": 300, "h": 300,
 "spokes": [{"id": "s1", "angle": 0, "arcs": 2, "fill": "#84cfff"}, {"id": "s2", "angle": 216, "fill": "#fcd34d"}],
 "labels": [{"id": "l1", "text": "60%", "angle": 108, "reach": 0.6}, {"id": "l2", "text": "40%", "angle": 288, "reach": 0.6}]}
```

Keys: {{.Keys.chart}}.

## statistics

To give students graph paper, add an `examGrid` to the teacher's question canvas. Students can draw over it by hand. The grid stores only its axes. Keep the worked graph on a separate sample-answer board.

```json
{"type":"statistics","x":100,"y":80,"w":1200,"h":720,"data":{"kind":"examGrid","x":{"min":120,"max":220,"step":20,"divisions":10,"label":"Time (minutes)"},"y":{"min":0,"max":35,"step":10,"divisions":5,"label":"Frequency"}}}
```

Each axis needs all five fields. Use an empty string for an unlabelled axis or up to {{.Limit.STATS_LABEL_MAX}} characters for its title. The scale runs from `min` to `max` left to right or bottom to top. A positive `step` sets the major spacing from the minimum and must fit within the range. Use up to three decimal places and magnitude at most {{.Limit.STATS_VALUE_MAX}}. The integer `divisions` splits each major interval into 1 to {{.Limit.EXAM_GRID_DIVISIONS_MAX}} equal parts. Allow up to {{.Limit.EXAM_GRID_INTERVALS_MAX}} small intervals per axis including a partial final interval. Both endpoints are numbered. Closely spaced interior ticks can omit numbers.

Use one `statistics` card for editable data. A 600 × 360 card keeps the full plot at its natural scale. Resizing preserves its proportions. On edit, send the complete `data` object together. Any kind takes `borderless:true` inside `data` to remove the card outline while keeping chart axes and plot lines. Students can see a diagram supplied in a question without the author's input panel.

A box plot takes the minimum, lower quartile, median, upper quartile and maximum, in that order. Ties are fine if the maximum exceeds the minimum. Use the five values specified by the paper, since different quartile conventions give different answers. For a shallow outline without whisker caps, set `shallowBox:true`, `noFill:true` and `noCaps:true`. Use `boldBox:true` for heavier lines and `titleAtEnd:true` to put an axis title at the right end of the scale.

```json
{"type":"statistics","x":0,"y":0,"w":600,"h":360,"data":{"kind":"box","values":[2,5,8,9,16]}}
```

Choose the box's presentation to keep the question intact. With `values` alone the chart prints the values. For reading quartiles, supply `axis` in the exam grid format, enclosing all five values. Only scale numbers are printed. Readers can inspect the board data, including any `values`.

```json
{"type":"statistics","x":0,"y":0,"w":600,"h":360,"data":{"kind":"box","values":[7,15,23,37,49],"axis":{"min":0,"max":60,"step":10,"divisions":2,"label":"Time (min)"}}}
```

For unknowns use five schematic `positions` from 0 to 100 in increasing order (ties allowed with a positive span). Supply five `labels`, each blank or up to {{.Limit.STATS_STEM_MAX}} characters, with an optional `axisLabel`. Omit both label fields for the shape alone. Never put a solved value in a schematic. Positions and heights are visual percentages, visible to readers.

```json
{"type":"statistics","x":0,"y":0,"w":600,"h":360,"data":{"kind":"box","positions":[0,12,32,65,100],"labels":["a","4","9","b","23"],"axisLabel":"Length"}}
```

For hatched bars with unknowns use `examBars`. Optional `barWidth` is `narrow` or `wide` (omit for standard). Set `denseHatch:true` for closer lines, `darkHatch:true` for stronger contrast and `thickHatch:true` for heavier strokes. Crowded category names automatically tilt 45°. Keep the labels above bars short. On workspace canvases, check the image with `fetch` using the canvas id and `preview` as in the canvas guide. Give 1 to {{.Limit.STATS_BINS_MAX}} bars. Each needs a category, height from 0 to 100 and a printed label (may be empty). Category and label each take up to {{.Limit.STATS_STEM_MAX}} characters. At least one bar must have positive height. Positions and heights take up to three decimal places. Axis titles take up to {{.Limit.STATS_LABEL_MAX}} characters or an empty string.

```json
{"type":"statistics","x":0,"y":0,"w":600,"h":360,"data":{"kind":"examBars","bars":[{"category":"A","height":40,"label":"8"},{"category":"B","height":86,"label":"k"}],"xLabel":"Group","yLabel":"Count"}}
```

A histogram takes {{.Limit.STATS_BINS_MAX}} bins at most. Supply one more strictly increasing class boundary than frequencies. Use the actual boundaries, including any continuity correction the question calls for. Frequencies are whole counts from 0 to {{.Limit.STATS_VALUE_MAX}}, with at least one positive. Include empty classes as zero. When every class has the same width, the bars show the frequencies and the vertical scale counts frequency, so label it `Frequency`. When the widths differ, Capy divides each count by its class width and the scale reads frequency density, so label it `Frequency density`. In this unequal example the bars have heights 3, 2 and 1. Both axis labels are required, each up to {{.Limit.STATS_LABEL_MAX}} characters.

```json
{"type":"statistics","x":0,"y":0,"w":600,"h":360,"data":{"kind":"histogram","edges":[0,5,15,20],"frequencies":[15,20,5],"xLabel":"Time (min)","yLabel":"Frequency density"}}
```

Use the same edges, raw frequencies, axis labels and bin limit for a frequency polygon or cumulative frequency curve. If the source table gives cumulative totals, subtract successive totals first. Keep the count for an empty class at zero.

- `frequencyPolygon` requires at least two classes. It joins their midpoints at the supplied counts with straight segments and closes on the horizontal axis: it starts at zero at the midpoint of an empty class before the first, as wide as the first, and ends at zero at the midpoint of an empty class after the last, as wide as the last. The axis extends by those two classes. Do not add the empty end classes yourself. With unequal widths it still plots the raw counts, not densities.
- `cumulativeFrequency` starts at the first lower boundary with zero observations and plots the running total at each upper boundary. Its smooth curve stays flat across empty classes. Use `straight:true` to join the same points with straight segments instead.

```json
[{"type":"statistics","x":0,"y":0,"w":600,"h":360,"data":{"kind":"frequencyPolygon","edges":[10,20,30,40],"frequencies":[8,16,6],"xLabel":"Distance (m)","yLabel":"Frequency"}},
{"type":"statistics","x":620,"y":0,"w":600,"h":360,"data":{"kind":"cumulativeFrequency","edges":[10,20,30,40],"frequencies":[8,16,6],"xLabel":"Distance (m)","yLabel":"Cumulative frequency"}}]
```

Box values and class boundaries have magnitude at most {{.Limit.STATS_VALUE_MAX}} and up to three decimal places.

A stem-and-leaf diagram preserves the given order, repeats, gaps and unknowns. Supply 1 to {{.Limit.STATS_ROWS_MAX}} rows, each with a stem up to {{.Limit.STATS_STEM_MAX}} characters and leaves up to {{.Limit.STATS_LEAVES_MAX}} characters, including spaces. Use an empty leaves string for a gap. Supply a nonblank `key` up to {{.Limit.STATS_KEY_MAX}} characters or omit it entirely. To print a header row, give `headings` with both column titles, each nonblank and up to {{.Limit.STATS_LABEL_MAX}} characters. For example, a heading-only table with no key uses `"headings":{"stem":"Stem (tens)","leaves":"Leaves (units)"}` alongside `rows`. All labels are single lines.

```json
{"type":"statistics","x":0,"y":0,"w":600,"h":360,"data":{"kind":"stemLeaf","rows":[{"stem":"3","leaves":"2 3 3 6"},{"stem":"4","leaves":""},{"stem":"5","leaves":"1 p"}],"key":"3 | 2 means 32"}}
```

A `statistics` card accepts {{.Keys.statistics}}.
