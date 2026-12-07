package agenttools

import (
	"encoding/json"
	"slices"
	"testing"
)

// The MCP side of the catalog (todo-mcp.md §9): every tool has a unique MCP
// name that no other definition uses, a description, a closed input schema
// and its annotations; a definition carries an MCP block exactly when it is
// offered on MCP. The handler check is in internal/mcpserver.
func TestMCPCatalog(t *testing.T) {
	names := map[string]bool{}
	for _, def := range Catalog() {
		if names[def.Name] {
			t.Fatalf("duplicate definition %q", def.Name)
		}
		names[def.Name] = true
		if slices.Contains(def.Scopes, ScopeMCP) != (def.MCP != nil) {
			t.Errorf("%s: ScopeMCP and the MCP block disagree", def.Name)
		}
	}
	mcpNames := map[string]bool{}
	byName := map[string]MCPEntry{}
	for _, tool := range MCPTools() {
		if mcpNames[tool.Name] {
			t.Errorf("duplicate MCP tool %q", tool.Name)
		}
		mcpNames[tool.Name] = true
		if names[tool.Name] && tool.Name != tool.Definition {
			t.Errorf("MCP tool %s takes the name of another definition", tool.Name)
		}
		if tool.Title == "" || tool.Description == "" {
			t.Errorf("%s: no title or description", tool.Name)
		}
		if tool.ReadOnly && tool.Destructive {
			t.Errorf("%s: read-only and destructive", tool.Name)
		}
		if tool.InputSchema["type"] != "object" {
			t.Errorf("%s: input schema is not an object", tool.Name)
		}
		assertClosed(t, tool.Name, tool.InputSchema)
		byName[tool.Name] = tool
	}
	for _, name := range []string{"list_workspaces", "list_files", "download_file", "browse_bank", "explore",
		"save_bank", "copy_bank_questions", "list_chats", "list_notifications", "get_account", "get_guide", "search", "fetch", "view_pages",
		"create_note", "save_questions", "save_flashcards", "edit_document", "edit_canvas", "create_canvas",
		"view_canvas"} {
		if !mcpNames[name] {
			t.Errorf("no MCP tool %s", name)
		}
	}
	// Epo 2026-12-02 ("keep view pages and drop instecp office then"): fetch
	// reads an Office file's text and a local agent downloads it.
	if mcpNames["inspect_office_document"] {
		t.Error("inspect_office_document is offered on MCP")
	}
	// §5 rows 3–5 and 11–14 run in the retrieval service; view_pages is
	// heavy (§7) and search alone embeds (D10).
	for name, heavy := range map[string]bool{"search": false, "fetch": false, "view_pages": true,
		"create_note": false, "save_questions": false, "save_flashcards": false, "edit_document": false} {
		tool := byName[name]
		if !tool.Pipeline || tool.Heavy != heavy || tool.UsesEmbedding != (name == "search") {
			t.Errorf("%s = %+v", name, tool)
		}
	}
	// The pipeline writes (§8): edit_document removes, so it is destructive.
	for name, destructive := range map[string]bool{"create_note": false, "save_questions": false,
		"save_flashcards": false, "edit_document": true} {
		tool := byName[name]
		if tool.ReadOnly || tool.Idempotent || tool.Destructive != destructive {
			t.Errorf("%s annotations = %+v", name, tool)
		}
	}
	// Canvas over MCP (todo-canvas-mcp.md §6.5, D9): two Go writes of at most
	// 50 ops a call, edit_canvas destructive as it removes, neither heavy.
	for name, destructive := range map[string]bool{"edit_canvas": true, "create_canvas": false} {
		tool := byName[name]
		ops, _ := tool.InputSchema["properties"].(map[string]any)["ops"].(map[string]any)
		if tool.Pipeline || tool.Heavy || tool.ReadOnly || tool.Idempotent || tool.Destructive != destructive ||
			ops["maxItems"] != MCPCanvasOpsMax || tool.Viewer != MCPCanvasViewer {
			t.Errorf("%s = %+v", name, tool)
		}
	}
	// The viewer's own read (§6.6): a Go read only the page calls.
	if view := byName["view_canvas"]; !view.AppOnly || !view.ReadOnly || view.Pipeline || view.Viewer != "" {
		t.Errorf("view_canvas = %+v", view)
	}
	// The bank tools (todo-question-banks-mcp.md §8): save_bank removes
	// questions, so it is destructive; the reads are read-only.
	for name, want := range map[string][2]bool{"browse_bank": {true, false}, "explore": {true, false},
		"save_bank": {false, true}, "copy_bank_questions": {false, false}} {
		if tool := byName[name]; tool.ReadOnly != want[0] || tool.Destructive != want[1] || tool.Pipeline {
			t.Errorf("%s annotations = %+v", name, tool)
		}
	}
}

// D17: the retrieval service's file keeps every chat definition as it was,
// then the MCP-only tools it runs, and takes no Go-only MCP tool; a chat
// definition offered on MCP only gains its scope and MCP block.
func TestExportKeepsTheChatDefinitions(t *testing.T) {
	var names []string
	for _, def := range Export().Tools {
		names = append(names, def.Name)
	}
	var want []string
	for _, def := range Definitions() {
		want = append(want, def.Name)
	}
	want = append(want, "save_questions", "save_flashcards")
	if !slices.Equal(names, want) {
		t.Fatalf("exported %v, want %v", names, want)
	}
	raw, err := json.Marshal(Lookup("list_sources"))
	if err != nil {
		t.Fatal(err)
	}
	var def map[string]any
	if err := json.Unmarshal(raw, &def); err != nil {
		t.Fatal(err)
	}
	mcp, _ := def["mcp"].(map[string]any)
	if mcp["name"] != "list_files" || def["name"] != "list_sources" {
		t.Fatalf("list_sources = %s", raw)
	}
	// The pipeline tools ride on their chat definitions, which the retrieval
	// service finds by MCP name.
	for chat, name := range map[string]string{"search_files_content": "search", "read_document": "fetch",
		"capture_page": "view_pages", "create_material": "create_note", "edit_document": ""} {
		block := Lookup(chat).MCP
		if block == nil || block.Name != name || !block.Pipeline {
			t.Errorf("%s's MCP block = %+v", chat, block)
		}
	}
}
