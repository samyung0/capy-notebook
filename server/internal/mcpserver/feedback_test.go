package mcpserver

import (
	"net/http/httptest"
	"slices"
	"testing"
)

// send_feedback stores the agent's message, trimmed, for the support digest
// (Epo 2026-12-03); it is read-only, so a capy:read token sends it too.
func TestSendFeedbackStoresTheMessage(t *testing.T) {
	st := &fakeStore{accounts: map[string]string{"user_mcp": ""}}
	k := newTestKeys(t)
	srv := httptest.NewServer(New(Options{Background: inline, Config: testConfig, Store: st, App: testApp(), fetch: k.fetch}))
	t.Cleanup(srv.Close)
	session := connect(t, srv.URL+"/mcp", k.mcpToken(t, map[string]any{"scope": "capy:read"}))

	res := callTool(t, session, "send_feedback", map[string]any{"message": "  list_files could filter by type.  "})
	if res.IsError || resultText(res) != `{"sent":true}` {
		t.Fatalf("result %+v", res.Content)
	}
	if !slices.Equal(st.feedback, []string{"list_files could filter by type."}) {
		t.Fatalf("stored %q", st.feedback)
	}
}
