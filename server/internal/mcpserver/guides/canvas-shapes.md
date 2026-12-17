# Shapes, text, connectors and groups

## shape

An outline with optional text inside:

```
{"type": "shape", "shapeType": "rect", "x": 0, "y": 0, "w": 160, "h": 60, "text": "Triangles",
 "strokeColor": {"light": "#000000", "dark": "#ffffff"}, "strokeWidth": 2,
 "filled": true, "fillColor": "#84cfff", "radius": 8}
```

- shapeType: triangle points up, rightTriangle has its right angle at the bottom left; rotate turns either.
- Left at its defaults an outline is yellow ({{.Default.shape.strokeColor}}), {{.Default.shape.strokeWidth}} px wide and unfilled. The editor draws people's shapes black and 2 px wide: give strokeColor and strokeWidth. fillColor paints only with `"filled": true`.
- radius rounds a rect's corners: below 1 a share of its shorter side, from 1 in pixels.
- `"shapeType": "polygon"` draws its own `corners`, and `marks` are a geometry figure drawn on the shape: canvas-geometry has both.
- strokeStyle `"dash"` dashes the outline and `"none"` drops it. shapeStyle `"Scribbled"` draws it by hand, roughness setting how much. strokeWidth is 2 to 12 and roughness at most {{.Default.shape.roughness}}, as the editor draws them.
- Text is black, 16 px, regular and centred unless color, fontSize, fontWeight, fontStyle, textAlign (across) or textVerticalAlign say otherwise. fontFamily is `"blocksuite:surface:Inter"`, `"blocksuite:surface:ComicNeue"`, `"blocksuite:surface:Lora"` or `"blocksuite:surface:JetBrainsMono"`.
- Text wraps inside the box less its padding ([top and bottom, left and right], {{.Default.shape.padding}} unless set) and is never clipped, so give the shape room: w at least 0.6 × fontSize for each character of the longest line, plus twice the side padding, and h at least 1.3 × fontSize a line, plus twice the top padding. At 16 px a 100-wide rect wraps "Triangles". textResizing works only while a person types.

Keys: {{.Keys.shape}}.

## text

Text standing alone:

```
{"type": "text", "x": 0, "y": 100, "w": 220, "h": 30, "text": "Area = ½ × base × height", "fontSize": 20, "textAlign": "left"}
```

- It wraps at w and is never clipped or measured again on load: give w for the longest line (about 0.6 × fontSize a character) and h of about 1.3 × fontSize a line.
- color is black in light mode and white in dark unless set (a plain colour stays the same in both). The editor's text tool aligns left.

Keys: {{.Keys.text}}.

## connector

A line or arrow. Its ends place it, so it has no box:

```
{"type": "connector", "source": {"id": "a"}, "target": {"id": "b", "position": [0, 0.5]}, "mode": 0}
```

- An end is `{"id": "<record id>"}`, joined to the side of that record facing the other end; `{"id", "position": [rx, ry]}`, a point of the record's box from 0 to 1 across and down (`[0.5, 0]` its top middle); or `{"position": [x, y]}`, a free point on the board. A joined end follows its record when it moves.
- strokeStyle `"dot"` distinguishes construction lines from `"dash"` hidden edges. The regular line style is `"solid"`. For a line inside a solid, use a segment mark so its endpoints follow rotation.
- mode: 0 straight, 1 elbowed, 2 curved.
- frontEndpointStyle is the source end's mark, `"None"` unless set, and rearEndpointStyle the target's, `"Arrow"` unless set.
- A label is text with labelXYWH `[0, 0, w, h]`, the label's size (Capy places it); without labelXYWH it does not show. It sits halfway along unless labelOffset `{"distance": d}` says otherwise, 0 at the source to 1 at the target. Its style is black 16 px unless labelStyle (color, fontFamily, fontSize, fontStyle, fontWeight and textAlign, all six) says otherwise.

Keys: {{.Keys.connector}}.

## group

Records moved and selected as one. Its box is its children's, and its title shows while it is selected:

```
{"type": "group", "children": ["a", "b", "ab"], "title": "Triangle"}
```

A record is in one group at most. Removing a group leaves its children; removing a child is refused unless the same call changes or removes the group.

Keys: {{.Keys.group}}.
