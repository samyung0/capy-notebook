package httpapi

import (
	"context"
	"crypto/rand"
	"crypto/rsa"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	clerk "github.com/clerk/clerk-sdk-go/v2"
	jose "github.com/go-jose/go-jose/v4"
	"github.com/go-jose/go-jose/v4/jwt"
	"github.com/modelcontextprotocol/go-sdk/mcp"
	"github.com/redis/go-redis/v9"

	"github.com/samyung0/capy-notebook/server/internal/blob"
	"github.com/samyung0/capy-notebook/server/internal/httpapi/apimodel"
	"github.com/samyung0/capy-notebook/server/internal/mcpserver"
	"github.com/samyung0/capy-notebook/server/internal/pipeline"
	"github.com/samyung0/capy-notebook/server/internal/ratelimit"
	"github.com/samyung0/capy-notebook/server/internal/store"
	"github.com/samyung0/capy-notebook/server/internal/testdb"
)

const (
	mcpTestHost     = "mcp.example.test"
	mcpTestResource = "https://mcp.example.test/mcp"
	mcpTestIssuer   = "https://clerk.example.test"
	mcpTestClient   = "https://client.example.test/metadata.json"
	// mcpTestLinkSecret signs the test gateway's links and call tokens.
	mcpTestLinkSecret = "mcp-test-link-secret-mcp-test-link"
)

// mcpGateway is the full gateway with an MCP host, a fake Clerk JWKS and a
// limiter whose anonymous bucket holds one request.
type mcpGateway struct {
	h     http.Handler
	st    *store.Store
	blobs *blob.Memory
	rdb   *redis.Client
	key   *rsa.PrivateKey
	kid   string
	user  string
	// pipe is the retrieval service's client, which edit may set.
	pipe *pipeline.Client
}

func newMCPGateway(t *testing.T) *mcpGateway {
	t.Helper()
	return newMCPGatewayConfig(t, nil)
}

// newMCPGatewayWith takes the general allowance per user (Authenticated).
func newMCPGatewayWith(t *testing.T, authenticated ratelimit.Rule) *mcpGateway {
	t.Helper()
	return newMCPGatewayConfig(t, func(_ *mcpGateway, c *Config) { c.RateLimit.Authenticated = authenticated })
}

// newMCPGatewayConfig lets edit change the gateway's Config before it is
// built: a general allowance of 1000 a minute and no mcp classes unless it
// sets them.
func newMCPGatewayConfig(t *testing.T, edit func(*mcpGateway, *Config)) *mcpGateway {
	t.Helper()
	redisURL := os.Getenv("CAPY_GO_TEST_REDIS_URL")
	if redisURL == "" {
		t.Skip("no disposable Redis; run `pnpm test:go` from the repository root")
	}
	opt, err := redis.ParseURL(redisURL)
	if err != nil {
		t.Fatal(err)
	}
	rdb := redis.NewClient(opt)
	t.Cleanup(func() { _ = rdb.Close() })
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	suffix := make([]byte, 5)
	_, _ = rand.Read(suffix)
	g := &mcpGateway{key: key, kid: "kid_mcp_" + hex.EncodeToString(suffix), user: "user_mcp_" + hex.EncodeToString(suffix),
		blobs: blob.NewMemory(), rdb: rdb}
	jwks := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/jwks" {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"keys": []jose.JSONWebKey{{
			Key: &key.PublicKey, KeyID: g.kid, Algorithm: string(jose.RS256), Use: "sig",
		}}})
	}))
	t.Cleanup(jwks.Close)
	previous := clerk.GetBackend()
	clerk.SetBackend(clerk.NewBackend(&clerk.BackendConfig{
		HTTPClient: jwks.Client(), URL: clerk.String(jwks.URL + "/v1"), Key: clerk.String("sk_test_fake"),
	}))
	t.Cleanup(func() { clerk.SetBackend(previous) })

	ctx := context.Background()
	g.st, err = store.New(ctx, testdb.URL(t))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(g.st.Close)
	if err := g.st.Migrate(ctx); err != nil {
		t.Fatal(err)
	}
	g.addUser(t, g.user)
	cfg := Config{
		ClerkSecretKey:      "sk_test_fake",
		AuthorizedParties:   []string{"https://app.example.test"},
		CollaborationSecret: testCollaborationSecret,
		RateLimit: ratelimit.Config{
			Anonymous:     ratelimit.Rule{Limit: 1, Window: time.Hour},
			Authenticated: ratelimit.Rule{Limit: 1000, Window: time.Minute},
		},
		MCP: mcpserver.Config{
			Hosts: []string{mcpTestHost, "127.0.0.1"}, ResourceURL: mcpTestResource, Issuer: mcpTestIssuer,
			LinkSecret: []byte(mcpTestLinkSecret),
		},
		// Activity rows land before a call answers, for the tests that read them.
		mcpBackground: func(_ context.Context, f func()) { f() },
		// The test client publishes no metadata, and no test reads it off the network.
		mcpReadClient: func(context.Context, string) (mcpserver.ClientMetadata, error) {
			return mcpserver.ClientMetadata{}, nil
		},
	}
	if edit != nil {
		edit(g, &cfg)
	}
	g.h = New(g.st, g.blobs, g.pipe, rdb, "docling", cfg)
	return g
}

// addUser provisions an account whose profile was just read: its session
// tokens need no Clerk profile call.
func (g *mcpGateway) addUser(t *testing.T, id string) {
	t.Helper()
	if _, err := g.st.Pool().Exec(context.Background(), `INSERT INTO users (id, name, email, starter_workspace_provisioned_at)
		VALUES ($1, 'MCP', $2, now())`, id, id+"@example.test"); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _, _ = g.st.Pool().Exec(context.Background(), `DELETE FROM users WHERE id=$1`, id) })
}

func (g *mcpGateway) sign(t *testing.T, typ string, claims map[string]any) string {
	t.Helper()
	signer, err := jose.NewSigner(jose.SigningKey{
		Algorithm: jose.RS256, Key: jose.JSONWebKey{Key: g.key, KeyID: g.kid},
	}, (&jose.SignerOptions{}).WithType(jose.ContentType(typ)))
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	claims["iss"], claims["iat"], claims["nbf"], claims["exp"] = mcpTestIssuer, now.Unix(), now.Add(-time.Minute).Unix(), now.Add(time.Hour).Unix()
	raw, err := jwt.Signed(signer).Claims(claims).Serialize()
	if err != nil {
		t.Fatal(err)
	}
	return raw
}

func (g *mcpGateway) mcpToken(t *testing.T, user string) string {
	return g.mcpTokenScoped(t, user, "capy:read")
}

func (g *mcpGateway) mcpTokenScoped(t *testing.T, user, scope string) string {
	return g.sign(t, "at+jwt", map[string]any{
		"sub": user, "aud": mcpTestResource, "client_id": mcpTestClient, "scope": scope, "jti": "oat_1",
	})
}

func (g *mcpGateway) sessionToken(t *testing.T) string {
	return g.sessionTokenFor(t, g.user)
}

func (g *mcpGateway) sessionTokenFor(t *testing.T, user string) string {
	return g.sign(t, "JWT", map[string]any{"sub": user, "sid": "sess_mcp", "azp": "https://app.example.test"})
}

// serve sends an empty body, or tools/list to /mcp.
func (g *mcpGateway) serve(host, method, path, token string, header map[string]string) *httptest.ResponseRecorder {
	body := ""
	if path == "/mcp" {
		body = `{"jsonrpc":"2.0","id":1,"method":"tools/list"}`
	}
	return g.send(host, method, path, token, body, header)
}

func (g *mcpGateway) send(host, method, path, token, body string, header map[string]string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, path, strings.NewReader(body))
	req.Host = host
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json, text/event-stream")
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	for name, value := range header {
		req.Header.Set(name, value)
	}
	rec := httptest.NewRecorder()
	g.h.ServeHTTP(rec, req)
	return rec
}

func responseCode(rec *httptest.ResponseRecorder) string {
	var body map[string]any
	_ = json.Unmarshal(rec.Body.Bytes(), &body)
	code, _ := body["code"].(string)
	return code
}

// Security regressions (todo-mcp.md §2 and §9) through the full gateway: the
// hosts are separate both ways, a session token is refused at /mcp, an MCP
// token is refused at /api/* on both hosts, and a Clerk user with no Capy
// account gets nothing provisioned.
func TestMCPTokensAndHostsThroughTheGateway(t *testing.T) {
	g := newMCPGateway(t)
	mcpToken := g.mcpToken(t, g.user)

	if rec := g.serve(mcpTestHost, http.MethodPost, "/mcp", g.sessionToken(t), nil); rec.Code != http.StatusUnauthorized {
		t.Fatalf("session token at /mcp: %d", rec.Code)
	}
	if rec := g.serve(mcpTestHost, http.MethodGet, "/api/me", mcpToken, nil); rec.Code != http.StatusNotFound {
		t.Fatalf("MCP token at /api/me on the MCP host: %d", rec.Code)
	}
	if rec := g.serve("app.example.test", http.MethodGet, "/api/me", mcpToken, nil); rec.Code != http.StatusUnauthorized {
		t.Fatalf("MCP token at /api/me on the app host: %d", rec.Code)
	}
	if rec := g.serve("app.example.test", http.MethodGet, "/api/me", g.sessionToken(t), nil); rec.Code != http.StatusOK {
		t.Fatalf("session token at /api/me on the app host: %d %s", rec.Code, rec.Body)
	}
	// The gate reads the decoded path, so /%6Dcp is /mcp; /MCP is no MCP path
	// and no app route. Each from its own address: the anonymous bucket holds
	// one request.
	for i, path := range []string{"/mcp", "/mcp/", "/%6Dcp", "/MCP", "/.well-known/oauth-protected-resource"} {
		from := map[string]string{"CF-Connecting-IP": fmt.Sprintf("198.51.100.%d", 10+i)}
		if rec := g.serve("app.example.test", http.MethodPost, path, mcpToken, from); rec.Code != http.StatusNotFound {
			t.Errorf("app host %s: %d, want 404", path, rec.Code)
		}
	}
	for _, path := range []string{"/api/workspaces", "/webhooks/clerk", "/mcp/", "/MCP"} {
		if rec := g.serve(mcpTestHost, http.MethodGet, path, mcpToken, nil); rec.Code != http.StatusNotFound {
			t.Errorf("MCP host %s: %d, want 404", path, rec.Code)
		}
	}
	// The container healthcheck answers on every host (locally the MCP host
	// is 127.0.0.1, which the Docker healthcheck calls).
	for _, host := range []string{mcpTestHost, "127.0.0.1:8080"} {
		if rec := g.serve(host, http.MethodGet, "/healthz", "", nil); rec.Code != http.StatusOK {
			t.Errorf("%s /healthz: %d, want 200", host, rec.Code)
		}
	}
	if rec := g.serve(mcpTestHost, http.MethodPost, "/mcp", mcpToken, nil); rec.Code != http.StatusOK {
		t.Fatalf("MCP token at /mcp: %d %s", rec.Code, rec.Body)
	}

	stranger := g.user + "_stranger"
	rec := g.serve(mcpTestHost, http.MethodPost, "/mcp", g.mcpToken(t, stranger), nil)
	if rec.Code != http.StatusForbidden || responseCode(rec) != "account_not_found" {
		t.Fatalf("no Capy account: %d %s", rec.Code, rec.Body)
	}
	if provisioned, err := g.st.UserProvisioned(context.Background(), stranger); err != nil || provisioned {
		t.Fatalf("a Clerk user with no account was provisioned: %v %v", provisioned, err)
	}
}

// §3 and §9: the first call makes the connection, the user lists and revokes
// it through the app API, the next call is refused, reconnecting admits again,
// and 30 idle days refuse it as lapsed. list_workspaces reads the app's own
// route as the user.
func TestMCPConnectionsThroughTheGateway(t *testing.T) {
	g := newMCPGateway(t)
	ctx := context.Background()
	if _, err := g.st.CreateWorkspace(ctx, g.user, store.WorkspaceCreate{Name: "MCP gateway", Tags: []store.TagRef{}}); err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewServer(g.h)
	t.Cleanup(srv.Close)
	client := mcp.NewClient(&mcp.Implementation{Name: "test-client", Version: "1"}, nil)
	session, err := client.Connect(ctx, &mcp.StreamableClientTransport{
		Endpoint: srv.URL + "/mcp", DisableStandaloneSSE: true,
		HTTPClient: &http.Client{Transport: bearerTransport(g.mcpToken(t, g.user))},
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = session.Close() })
	res, err := session.CallTool(ctx, &mcp.CallToolParams{Name: "list_workspaces"})
	if err != nil || res.IsError {
		t.Fatalf("list_workspaces = %+v, %v", res, err)
	}
	if text := res.Content[0].(*mcp.TextContent).Text; !strings.Contains(text, `"name":"MCP gateway"`) {
		t.Fatalf("list_workspaces text = %s", text)
	}

	signedIn := g.sessionToken(t)
	rec := g.serve("app.example.test", http.MethodGet, "/api/mcp-connections", signedIn, nil)
	var body apimodel.MCPConnectionList
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil || body.URL != mcpTestResource ||
		len(body.Connections) != 1 || body.Connections[0].ClientID != mcpTestClient || body.Connections[0].State != "live" {
		t.Fatalf("connections = %d %s", rec.Code, rec.Body)
	}
	list := body.Connections
	// Another account cannot revoke or reconnect it.
	other := g.user + "_other"
	g.addUser(t, other)
	for _, action := range []string{"revoke", "reconnect"} {
		rec := g.serve("app.example.test", http.MethodPost, "/api/mcp-connections/"+list[0].ID+"/"+action, g.sessionTokenFor(t, other), nil)
		if rec.Code != http.StatusNotFound {
			t.Fatalf("another account's %s: %d %s, want 404", action, rec.Code, rec.Body)
		}
	}
	if rec := g.serve("app.example.test", http.MethodPost, "/api/mcp-connections/"+list[0].ID+"/revoke", signedIn, nil); rec.Code != http.StatusOK {
		t.Fatalf("revoke: %d %s", rec.Code, rec.Body)
	}
	call := func() *httptest.ResponseRecorder {
		return g.serve(mcpTestHost, http.MethodPost, "/mcp", g.mcpToken(t, g.user), nil)
	}
	if rec := call(); rec.Code != http.StatusForbidden || responseCode(rec) != "connection_revoked" {
		t.Fatalf("after revoke: %d %s", rec.Code, rec.Body)
	}
	rec = g.serve("app.example.test", http.MethodPost, "/api/mcp-connections/"+list[0].ID+"/reconnect", signedIn, nil)
	var reopened store.MCPConnection
	if err := json.Unmarshal(rec.Body.Bytes(), &reopened); err != nil || rec.Code != http.StatusCreated {
		t.Fatalf("reconnect: %d %s", rec.Code, rec.Body)
	}
	if rec := call(); rec.Code != http.StatusOK {
		t.Fatalf("after reconnect: %d %s", rec.Code, rec.Body)
	}
	if _, err := g.st.Pool().Exec(ctx, `UPDATE mcp_connections SET last_used_at = now() - interval '31 days' WHERE id=$1`,
		reopened.ID); err != nil {
		t.Fatal(err)
	}
	if rec := call(); rec.Code != http.StatusForbidden || responseCode(rec) != "connection_lapsed" {
		t.Fatalf("after 31 idle days: %d %s", rec.Code, rec.Body)
	}
}

// §7 and Fable review blocker 3: /mcp sits outside the global limiter, so
// unauthenticated MCP calls never spend the anonymous per-address bucket that
// every Claude.ai user would share.
func TestUnauthenticatedMCPSkipsTheAnonymousBucket(t *testing.T) {
	g := newMCPGateway(t)
	const address = "203.0.113.77"
	rdb := redisFromEnv(t)
	bucket := "ip:base:ip:" + address
	rdb.Del(context.Background(), bucket)
	t.Cleanup(func() { rdb.Del(context.Background(), bucket) })
	from := map[string]string{"CF-Connecting-IP": address}
	for range 3 {
		if rec := g.serve(mcpTestHost, http.MethodPost, "/mcp", "", from); rec.Code != http.StatusUnauthorized {
			t.Fatalf("unauthenticated /mcp: %d", rec.Code)
		}
	}
	if rec := g.serve("app.example.test", http.MethodGet, "/api/public/quizzes/none", "", from); rec.Code == http.StatusTooManyRequests {
		t.Fatal("the MCP calls spent the anonymous bucket")
	}
	if rec := g.serve("app.example.test", http.MethodGet, "/api/public/quizzes/none", "", from); rec.Code != http.StatusTooManyRequests {
		t.Fatalf("second anonymous read: %d, want 429 (the bucket holds one)", rec.Code)
	}
}

// §7 and review finding 2: each authenticated MCP message counts once in the
// user's general allowance, which the app shares; a tool's requests through
// the app router (two for list_workspaces with workspace_id) do not count
// again.
func TestAuthenticatedMCPCountsOnceInTheGeneralAllowance(t *testing.T) {
	g := newMCPGatewayWith(t, ratelimit.Rule{Limit: 2, Window: time.Hour})
	ws, err := g.st.CreateWorkspace(context.Background(), g.user, store.WorkspaceCreate{Name: "Counted once", Tags: []store.TagRef{}})
	if err != nil {
		t.Fatal(err)
	}
	token := g.mcpToken(t, g.user)
	call := fmt.Sprintf(`{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"list_workspaces","arguments":{"workspace_id":%q}}}`, ws.ID)
	rec := g.send(mcpTestHost, http.MethodPost, "/mcp", token, call, nil)
	if body := rec.Body.String(); rec.Code != http.StatusOK || !strings.Contains(body, "Counted once") ||
		strings.Contains(body, `"isError":true`) {
		t.Fatalf("list_workspaces (one of two): %d %s", rec.Code, body)
	}
	if rec := g.serve(mcpTestHost, http.MethodPost, "/mcp", token, nil); rec.Code != http.StatusOK {
		t.Fatalf("tools/list (two of two): %d %s", rec.Code, rec.Body)
	}
	rec = g.serve(mcpTestHost, http.MethodPost, "/mcp", token, nil)
	if rec.Code != http.StatusTooManyRequests || responseCode(rec) != "rate_limited" || rec.Header().Get("Retry-After") == "" {
		t.Fatalf("third message: %d %s, want 429 rate_limited", rec.Code, rec.Body)
	}
	if rec := g.serve("app.example.test", http.MethodGet, "/api/me", g.sessionToken(t), nil); rec.Code != http.StatusTooManyRequests {
		t.Fatalf("the app after the MCP messages: %d, want 429 (one allowance)", rec.Code)
	}
}

// Review recheck: a revoked client's refused calls spend none of the user's
// general allowance, so the app keeps working while Clerk keeps refreshing the
// revoked client's tokens.
func TestRefusedMCPCallsSpendNoAllowance(t *testing.T) {
	g := newMCPGatewayWith(t, ratelimit.Rule{Limit: 2, Window: time.Hour})
	token := g.mcpToken(t, g.user)
	if rec := g.serve(mcpTestHost, http.MethodPost, "/mcp", token, nil); rec.Code != http.StatusOK {
		t.Fatalf("first message: %d %s", rec.Code, rec.Body)
	}
	ctx := context.Background()
	list, err := g.st.ListMCPConnections(ctx, g.user)
	if err != nil || len(list) != 1 {
		t.Fatalf("connections = %v, %v", list, err)
	}
	if _, err := g.st.RevokeMCPConnection(ctx, g.user, list[0].ID); err != nil {
		t.Fatal(err)
	}
	for range 3 {
		if rec := g.serve(mcpTestHost, http.MethodPost, "/mcp", token, nil); responseCode(rec) != "connection_revoked" {
			t.Fatalf("after revoke: %d %s", rec.Code, rec.Body)
		}
	}
	if rec := g.serve("app.example.test", http.MethodGet, "/api/me", g.sessionToken(t), nil); rec.Code != http.StatusOK {
		t.Fatalf("the app after refused MCP calls: %d %s, want 200", rec.Code, rec.Body)
	}
}

func redisFromEnv(t *testing.T) *redis.Client {
	t.Helper()
	opt, err := redis.ParseURL(os.Getenv("CAPY_GO_TEST_REDIS_URL"))
	if err != nil {
		t.Fatal(err)
	}
	rdb := redis.NewClient(opt)
	t.Cleanup(func() { _ = rdb.Close() })
	return rdb
}

type bearerTransport string

func (b bearerTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	r = r.Clone(r.Context())
	r.Header.Set("Authorization", "Bearer "+string(b))
	return http.DefaultTransport.RoundTrip(r)
}
