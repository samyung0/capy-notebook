package mcpserver

import (
	"encoding/json"
	"net/http/httptest"
	"strings"
	"testing"
)

// get_guide answers each topic's page with its limits filled in from the code
// (Epo 2026-12-05); a capy:read token reads it.
func TestGuidesAnswerEachTopic(t *testing.T) {
	st := &fakeStore{accounts: map[string]string{"user_mcp": ""}}
	k := newTestKeys(t)
	srv := httptest.NewServer(New(Options{Background: inline, Config: testConfig, Store: st, App: testApp(), fetch: k.fetch}))
	t.Cleanup(srv.Close)
	session := connect(t, srv.URL+"/mcp", k.mcpToken(t, map[string]any{"scope": "capy:read"}))

	for topic, holds := range map[string][]string{
		"notes":      {"at most 20 table views", "whole pixels, 120 to 1200", "up to 100, each with an id"},
		"quizzes":    {"at most 150 parts in all"},
		"flashcards": {"at most 200 characters, a back 1000"},
		"uploads":    {"at most 5 million pixels"},
	} {
		res := callTool(t, session, "get_guide", map[string]any{"topic": topic})
		var out getGuideOut
		if res.IsError || json.Unmarshal([]byte(resultText(res)), &out) != nil {
			t.Fatalf("%s: %+v", topic, res.Content)
		}
		for _, text := range holds {
			if out.Topic != topic || !strings.Contains(out.Guide, text) || strings.Contains(out.Guide, "{{") {
				t.Errorf("%s guide lacks %q:\n%s", topic, text, out.Guide)
			}
		}
	}
}

// fetch's block_id reads one note block in blocks (Epo 2026-12-05): beside
// format plate or another part it is refused before any read.
func TestFetchBlockIDGoesWithBlocksOnly(t *testing.T) {
	st := &fakeStore{accounts: map[string]string{"user_mcp": ""}}
	k := newTestKeys(t)
	srv := httptest.NewServer(New(Options{Background: inline, Config: testConfig, Store: st, App: testApp(), fetch: k.fetch}))
	t.Cleanup(srv.Close)
	session := connect(t, srv.URL+"/mcp", k.mcpToken(t, map[string]any{"scope": "capy:read"}))
	for _, args := range []map[string]any{
		{"id": "m_1", "block_id": "b1", "format": "plate"},
		{"id": "m_1", "block_id": "b1", "part": "comments"},
	} {
		res := callTool(t, session, "fetch", args)
		if !res.IsError || !strings.Contains(resultText(res), "block_id reads a note's content in blocks only") {
			t.Errorf("%v: %+v", args, res.Content)
		}
	}
}
