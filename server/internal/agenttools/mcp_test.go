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
	}
	for _, name := range []string{"list_workspaces", "list_files", "download_file", "browse_bank",
		"list_chats", "list_notifications", "get_account"} {
		if !mcpNames[name] {
			t.Errorf("no MCP tool %s", name)
		}
	}
}

// D17: the retrieval service's file keeps every chat definition as it was and
// takes no Go-only MCP tool; a chat definition offered on MCP only gains its
// scope and MCP block.
func TestExportKeepsTheChatDefinitions(t *testing.T) {
	var names []string
	for _, def := range Export().Tools {
		names = append(names, def.Name)
	}
	var chat []string
	for _, def := range Definitions() {
		chat = append(chat, def.Name)
	}
	if !slices.Equal(names, chat) {
		t.Fatalf("exported %v, want the chat's %v", names, chat)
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
}
