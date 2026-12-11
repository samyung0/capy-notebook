# Mind maps

A mind map is a tree of shapes: each node is a shape record (canvas-shapes), and a mindmap record names them with their parents. Add the shapes first and the map after them, in one call, the shapes with ids the map names:

```
[{"op": "add", "record": {"type": "shape", "id": "cell", "x": 0, "y": 47.5, "w": 140, "h": 50, "radius": 8, "text": "Cell"}},
 {"op": "add", "record": {"type": "shape", "id": "nucleus", "x": 340, "y": 0, "w": 140, "h": 50, "radius": 8, "text": "Nucleus"}},
 {"op": "add", "record": {"type": "shape", "id": "membrane", "x": 340, "y": 95, "w": 140, "h": 50, "radius": 8, "text": "Membrane"}},
 {"op": "add", "record": {"type": "shape", "id": "dna", "x": 590, "y": 0, "w": 140, "h": 50, "radius": 8, "text": "DNA"}},
 {"op": "add", "record": {"type": "mindmap", "style": 1, "layoutType": 0,
   "nodes": [{"id": "cell"}, {"id": "nucleus", "parent": "cell"}, {"id": "membrane", "parent": "cell"},
             {"id": "dna", "parent": "nucleus"}]}}]
```

- nodes, in order: each a shape's id, with parent, another of its nodes. One node, the root, has none. A map holds at least its root: to remove its last node, remove the map too. `"collapsed": true` hides a node's children.
- Capy draws the lines from each parent to its children; the map stores none and has no box of its own.
- The map does not move its nodes when it is read: they stay where their x and y put them, so lay them out as the editor does. With layoutType 0 (to the right), a child's left edge is 200 right of the root's right edge, or 110 right of its parent's at deeper levels; each parent's children stack 45 apart, centred on it. layoutType 1 mirrors that to the left; 2 splits the root's children between both sides.
- style picks the look the editor gives every node: 1 white nodes with coloured curves, 2 a yellow root with black nodes and elbowed lines, 3 yellow nodes with no outline and a shadow, 4 handwriting with no fill. The editor applies it, and lays the map out again and fits each node to its text, the first time a person changes the map (adds a node, changes its style or a node's text). Until then the nodes look as their shape records say.
- To add a node, add its shape and edit the map's nodes, the new one included. To remove one, remove its shape and edit the map's nodes without it, in one call; its children need another parent or to go too. Removing the map leaves its shapes.

Keys: {{.Keys.mindmap}}.
