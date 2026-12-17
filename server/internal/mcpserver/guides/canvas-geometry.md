# Geometry: figures, rules and solids

A geometry figure is drawn one of two ways:

- **On a plane** (canvas-math) in coordinates. A Cartesian plane can hide its grid and either axis independently. Keep equal scales to preserve lengths and angles.
- **As a shape's figure**: marks stored on a shape (a circle, a triangle, any polygon) and drawn over it with no grid or axes, as a question paper draws one.

Solids are 3D cards (Solids, below).

## A shape's figure

These shapes take marks:

- `ellipse` (a circle);
- `rect` with no `radius`;
- `diamond`, `triangle`, `rightTriangle`, `parallelogram`, `trapezium`, `pentagon` and `hexagon`;
- `polygon`, a shape of its own corners (below).

A rounded rect takes none.

The shape's `marks` are graph elements, as a plane's elements are (canvas-math), with two differences:

- Each mark holds `shape`, the shape type it was made on: the shape's own `shapeType` (or, on a polygon made by dragging a corner, its `from`). Marks of another type are kept but not drawn.
- A point stores `at`, where it sits, in place of coords.

**Corners.** A shape's corners are numbered anticlockwise as the page shows them, from the bottom left (the first corner of the lowest side). Here is each type's list, as fractions of its box (x to the right, y down from the top left):

- rect: `[0,1] [1,1] [1,0] [0,0]`
- diamond: `[0.5,1] [1,0.5] [0.5,0] [0,0.5]`
- triangle: `[0,1] [1,1] [0.5,0]` (its top in the middle)
- rightTriangle: `[0,1] [1,1] [0,0]` (its right angle at corner 0)
- parallelogram: `[0,1] [0.75,1] [1,0] [0.25,0]`
- trapezium: `[0,1] [1,1] [0.75,0] [0.25,0]`
- pentagon: `[0.19,1] [0.81,1] [1,0.38] [0.5,0] [0,0.38]`
- hexagon: `[0.25,1] [0.75,1] [1,0.5] [0.75,0] [0.25,0] [0,0.5]`
- polygon: its `corners`, in their order.

**Ready-made points.** Corner i is the point `<shape>-<i>`, `<shape>` being the marks' `shape` (`triangle-0`, `rect-2`, `polygon-4`; on a polygon dragged from a triangle, still `triangle-0`), and a circle's centre is `ellipse-o`. Marks may name them without storing them; they then draw with no dot and no name. To show a corner's name, store its point under that id with `at` as its number. The editor stores a corner, and each corner of a polygon drawn on a shape, with `"dotless": true` (its name alone); leave `dotless` out only when the figure wants a dot there:

```
{"id": "triangle-0", "type": "point", "at": 0, "name": "A", "dotless": true, "shape": "triangle"}
```

**Where a point sits (`at`):**

- `"centre"`: a circle's centre.
- A number, on the outline:
  - on a polygon, a side's number plus a share along it: 1.5 is the middle of the side from corner 1 to corner 2, and a whole number is a corner;
  - on a circle, degrees anticlockwise from the right (90 is the top).

  A point on the outline stays on it when the shape is resized.
- `[sx, sy]`: anywhere, as shares of the box from its middle, y up.
  - `[0, 0]` is the middle and `[0.5, 0.5]` a rect's top right corner.
  - A place at box fraction (fx, fy) is `[fx - 0.5, 0.5 - fy]`.
  - On a circle the box is the circle's.
  - Within 2 each way, and the point scales with the box.

**What else marks hold:**

- A label (`text`) holds its `coords` as shares the same way.
- A circle mark holds `center`, a point id, and `radius` as a share of the mean of the box's width and height (0.5 on a circle shape is its own radius).
- Segments, polygons, arcs, sectors and angles name points by id, as on a plane.
- A figure holds no expression, polyline, curve, ellipse or formula.

**Limits.** Up to {{.Limit.SHAPE_MARKS_MAX}} marks a shape type. Every list of marks is replaced whole by an edit: send them all.

For dotted strokes, weights, parallel chevrons, label offsets and hatched figures, use the same fields as in canvas-math. To keep a crescent editable, add two arcs with shared endpoints and give one the other's id as `fillTo`.

The figure draws in the shape's own strokeColor and strokeWidth. A new shape's are the editor's yellow and 4, so give a figure black, 2 and no fill, as below. Give lengths as a segment's `label` (`"5 cm"`): `measure` reads the figure's own units, which are board pixels.

An isosceles triangle ABC, with AB = AC ticked, the angle at B marked, and the midpoint M of BC joined to A with a dashed line:

```
{"type": "shape", "shapeType": "triangle", "x": 0, "y": 0, "w": 200, "h": 119,
 "strokeColor": {"light": "#000000", "dark": "#ffffff"}, "strokeWidth": 2, "filled": false,
 "marks": [
  {"id": "triangle-0", "type": "point", "at": 0, "name": "B", "dotless": true, "shape": "triangle"},
  {"id": "triangle-1", "type": "point", "at": 1, "name": "C", "dotless": true, "shape": "triangle"},
  {"id": "triangle-2", "type": "point", "at": 2, "name": "A", "dotless": true, "shape": "triangle"},
  {"id": "M", "type": "point", "at": 0.5, "name": "M", "shape": "triangle"},
  {"id": "AB", "type": "segment", "points": ["triangle-2", "triangle-0"], "ticks": 1, "shape": "triangle"},
  {"id": "AC", "type": "segment", "points": ["triangle-2", "triangle-1"], "ticks": 1, "shape": "triangle"},
  {"id": "AM", "type": "segment", "points": ["triangle-2", "M"], "dash": true, "shape": "triangle"},
  {"id": "angB", "type": "angle", "points": ["triangle-1", "triangle-0", "triangle-2"], "label": "50°", "shape": "triangle"}]}
```

For a rotatable tetrahedron with an isosceles base and its apex directly above the base centroid, use `triangularPyramid`. For a fixed view of a tetrahedron or irregular solid, use a polygon for the silhouette. With four vertices on the outline, join opposite corners as two segment marks and set `"dash": true` on the hidden diagonal only. With a triangular outline, place the fourth point inside and join it to all three corners. Use a solid card instead if the reader needs to turn the figure.

For a crowded label, leave the point unnamed and add a `text` mark where the name fits, e.g. `{"id": "caption", "type": "text", "shape": "triangle", "coords": [0.6, -0.55], "text": "C"}`. That text moves with the shape, independently of the point.

A segment along a side draws over the outline. An angle mark draws the angle its points make, and its label is only text: give the box the shape the label says. The triangle's base angles are atan(2h / w), so 200 by 119 makes them 50°. An angle at 90° shows a square.

## Polygons of their own corners

`"shapeType": "polygon"` with `corners`: {{.Limit.SHAPE_CORNERS_MIN}} to {{.Limit.SHAPE_CORNERS_MAX}} `[fx, fy]` fractions of the box, as above. Give them in corner order: anticlockwise as the page shows them, from the bottom left.

A regular polygon is exact only in a box of its own proportions:

- Place corner k (k = 0 … n − 1) at the angle −90° − 180°/n + k × 360°/n round the middle, anticlockwise with y up. That makes the first side flat at the bottom.
- Then scale x and y to 0…1 and turn y down.
- A hexagon is 115 × 100: `[[0.25,1],[0.75,1],[1,0.5],[0.75,0],[0.25,0],[0,0.5]]`.

When a person drags a corner of a board polygon, it becomes a `polygon`:

- `from` holds the type it was (its marks stay `shape: "<from>"` and show while the corners still number that type's);
- `marksFrame` holds the box its free marks are shares of.

Leave both as they are.

## Rules: points kept where they belong

On a plane or in a shape's figure, a point's `rule` keeps it on what it was put on. **Capy places a point with a rule** each time you write the plane's elements or the figure's marks, and the editor keeps it there when a person moves what it stands on: its coords (or a figure point's `at` shares) are Capy's, so give a rough place. Rules:

- `{"kind": "on", "of": <id>, "t": <number>}`: on a segment or line (t from 0 at its first point to 1 at its second, past them on a line), on a polygon (a side's number plus a share, as `at` above), or on a circle, arc or sector (degrees anticlockwise from the right; held within an arc's sweep).
- `{"kind": "cross", "of": [<id>, <id>]}`: where two segments, lines, polygons, circles, arcs or sectors cross. It takes the crossing nearest the point's own place, so give it near the one you mean.
- `{"kind": "touch", "of": <circle id>, "from": <point id>, "pick": 0 | 1}`: where a tangent from that point touches the circle (pick 0 is the touch point anticlockwise round the circle from the side facing the point, 1 the clockwise one).
- `{"kind": "equal", "of": [<point id>, <point id>], "from": <point id>, "turn": <degrees>}`: as far from `from` as the two points are apart, in the direction `turn` (degrees anticlockwise from the right).
- `{"kind": "angle", "of": <angle id>, "at": <vertex point id>, "from": <point id>, "far": <number>, "clockwise"?: true}`: turned from the ray at→from by that angle mark's size (anticlockwise unless clockwise), `far` from the vertex.

For constructions, give `of` two distinct **point** ids in order A, B. These rules place a new point X. Add the indicated line or segment separately if wanted.

- `{"kind":"parallel","of":["A","B"],"from":"P"}` puts X at P + AB. For a parallel through P, give X `dotless:true` and no name, then add a `line` on P and X.
- `{"kind":"perpendicular","of":["A","B"],"from":"P"}` uses AB rotated 90° anticlockwise. A line through P and X is perpendicular to AB.
- `{"kind":"foot","of":["A","B"],"from":"P"}` projects P on the full line AB, possibly past A or B. Join P to X with a segment for the altitude.
- `{"kind":"bisector","of":["A","B"],"from":"P"}` meets AB where PX bisects the internal angle APB. Use three non-collinear points. Add a segment PX.
- `{"kind":"divide","of":["A","B"],"ratio":[2,3]}` gives AX to XB in the ratio 2 to 3. Both parts must be positive.

In a shape's figure the direction point for a parallel or perpendicular can move closer to P, or to its other side when P is on the edge of the allowed area, to keep the slope within the stored frame. Use the resulting line for its direction. For a perpendicular foot the exact projection must fit. Creating the foot or moving its source points outside that limit fails. Enlarge the figure or adjust the points.

The ids are elements of the same plane or figure, ready-made points included. A figure's outline is the element `<shape>-outline` (`triangle-outline`, `ellipse-outline`): `cross` may name any, and `touch` a circle's. To put a point on the outline itself, give it a number `at` and no rule.

Units are the plane's, or in a figure the figure's own: board pixels from the shape's middle, y up (a circle's figure is round, with its radius the mean of the box's half width and half height).

A write is refused when a rule you send names an id that is not in the plane or figure, when it removes an element a rule stands on (send the point without its rule), when a ready-made point (a corner or `ellipse-o`) has a rule or an `at` other than its own (the shape puts it there), and when a point with a number `at` has a rule (that `at` is already its rule). A rule a person's edit left without its element is dropped, as the editor drops it. New or changed marks are on the shape's own type.

The diagonals of a square crossing at P:

```
{"id": "AC", "type": "segment", "points": ["rect-0", "rect-2"], "shape": "rect"},
{"id": "BD", "type": "segment", "points": ["rect-1", "rect-3"], "shape": "rect"},
{"id": "P", "type": "point", "at": [0, 0], "name": "P", "rule": {"kind": "cross", "of": ["AC", "BD"]}, "shape": "rect"}
```

The tangents from E to a circle shape, touching it at T and U:

```
{"id": "E", "type": "point", "at": [1.2, 0], "name": "E", "shape": "ellipse"},
{"id": "T", "type": "point", "at": [0, 0.5], "name": "T", "rule": {"kind": "touch", "of": "ellipse-outline", "from": "E", "pick": 0}, "shape": "ellipse"},
{"id": "U", "type": "point", "at": [0, -0.5], "name": "U", "rule": {"kind": "touch", "of": "ellipse-outline", "from": "E", "pick": 1}, "shape": "ellipse"},
{"id": "ET", "type": "segment", "points": ["E", "T"], "shape": "ellipse"},
{"id": "EU", "type": "segment", "points": ["E", "U"], "shape": "ellipse"}
```

If E would exceed the ±2 shares of a small circle, use a larger shape already in the diagram as the host. Add the circle as a `circle` mark and name its id in `touch.of`. Enlarging the same circle and the rest of the figure together leaves the shares unchanged.

## Solids

A solid is a card drawing a 3D solid at a fixed turn:

```
{"type": "solid", "x": 0, "y": 0, "w": 300, "h": 250,
 "form": [{"id": "p1", "kind": "cuboid", "w": 6, "d": 4, "h": 3}],
 "marks": [{"id": "AG", "type": "segment", "on": [{"id": "p1", "kind": "cuboid"}],
            "from": {"part": 0, "corner": 0}, "to": {"part": 0, "corner": 6}}]}
```

Keys: {{.Keys.solid}}. The editor places a solid 300 × 250 and fits the drawing to the card.

**The form** lists the solid's parts, bottom up. Each part has an `id` (1 to 128 letters, digits, `_` or `-`, unique in the form; the editor uses 8 hex characters; keep it short, as a `name` mark's id holds it) that marks name it by. Sizes run from {{.Limit.SOLID_SIZE_MIN}} to {{.Limit.SOLID_SIZE_MAX}} (the editor steps by 0.5).

The bottom part holds its kind and exactly its sizes:

| kind | sizes |
|---|---|
| cube | `a` |
| cuboid | `w` (across), `d` (front to back), `h` |
| prism (triangular, lying on its side) | `w` (its end's base), `h`, `l` (front to back) |
| pyramid (square) | `w`, `h` |
| triangularPyramid | `w` (front edge AB), `d` (distance from AB to C in the base), `h` (vertical) |
| rectangularPyramid | `w` (front edge AB), `d` (side BC), `h` (vertical) |
| cylinder, cone | `r`, `h` |
| frustum | `r` (bottom radius), `t` (top), `h` |
| sphere, hemisphere (dome up) | `r` |
| surface (standalone) | `vertices`, `faces` |

**Custom solid or open sheet.** Supply one `surface` part. Each vertex is [x, y, z], right, up, towards you at yaw and pitch zero. Give 3 to {{.Limit.SOLID_VERTICES_MAX}} distinct points with coordinates from −{{.Limit.SOLID_SIZE_MAX}} to {{.Limit.SOLID_SIZE_MAX}}. Each of 1 to {{.Limit.SOLID_FACES_MAX}} faces lists 3 to {{.Limit.SOLID_FACE_CORNERS_MAX}} vertex indices starting at zero, in boundary order without repeating the start. Faces must be flat and strictly convex. Use each vertex, each face once, up to {{.Limit.SOLID_EDGES_MAX}} distinct edges, each on at most two faces. Both sides block the view. To draw a cut, specify the surviving vertices and faces, including the section. For the dotted outline of the removed side add `discarded` to the surface, an array of 1 to {{.Limit.SOLID_EDGES_MAX}} pairs of distinct XYZ triples in the same coordinate range. Clip each original edge to the removed side, for example `"discarded":[[[1,3,1],[0,6,0]]]`. These lines turn with the solid and have no faces or labelled corners. A net cannot also store a cutaway. To model a fold, share its edge. This sheet folds along BC.

```json
{"type":"solid","x":80,"y":80,"w":480,"h":400,"form":[{"id":"s","kind":"surface","vertices":[[-4,0,2],[0,0,2],[0,0,-2],[-4,0,-2],[-2,3,2],[-2,3,-2]],"faces":[[0,1,2,3],[1,2,5,4]]}]}
```

A surface saved by the Net tool can include `net`. Keep it unchanged when editing marks or the view. Omit it if you replace the vertices or faces, since it describes how the original solid unfolds. Shared edges appear dashed on a fully open net. The optional `labels` array holds one capital letter per closed vertex. Set `showLabels` to true inside the net to reuse each letter at the matching split corners.

Corner and face numbers follow the input order. Keep their order and the part id when editing marked geometry. For triangular faces the usual shares apply. On a larger custom face take the enclosing rectangle in the plane of the face, U along its first edge and V perpendicular towards the interior. Use fractions across that rectangle and keep the point inside the polygon. For short labels check the actual projection with `fetch`.

Each part above stands on the one below's top face and takes its size from that face:

- A cube or cuboid takes a `pyramid` or `cuboid`, each `{"id", "kind", "h"}`.
- A cylinder or frustum takes a `cone` (`{"id", "kind", "h"}`) or a `hemisphere` (`{"id", "kind"}`).
- Nothing stands on a cone, any pyramid, prism, sphere or hemisphere. Use `triangularPyramid` and `rectangularPyramid` on their own.
- At most {{.Limit.SOLID_PARTS_MAX}} parts.

**The turn.**
- `yaw` is the turn about the upright axis, in degrees (default {{.Default.solid.yaw}}).
- `pitch` is how far you look down from the front, −89.9 to 89.9 (default {{.Default.solid.pitch}}).
- For an exam cuboid with a true rectangular front, use `"yaw":0,"pitch":0,"depthScale":0.5,"depthAngle":45`. Depth recedes up right. Use 135° for up left. Set depthScale from 0 (ordinary orthographic view) to 1 (full depth). The angle runs from −180° to 180° counterclockwise from screen right, default 45°. Yaw and pitch rotate the model before this projection.
- For equal foreshortening along all three axes use `"yaw":-45,"pitch":35.264389682754654,"depthScale":0` (isometric).
- Front view is yaw 0, pitch 0; side view is yaw −90; top view is pitch 89.9.

`hiddenEdges` is `"dashed"` (default), `"hidden"` or `"shown"`.

### Numbering

Each part numbers its own corners and faces. At yaw 0 x runs right, y up, and the front faces you. Letters are the editor's default names: given bottom up across the parts, a corner two parts share named once, O and V kept for a sphere's centre and a pyramid's apex, and a cone's apex unnamed. The card draws these letters itself; a `name` mark changes one.

- **cube, cuboid**:
  - corners 0 to 3 round the bottom (front left, front right, back right, back left: A B C D), then 4 to 7 above them (E F G H);
  - faces 0 bottom (ABCD), 1 top (EFGH), 2 front (ABFE), 3 back (DCGH), 4 left (ADHE), 5 right (BCGF).
- **prism**:
  - corners 0 front bottom left, 1 front bottom right, 2 front ridge (A B C), then 3, 4, 5 the same at the back (D E F);
  - faces 0 front end (ABC), 1 back end (DEF), 2 bottom (ABED), 3 right slope (BCFE), 4 left slope (CADF).
- **triangularPyramid**: corners 0 and 1 at the front left and right (A B), 2 at the back on the centre line (C), 3 at the apex (V). Faces 0 base (ABC), 1 front (ABV), 2 right (BCV), 3 left (CAV). V is directly above the centroid of the isosceles base. To draw the height, join corner 3 to face 0 at `u` and `v` both 1/3.
- **pyramid, rectangularPyramid**: corners 0 to 3 its base as a cube's bottom (A B C D), 4 the apex (V); faces 0 base (ABCD), 1 front (ABV), 2 right (BCV), 3 back (CDV), 4 left (DAV). To draw the height, join corner 4 to face 0 at `u` and `v` both 0.5.
- **cylinder, frustum**: no corners; faces 0 bottom disc, 1 top disc.
- **cone**: corner 0 its apex, which has no letter and takes no `name` (mark it with a `point`); face 0 its base disc.
- **hemisphere**: no corners; face 0 its base disc, whose centre is the sphere's.
- **sphere**: corner 0 its centre (O); no faces.

A stacked part's corners 0 to 3 (a cuboid or pyramid) are the corners below it, which keep their letters. A stacked cuboid's 4 to 7 come next (I J K L on a cuboid stacked on a cube). A stacked part's bottom face, and the face it stands on, are inside the whole.

An edge is a pair of a part's own corners that are neighbours on a face, such as `[0, 1]` or `[2, 6]`.

### Marks

Each mark has `id`, `type` and `on`: the parts it stands on, bottom up, each `{"id", "kind"}` as the form holds them, at most 3. A mark draws only while every part in `on` stands with that kind. In each of its places, `part` is the part's number in its own `on` (0 for the first), not in the form.

A place (point) is one of:

- `{"part", "corner"}`: a corner;
- `{"part", "edge": [a, b], "t"}`: t from 0 at corner a to 1 at b. For AP ∶ PB = 5 ∶ 3 on AB, put P at `{"part":0,"edge":[0,1],"t":0.625}`. For a distance from A divide it by the true 3D length of AB. The fraction stays fixed when the solid is resized;
- `{"part":0,"segment":"AG","t":0.5}` gives the midpoint of added segment AG. Use a fraction from 0 to 1 from its `from` to its `to`.
- `{"part":0,"segment":"AG","other":"BH"}` is the unique intersection of two finite added segments in 3D. A crossing in the picture alone is insufficient.
- `{"part":0,"segment":"AG","plane":1}` extends the line through AG to the infinite plane of flat face 1 on this part. Use the face's part for `part`, otherwise use the source part. Segment names refer to mark ids on this solid. Supply the segments as separate marks. For example, use `{"id":"M","type":"point","on":[{"id":"p1","kind":"cuboid"}],"at":{"part":0,"segment":"AG","t":0.5},"text":"M"}` with the example above. Reuse the same place as an endpoint in a new segment to chain constructions. Undefined results (including missing sources, cycles and nonunique intersections) disappear until defined again.
- `{"part", "face", "u", "v"}`: on a flat face.
  - On a polygon face, u is a share along its first side and v along its last, both from its first corner (the corner listed first in its letters above), each 0 to 1. On a three-sided face u + v is at most 1. The face's middle is (0.5, 0.5) on a four-sided face and (1/3, 1/3) on a three-sided one.
  - On a disc, u and v are shares of the radius to the right and to the front: its centre is (0, 0) and its rim at u² + v² = 1.

Mark types:

- `name` replaces a corner's letter with `text`. List one part in `on`. Give `at` as **an object** with `part` 0 and the corner number. Use the same number in the id `name-<part id>-<kind>-<corner>`. For example, to rename D to X on cuboid p1, use `{"id": "name-p1-cuboid-3", "type": "name", "on": [{"id": "p1", "kind": "cuboid"}], "at": {"part": 0, "corner": 3}, "text": "X"}`. A corner shared by two parts takes its name on either part. The later mark shows.
- `point`: `{"at": <place>, "text"}`, a dot and its name (`""` for none).
  - Set `"leader":true` on a `point` or `name` to draw a thin line from the anchor to the label. Use `labelOffset` to move the label clear of other lines.
- `text` places an independent label. Supply one owner in `on`, 1–{{.Limit.SOLID_TEXT_MAX}} UTF-16 units of `text` and an `at` with `part` 0. For example, `{"id":"caption","type":"text","on":[{"id":"box","kind":"cuboid"}],"at":{"part":0,"x":0.2,"y":0.1},"text":"Front view"}` stays 20% across and 10% down the card as the solid turns. Both fractions range from 0 to 1. For a label that turns with the solid, use an edge place (edge and t) or a face place (face, u and v) instead. A circular rim uses its disc's face coordinates.
- `shade` fills a face or region with translucent ink behind the lines and names. Give `at` as an array of 3 to {{.Limit.SOLID_FACE_CORNERS_MAX}} places in boundary order. Use a flat, convex polygon. For example, `{"id":"wash","type":"shade","on":[{"id":"box","kind":"cuboid"}],"at":[{"part":0,"corner":0},{"part":0,"corner":2},{"part":0,"corner":6},{"part":0,"corner":4}]}` shades the diagonal section ACGE. Add segments separately for a visible border.
- `sectionLabel` annotates a flat convex section. Use one polygonal solid in `on` and the same ordered `at` points as a `shade` mark. Use `"measure":"area"` for area. For perpendicular distance use `"measure":"distance"` and set `base` to the zero-based index of a parallel face. Supply the outline segments and any shading separately.
- `section` draws a bold closed outline through one `cylinder`, `cone`, `frustum`, `sphere` or `hemisphere`. For example, `{"id":"slice","type":"section","on":[{"id":"c1","kind":"cylinder"}],"at":{"part":0,"t":0.5,"tilt":30,"bearing":0},"shaded":true}` shades an oblique section through the cylinder's centre. Set `shaded` to `false` for just the outline.
  - Use `part` 0 even for a stacked part. The plane's normal tilts from +Y by `tilt` degrees (0 for a horizontal cut, 90 for vertical). Its horizontal direction is `bearing` in degrees from +X towards +Z, from −180 to 180.
  - Optional `measure` draws one measurement. Use `area` for any section, `distance` for the perpendicular offset from the low supporting plane, `radius` or `diameter` for a complete circle, and `slant` from the bottom rim to a horizontal cut through a cone or frustum. A tilted cut gives a circle only on a sphere or a hemisphere clear of its base.
  - Both measured sections and `sectionLabel` calculate the label in cm or cm² from the geometry. To give an unknown instead, supply `text` such as `"x cm"` (1–{{.Limit.SOLID_TEXT_MAX}} UTF-16 units). Omit the measurement to leave an answer off a question.
  - Set `t` strictly between 0 and 1, measured across the part's full extent along the normal. For a horizontal cut, 0.25 is a quarter of the way up from the bottom. For parallel sections, give each a fresh `id` and vary `t` while keeping `tilt` and `bearing` fixed.
- `segment`: `{"from": <place>, "to": <place>}`, dashed where it runs behind a face or through the inside (a height, a space diagonal) while hidden edges are dashed; with `hidden` one behind a face is not drawn and one through the inside is drawn whole. Its ends need no point marks.
  - This is `"style": "auto"`. Set `style` to `"solid"`, `"dashed"` or `"dotted"` to draw the entire added segment that way, independently of the solid's hidden edges. For a dotted space diagonal keep `hiddenEdges` dashed and set `"style": "dotted"` on the diagonal alone.
  - Optional `weight` is 1 (thin), 2 (normal) or 3 (bold). Use `parallel` 1 to 3 for matching chevrons and `ticks` 1 to 3 for equal lengths. Give equal sides the same number of ticks. For a mesh edge, add a segment joining its corners. On an automatic segment of a custom solid, they sit on its longest visible span. A projection too short for them omits them.
- `angle`: `{"at": [<place>, <vertex place>, <place>], "text"}`.
- `lineFace`: `{"line": [<place>, <place>], "face": {"part", "face"}, "text"}`.
  - The angle between a line with one end on the face and that face: it draws the foot dropped from the far end, the line along the face to it, the right angle and the arc.
  - Add the line itself as a segment.
- On any solid angle mark, `arcScale` multiplies the radius and `labelDistance` multiplies the resulting distance from the vertex to the caption. Each accepts {{.AngleScales}}. To double the arc and keep the caption in place use `"arcScale":2,"labelDistance":0.5`.
- `planeAngle` takes four point places in `at` and a `text` label. For planes ABC and ABD use A, B, C, D in that order. AB is their shared line, which can be a diagonal. Keep C and D off the line and the four points noncoplanar: a mark without them is stored but not drawn. The mark draws the shared line, a perpendicular from a common foot into each half-plane, towards C and towards D, and the angle between those half-planes, from 0° to 180°: the angle between a pyramid's adjacent faces can be obtuse. An existing segment on the line keeps its style.
- `faceAngle`: `{"faces": [{"part", "face"}, {"part", "face"}], "text"}`: the angle between two faces that share an edge.
- `length`: `{"at": ..., "text"}`, a label beside one of:
  - an edge `{"part", "edge": [a, b]}`;
  - a segment mark `{"segment": <its id>}`, with the segment's `on`;
  - a round part's side `{"part", "side": "left" | "right"}`, beside its outline there (a cylinder's height, a cone's slant).
  - Optional `dimension` adds a double arrow and extension lines. Use 1 (near), 2 (medium) or 3 (far). Negative values flip the side. For example, `{"id":"width","type":"length","on":[{"id":"box","kind":"cuboid"}],"at":{"part":0,"edge":[0,1]},"dimension":2,"text":"6 cm"}` labels AB.

To move a label while keeping its attachment, use `labelOffset: [dx, dy]` on the mark. Each value is from -512 to 512 drawing pixels before card scaling, positive right and down. For names, points, attached text and section measurements, the offset starts at the projected point or measurement centre. For angles and lengths it starts at the original caption. Omit it to restore automatic placement. For free text, move its fractional `at.x` and `at.y` instead.

To resize a solid label, set `size` on its mark to a whole number from {{.Limit.TEXT_SIZE_MIN}} to {{.Limit.TEXT_SIZE_MAX}} px, before card scaling. This works on `text`, `point`, `name`, `length`, all angle types, a measured `section` and `sectionLabel`. For an automatic vertex letter, add a `name` with that letter and size. Omit `size` for 14 px names, 17 px angles or 13 px other labels.

Text is up to {{.Limit.SOLID_TEXT_MAX}} UTF-16 units. A card shows at most {{.Limit.SOLID_MARKS_MAX}} marks at once and keeps {{.Limit.SOLID_MARKS_KEPT_MAX}}, those hidden with another kind included.

A cuboid's space diagonal AG with its angle to the base and its edges labelled:

```
"marks": [
 {"id": "AG", "type": "segment", "on": [{"id": "p1", "kind": "cuboid"}], "from": {"part": 0, "corner": 0}, "to": {"part": 0, "corner": 6}},
 {"id": "t", "type": "lineFace", "on": [{"id": "p1", "kind": "cuboid"}], "line": [{"part": 0, "corner": 0}, {"part": 0, "corner": 6}], "face": {"part": 0, "face": 0}, "text": "θ"},
 {"id": "l1", "type": "length", "on": [{"id": "p1", "kind": "cuboid"}], "at": {"part": 0, "edge": [0, 1]}, "text": "6 cm"},
 {"id": "l2", "type": "length", "on": [{"id": "p1", "kind": "cuboid"}], "at": {"part": 0, "edge": [1, 2]}, "text": "4 cm"},
 {"id": "l3", "type": "length", "on": [{"id": "p1", "kind": "cuboid"}], "at": {"part": 0, "edge": [2, 6]}, "text": "3 cm"}]
```

For example, to mark the angle between plane AFH and the top face EFGH of a cube, use `{"id":"bend","type":"planeAngle","on":[{"id":"p1","kind":"cube"}],"at":[{"part":0,"corner":5},{"part":0,"corner":7},{"part":0,"corner":0},{"part":0,"corner":4}],"text":"β"}`. The common line is FH. Both perpendiculars meet its midpoint and the angle is about 54.7°. Use `faceAngle` for the inside fold between two adjoining faces.

A cone on a cylinder, with the cone's apex named:

```
"form": [{"id": "c1", "kind": "cylinder", "r": 3, "h": 5}, {"id": "c2", "kind": "cone", "h": 4}],
"marks": [{"id": "V", "type": "point", "on": [{"id": "c2", "kind": "cone"}], "at": {"part": 0, "corner": 0}, "text": "V"}]
```
