package agenttools

import (
	"fmt"

	"github.com/samyung0/capy-notebook/server/internal/fieldlimits"
)

// Canvas over MCP (todo-canvas-mcp.md §6.5, Epo 2026-12-05): agents read a
// canvas with fetch and draw on it with edit_canvas and create_canvas, Go
// tools in internal/mcpserver that run the canvas's app routes as the user.
// Both need capy:write and run in the mcp write class (§7); edit_canvas
// removes, so it is destructive (§8). The in-app chat agent has neither.
//
// Hosts that run MCP Apps show both tools' results in the canvas viewer
// (§6.6), which reads the board with the app-only view_canvas; mcpserver
// serves the page and sets each tool's _meta.ui.

// MCPCanvasViewer is the canvas viewer page's resource URI.
const MCPCanvasViewer = "ui://capy/canvas"

// MCPCanvasOpsMax is how many ops one edit_canvas or create_canvas call holds
// (D9).
const MCPCanvasOpsMax = 50

// canvasRecord is one record as an op writes it: loosely typed here, checked
// by the collaboration server against the board's key table.
func canvasRecord(desc string) map[string]any {
	return map[string]any{"type": "object", "additionalProperties": true, "description": desc}
}

// canvasAdd is the add op, all create_canvas takes.
func canvasAdd() map[string]any {
	return canvasOp("add", "Add a record on top of the board.", map[string]any{
		"record": canvasRecord("A record as fetch shows one, without seen: type and its keys, x, y, w and h " +
			"as numbers, text as a plain string, defaults left out. id is optional (letters, digits, _ and -, " +
			"unused on the board): give one to name it in a later op of the same call, such as a connector's ends."),
	}, "record")
}

// canvasOp is one op variant: its op name, what it does and its arguments.
func canvasOp(name, desc string, props map[string]any, required ...string) map[string]any {
	props["op"] = map[string]any{"const": name}
	s := obj(props, append([]string{"op"}, required...)...)
	s["description"] = desc
	return s
}

func canvasOps() map[string]any {
	id := str("A record's id, from fetch or an earlier result.")
	seen := str("The record's seen, from fetch or an earlier result: what you last read of it.")
	return map[string]any{
		"type": "array", "minItems": 1, "maxItems": MCPCanvasOpsMax,
		"items": map[string]any{"oneOf": []any{
			canvasAdd(),
			canvasOp("edit", "Change some keys of a record.", map[string]any{
				"id": id, "seen": seen,
				"set": canvasRecord("The keys to change and their new values; null removes an optional key. " +
					"x, y, w and h may come alone. text, a note card's blocks, a plane's elements and the other " +
					"lists are replaced whole."),
			}, "id", "seen", "set"),
			canvasOp("replace", "Put a whole new record in a record's place, under its id and in its z-order.", map[string]any{
				"id": id, "seen": seen, "record": canvasRecord("The new record, as add takes it, without id."),
			}, "id", "seen", "record"),
			canvasOp("remove", "Remove a record. A record a connector, group or mind map still names is "+
				"refused, unless the same call removes or changes those too.", map[string]any{"id": id, "seen": seen},
				"id", "seen"),
		}},
	}
}

// canvasFormat is what both tools say of the records, pointing to get_guide's
// canvas topic for the full format.
var canvasFormat = fmt.Sprintf("A canvas holds records: shapes (a geometry figure is marks on a shape), text, "+
	"connectors, groups, formulas, coordinate planes with their graph elements, charts, 3D solids, mind maps, note "+
	"cards, quiz, flashcard and film cards, link cards, emoji and uploaded images. get_guide's canvas topic gives "+
	"the format, coordinates, colours and limits, and "+
	"names the page with each type's keys: read them before drawing. Freehand strokes and GIF stickers cannot be added (you may move or remove ones a "+
	"person placed). A material card names a quiz, flashcard set or film (get_guide films) by materialId and Capy fills in its "+
	"title; an image's asset is an image uploaded to this canvas with create_upload_link and the canvas's id as "+
	"material_id. At most %d ops a call, applied in order, all or none. "+
	"To inspect the rendered image, call fetch with just the canvas id and preview {x,y}, the region's top left corner. ", MCPCanvasOpsMax)

func mcpCanvasDefinitions() []Definition {
	edit := write("Edit a canvas", true)
	edit.Viewer = MCPCanvasViewer
	create := write("Create a canvas", false)
	create.Viewer = MCPCanvasViewer
	view := readOnly("View a canvas")
	view.AppOnly = true
	return []Definition{
		mcpOnly(Definition{
			Name: "edit_canvas",
			Description: "Draw on or change a canvas (a drawing board): add, change, replace or remove its " +
				"records. Read it with fetch first: each record has an id and a seen, and edit, replace and " +
				"remove name both; a seen that no longer matches (someone changed the record since) refuses " +
				"the whole call and shows those records as they are now. " + canvasFormat + "Edits save at " +
				"once and people on the canvas see them land. There is no undo: reverse an edit with the " +
				"opposite one. Returns the canvas's file_id, title and link, the board's version, each record " +
				"written with its id, type and new seen, and the ids removed.",
			InputSchema: obj(map[string]any{
				"file_id": str("The canvas's id, from list_files (kind canvas) or create_canvas."),
				"ops":     canvasOps(),
			}, "file_id", "ops"),
			MCP: &edit,
		}),
		mcpOnly(Definition{
			Name: "create_canvas",
			Description: "Create a canvas (a drawing board), private to the user until they share it in " +
				"Capy: in a workspace the user belongs to (its Canvas tab), or with workspace_id \"none\" on " +
				"the user's own Canvas page. ops draws on it at once, as edit_canvas's add does. " + canvasFormat +
				"Initial records are checked before creation. If the subsequent edit fails, the refusal names the " +
				"new canvas to resume with edit_canvas. Returns the canvas's file_id, title and link, and with ops each record added " +
				"with its id, type and seen.",
			InputSchema: obj(map[string]any{
				"title": text("The canvas's name.", fieldlimits.MaterialTitle),
				"workspace_id": str(`A workspace id from list_workspaces, or "none" for a canvas outside ` +
					"workspaces."),
				"ops": map[string]any{
					"type": "array", "minItems": 1, "maxItems": MCPCanvasOpsMax, "items": canvasAdd(),
					"description": "Records to add, in order.",
				},
			}, "title", "workspace_id"),
			MCP: &create,
		}),
		// Hosts without MCP Apps list it to the model too, so it says what
		// to use instead.
		mcpOnly(Definition{
			Name: "view_canvas",
			Description: "Only for Capy's canvas viewer, which calls it to draw a canvas: the board's " +
				"saved state, which is no use to read. Read a canvas with fetch.",
			InputSchema: obj(map[string]any{
				"file_id": str("The canvas's id."),
			}, "file_id"),
			MCP: &view,
		}),
	}
}
