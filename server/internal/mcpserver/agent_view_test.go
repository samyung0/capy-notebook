package mcpserver

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http/httptest"
	"os"
	"testing"
)

// TestAgentView: a client with a read-and-write grant gets the server
// instructions on initialize (todo-mcp.md §6). With MCP_AGENT_VIEW naming a
// file, it writes there what the agent receives, the instructions and
// tools/list as the client decoded them, for the blind tests (§9):
//
//	cd server && MCP_AGENT_VIEW=/path/to/mcp-agent-view.json go test ./internal/mcpserver -run TestAgentView
func TestAgentView(t *testing.T) {
	k := newTestKeys(t)
	srv := httptest.NewServer(newTestHandler(k, &fakeStore{accounts: map[string]string{"user_mcp": ""}}))
	t.Cleanup(srv.Close)
	session := connect(t, srv.URL+"/mcp", k.mcpToken(t, nil))
	init := session.InitializeResult()
	if init.Instructions != instructions {
		t.Fatalf("initialize sent instructions %q", init.Instructions)
	}
	path := os.Getenv("MCP_AGENT_VIEW")
	if path == "" {
		return
	}
	listed, err := session.ListTools(context.Background(), nil)
	if err != nil {
		t.Fatal(err)
	}
	var out bytes.Buffer
	enc := json.NewEncoder(&out)
	enc.SetEscapeHTML(false)
	enc.SetIndent("", "  ")
	if err := enc.Encode(map[string]any{
		"protocolVersion": init.ProtocolVersion, "serverInfo": init.ServerInfo, "scopes": "capy:read capy:write",
		"instructions": init.Instructions, "tools": listed.Tools,
	}); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, out.Bytes(), 0o644); err != nil {
		t.Fatal(err)
	}
}
