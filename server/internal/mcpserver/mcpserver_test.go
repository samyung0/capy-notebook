package mcpserver

import (
	"context"
	"crypto/rand"
	"crypto/rsa"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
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

	"github.com/samyung0/capy-notebook/server/internal/agenttools"
	capyauth "github.com/samyung0/capy-notebook/server/internal/auth"
	"github.com/samyung0/capy-notebook/server/internal/planlimits"
	"github.com/samyung0/capy-notebook/server/internal/store"
)

var testConfig = Config{
	Hosts:       []string{"mcp.capynotebook.com", "127.0.0.1"},
	ResourceURL: "https://mcp.capynotebook.com/mcp",
	Issuer:      "https://clerk.capynotebook.com",
	LinkSecret:  []byte("test-link-secret-test-link-secret"),
}

const testMetadata = `resource_metadata="https://mcp.capynotebook.com/.well-known/oauth-protected-resource"`

// testChallengeScopes ends every 401 challenge (the 2026-07-28 scope selection).
const testChallengeScopes = `, scope="capy:read capy:write"`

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
// lock code ("" for a live account); connErr is AdmitMCPConnection's and
// MCPConnectionUser's answer; reads collects the read log; sessions are the
// sessions begun and settled.
type fakeStore struct {
	preview                     store.CanvasPreview
	previewAt                   [2]int64
	previewActor, previewCanvas string
	// placeKind is the kind MCPItemPlace gives a material.
	placeKind string
	accounts  map[string]string
	connErr   error
	reads     []loggedRead
	sessions  []string
	settled   []string
	// readsErr is RecordMCPReads' answer.
	readsErr error
	// writes are the write rows recorded.
	writes []loggedWrite
	// assets and drawings are the stored figures by id and an attempt's
	// drawings by part, for get_assignment's images.
	assets   map[string]store.EditorAsset
	drawings map[string]store.Drawing
	// live are the ids of graded quizzes live for the user, and what
	// belongs to them.
	live map[string]bool
	// created is AdmitMCPConnection's report that the call made the row, and
	// clients the client metadata saved by client id.
	created bool
	clients map[string]savedClient
	// feedback are send_feedback's stored messages.
	feedback []string
	// holding are the assignments listing a trashed item, gradedQuizOf a
	// graded quiz's own quiz's graded quiz by material id, and operation the
	// receipt a write reads back.
	holding      []store.MCPAssignmentRef
	showing      []store.MCPAssignmentRef // published graded quizzes showing any film
	gradedQuizOf map[string]string
	operation    *store.AgentOperation
	// boards are the boards EditQuestionBoard and ReadQuestionBoard were
	// sent, opsSent each edit's ops and imagesSent its pictures' files; board
	// answers both, boardErr refuses an edit. ensured are the assets
	// EnsureAgentAssets stored, by material. kept are the board assets' and
	// drawings' boards by id, as their rows hold them.
	boards     []json.RawMessage
	kept       map[string]json.RawMessage
	opsSent    [][]map[string]any
	imagesSent []map[string][]byte
	board      store.QuestionBoard
	boardErr   error
	ensured    map[string][]store.AgentAsset
	// dropped are the asset ids DropAgentAssets deleted, by material.
	dropped map[string][]string
	// canvasImages are question canvases' pictures by board id, and
	// drawingsByID the stored drawn answers fetch reads.
	canvasImages map[string]string
	drawingsByID map[string]store.Drawing
	// attemptAssignment is MCPAttemptAssignment's answer ("" not found).
	attemptAssignment string
}

type savedClient struct{ name, logo, app *string }

type loggedWrite struct {
	call    store.MCPCallRef
	write   store.MCPWrite
	outcome string
}

// inline runs a call's activity insert before the call answers, so a test
// reads the rows the call wrote.
func inline(_ context.Context, f func()) { f() }

type loggedRead struct {
	tool string
	read store.MCPRead
}

func (f *fakeStore) MCPAccountAllowed(_ context.Context, userID string) (bool, string, error) {
	code, ok := f.accounts[userID]
	if !ok {
		return false, "account_not_found", nil
	}
	return code == "", code, nil
}

func (f *fakeStore) AdmitMCPConnection(context.Context, string, string, []string) (string, bool, error) {
	return "conn_1", f.created, f.connErr
}

func (f *fakeStore) SetMCPConnectionClient(_ context.Context, _, clientID string, name, logo, app *string) error {
	if f.clients == nil {
		f.clients = map[string]savedClient{}
	}
	f.clients[clientID] = savedClient{name, logo, app}
	return nil
}

func (f *fakeStore) AddMCPFeedback(_ context.Context, _, _, message string) error {
	f.feedback = append(f.feedback, message)
	return nil
}

func (f *fakeStore) MCPConnectionUser(_ context.Context, connectionID string) (string, error) {
	if connectionID != "conn_1" {
		return "", store.ErrNotFound
	}
	return "user_mcp", f.connErr
}

func (f *fakeStore) AccountScope(context.Context, string) ([]store.ScopeWorkspace, error) {
	return []store.ScopeWorkspace{{ID: "ws_1", Name: "Biology", CanEdit: true}}, nil
}

func (f *fakeStore) BeginMCPSession(context.Context, string) (string, error) {
	id := fmt.Sprintf("cr_%d", len(f.sessions)+1)
	f.sessions = append(f.sessions, id)
	return id, nil
}

func (f *fakeStore) SettleCredits(_ context.Context, id string) error {
	f.settled = append(f.settled, id)
	return nil
}

func (f *fakeStore) ItemAuthor(context.Context, agenttools.ResourceKind, string, string) (store.Author, error) {
	return store.Author{}, nil
}

func (f *fakeStore) MCPAttemptAssignment(context.Context, string) (string, error) {
	if f.attemptAssignment == "" {
		return "", store.ErrNotFound
	}
	return f.attemptAssignment, nil
}

func (f *fakeStore) QuestionCanvasImage(_ context.Context, board store.EditorAsset) (string, error) {
	return f.canvasImages[board.ID], nil
}

func (f *fakeStore) ReadableDrawing(_ context.Context, _, id string) (store.Drawing, error) {
	d, ok := f.drawingsByID[id]
	if !ok {
		return store.Drawing{}, store.ErrNotFound
	}
	return d, nil
}

func (f *fakeStore) GetEditorAsset(_ context.Context, id string) (store.EditorAsset, error) {
	asset, ok := f.assets[id]
	if !ok {
		return store.EditorAsset{}, store.ErrNotFound
	}
	return asset, nil
}

func (f *fakeStore) EditQuestionBoard(_ context.Context, board json.RawMessage, ops []map[string]any, images map[string][]byte) (store.QuestionBoard, error) {
	f.boards, f.opsSent, f.imagesSent = append(f.boards, board), append(f.opsSent, ops), append(f.imagesSent, images)
	return f.board, f.boardErr
}

func (f *fakeStore) ReadQuestionBoard(_ context.Context, board json.RawMessage) (store.QuestionBoard, error) {
	f.boards = append(f.boards, board)
	return f.board, nil
}

func (f *fakeStore) EditorAssetBoard(_ context.Context, id string) (json.RawMessage, error) {
	if board, ok := f.kept[id]; ok {
		return board, nil
	}
	return nil, store.ErrNotFound
}

func (f *fakeStore) DrawingBoard(_ context.Context, id string) (json.RawMessage, error) {
	return f.EditorAssetBoard(context.Background(), id)
}

func (f *fakeStore) EnsureAgentAssets(_ context.Context, _, materialID string, assets []store.AgentAsset) ([]string, error) {
	if f.ensured == nil {
		f.ensured = map[string][]store.AgentAsset{}
	}
	f.ensured[materialID] = append(f.ensured[materialID], assets...)
	ids := make([]string, len(assets))
	for i, asset := range assets {
		ids[i] = asset.ID
	}
	return ids, nil
}

func (f *fakeStore) EditorAssetsByID(_ context.Context, ids []string) (map[string]store.EditorAsset, error) {
	out := map[string]store.EditorAsset{}
	for _, id := range ids {
		if asset, ok := f.assets[id]; ok {
			out[id] = asset
		}
	}
	return out, nil
}

func (f *fakeStore) DropAgentAssets(_ context.Context, _, materialID string, ids []string) error {
	if f.dropped == nil {
		f.dropped = map[string][]string{}
	}
	f.dropped[materialID] = append(f.dropped[materialID], ids...)
	return nil
}

func (f *fakeStore) PayerPlanLimits(context.Context, string) (planlimits.Limits, error) {
	return planlimits.Limits{ImageBytes: 300 << 10}, nil
}

func (f *fakeStore) AttemptDrawings(context.Context, string) (map[string]store.Drawing, error) {
	return f.drawings, nil
}

func (f *fakeStore) MCPHeldIDs(_ context.Context, _ string, ids []string) (store.MCPHeld, error) {
	var held store.MCPHeld
	for _, id := range ids {
		if f.live[id] {
			held.Live = append(held.Live, id)
		}
	}
	return held, nil
}

func (f *fakeStore) MCPReleased(context.Context, []string) (map[string]bool, error) {
	return map[string]bool{}, nil
}

func (f *fakeStore) MCPSubmissionFile(context.Context, string, string, bool) (store.MCPSubmissionFile, error) {
	return store.MCPSubmissionFile{}, store.ErrNotFound
}

func (f *fakeStore) MCPPaperFiles(context.Context, string, string) ([]store.MCPPaperFile, error) {
	return nil, nil
}

func (f *fakeStore) RecordMCPReads(_ context.Context, call store.MCPCallRef, reads []store.MCPRead) error {
	if f.readsErr != nil {
		return f.readsErr
	}
	for _, read := range reads {
		f.reads = append(f.reads, loggedRead{call.Tool, read})
	}
	return nil
}

func (f *fakeStore) RecordMCPWrite(_ context.Context, call store.MCPCallRef, w store.MCPWrite, outcome string) error {
	f.writes = append(f.writes, loggedWrite{call: call, write: w, outcome: outcome})
	return nil
}

func (f *fakeStore) MCPItemPlace(context.Context, store.MCPItem) (store.MCPPlace, error) {
	return store.MCPPlace{WorkspaceID: "ws_1", Kind: f.placeKind}, nil
}

func (f *fakeStore) GradedQuizzesShowing(context.Context, string, []string) ([]store.MCPAssignmentRef, error) {
	return f.showing, nil
}

func (f *fakeStore) MCPAssignmentsHolding(context.Context, store.MCPItem) ([]store.MCPAssignmentRef, error) {
	return f.holding, nil
}

func (f *fakeStore) MCPGradedQuizOf(_ context.Context, _, materialID string) (string, error) {
	return f.gradedQuizOf[materialID], nil
}

func (f *fakeStore) GetAgentOperation(context.Context, string) (*store.AgentOperation, error) {
	if f.operation != nil {
		return f.operation, nil
	}
	return nil, store.ErrNotFound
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
	mux.HandleFunc("GET /api/workspaces/ws_1/dashboard", func(w http.ResponseWriter, _ *http.Request) {
		write(w, map[string]any{"ownerName": "Ada", "members": 2, "activity": []any{}})
	})
	mux.HandleFunc("GET /api/workspaces/ws_1/members", func(w http.ResponseWriter, _ *http.Request) {
		write(w, []any{map[string]any{"userId": "user_mcp", "name": "Ada", "role": owner, "createdAt": time.Unix(0, 0)}})
	})
	mux.HandleFunc("GET /api/editor-assets/as_1/resolve", func(w http.ResponseWriter, _ *http.Request) {
		write(w, map[string]any{"assetId": "as_1", "url": "https://bucket.example.test/as_1?signed"})
	})
	mux.HandleFunc("GET /api/files/f_1/links", func(w http.ResponseWriter, _ *http.Request) {
		write(w, map[string]any{"url": "https://bucket.example.test/f_1?signed"})
	})
	// A paper's file, through its attempt's own route.
	mux.HandleFunc("GET /api/assignment-attempts/at_1/paper/f_p/links", func(w http.ResponseWriter, _ *http.Request) {
		write(w, map[string]any{"url": "https://bucket.example.test/f_p?signed"})
	})
	// A route that fails, as a database outage would after it may have
	// written.
	mux.HandleFunc("POST /api/workspaces/ws_1/topics", func(w http.ResponseWriter, _ *http.Request) {
		http.Error(w, `{"code":"internal","message":"boom"}`, http.StatusInternalServerError)
	})
	return capyauth.Middleware(capyauth.Config{})(mux)
}

func newTestHandler(k *testKeys, st Store) http.Handler {
	return New(Options{Background: inline, Config: testConfig, Store: st, App: testApp(), fetch: k.fetch})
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
// protected resource metadata and naming Capy's scopes.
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
		if got := rec.Header().Get("WWW-Authenticate"); !strings.HasSuffix(got, testMetadata+testChallengeScopes) {
			t.Errorf("%s: WWW-Authenticate %q lacks the metadata pointer or the scopes", name, got)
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
	h := New(Options{Background: inline,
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
// absolute URL on one of the hosts with path /mcp, an https issuer origin,
// and with them a link secret of at least 32 characters (review finding 7).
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
		"no link secret":        func(c *Config) { c.LinkSecret = nil },
		"short link secret":     func(c *Config) { c.LinkSecret = []byte("too-short") },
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
	return connectWith(t, url, token, nil)
}

// connectWith is connect for a client with options, such as its capabilities.
func connectWith(t *testing.T, url, token string, opts *mcp.ClientOptions) *mcp.ClientSession {
	t.Helper()
	client := mcp.NewClient(&mcp.Implementation{Name: "test-client", Version: "1"}, opts)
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
	st := &fakeStore{accounts: map[string]string{"user_mcp": ""}}
	srv := httptest.NewServer(newTestHandler(k, st))
	t.Cleanup(srv.Close)
	ctx := context.Background()
	session := connect(t, srv.URL+"/mcp", k.mcpToken(t, nil))

	// Stateless mode serves the stateless revision (todo-mcp.md §1).
	if got := session.InitializeResult().ProtocolVersion; got != "2026-07-28" {
		t.Fatalf("protocol %q, want 2026-07-28", got)
	}
	listed, err := session.ListTools(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	var names, writes []string
	for _, entry := range agenttools.MCPTools() {
		if entry.AppOnly {
			// This client shows no MCP Apps (withoutApps).
			continue
		}
		names = append(names, entry.Name)
		if !entry.ReadOnly {
			writes = append(writes, entry.Name)
		}
	}
	var got []string
	var tool *mcp.Tool
	for _, listedTool := range listed.Tools {
		got = append(got, listedTool.Name)
		switch listedTool.Name {
		case "list_workspaces":
			tool = listedTool
		case "create_upload_link":
			// ChatGPT's attached-file intake (D19).
			if !reflect.DeepEqual(listedTool.Meta, mcp.Meta{"openai/fileParams": []any{"file"}}) {
				t.Fatalf("create_upload_link _meta = %+v", listedTool.Meta)
			}
		}
	}
	slices.Sort(names)
	slices.Sort(got)
	if !slices.Equal(got, names) {
		t.Fatalf("tools %v, want the catalog's %v", got, names)
	}
	f := false
	wantAnnotations := &mcp.ToolAnnotations{Title: "List workspaces", ReadOnlyHint: true,
		DestructiveHint: &f, IdempotentHint: true, OpenWorldHint: &f}
	if tool == nil || !reflect.DeepEqual(tool.Annotations, wantAnnotations) || tool.OutputSchema == nil {
		t.Fatalf("list_workspaces = %+v", tool)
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
	if len(one.Workspaces) != 1 || len(one.Topics) != 1 || one.Topics[0].Name != "Cells" ||
		one.Dashboard == nil || one.Dashboard.OwnerName != "Ada" || len(one.Members) != 1 {
		t.Fatalf("one workspace = %+v", one)
	}
	// D21: the one workspace read is in its owner's log; the list is not.
	if want := []loggedRead{{"list_workspaces", store.MCPRead{WorkspaceID: "ws_1"}}}; !reflect.DeepEqual(st.reads, want) {
		t.Fatalf("read log %+v, want %+v", st.reads, want)
	}
	if res, _ := call(map[string]any{"workspace_id": "ws_missing"}); !res.IsError ||
		!strings.Contains(res.Content[0].(*mcp.TextContent).Text, "not found or not allowed") {
		t.Fatalf("missing workspace = %+v", res)
	}

	// tools/list follows the granted scopes.
	writeOnly := connect(t, srv.URL+"/mcp", k.mcpToken(t, map[string]any{"scope": "capy:write"}))
	listed, err = writeOnly.ListTools(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	got = nil
	for _, listedTool := range listed.Tools {
		got = append(got, listedTool.Name)
	}
	slices.Sort(writes)
	slices.Sort(got)
	if !slices.Equal(got, writes) {
		t.Fatalf("write-only tools %v, want %v", got, writes)
	}
}

// D6 and review finding 6: every read pages under the result budget, with
// no refusal, where a route returns everything at once: 50 workspaces with
// long descriptions, a syllabus of many subjects, and a note's Plate JSON
// heavy with quotes whose one table node alone overflows a page, which comes
// back cut. Each read's pages cover its rows once.
func TestLargeReadsPageUnderTheBudget(t *testing.T) {
	k := newTestKeys(t)
	mux := http.NewServeMux()
	write := func(w http.ResponseWriter, v any) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(v)
	}
	long := strings.Repeat("长描述 ", 300)
	var workspaces []any
	for i := range 50 {
		workspaces = append(workspaces, map[string]any{"id": fmt.Sprintf("ws_%d", i), "name": "Class", "description": long,
			"kind": "class", "capabilities": map[string]bool{}, "tags": []any{}})
	}
	mux.HandleFunc("GET /api/workspaces", func(w http.ResponseWriter, _ *http.Request) { write(w, workspaces) })
	var banks []store.ItemBank
	for i := range 120 {
		banks = append(banks, store.ItemBank{ID: fmt.Sprintf("ib_%d", i), Name: "Bank", Description: long[:500],
			Role: store.BankOwner, Privacy: store.BankPrivate, Owner: store.ExploreAuthor{ID: "user_mcp", Name: "Me"}})
	}
	mux.HandleFunc("GET /api/item-banks", func(w http.ResponseWriter, _ *http.Request) { write(w, map[string]any{"items": banks}) })
	mux.HandleFunc("GET /api/item-banks/ib_0", func(w http.ResponseWriter, _ *http.Request) { write(w, banks[0]) })
	mux.HandleFunc("GET /api/item-banks/ib_0/tags", func(w http.ResponseWriter, _ *http.Request) {
		write(w, map[string]any{"tags": []store.ItemBankTag{{Name: "cells", Count: 30}}})
	})
	// Two route pages of questions, 20 and 10, each question about 4 KB; one
	// question alone is over the budget and comes back cut.
	question := func(n int) store.ItemBankQuestion {
		text := strings.Repeat("A cell divides. ", 250)
		if n == 5 {
			text = strings.Repeat("A long one. ", 6_000)
		}
		return store.ItemBankQuestion{ID: fmt.Sprintf("bq_%d", n), Tags: []string{"cells"},
			Question: map[string]any{"id": "q", "stem": []any{map[string]any{"type": "text", "text": text}}}}
	}
	mux.HandleFunc("GET /api/item-banks/ib_0/questions", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Get("limit") != "20" {
			http.Error(w, "limit", http.StatusBadRequest)
			return
		}
		page := store.ItemBankPage{Total: 30, NextCursor: "c2"}
		first := 0
		if r.URL.Query().Get("cursor") == "c2" {
			page.NextCursor, first = "", 20
		}
		for n := first; n < min(first+20, 30); n++ {
			page.Items = append(page.Items, question(n))
		}
		write(w, page)
	})
	quoted := strings.Repeat(`"quoted" \path\ <b> `, 40)
	var nodes []map[string]any
	for i := range 120 {
		nodes = append(nodes, map[string]any{"id": fmt.Sprintf("n%d", i), "type": "p", "children": []any{map[string]any{"text": quoted}}})
	}
	nodes[3] = map[string]any{"id": "table", "type": "table", "children": []any{map[string]any{"text": strings.Repeat(`"cell" `, 20_000)}}}
	mux.HandleFunc("GET /api/materials/m_1", func(w http.ResponseWriter, _ *http.Request) {
		write(w, map[string]any{"id": "m_1", "kind": "note", "title": "Code", "workspaceId": "ws_1",
			"content": map[string]any{"schemaVersion": 1, "value": nodes}})
	})
	srv := httptest.NewServer(New(Options{Background: inline, Config: testConfig, Store: &fakeStore{accounts: map[string]string{"user_mcp": ""}},
		App: capyauth.Middleware(capyauth.Config{})(mux), fetch: k.fetch}))
	t.Cleanup(srv.Close)
	session := connect(t, srv.URL+"/mcp", k.mcpToken(t, nil))

	// readAll calls tool from no cursor to the last page, each page under the
	// budget, and returns the pages' structured content.
	readAll := func(tool string, args map[string]any, cursorArg string) []map[string]any {
		t.Helper()
		var pages []map[string]any
		for cursor := ""; ; {
			call := maps.Clone(args)
			if cursor != "" {
				call[cursorArg] = cursor
			}
			res, err := session.CallTool(context.Background(), &mcp.CallToolParams{Name: tool, Arguments: call})
			if err != nil || res.IsError {
				t.Fatalf("%s page %d = %+v, %v", tool, len(pages)+1, res, err)
			}
			if n := size(res.StructuredContent); n > resultBudget {
				t.Fatalf("%s page %d is %d bytes", tool, len(pages)+1, n)
			}
			page := res.StructuredContent.(map[string]any)
			pages = append(pages, page)
			if cursor, _ = page["next_cursor"].(string); cursor == "" {
				return pages
			}
		}
	}

	seen := 0
	for _, page := range readAll("list_workspaces", map[string]any{}, "cursor") {
		seen += len(page["workspaces"].([]any))
	}
	if seen != 50 {
		t.Fatalf("list_workspaces pages hold %d workspaces, want 50", seen)
	}
	listed := 0
	pages := readAll("browse_bank", map[string]any{}, "cursor")
	for _, page := range pages {
		listed += len(page["banks"].([]any))
	}
	if len(pages) < 2 || listed != 120 {
		t.Fatalf("browse_bank: %d pages, %d banks", len(pages), listed)
	}
	var banked []string
	pages = readAll("browse_bank", map[string]any{"bank_id": "ib_0"}, "cursor")
	for _, page := range pages {
		for _, raw := range page["questions"].([]any) {
			q := raw.(map[string]any)
			if q["id"] == "bq_5" && (q["cut"] != true || q["json"] == nil) {
				t.Fatalf("the long question = %.200v", q)
			}
			banked = append(banked, q["id"].(string))
		}
	}
	want := make([]string, 30)
	for i := range want {
		want[i] = fmt.Sprintf("bq_%d", i)
	}
	if len(pages) < 4 || !slices.Equal(banked, want) {
		t.Fatalf("bank questions: %d pages read %v", len(pages), banked)
	}
	var read []map[string]any
	for _, page := range readAll("fetch", map[string]any{"id": "m_1", "format": "plate"}, "cursor") {
		var part []map[string]any
		if err := json.Unmarshal([]byte(page["text"].(string)), &part); err != nil {
			t.Fatal(err)
		}
		read = append(read, part...)
	}
	if len(read) != 120 || read[3]["cut"] != true || !strings.HasPrefix(read[3]["text"].(string), `"cell" "cell"`) ||
		!reflect.DeepEqual(read[4], nodes[4]) {
		t.Fatalf("plate pages read %d nodes, the table as %v", len(read), read[3]["cut"])
	}
}

// Review finding 6: a result over the budget is refused naming only an
// argument the tool takes to ask for less.
func TestFitsNamesOnlyArgumentsTheToolTakes(t *testing.T) {
	over := strings.Repeat("x", resultBudget)
	want := map[string]string{
		"list_files":      "the result is over 16,000 tokens: ask for fewer with a smaller limit",
		"list_workspaces": "the result is over 16,000 tokens",
	}
	for _, entry := range agenttools.MCPTools() {
		if msg, ok := want[entry.Name]; ok {
			if err := fits(over, entry.InputSchema); err == nil || err.Error() != msg {
				t.Errorf("%s: %v, want %q", entry.Name, err, msg)
			}
		}
	}
	if err := fits("small", nil); err != nil {
		t.Fatal(err)
	}
}

// D2: each Go tool's input struct takes exactly the properties its catalog
// schema names, so no argument the schema admits is dropped on decode. The
// pipeline tools pass their arguments on whole.
func TestToolInputsMatchTheirSchemas(t *testing.T) {
	inputs := map[string]reflect.Type{
		"list_workspaces":      reflect.TypeFor[listWorkspacesIn](),
		"list_files":           reflect.TypeFor[listFilesIn](),
		"download_file":        reflect.TypeFor[downloadFileIn](),
		"browse_bank":          reflect.TypeFor[browseBankIn](),
		"explore":              reflect.TypeFor[exploreIn](),
		"save_bank":            reflect.TypeFor[saveBankIn](),
		"list_chats":           reflect.TypeFor[listChatsIn](),
		"list_notifications":   reflect.TypeFor[listNotificationsIn](),
		"get_account":          reflect.TypeFor[getAccountIn](),
		"send_feedback":        reflect.TypeFor[sendFeedbackIn](),
		"get_guide":            reflect.TypeFor[getGuideIn](),
		"save_workspace":       reflect.TypeFor[saveWorkspaceIn](),
		"save_topic":           reflect.TypeFor[saveTopicIn](),
		"update_item":          reflect.TypeFor[updateItemIn](),
		"trash_item":           reflect.TypeFor[itemIn](),
		"restore_item":         reflect.TypeFor[restoreItemIn](),
		"copy_bank_questions":  reflect.TypeFor[copyBankIn](),
		"create_upload_link":   reflect.TypeFor[uploadIn](),
		"retry_processing":     reflect.TypeFor[retryIn](),
		"copy_item":            reflect.TypeFor[copyItemIn](),
		"list_assignments":     reflect.TypeFor[listAssignmentsIn](),
		"get_assignment":       reflect.TypeFor[getAssignmentIn](),
		"save_assignment":      reflect.TypeFor[saveAssignmentIn](),
		"set_assignment_state": reflect.TypeFor[setAssignmentStateIn](),
		"delete_assignment":    reflect.TypeFor[deleteAssignmentIn](),
		"set_marks":            reflect.TypeFor[setMarksIn](),
		"get_study":            reflect.TypeFor[getStudyIn](),
		"list_attempts":        reflect.TypeFor[listAttemptsIn](),
		"edit_canvas":          reflect.TypeFor[editCanvasIn](),
		"create_canvas":        reflect.TypeFor[createCanvasIn](),
		"view_canvas":          reflect.TypeFor[viewCanvasIn](),
	}
	var entries []agenttools.MCPEntry
	for _, entry := range agenttools.MCPTools() {
		if !entry.Pipeline {
			entries = append(entries, entry)
		}
	}
	// save_questions stays a pipeline tool, with a Go handler that takes its
	// bank_id calls (todo-question-banks-mcp.md §3.3).
	if (&tools{}).handlers()["save_questions"] == nil {
		t.Error("save_questions has no Go handler")
	}
	if len(entries) != len(inputs) {
		t.Fatalf("%d catalog tools, %d inputs here", len(entries), len(inputs))
	}
	for _, entry := range entries {
		in, ok := inputs[entry.Name]
		if !ok {
			t.Errorf("%s: no input struct", entry.Name)
			continue
		}
		var fields []string
		for i := range in.NumField() {
			fields = append(fields, strings.Split(in.Field(i).Tag.Get("json"), ",")[0])
		}
		properties, _ := entry.InputSchema["properties"].(map[string]any)
		var names []string
		for name := range properties {
			names = append(names, name)
		}
		slices.Sort(fields)
		slices.Sort(names)
		if !slices.Equal(fields, names) {
			t.Errorf("%s: struct fields %v, schema properties %v", entry.Name, fields, names)
		}
	}
}

// §5 Build notes: a download link names its file and connection under an
// HMAC and an hour's expiry, a submission's file its kind and owner too
// (Epo 2026-12-02); a changed part, a foreign secret, a file link passed off
// as a submission's or a passed expiry is refused.
func TestDownloadLinkSignatures(t *testing.T) {
	now := time.Unix(1_800_000_000, 0)
	links := &linkSigner{secret: testConfig.LinkSecret, origin: "https://mcp.capynotebook.com", now: func() time.Time { return now }}
	file := dlTarget{file: "f_1"}
	link, expires := links.mint(file, "conn_1")
	token, ok := strings.CutPrefix(link, "https://mcp.capynotebook.com/dl/")
	if !ok || !expires.Equal(now.Add(time.Hour)) {
		t.Fatalf("link %s expiring %s", link, expires)
	}
	if target, conn, err := links.open(token); err != nil || target != file || conn != "conn_1" {
		t.Fatalf("open = %+v %s %v", target, conn, err)
	}
	paper := dlTarget{kind: dlPaper, owner: "at_1", file: "f_1"}
	paperLink, _ := links.mint(paper, "conn_1")
	paperToken := strings.TrimPrefix(paperLink, links.origin+"/dl/")
	if target, conn, err := links.open(paperToken); err != nil || target != paper || conn != "conn_1" {
		t.Fatalf("open a paper's link = %+v %s %v", target, conn, err)
	}
	parts := strings.Split(token, ".")
	paperParts := strings.Split(paperToken, ".")
	foreign := &linkSigner{secret: []byte("another-secret-another-secret-xx"), origin: links.origin, now: links.now}
	foreignLink, _ := foreign.mint(file, "conn_1")
	for name, bad := range map[string]string{
		"other file":       strings.Join([]string{"f_2", parts[1], parts[2], parts[3]}, "."),
		"other connection": strings.Join([]string{parts[0], "conn_2", parts[2], parts[3]}, "."),
		"later expiry":     strings.Join([]string{parts[0], parts[1], "1900000000", parts[3]}, "."),
		"bad signature":    strings.Join([]string{parts[0], parts[1], parts[2], "AAAA"}, "."),
		"foreign secret":   strings.TrimPrefix(foreignLink, links.origin+"/dl/"),
		"malformed":        "f_1.conn_1",
		"file as a paper":  strings.Join(append([]string{dlPaper, "at_1"}, parts...), "."),
		"other attempt":    strings.Join(append([]string{dlPaper, "at_2"}, paperParts[2:]...), "."),
		"paper as hand-in": strings.Join(append([]string{dlHandIn}, paperParts[1:]...), "."),
		"unknown kind":     strings.Join(append([]string{"copy"}, paperParts[1:]...), "."),
	} {
		if _, _, err := links.open(bad); !errors.Is(err, errLinkInvalid) {
			t.Errorf("%s: %v, want invalid", name, err)
		}
	}
	now = now.Add(time.Hour)
	if _, _, err := links.open(token); !errors.Is(err, errLinkExpired) {
		t.Fatalf("an hour on: %v, want expired", err)
	}
}

// Epo 2026-12-02: a call token signs the call id, connection and user for Go's
// internal write routes for the gateway's pipeline wait; with no secret
// nothing verifies.
func TestCallTokenSignsOneCall(t *testing.T) {
	now := time.Unix(1_800_000_000, 0)
	secret := testConfig.LinkSecret
	token := CallToken(secret, "mcall_1", "conn_1", "user_1", now.Add(callLifetime))
	if err := VerifyCallToken(secret, token, "mcall_1", "conn_1", "user_1", now.Add(callLifetime-time.Second)); err != nil {
		t.Fatalf("live token: %v", err)
	}
	for name, err := range map[string]error{
		"other call":       VerifyCallToken(secret, token, "mcall_2", "conn_1", "user_1", now),
		"other connection": VerifyCallToken(secret, token, "mcall_1", "conn_2", "user_1", now),
		"other user":       VerifyCallToken(secret, token, "mcall_1", "conn_1", "user_2", now),
		"no secret":        VerifyCallToken(nil, token, "mcall_1", "conn_1", "user_1", now),
		"malformed":        VerifyCallToken(secret, "1800000120", "mcall_1", "conn_1", "user_1", now),
	} {
		if !errors.Is(err, ErrCallTokenInvalid) {
			t.Errorf("%s: %v, want invalid", name, err)
		}
	}
	if err := VerifyCallToken(secret, token, "mcall_1", "conn_1", "user_1", now.Add(callLifetime)); !errors.Is(err, ErrCallTokenExpired) {
		t.Fatalf("lifetime on: %v, want expired", err)
	}
}

// §5 Build notes: GET /dl/{token} checks the connection, the account and the
// file's read access on every fetch, then redirects to a fresh presigned URL.
func TestDownloadRoute(t *testing.T) {
	now := time.Now()
	st := &fakeStore{accounts: map[string]string{"user_mcp": ""}, assets: map[string]store.EditorAsset{
		"as_1": {ID: "as_1", MaterialID: "m_note", Purpose: "image", Status: "ready"},
	}}
	h := New(Options{Background: inline, Config: testConfig, Store: st, App: testApp(), fetch: newTestKeys(t).fetch, now: func() time.Time { return now }})
	links := &linkSigner{secret: testConfig.LinkSecret, origin: "https://mcp.capynotebook.com", now: func() time.Time { return now }}
	get := func(link string) *httptest.ResponseRecorder {
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, strings.TrimPrefix(link, links.origin), nil))
		return rec
	}
	link, _ := links.mint(dlTarget{file: "f_1"}, "conn_1")
	if rec := get(link); rec.Code != http.StatusFound || rec.Header().Get("Location") != "https://bucket.example.test/f_1?signed" ||
		rec.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("live link: %d %v %s", rec.Code, rec.Header(), rec.Body)
	}
	// A paper's file resolves through its attempt's route.
	paper, _ := links.mint(dlTarget{kind: dlPaper, owner: "at_1", file: "f_p"}, "conn_1")
	if rec := get(paper); rec.Code != http.StatusFound || rec.Header().Get("Location") != "https://bucket.example.test/f_p?signed" {
		t.Fatalf("a paper's link: %d %v %s", rec.Code, rec.Header(), rec.Body)
	}
	// An image of a note resolves through the app's asset resolve route.
	asset, _ := links.mint(dlTarget{kind: dlAsset, file: "as_1"}, "conn_1")
	if rec := get(asset); rec.Code != http.StatusFound || rec.Header().Get("Location") != "https://bucket.example.test/as_1?signed" {
		t.Fatalf("an asset's link: %d %v %s", rec.Code, rec.Header(), rec.Body)
	}
	gone, _ := links.mint(dlTarget{kind: dlAsset, file: "as_gone"}, "conn_1")
	unreadable, _ := links.mint(dlTarget{file: "f_2"}, "conn_1")
	unknown, _ := links.mint(dlTarget{file: "f_1"}, "conn_9")
	otherPaper, _ := links.mint(dlTarget{kind: dlPaper, owner: "at_2", file: "f_p"}, "conn_1")
	for name, tc := range map[string]struct {
		link   string
		status int
	}{
		"tampered":           {link + "x", http.StatusNotFound},
		"file not readable":  {unreadable, http.StatusNotFound},
		"unknown connection": {unknown, http.StatusNotFound},
		"another attempt":    {otherPaper, http.StatusNotFound},
		"asset gone":         {gone, http.StatusNotFound},
	} {
		if rec := get(tc.link); rec.Code != tc.status {
			t.Errorf("%s: %d, want %d (%s)", name, rec.Code, tc.status, rec.Body)
		}
	}
	st.accounts["user_mcp"] = "account_suspended"
	if rec := get(link); rec.Code != http.StatusForbidden {
		t.Fatalf("suspended: %d %s", rec.Code, rec.Body)
	}
	st.accounts["user_mcp"], st.connErr = "", store.ErrMCPConnectionRevoked
	if rec := get(link); rec.Code != http.StatusForbidden || !strings.Contains(rec.Body.String(), "connection_revoked") {
		t.Fatalf("revoked: %d %s", rec.Code, rec.Body)
	}
	// Held back since the mint (a graded quiz gone live), the link is refused
	// at the fetch.
	st.connErr, st.live = nil, map[string]bool{"f_1": true, "m_note": true}
	if rec := get(link); rec.Code != http.StatusForbidden || !strings.Contains(rec.Body.String(), "graded quiz") {
		t.Fatalf("held back: %d %s", rec.Code, rec.Body)
	}
	// An asset is held back as the material it belongs to is.
	if rec := get(asset); rec.Code != http.StatusForbidden || !strings.Contains(rec.Body.String(), "graded quiz") {
		t.Fatalf("held back asset: %d %s", rec.Code, rec.Body)
	}
	st.live, now = nil, now.Add(time.Hour)
	if rec := get(link); rec.Code != http.StatusGone {
		t.Fatalf("expired: %d %s", rec.Code, rec.Body)
	}
}

func (f *fakeStore) ReadCanvasPreview(_ context.Context, userID, id string, at [2]int64) (store.CanvasPreview, error) {
	f.previewActor, f.previewCanvas, f.previewAt = userID, id, at
	return f.preview, nil
}

func (f *fakeStore) DrawCanvasPreview(_ context.Context, board json.RawMessage, images map[string][]byte, small bool) ([]byte, error) {
	f.boards = append(f.boards, board)
	f.imagesSent = append(f.imagesSent, images)
	return f.board.Picture, f.boardErr
}
