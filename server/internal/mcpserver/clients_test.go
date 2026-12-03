package mcpserver

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"reflect"
	"testing"

	clerk "github.com/clerk/clerk-sdk-go/v2"

	"github.com/samyung0/capy-notebook/server/internal/integrations"
)

// client_app follows only from what a client cannot fake: a CIMD client id
// matched by host (ASCII only) and path segments, or DCR redirect URIs that
// are all https on one app's own origins. A loopback redirect or a custom
// scheme, which a local program can claim, names no app.
func TestIdentifyApp(t *testing.T) {
	for _, tc := range []struct {
		clientID  string
		redirects []string
		want      string
	}{
		{"https://claude.ai/oauth/mcp-oauth-client-metadata", nil, "claude"},
		{"https://claude.ai/oauth/mcp-oauth-client-metadata/confidential_client", nil, "claude"},
		{"https://claude.ai/oauth/claude-code-client-metadata", nil, "claude_code"},
		{"https://chatgpt.com/oauth/client.json", nil, "chatgpt"},
		{"https://chatgpt.com/oauth/cb_123/client.json", nil, "chatgpt"},
		{"https://chatgpt.com/oauth/codex/client.json", nil, "codex"},
		{"https://chatgpt.com/oauth/codex/cb_123/client.json", nil, "codex"},
		{"https://insiders.vscode.dev/oauth/client-metadata.json", nil, "vscode"},
		{"https://ZED.dev/oauth/client-metadata.json", nil, "zed"},
		{"https://v\u017fcode.dev/oauth/client-metadata.json", nil, ""},
		{"https://claude.ai.evil.com/oauth/mcp-oauth-client-metadata", nil, ""},
		{"https://evil.com/?https://claude.ai/oauth/mcp-oauth-client-metadata", nil, ""},
		{"https://claude.ai/oauth/mcp-oauth-client-metadata/../../public/doc", nil, ""},
		{"dcr_1", []string{"https://claude.ai/api/mcp/auth_callback", "https://claude.com/api/mcp/auth_callback"}, "claude"},
		{"dcr_1", []string{"https://cursor.com/agents/mcp/oauth/callback", "https://www.cursor.com/agents/mcp/oauth/callback"}, "cursor"},
		{"dcr_1", []string{"https://chatgpt.com/connector/oauth/abc123"}, "chatgpt"},
		{"dcr_1", []string{"https://claude.ai/api/mcp/auth_callback", "http://127.0.0.1:9876/cb"}, ""},
		{"dcr_1", []string{"https://vscode.dev/redirect", "http://localhost:33418/", "http://[::1]/"}, ""},
		{"dcr_1", []string{"https://vscode.dev/redirect"}, ""},
		{"dcr_1", []string{"cursor://anysphere.cursor-mcp/oauth/callback"}, ""},
		{"dcr_1", []string{"https://claude.ai/api/mcp/auth_callback", "https://cursor.com/agents/mcp/oauth/callback"}, ""},
		{"dcr_1", []string{"https://claude.ai/api/mcp/auth_callback", "https://evil.com/callback"}, ""},
		{"dcr_1", []string{"https://claude.ai.evil.com/api/mcp/auth_callback"}, ""},
		{"dcr_1", []string{"https://evil.com/?https://claude.ai/api/mcp/auth_callback"}, ""},
	} {
		if got := identifyApp(tc.clientID, tc.redirects); got != tc.want {
			t.Errorf("%s %v = %q, want %q", tc.clientID, tc.redirects, got, tc.want)
		}
	}
}

// A CIMD document counts only when its client_id is the URL it was read
// from; the production client dials public addresses only.
func TestCIMDReadNeedsItsOwnClientID(t *testing.T) {
	var srv *httptest.Server
	srv = httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		clientID := srv.URL + r.URL.Path
		if r.URL.Path == "/other.json" {
			clientID = "https://claude.ai/oauth/mcp-oauth-client-metadata"
		}
		if r.Header.Get("Accept") != "application/json" {
			http.Error(w, "accept", http.StatusNotAcceptable)
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"client_id": clientID, "client_name": "Tool",
			"logo_uri": "https://tool.example.test/logo.png", "redirect_uris": []string{"https://tool.example.test/cb"}})
	}))
	defer srv.Close()
	ctx := context.Background()
	got, err := clientReader{docs: srv.Client()}.cimd(ctx, srv.URL+"/own.json")
	want := ClientMetadata{Name: "Tool", LogoURI: "https://tool.example.test/logo.png", RedirectURIs: []string{"https://tool.example.test/cb"}}
	if err != nil || !reflect.DeepEqual(got, want) {
		t.Fatalf("own document = %+v, %v", got, err)
	}
	if got, err := (clientReader{docs: srv.Client()}).cimd(ctx, srv.URL+"/other.json"); err == nil {
		t.Fatalf("a document naming another client_id was taken: %+v", got)
	}
	if _, err := (clientReader{docs: clientDocs}).cimd(ctx, srv.URL+"/own.json"); !errors.Is(err, integrations.ErrImportFileUnavailable) {
		t.Fatalf("the production client dialed a loopback address: %v", err)
	}
}

// A DCR client is found on the first page of Clerk's dynamically registered
// applications, newest first.
func TestDCRReadFindsItsApplication(t *testing.T) {
	clerkAPI := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		if r.URL.Path != "/v1/oauth_applications" || q.Get("dynamically_registered") != "true" ||
			q.Get("order_by") != "-created_at" || q.Get("limit") != "100" {
			http.Error(w, r.URL.String(), http.StatusBadRequest)
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"total_count": 2, "data": []map[string]any{
			{"client_id": "dcr_new", "name": "Other", "redirect_uris": []string{"https://other.example.test/cb"}},
			{"client_id": "dcr_cursor", "name": "Cursor", "client_image_url": "https://img.clerk.com/cursor.png",
				"redirect_uris": []string{"cursor://anysphere.cursor-mcp/oauth/callback"}, "dynamically_registered": true},
		}})
	}))
	defer clerkAPI.Close()
	previous := clerk.GetBackend()
	clerk.SetBackend(clerk.NewBackend(&clerk.BackendConfig{
		HTTPClient: clerkAPI.Client(), URL: clerk.String(clerkAPI.URL + "/v1"), Key: clerk.String("sk_test_fake"),
	}))
	t.Cleanup(func() { clerk.SetBackend(previous) })

	got, err := dcrClient(context.Background(), "dcr_cursor")
	want := ClientMetadata{Name: "Cursor", LogoURI: "https://img.clerk.com/cursor.png",
		RedirectURIs: []string{"cursor://anysphere.cursor-mcp/oauth/callback"}}
	if err != nil || !reflect.DeepEqual(got, want) {
		t.Fatalf("dcr_cursor = %+v, %v", got, err)
	}
	if _, err := dcrClient(context.Background(), "dcr_older"); !errors.Is(err, errDCRClientNotListed) {
		t.Fatalf("a client past the first page: %v", err)
	}
}

// The call that makes a connection's row saves its client's name (without
// control or bidi characters, trimmed), its https logo and its app, never
// taken from the name; a CIMD client whose document cannot be read is still
// its app by its id.
func TestNewConnectionSavesItsClient(t *testing.T) {
	k := newTestKeys(t)
	str := func(s string) *string { return &s }
	read := func(_ context.Context, clientID string) (ClientMetadata, error) {
		meta, ok := map[string]ClientMetadata{
			"https://claude.ai/oauth/mcp-oauth-client-metadata": {Name: " Cl\u202eau\u0007de\u200f ", LogoURI: "https://claude.ai/logo.png"},
			"dcr_named_claude": {Name: "Claude Code", LogoURI: "http://evil.example.test/logo.png",
				RedirectURIs: []string{"http://127.0.0.1:7777/callback"}},
			"dcr_cursor": {RedirectURIs: []string{"https://cursor.com/agents/mcp/oauth/callback"}},
		}[clientID]
		if !ok {
			return ClientMetadata{}, errors.New("unreadable")
		}
		return meta, nil
	}
	for clientID, want := range map[string]savedClient{
		"https://claude.ai/oauth/mcp-oauth-client-metadata": {name: str("Claude"), logo: str("https://claude.ai/logo.png"), app: str("claude")},
		"dcr_named_claude": {name: str("Claude Code")},
		"dcr_cursor":       {app: str("cursor")},
		"https://claude.ai/oauth/claude-code-client-metadata": {app: str("claude_code")},
	} {
		st := &fakeStore{accounts: map[string]string{"user_mcp": ""}, created: true}
		h := New(Options{Background: inline, ReadClient: read, Config: testConfig, Store: st, App: testApp(), fetch: k.fetch})
		if rec := postMCP(h, k.mcpToken(t, map[string]any{"client_id": clientID})); rec.Code != http.StatusOK {
			t.Fatalf("%s: %d %s", clientID, rec.Code, rec.Body)
		}
		if got := st.clients[clientID]; !reflect.DeepEqual(got, want) {
			t.Errorf("%s: saved %v %v %v", clientID, deref(got.name), deref(got.logo), deref(got.app))
		}
	}
}

func deref(s *string) any {
	if s == nil {
		return nil
	}
	return *s
}
