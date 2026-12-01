package mcpserver

import (
	"context"
	"crypto/rand"
	"crypto/rsa"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"

	clerk "github.com/clerk/clerk-sdk-go/v2"
	jose "github.com/go-jose/go-jose/v4"
	"github.com/go-jose/go-jose/v4/jwt"
	"github.com/modelcontextprotocol/go-sdk/mcp"

	capyauth "github.com/samyung0/capy-notebook/server/internal/auth"
	"github.com/samyung0/capy-notebook/server/internal/store"
)

var testConfig = Config{
	Hosts:       []string{"mcp.capynotebook.com", "127.0.0.1"},
	ResourceURL: "https://mcp.capynotebook.com/mcp",
	Issuer:      "https://clerk.capynotebook.com",
}

const testMetadata = `resource_metadata="https://mcp.capynotebook.com/.well-known/oauth-protected-resource"`

// testKeys stand in for the Clerk instance's signing key and JWKS.
type testKeys struct {
	key *rsa.PrivateKey
	kid string
}

func newTestKeys(t *testing.T) *testKeys {
	t.Helper()
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	return &testKeys{key: key, kid: "ins_test_key"}
}

func (k *testKeys) fetch(context.Context) ([]*clerk.JSONWebKey, error) {
	return []*clerk.JSONWebKey{{Key: &k.key.PublicKey, KeyID: k.kid, Algorithm: "RS256", Use: "sig"}}, nil
}

// sign makes a JWT of header type typ with claims.
func (k *testKeys) sign(t *testing.T, typ string, claims map[string]any) string {
	t.Helper()
	signer, err := jose.NewSigner(jose.SigningKey{
		Algorithm: jose.RS256, Key: jose.JSONWebKey{Key: k.key, KeyID: k.kid},
	}, (&jose.SignerOptions{}).WithType(jose.ContentType(typ)))
	if err != nil {
		t.Fatal(err)
	}
	raw, err := jwt.Signed(signer).Claims(claims).Serialize()
	if err != nil {
		t.Fatal(err)
	}
	return raw
}

// mcpToken is a Clerk OAuth access token for the MCP resource, changed by
// edit; a nil value removes a claim.
func (k *testKeys) mcpToken(t *testing.T, edit map[string]any) string {
	t.Helper()
	now := time.Now()
	claims := map[string]any{
		"iss": testConfig.Issuer, "sub": "user_mcp", "aud": testConfig.ResourceURL,
		"client_id": "https://client.example.test/metadata.json", "scope": "capy:read capy:write",
		"iat": now.Unix(), "nbf": now.Add(-time.Minute).Unix(), "exp": now.Add(time.Hour).Unix(),
		"jti": "oat_test",
	}
	for name, value := range edit {
		if value == nil {
			delete(claims, name)
		} else {
			claims[name] = value
		}
	}
	return k.sign(t, "at+jwt", claims)
}

// fakeStore is the account and connection state: accounts maps a user to its
// lock code ("" for a live account); connErr is AdmitMCPConnection's answer.
type fakeStore struct {
	accounts map[string]string
	connErr  error
}

func (f *fakeStore) MCPAccountAllowed(_ context.Context, userID string) (bool, string, error) {
	code, ok := f.accounts[userID]
	if !ok {
		return false, "account_not_found", nil
	}
	return code == "", code, nil
}

func (f *fakeStore) AdmitMCPConnection(context.Context, string, string, []string) (string, error) {
	return "conn_1", f.connErr
}

// testApp is the app router as far as list_workspaces reads it, behind the
// session middleware, which takes the dispatched user.
func testApp() http.Handler {
	mux := http.NewServeMux()
	write := func(w http.ResponseWriter, v any) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(v)
	}
	owner := store.RoleOwner
	ws := map[string]any{
		"id": "ws_1", "name": "Biology", "description": "Cells", "kind": "class", "role": owner,
		"capabilities": map[string]bool{"canEdit": true, "canManageMembers": true},
		"topicCount":   1, "fileCount": 3, "tags": []map[string]string{{"id": "t1", "value": "exam"}},
	}
	mux.HandleFunc("GET /api/workspaces", func(w http.ResponseWriter, r *http.Request) {
		if capyauth.UserID(r.Context()) != "user_mcp" {
			http.Error(w, "wrong user", http.StatusUnauthorized)
			return
		}
		write(w, []any{ws})
	})
	mux.HandleFunc("GET /api/workspaces/ws_1", func(w http.ResponseWriter, _ *http.Request) { write(w, ws) })
	mux.HandleFunc("GET /api/workspaces/ws_1/topics", func(w http.ResponseWriter, _ *http.Request) {
		write(w, []any{map[string]any{"id": "tp_1", "workspaceId": "ws_1", "name": "Cells", "description": "", "order": 0, "fileIds": []string{}}})
	})
	return capyauth.Middleware(capyauth.Config{})(mux)
}

func newTestHandler(k *testKeys, st Store) http.Handler {
	return New(Options{Config: testConfig, Store: st, App: testApp(), fetch: k.fetch})
}

func postMCP(h http.Handler, token string) *httptest.ResponseRecorder {
	return postMCPBody(h, token, `{"jsonrpc":"2.0","id":1,"method":"tools/list"}`)
}

func postMCPBody(h http.Handler, token, body string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(http.MethodPost, "/mcp", strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json, text/event-stream")
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

// Security regression (todo-mcp.md §2 and §9): /mcp takes only a Clerk OAuth
// access token for this resource; anything else answers 401 pointing at the
// protected resource metadata.
func TestMCPRefusesTokensNotMadeForIt(t *testing.T) {
	k := newTestKeys(t)
	h := newTestHandler(k, &fakeStore{accounts: map[string]string{"user_mcp": ""}})
	now := time.Now()
	session := k.sign(t, "JWT", map[string]any{
		"iss": testConfig.Issuer, "sub": "user_mcp", "sid": "sess_1", "azp": "https://app.capynotebook.com",
		"iat": now.Unix(), "nbf": now.Unix(), "exp": now.Add(time.Minute).Unix(),
	})
	other := &testKeys{key: k.key, kid: "ins_other_key"}
	for name, token := range map[string]string{
		"no token":         "",
		"session token":    session,
		"wrong aud":        k.mcpToken(t, map[string]any{"aud": "https://other.example.test/mcp"}),
		"missing aud":      k.mcpToken(t, map[string]any{"aud": nil}),
		"UAT token":        k.mcpToken(t, map[string]any{"aud": "https://mcp-uat.capynotebook.com/mcp", "iss": "https://clerk.uat.capynotebook.com"}),
		"UAT resource":     k.mcpToken(t, map[string]any{"aud": "https://mcp-uat.capynotebook.com/mcp"}),
		"expired":          k.mcpToken(t, map[string]any{"exp": now.Add(-2 * time.Minute).Unix(), "iat": now.Add(-time.Hour).Unix(), "nbf": now.Add(-time.Hour).Unix()}),
		"no expiry":        k.mcpToken(t, map[string]any{"exp": nil}),
		"other issuer":     k.mcpToken(t, map[string]any{"iss": "https://clerk.example.test"}),
		"no Capy scope":    k.mcpToken(t, map[string]any{"scope": "openid profile"}),
		"no client":        k.mcpToken(t, map[string]any{"client_id": nil}),
		"unknown key":      other.mcpToken(t, nil),
		"typ JWT, MCP aud": k.sign(t, "JWT", map[string]any{"iss": testConfig.Issuer, "sub": "user_mcp", "aud": testConfig.ResourceURL, "client_id": "c", "scope": "capy:read", "exp": now.Add(time.Hour).Unix()}),
		"not a JWT":        "opaque_token_value",
	} {
		rec := postMCP(h, token)
		if rec.Code != http.StatusUnauthorized {
			t.Errorf("%s: status %d, want 401 (%s)", name, rec.Code, rec.Body)
			continue
		}
		if got := rec.Header().Get("WWW-Authenticate"); !strings.Contains(got, testMetadata) {
			t.Errorf("%s: WWW-Authenticate %q lacks the metadata pointer", name, got)
		}
	}
	if rec := postMCP(h, k.mcpToken(t, map[string]any{"scope": nil, "scp": []string{"capy:read"}})); rec.Code != http.StatusOK {
		t.Fatalf("scp array: status %d (%s)", rec.Code, rec.Body)
	}
}

// D2 and §3: a verified token is admitted only for an existing, unlocked
// account and a live connection.
func TestMCPAdmitsOnlyLiveAccountsAndConnections(t *testing.T) {
	k := newTestKeys(t)
	for name, tc := range map[string]struct {
		st   *fakeStore
		code string
	}{
		"no account":         {&fakeStore{}, "account_not_found"},
		"suspended":          {&fakeStore{accounts: map[string]string{"user_mcp": "account_suspended"}}, "account_suspended"},
		"revoked connection": {&fakeStore{accounts: map[string]string{"user_mcp": ""}, connErr: store.ErrMCPConnectionRevoked}, "connection_revoked"},
		"lapsed connection":  {&fakeStore{accounts: map[string]string{"user_mcp": ""}, connErr: store.ErrMCPConnectionLapsed}, "connection_lapsed"},
	} {
		rec := postMCP(newTestHandler(k, tc.st), k.mcpToken(t, nil))
		var body map[string]string
		_ = json.Unmarshal(rec.Body.Bytes(), &body)
		if rec.Code != http.StatusForbidden || body["code"] != tc.code {
			t.Errorf("%s: %d %v, want 403 %s", name, rec.Code, body, tc.code)
		}
	}
}

// RFC 9728: the metadata names the resource, Clerk as the only authorization
// server and Capy's two scopes, at the root path and with /mcp appended.
func TestProtectedResourceMetadata(t *testing.T) {
	h := newTestHandler(newTestKeys(t), &fakeStore{})
	want := map[string]any{
		"resource":                 "https://mcp.capynotebook.com/mcp",
		"authorization_servers":    []any{"https://clerk.capynotebook.com"},
		"scopes_supported":         []any{"capy:read", "capy:write"},
		"bearer_methods_supported": []any{"header"},
		"resource_name":            "Capy Notebook",
	}
	for _, path := range []string{"/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"} {
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, path, nil))
		var got map[string]any
		if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil || rec.Code != http.StatusOK {
			t.Fatalf("%s: %d %s", path, rec.Code, rec.Body)
		}
		if !reflect.DeepEqual(got, want) {
			t.Errorf("%s: %v, want %v", path, got, want)
		}
	}
}

// D4: an MCP host serves only the MCP paths (and the healthcheck), and the app
// hosts answer 404 to them. Only Host routes: X-Forwarded-Host is ignored, and
// the decoded path is checked, so /%6Dcp is /mcp.
func TestGateSeparatesTheHosts(t *testing.T) {
	appHits := 0
	app := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		appHits++
		w.WriteHeader(http.StatusNoContent)
	})
	gate := Gate(testConfig, newTestHandler(newTestKeys(t), &fakeStore{}), app)
	serve := func(host, path, forwarded string) int {
		req := httptest.NewRequest(http.MethodGet, path, nil)
		req.Host = host
		if forwarded != "" {
			req.Header.Set("X-Forwarded-Host", forwarded)
		}
		rec := httptest.NewRecorder()
		gate.ServeHTTP(rec, req)
		return rec.Code
	}
	for _, path := range []string{"/mcp", "/mcp/", "/mcp/x", "/%6Dcp", "/dl/token", "/ul/token", "/.well-known/oauth-protected-resource"} {
		if got := serve("app.capynotebook.com", path, "mcp.capynotebook.com"); got != http.StatusNotFound {
			t.Errorf("app host %s: %d, want 404", path, got)
		}
	}
	if appHits != 0 {
		t.Fatalf("the app served %d MCP paths", appHits)
	}
	for _, host := range []string{"mcp.capynotebook.com", "MCP.capynotebook.com:443"} {
		for _, path := range []string{"/api/me", "/webhooks/clerk", "/mcp/", "/MCP"} {
			if got := serve(host, path, "app.capynotebook.com"); got != http.StatusNotFound {
				t.Errorf("MCP host %s %s: %d, want 404", host, path, got)
			}
		}
		if got := serve(host, "/.well-known/oauth-protected-resource", ""); got != http.StatusOK {
			t.Errorf("MCP host %s metadata: %d", host, got)
		}
	}
	if appHits != 0 {
		t.Fatalf("the app served %d requests to an MCP host", appHits)
	}
	if got := serve("app.capynotebook.com", "/api/me", "mcp.capynotebook.com"); got != http.StatusNoContent || appHits != 1 {
		t.Fatalf("app host /api/me: %d, app hits %d", got, appHits)
	}
	// The container healthcheck reaches the app on an MCP host too.
	if got := serve("127.0.0.1:8080", "/healthz", ""); got != http.StatusNoContent || appHits != 2 {
		t.Fatalf("MCP host /healthz: %d, app hits %d", got, appHits)
	}
}

// Review finding 3: a failed key read keeps the keys held and waits a minute
// before the next read; with no key held at all the answer is 503, not an
// invalid token.
func TestKeyReadFailuresBackOff(t *testing.T) {
	k := newTestKeys(t)
	reads, failing, now := 0, true, time.Now()
	fetch := func(ctx context.Context) ([]*clerk.JSONWebKey, error) {
		reads++
		if failing {
			return nil, errors.New("clerk unavailable")
		}
		return k.fetch(ctx)
	}
	h := New(Options{
		Config: testConfig, Store: &fakeStore{accounts: map[string]string{"user_mcp": ""}}, App: testApp(),
		fetch: fetch, now: func() time.Time { return now },
	})
	token := k.mcpToken(t, nil)
	expect := func(step string, status, wantReads int) {
		t.Helper()
		rec := postMCP(h, token)
		if rec.Code != status || reads != wantReads {
			t.Fatalf("%s: status %d after %d reads, want %d after %d (%s)", step, rec.Code, reads, status, wantReads, rec.Body)
		}
		if status == http.StatusServiceUnavailable && rec.Header().Get("Retry-After") == "" {
			t.Fatalf("%s: 503 without Retry-After", step)
		}
	}
	expect("no key held", http.StatusServiceUnavailable, 1)
	expect("no key held, within the minute", http.StatusServiceUnavailable, 1)
	failing, now = false, now.Add(keysMissInterval)
	expect("a minute on", http.StatusOK, 2)
	failing, now = true, now.Add(keysMaxAge)
	expect("refresh fails", http.StatusOK, 3)
	expect("after the failed refresh", http.StatusOK, 3)
	if rec := postMCP(h, (&testKeys{key: k.key, kid: "ins_rotated"}).mcpToken(t, nil)); rec.Code != http.StatusUnauthorized || reads != 3 {
		t.Fatalf("unknown key within the minute: status %d after %d reads, want 401 after 3", rec.Code, reads)
	}
}

// §2 and review finding 4: a token without the scope a known tool needs gets
// 403 insufficient_scope naming it, so the client can step up; tools/list
// leaves the tool out, and an unknown tool is the SDK's error.
func TestToolCallWithoutItsScope(t *testing.T) {
	k := newTestKeys(t)
	h := newTestHandler(k, &fakeStore{accounts: map[string]string{"user_mcp": ""}})
	writeOnly := k.mcpToken(t, map[string]any{"scope": "capy:write"})
	call := func(name string) *httptest.ResponseRecorder {
		return postMCPBody(h, writeOnly, `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"`+name+`","arguments":{}}}`)
	}
	rec := call("list_workspaces")
	want := `Bearer error="insufficient_scope", scope="capy:read", ` + testMetadata
	if rec.Code != http.StatusForbidden || rec.Header().Get("WWW-Authenticate") != want {
		t.Fatalf("list_workspaces with capy:write: %d %q %s", rec.Code, rec.Header().Get("WWW-Authenticate"), rec.Body)
	}
	if rec := call("no_such_tool"); rec.Code != http.StatusOK {
		t.Fatalf("unknown tool: %d %s", rec.Code, rec.Body)
	}
}

// The deployment check: all three settings or none, the resource URL an
// absolute URL on one of the hosts with path /mcp, and an https issuer origin.
func TestConfigValidate(t *testing.T) {
	if err := (Config{}).Validate(); err != nil {
		t.Fatalf("none: %v", err)
	}
	if err := testConfig.Validate(); err != nil {
		t.Fatalf("all three: %v", err)
	}
	for name, edit := range map[string]func(*Config){
		"hosts only":            func(c *Config) { c.ResourceURL, c.Issuer = "", "" },
		"no issuer":             func(c *Config) { c.Issuer = "" },
		"no resource":           func(c *Config) { c.ResourceURL = "" },
		"upper-case host":       func(c *Config) { c.Hosts = []string{"MCP.capynotebook.com"} },
		"host with a port":      func(c *Config) { c.Hosts = []string{"mcp.capynotebook.com:443"} },
		"resource off the host": func(c *Config) { c.ResourceURL = "https://app.capynotebook.com/mcp" },
		"resource path":         func(c *Config) { c.ResourceURL = "https://mcp.capynotebook.com/" },
		"resource query":        func(c *Config) { c.ResourceURL = "https://mcp.capynotebook.com/mcp?x=1" },
		"relative resource":     func(c *Config) { c.ResourceURL = "/mcp" },
		"http issuer":           func(c *Config) { c.Issuer = "http://clerk.capynotebook.com" },
		"issuer with a path":    func(c *Config) { c.Issuer = "https://clerk.capynotebook.com/oauth" },
	} {
		c := testConfig
		c.Hosts = slices.Clone(testConfig.Hosts)
		edit(&c)
		if err := c.Validate(); err == nil {
			t.Errorf("%s: accepted %+v", name, c)
		}
	}
}

type bearer struct{ token string }

func (b bearer) RoundTrip(r *http.Request) (*http.Response, error) {
	r = r.Clone(r.Context())
	r.Header.Set("Authorization", "Bearer "+b.token)
	return http.DefaultTransport.RoundTrip(r)
}

func connect(t *testing.T, url, token string) *mcp.ClientSession {
	t.Helper()
	client := mcp.NewClient(&mcp.Implementation{Name: "test-client", Version: "1"}, nil)
	session, err := client.Connect(context.Background(), &mcp.StreamableClientTransport{
		Endpoint: url, HTTPClient: &http.Client{Transport: bearer{token}}, DisableStandaloneSSE: true,
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = session.Close() })
	return session
}

// Protocol (§9): an in-process go-sdk client lists the tools and calls
// list_workspaces, which reads the app's routes as the token's user and
// answers structured content with the same JSON as text.
func TestListWorkspacesOverMCP(t *testing.T) {
	k := newTestKeys(t)
	srv := httptest.NewServer(newTestHandler(k, &fakeStore{accounts: map[string]string{"user_mcp": ""}}))
	t.Cleanup(srv.Close)
	ctx := context.Background()
	session := connect(t, srv.URL+"/mcp", k.mcpToken(t, nil))

	// Stateless mode serves the stateless revision (todo-mcp.md §1).
	if got := session.InitializeResult().ProtocolVersion; got != "2026-07-28" {
		t.Fatalf("protocol %q, want 2026-07-28", got)
	}
	listed, err := session.ListTools(ctx, nil)
	if err != nil || len(listed.Tools) != len(toolScopes) {
		t.Fatalf("tools = %+v, %v", listed, err)
	}
	for _, tool := range listed.Tools {
		if toolScopes[tool.Name] == nil {
			t.Errorf("%s names no scope in toolScopes", tool.Name)
		}
	}
	tool := listed.Tools[0]
	f := false
	wantAnnotations := &mcp.ToolAnnotations{Title: "List workspaces", ReadOnlyHint: true,
		DestructiveHint: &f, IdempotentHint: true, OpenWorldHint: &f}
	if tool.Name != "list_workspaces" || !reflect.DeepEqual(tool.Annotations, wantAnnotations) {
		t.Fatalf("tool = %s %+v", tool.Name, tool.Annotations)
	}

	call := func(args map[string]any) (*mcp.CallToolResult, listWorkspacesOut) {
		t.Helper()
		res, err := session.CallTool(ctx, &mcp.CallToolParams{Name: "list_workspaces", Arguments: args})
		if err != nil {
			t.Fatal(err)
		}
		var out listWorkspacesOut
		if res.IsError {
			return res, out
		}
		structured, _ := json.Marshal(res.StructuredContent)
		text := res.Content[0].(*mcp.TextContent).Text
		if err := json.Unmarshal(structured, &out); err != nil {
			t.Fatal(err)
		}
		var fromText listWorkspacesOut
		if err := json.Unmarshal([]byte(text), &fromText); err != nil || !reflect.DeepEqual(out, fromText) {
			t.Fatalf("text %s differs from structured %s", text, structured)
		}
		return res, out
	}
	_, all := call(nil)
	want := workspace{ID: "ws_1", Name: "Biology", Description: "Cells", Kind: "class", Role: "owner",
		CanEdit: true, CanManage: true, TopicCount: 1, FileCount: 3, Tags: []string{"exam"}}
	if len(all.Workspaces) != 1 || !reflect.DeepEqual(all.Workspaces[0], want) || all.Topics != nil {
		t.Fatalf("list = %+v", all)
	}
	_, one := call(map[string]any{"workspace_id": "ws_1"})
	if len(one.Workspaces) != 1 || len(one.Topics) != 1 || one.Topics[0].Name != "Cells" {
		t.Fatalf("one workspace = %+v", one)
	}
	if res, _ := call(map[string]any{"workspace_id": "ws_missing"}); !res.IsError ||
		!strings.Contains(res.Content[0].(*mcp.TextContent).Text, "not found or not allowed") {
		t.Fatalf("missing workspace = %+v", res)
	}

	// tools/list follows the granted scopes.
	writeOnly := connect(t, srv.URL+"/mcp", k.mcpToken(t, map[string]any{"scope": "capy:write"}))
	if listed, err := writeOnly.ListTools(ctx, nil); err != nil || len(listed.Tools) != 0 {
		t.Fatalf("write-only tools = %+v, %v", listed, err)
	}
}
