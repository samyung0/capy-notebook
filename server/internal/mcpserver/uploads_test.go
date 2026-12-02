package mcpserver

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/samyung0/capy-notebook/server/internal/store"
)

// §5 row 19: an upload link names its call, user, connection and expiry
// under an HMAC; a changed part is not found, a link in use is busy, a spent
// one used and a passed one expired.
func TestUploadLinkTokens(t *testing.T) {
	clock := time.Unix(1_800_000_000, 0)
	u := &uploadLinks{links: map[string]*uploadLink{}, secret: []byte("secret"), origin: "https://mcp.example.test",
		now: func() time.Time { return clock }}
	mint := func(id string) string {
		link := &uploadLink{call: store.MCPCallRef{UserID: "user_mcp", ConnectionID: "conn_1", CallID: id}}
		return strings.TrimPrefix(u.mint(link), "https://mcp.example.test/ul/")
	}
	token := mint("mcall_000000000000000000000001")
	parts := strings.Split(token, ".")
	later := strconv.FormatInt(clock.Add(time.Hour).Unix(), 10)
	for name, bad := range map[string]string{
		"changed call":       "mcall_000000000000000000000002." + strings.Join(parts[1:], "."),
		"changed connection": strings.Join([]string{parts[0], "conn_2", parts[2], parts[3]}, "."),
		"changed expiry":     strings.Join([]string{parts[0], parts[1], later, parts[3]}, "."),
		"changed mac":        token + "x",
		"short":              parts[0],
	} {
		if _, err := u.claim(bad); err != errLinkInvalid {
			t.Errorf("%s: %v", name, err)
		}
	}
	link, err := u.claim(token)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := u.claim(token); err != errUploadLinkBusy {
		t.Fatalf("while busy: %v", err)
	}
	u.release(link, false)
	if link, err = u.claim(token); err != nil {
		t.Fatalf("after an unread attempt: %v", err)
	}
	u.release(link, true)
	if _, err := u.claim(token); err != errUploadLinkUsed {
		t.Fatalf("after its upload: %v", err)
	}
	other := mint("mcall_000000000000000000000003")
	clock = clock.Add(uploadLinkLifetime)
	if _, err := u.claim(other); err != errLinkExpired {
		t.Fatalf("at its expiry: %v", err)
	}
}

// uploadApp is the app's source upload routes for ws_1 as far as an upload
// reaches them: the ticket's check and take, then the upload, which reads
// the metadata and the file part as the real route does. position is where
// every ticket stands in line (0 its turn); refuse makes the upload refuse
// after its "metadata" or after reading its "file".
type uploadApp struct {
	mu       sync.Mutex
	checks   int
	checked  map[string]any
	metadata map[string]any
	file     string
	fileType string
	position int
	refuse   string
	removed  []string
}

func (a *uploadApp) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	a.mu.Lock()
	defer a.mu.Unlock()
	switch r.URL.Path {
	case "/api/workspaces/ws_1/sources/uploads/tickets":
		if r.URL.Query().Get("check") == "1" {
			a.checks++
			_ = json.NewDecoder(r.Body).Decode(&a.checked)
			w.WriteHeader(http.StatusNoContent)
			return
		}
		w.WriteHeader(http.StatusCreated)
		_ = json.NewEncoder(w).Encode(map[string]any{"ticketId": "utk_1", "position": a.position})
	case "/api/uploads/tickets/utk_1":
		if r.Method == http.MethodDelete {
			a.removed = append(a.removed, r.URL.Query().Get("reason"))
			w.WriteHeader(http.StatusNoContent)
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"ticketId": "utk_1", "position": a.position})
	case "/api/workspaces/ws_1/sources/uploads":
		if err := http.NewResponseController(w).SetReadDeadline(time.Now().Add(time.Minute)); err != nil ||
			r.URL.Query().Get("ticket") != "utk_1" {
			http.Error(w, "no deadline or ticket", http.StatusInternalServerError)
			return
		}
		form, err := r.MultipartReader()
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		meta, _ := form.NextPart()
		_ = json.NewDecoder(meta).Decode(&a.metadata)
		if a.refuse == "metadata" {
			http.Error(w, `{"code":"invalid_input","message":"topic gone"}`, http.StatusUnprocessableEntity)
			return
		}
		file, _ := form.NextPart()
		body, _ := io.ReadAll(file)
		if a.refuse == "file" {
			http.Error(w, `{"code":"invalid_input","message":"not a PDF"}`, http.StatusUnprocessableEntity)
			return
		}
		a.file, a.fileType = string(body), file.Header.Get("Content-Type")
		w.WriteHeader(http.StatusCreated)
		_ = json.NewEncoder(w).Encode(map[string]any{"id": "f_new", "name": a.metadata["name"], "status": "processing"})
	default:
		http.NotFound(w, r)
	}
}

// D19: a file a ChatGPT user attached is fetched from the file host alone
// and uploaded in the call, its row logged as an upload; a URL off the host
// is refused. A link's PUT past its 15 minutes is gone.
func TestAttachedFilesAndExpiredLinks(t *testing.T) {
	k := newTestKeys(t)
	files := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/pdf")
		_, _ = w.Write([]byte("%PDF-1.4 attached"))
	}))
	t.Cleanup(files.Close)
	app := &uploadApp{}
	st := &fakeStore{accounts: map[string]string{"user_mcp": ""}}
	clock := time.Now()
	var clockMu sync.Mutex
	h := New(Options{Background: inline, Config: testConfig, Store: st, App: app, fetch: k.fetch,
		now: func() time.Time {
			clockMu.Lock()
			defer clockMu.Unlock()
			return clock
		},
		attachedHost:   func(u *url.URL) bool { return u.Host == files.Listener.Addr().String() },
		attachedClient: files.Client()})
	srv := httptest.NewServer(h)
	t.Cleanup(srv.Close)
	session := connect(t, srv.URL+"/mcp", k.mcpToken(t, nil))

	res := callTool(t, session, "create_upload_link", map[string]any{"workspace_id": "ws_1", "name": "paper.pdf",
		"file": map[string]any{"download_url": files.URL + "/file-1", "file_id": "file-1"}})
	var out uploadOut
	if res.IsError || json.Unmarshal([]byte(resultText(res)), &out) != nil || out.Uploaded == nil ||
		*out.Uploaded != (uploaded{Type: "file", ID: "f_new", Name: "paper.pdf", Status: "processing"}) {
		t.Fatalf("attached upload = %s", resultText(res))
	}
	if app.checks != 1 || app.file != "%PDF-1.4 attached" || app.fileType != "application/pdf" ||
		app.metadata["sizeBytes"] != float64(len("%PDF-1.4 attached")) || app.metadata["batchTotal"] != float64(1) {
		t.Fatalf("app saw %+v", app)
	}
	last := st.writes[len(st.writes)-1]
	if last.call.Tool != "create_upload_link" || last.outcome != store.MCPWriteSucceeded || last.write.Operation != "upload" ||
		last.write.Item != (store.MCPItem{Kind: store.MCPItemFile, ID: "f_new"}) || last.write.WorkspaceID != "ws_1" {
		t.Fatalf("activity = %+v", last)
	}

	// An attached audio file has no length to give (Epo 2026-12-02).
	checks := app.checks
	res = callTool(t, session, "create_upload_link", map[string]any{"workspace_id": "ws_1", "name": "talk.mp3",
		"file": map[string]any{"download_url": files.URL + "/file-3", "file_id": "file-3"}})
	if !res.IsError || !strings.Contains(resultText(res), "an audio file attached in the chat cannot be uploaded") ||
		app.checks != checks {
		t.Fatalf("attached audio = %s", resultText(res))
	}
	res = callTool(t, session, "create_upload_link", map[string]any{"workspace_id": "ws_1", "name": "x.pdf",
		"file": map[string]any{"download_url": "https://elsewhere.example.test/file-2", "file_id": "file-2"}})
	if !res.IsError || resultText(res) != "file.download_url is not a file ChatGPT attached" {
		t.Fatalf("off-host attachment = %s", resultText(res))
	}

	res = callTool(t, session, "create_upload_link", map[string]any{"workspace_id": "ws_1", "name": "late.txt",
		"size_bytes": 3, "content_type": "text/plain"})
	if res.IsError || json.Unmarshal([]byte(resultText(res)), &out) != nil || out.URL == "" {
		t.Fatalf("link = %s", resultText(res))
	}
	clockMu.Lock()
	clock = clock.Add(uploadLinkLifetime)
	clockMu.Unlock()
	link, _ := url.Parse(out.URL)
	req := httptest.NewRequest(http.MethodPut, link.Path, strings.NewReader("abc"))
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusGone || !strings.Contains(rec.Body.String(), "link_expired") {
		t.Fatalf("expired PUT = %d %s", rec.Code, rec.Body)
	}
}

// uploadHandler serves an MCP host over app with a fake store, and a session
// minting upload links into ws_1. It returns the server's URL: a PUT runs
// over a real connection, whose read deadlines the upload route sets.
func uploadHandler(t *testing.T, app http.Handler, st *fakeStore) (string, *mcp.ClientSession) {
	t.Helper()
	k := newTestKeys(t)
	srv := httptest.NewServer(New(Options{Background: inline, Config: testConfig, Store: st, App: app, fetch: k.fetch}))
	t.Cleanup(srv.Close)
	return srv.URL, connect(t, srv.URL+"/mcp", k.mcpToken(t, nil))
}

// mintLink makes an upload link for a 3-byte text file through the tool.
func mintLink(t *testing.T, session *mcp.ClientSession) string {
	t.Helper()
	res := callTool(t, session, "create_upload_link", map[string]any{"workspace_id": "ws_1", "name": "a.txt",
		"size_bytes": 3, "content_type": "text/plain"})
	var out uploadOut
	if res.IsError || json.Unmarshal([]byte(resultText(res)), &out) != nil || out.URL == "" {
		t.Fatalf("link = %s", resultText(res))
	}
	link, _ := url.Parse(out.URL)
	return link.Path
}

// putLink PUTs body to an upload link's path on server and returns the
// answer's status, Retry-After and body.
func putLink(t *testing.T, server, path, body string) (int, string, string) {
	t.Helper()
	req, err := http.NewRequest(http.MethodPut, server+path, strings.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	answer, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, resp.Header.Get("Retry-After"), string(answer)
}

// Review findings 7, 10 and 11: a refused PUT logs no row; a refusal after
// the metadata leaves the link usable, one after the route read the file
// spends it; a link the process no longer holds (a restart) answers 404
// asking for a new one.
func TestUploadLinkSpentOnlyByFileBytes(t *testing.T) {
	app := &uploadApp{refuse: "metadata"}
	st := &fakeStore{accounts: map[string]string{"user_mcp": ""}}
	server, session := uploadHandler(t, app, st)

	link := mintLink(t, session)
	minted := len(st.writes)
	if status, _, body := putLink(t, server, link, "abc"); status != http.StatusUnprocessableEntity || !strings.Contains(body, "topic gone") {
		t.Fatalf("refused after the metadata = %d %s", status, body)
	}
	if len(st.writes) != minted {
		t.Fatalf("a refused PUT logged %+v", st.writes[minted:])
	}
	app.refuse = "file"
	if status, _, body := putLink(t, server, link, "abc"); status != http.StatusUnprocessableEntity || !strings.Contains(body, "not a PDF") {
		t.Fatalf("refused after the file = %d %s", status, body)
	}
	if status, _, body := putLink(t, server, link, "abc"); status != http.StatusGone || !strings.Contains(body, "link_used") {
		t.Fatalf("after the route read the file = %d %s", status, body)
	}

	app.refuse = ""
	forgotten := mintLink(t, session)
	restarted, _ := uploadHandler(t, app, st)
	if status, _, body := putLink(t, restarted, forgotten, "abc"); status != http.StatusNotFound ||
		!strings.Contains(body, "ask for a new one with create_upload_link") {
		t.Fatalf("forgotten link = %d %s", status, body)
	}
	if status, _, body := putLink(t, server, forgotten, "abc"); status != http.StatusCreated {
		t.Fatalf("held link = %d %s", status, body)
	}
}

// §5 row 19's turn: a PUT waits for its turn while it is held; past turnWait
// it gives the ticket up as removed and answers 503 with Retry-After, and
// the link stays usable.
func TestUploadTurnWaitAnswers503(t *testing.T) {
	wait := turnWait
	turnWait = 50 * time.Millisecond
	t.Cleanup(func() { turnWait = wait })
	app := &uploadApp{position: 1}
	st := &fakeStore{accounts: map[string]string{"user_mcp": ""}}
	server, session := uploadHandler(t, app, st)
	link := mintLink(t, session)
	status, retry, body := putLink(t, server, link, "abc")
	if status != http.StatusServiceUnavailable || retry != "10" || !strings.Contains(body, "upload_line_busy") ||
		len(app.removed) != 1 || app.removed[0] != "removed" {
		t.Fatalf("busy line = %d %q %s, removed %v", status, retry, body, app.removed)
	}
	app.position = 0
	if status, _, body := putLink(t, server, link, "abc"); status != http.StatusCreated {
		t.Fatalf("after the busy line = %d %s", status, body)
	}
}

// Review finding 2: an attached file whose fetch fails reports its host and
// the inner error; neither the result, the log line nor the error names its
// signed URL.
func TestFailedAttachedFetchLogsNoURL(t *testing.T) {
	var logged bytes.Buffer
	previous := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&logged, nil)))
	t.Cleanup(func() { slog.SetDefault(previous) })
	k := newTestKeys(t)
	st := &fakeStore{accounts: map[string]string{"user_mcp": ""}}
	h := New(Options{Background: inline, Config: testConfig, Store: st, App: &uploadApp{}, fetch: k.fetch,
		attachedHost: openAIFileHost,
		attachedClient: &http.Client{Transport: roundTrip(func(*http.Request) (*http.Response, error) {
			return nil, errors.New("connection reset by peer")
		})}})
	srv := httptest.NewServer(h)
	t.Cleanup(srv.Close)
	session := connect(t, srv.URL+"/mcp", k.mcpToken(t, nil))
	const signed = "https://files.oaiusercontent.com/file-9?se=2026-12-02&sig=SIGNATURE"
	res := callTool(t, session, "create_upload_link", map[string]any{"workspace_id": "ws_1", "name": "a.pdf",
		"file": map[string]any{"download_url": signed, "file_id": "file-9"}})
	if !res.IsError || strings.Contains(resultText(res), "SIGNATURE") {
		t.Fatalf("result = %s", resultText(res))
	}
	if text := logged.String(); strings.Contains(text, "SIGNATURE") || strings.Contains(text, "file-9") ||
		!strings.Contains(text, "fetch attached file from files.oaiusercontent.com: connection reset by peer") {
		t.Fatalf("log = %s", text)
	}
}

type roundTrip func(*http.Request) (*http.Response, error)

func (f roundTrip) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

// Epo 2026-12-02 ("surely agent cna provide the length if the file exist
// locally"): an audio file's duration_seconds reaches the ticket's check and
// the upload as the browser's length does; it goes with a file's link only.
func TestAudioUploadsCarryTheirDuration(t *testing.T) {
	app := &uploadApp{}
	server, session := uploadHandler(t, app, &fakeStore{accounts: map[string]string{"user_mcp": ""}})
	res := callTool(t, session, "create_upload_link", map[string]any{"workspace_id": "ws_1", "name": "talk.mp3",
		"size_bytes": 3, "content_type": "audio/mpeg", "duration_seconds": 95})
	var out uploadOut
	if res.IsError || json.Unmarshal([]byte(resultText(res)), &out) != nil || out.URL == "" {
		t.Fatalf("link = %s", resultText(res))
	}
	if app.checked["durationSeconds"] != float64(95) {
		t.Fatalf("checked %+v", app.checked)
	}
	link, _ := url.Parse(out.URL)
	if status, _, body := putLink(t, server, link.Path, "abc"); status != http.StatusCreated || app.metadata["durationSeconds"] != float64(95) {
		t.Fatalf("PUT = %d %s, metadata %+v", status, body, app.metadata)
	}
	res = callTool(t, session, "create_upload_link", map[string]any{"material_id": "mat_1", "name": "clip.mp3",
		"size_bytes": 3, "content_type": "audio/mpeg", "duration_seconds": 5})
	if !res.IsError || !strings.Contains(resultText(res), "duration_seconds goes with a link") {
		t.Fatalf("a clip's duration = %s", resultText(res))
	}
}
