package mcpserver

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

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
// the metadata and the file part as the real route does.
type uploadApp struct {
	mu       sync.Mutex
	checks   int
	metadata map[string]any
	file     string
	fileType string
}

func (a *uploadApp) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	a.mu.Lock()
	defer a.mu.Unlock()
	switch r.URL.Path {
	case "/api/workspaces/ws_1/sources/uploads/tickets":
		if r.URL.Query().Get("check") == "1" {
			a.checks++
			w.WriteHeader(http.StatusNoContent)
			return
		}
		w.WriteHeader(http.StatusCreated)
		_ = json.NewEncoder(w).Encode(map[string]any{"ticketId": "utk_1", "position": 0})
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
		file, _ := form.NextPart()
		body, _ := io.ReadAll(file)
		a.file, a.fileType = string(body), file.Header.Get("Content-Type")
		w.WriteHeader(http.StatusCreated)
		_ = json.NewEncoder(w).Encode(map[string]any{"id": "f_new", "name": a.metadata["name"], "status": "processing"})
	default:
		http.NotFound(w, r)
	}
}

// D19: a file a ChatGPT user attached is fetched from the file host alone
// and uploaded in the call, its row settled as an upload; a URL off the host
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
	h := New(Options{Config: testConfig, Store: st, App: app, fetch: k.fetch,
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
	if last.call.Tool != "create_upload_link" || last.settled == nil || last.settled.Operation != "upload" ||
		last.settled.Item != (store.MCPItem{Kind: store.MCPItemFile, ID: "f_new"}) || last.settled.WorkspaceID != "ws_1" {
		t.Fatalf("activity = %+v", last)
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
