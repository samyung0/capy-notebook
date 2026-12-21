# Canvases

Prefer Manim films over built-in graphs and charts for richer visuals such as animations or interactive diagrams. See get_guide films for the open-source exporter, upload steps and workspace material cards.

## Choose the construction before adding records

| On the exam paper | Use | Check after drawing |
| --- | --- | --- |
| A cube, cut pyramid or frustum | A solid with named corners and segment marks (canvas-geometry) | Transcribe the given dimensions even on a schematic. Use a dotted construction segment and leave hidden edges on Auto. |
| A tangent from P to a circle, or two lines meeting at Q | A point with a touch or cross rule (canvas-geometry) | Choose the correct branch. The radius at contact must be perpendicular to the tangent. Reuse Q on both lines. |
| A function, such as two exponentials | Expression rows on a plane (canvas-math) | Restrict domains and set the view to match the intercepts, ticks and visible tails. Avoid tracing a formula with sampled points. |
| A bar chart, stem-and-leaf display or box plot | One statistics record (canvas-math) | Check the scale, repeated leaves, any unknowns and whether a key belongs on the paper. |
| A caption like Figure 2 | A text record (canvas-shapes) | Match the question’s numbering and leave clearance around arrowheads and labels. |

Read the relevant guide before building the records. Check the stored dimensions and point rules with ordinary fetch. A convincing preview can hide a wrong height or a line that only looks tangent.

For a read-only check use fetch with the canvas id and `"check_drawing":true`. Read metadata.checks on each page. Compare solid dimensions with the question, check loose endpoints and overlapping text boxes, and look for near tangents (a contact under 10° from tangency) on coordinate planes. When the last observation says more were left out, check the rest with block_id. These observations use the records on that page only. They cannot infer which lines should meet or what dimensions were intended. Inspect cut records separately with block_id. Use a separate preview to check final label clearance.

A canvas is a drawing board: shapes, text, connectors, formulas, coordinate planes and charts on one surface, with cards (notes, quizzes, flashcard sets, films, links, emoji, images) among them. fetch reads it as records, edit_canvas changes it with ops, and create_canvas makes one, drawing its first ops at once. In a client that shows MCP Apps, each edit_canvas or create_canvas result draws the canvas for the user; elsewhere give the user its url.

## Reading

fetch with the canvas's id answers its records in `text`, a JSON list in z-order, the bottom one first, a page at a time (next_cursor reads on). metadata gives the board's version, bounds (the box every record fits in) and count. A record is its id, type and seen, then every key it stores, defaults included. A record too large for a page alone shows its id, type, seen and box, with `"cut": true`: fetch with its id as block_id reads it whole.

seen is a hash of the record as stored. edit, replace and remove name it: if someone changed the record since you read it, the whole call is refused with code stale and those records as they are now; send the ops again with the new seen. edit_canvas answers each record it wrote with its new seen, so the next call needs no fetch.

For a visual check after editing, call fetch with only the canvas id and `"preview":{"x":-40,"y":-40}`. This heavy call returns a WebP of {{.Limit.ANSWER_AREA_WIDTH}} × {{.Limit.ANSWER_AREA_HEIGHT}} board units starting at that integer top left. For placement checks add `"small":true` inside preview to get 784 × 490 pixels instead of 1568 × 980. Both count as heavy calls. Batch changes before previewing, coordinate calls across agents and respect retry_after_seconds if throttled. Choose the corner from the records, leaving space for labels. Check metadata.area and version before judging the crop. The question renderer leaves out workspace-only cards and mind maps, and records holding a character it cannot draw (metadata.omitted lists those in the area), and draws unresolved pictures, and pictures over 1 MiB, as placeholders (missing_images). Keep the preview area within {{.Limit.BOARD_IMAGES_MAX}} picture placements and {{.PicturesTotal}} of drawable files across distinct picture ids. Check labels, angles, clipping and line styles against the question. Move the window for the rest of a large diagram. The image is temporary. A question board or submitted drawing already comes with a picture on the first ordinary fetch.

## Records

- Every record but a connector, group or mind map has x, y, w and h: its box in board units (pixels at 100% zoom), x to the right and y down. The origin means nothing: draw from (0, 0), or beside the bounds fetch gave. rotate turns a record clockwise about its centre, in degrees. `"hidden": true` leaves a record undrawn (the editor hides a folded mind map's nodes this way).
- Text (a shape's or connector's text, a text record, a group's title, a note's blocks) is a plain string: no markdown, and math only as `$...$` in a note's text. Other formatting a person added (bold, links…) is dropped on read and lost when you rewrite the text.
- Lists (a plane's elements, a chart's bars, labels and spokes, a group's children, a mind map's nodes, a note's blocks) are arrays in order.
- Give only the keys you want to differ: an add fills every key you leave out with the editor's default, and an edit setting a key to null puts its default back, or removes an optional key that has none.
- id: an add may give one (1 to 128 letters, digits, `_` or `-`, unused on the board) to name the record in later ops of the same call, such as a connector's ends or a mind map's nodes. Otherwise Capy makes one; the answer gives every id.
- `"locked": true` is a record a person locked: it refuses edit, replace and remove.

## Ops

edit_canvas takes up to {{.OpsMax}} ops, applied in order, all or none:

- add `{"op": "add", "record": {...}}`: a new record, on top of the rest.
- edit `{"op": "edit", "id", "seen", "set": {...}}`: changes the keys set names. x, y, w and h may come alone; the rest of the box stays. Text, a note's blocks and every list are replaced whole, in the order given.
- replace `{"op": "replace", "id", "seen", "record": {...}}`: a whole new record of the same type in its place, z-order kept.
- remove `{"op": "remove", "id", "seen"}`: refused while a connector's end, a group or a mind map names the id, unless the same call removes or changes those too.

To change a record's type, remove it and add another. To bring one to the top, add a copy and remove the old one (its id changes).

A refusal names its code: invalid_input (the op's number and why: a key the type does not have, a value its rule refuses), stale, not_found (no such record), locked, or referenced (each removed id still named, with everything that names it). Nothing of a refused call is written.

## Colours

A colour is a CSS colour string such as `"#84cfff"`, or `{"light": "#000000", "dark": "#ffffff"}` for one that follows the reader's theme. The editor's palette: red `#fb7081`, orange `#ff8c38`, yellow `#fcd34d`, green `#3cbc36`, blue `#84cfff`, purple `#6e52df`, magenta `#e96cab`, grey `#929292`; black is `{"light": "#000000", "dark": "#ffffff"}` and white the reverse. `"transparent"` paints nothing.

## Kinds

Each page gives its types' keys:

- canvas-shapes: shape (a rectangle, ellipse, triangle and more, with text), text, connector (a line or arrow, free or between records) and group.
- canvas-math: plane (a coordinate plane with its graph), formula (LaTeX) chart (bar or pie) and statistics (blank exam grid, box plot, histogram, frequency polygon, cumulative frequency curve or stem-and-leaf diagram).
- canvas-cards: note (a card of paragraphs, lists and images), image, material (a quiz, flashcard set or film), link and picture (an emoji).
- canvas-mindmaps: mindmap (shapes joined as a tree).
- canvas-geometry: a shape's figure (points, segments, angles and labels marked on a circle or polygon with no axes, as question papers draw figures), polygons of their own corners, rules that keep points where they belong (on planes too), and solid (a 3D solid with its marks).

Freehand strokes (brush and highlighter) and KLIPY GIFs and stickers (a picture of kind klipy) are people's alone: fetch shows them (a stroke's box and pointCount, never its points), edit moves or turns them (x, y and rotate; a stroke's w, h and lineWidth stay as drawn) and remove takes them away, but no op adds one.

## Images

For an interactive molecule, upload a picture with `model3d: true` and place its asset ID like an image. See get_guide uploads for the Open 3D format.

An image is uploaded to the canvas first: create_upload_link with the canvas's id as material_id (PNG, JPEG, GIF or WebP, at most 2 MiB and {{.ImageSide}} px on each side), then its curl line. Its PUT answers the asset's id, which an image record or a note's image block names (canvas-cards).

## Limits

A canvas holds up to {{.BoardMax}} of saved state, its history included: a call that would pass it is refused. A call too large to apply at once can be refused too: send fewer ops a call.
