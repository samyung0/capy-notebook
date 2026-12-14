package mcpserver

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"image"
	"image/color"
	"image/png"
	"io"
	"log/slog"
	"net"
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
// reaches them, and a bucket: the create's check and the create, which
// answers a link to the bucket, the bucket's PUT, then the complete or the
// cancel. wait makes the create answer upload_wait; refuse makes the
// "create" or the "complete" refuse, and bucketFails the bucket's PUT fail.
type uploadApp struct {
	patch       map[string]any
	patched     string
	mu          sync.Mutex
	bucket      string
	checks      int
	checked     map[string]any
	metadata    map[string]any
	file        string
	fileType    string
	fileLength  int64
	wait        time.Duration
	refuse      string
	bucketFails bool
	cancels     int
	removed     []string
}

// newUploadApp starts the app's bucket.
func newUploadApp(t *testing.T) *uploadApp {
	a := &uploadApp{}
	bucket := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, err := io.ReadAll(r.Body)
		a.mu.Lock()
		defer a.mu.Unlock()
		if err != nil || a.bucketFails || r.Method != http.MethodPut || r.URL.Path != "/incoming/up_1/blob" {
			http.Error(w, "bucket failed", http.StatusInternalServerError)
			return
		}
		a.file, a.fileType, a.fileLength = string(body), r.Header.Get("Content-Type"), r.ContentLength
	}))
	t.Cleanup(bucket.Close)
	a.bucket = bucket.URL
	return a
}

func (a *uploadApp) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	a.mu.Lock()
	defer a.mu.Unlock()
	switch r.URL.Path {
	case "/api/workspaces/ws_1", "/api/item-banks/b_1", "/api/materials/mat_1/metadata":
		if r.Method != http.MethodPatch {
			http.NotFound(w, r)
			return
		}
		a.patched = r.URL.Path
		_ = json.NewDecoder(r.Body).Decode(&a.patch)
		w.WriteHeader(http.StatusOK)
	case "/api/workspaces/ws_1/cover-uploads/up_1/complete", "/api/item-banks/b_1/cover-uploads/up_1/complete", "/api/materials/mat_1/cover-uploads/up_1/complete":
		w.WriteHeader(http.StatusCreated)
		_ = json.NewEncoder(w).Encode(map[string]string{"assetId": "asset_1", "name": "art.webp"})
	case "/api/workspaces/ws_1/sources/uploads", "/api/workspaces/ws_1/cover-uploads", "/api/item-banks/b_1/cover-uploads", "/api/materials/mat_1/cover-uploads":
		if r.URL.Query().Get("check") == "1" {
			a.checks++
			_ = json.NewDecoder(r.Body).Decode(&a.checked)
			w.WriteHeader(http.StatusNoContent)
			return
		}
		_ = json.NewDecoder(r.Body).Decode(&a.metadata)
		switch {
		case a.wait > 0:
			w.Header().Set("Retry-After", strconv.Itoa(int(a.wait.Seconds()+0.999)))
			w.WriteHeader(http.StatusTooManyRequests)
			_ = json.NewEncoder(w).Encode(map[string]any{"detail": "send this upload again after waitMs",
				"errors": []any{map[string]any{"message": "upload_wait", "value": map[string]any{"waitMs": a.wait.Milliseconds()}}}})
		case a.refuse == "create":
			http.Error(w, `{"code":"invalid_input","message":"topic gone"}`, http.StatusUnprocessableEntity)
		default:
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(map[string]any{"uploadId": "up_1", "url": a.bucket + "/incoming/up_1/blob",
				"method": "PUT", "headers": map[string]string{"Content-Type": a.metadata["contentType"].(string)}})
		}
	case "/api/workspaces/ws_1/sources/uploads/up_1/complete":
		if a.refuse == "complete" {
			http.Error(w, `{"code":"invalid_input","message":"not a PDF"}`, http.StatusUnprocessableEntity)
			return
		}
		w.WriteHeader(http.StatusCreated)
		_ = json.NewEncoder(w).Encode(map[string]any{"id": "f_new", "name": a.metadata["name"], "status": "processing"})
	case "/api/workspaces/ws_1/sources/uploads/up_1":
		a.cancels++
		w.WriteHeader(http.StatusNoContent)
	default:
		if batch, ok := strings.CutPrefix(r.URL.Path, "/api/workspaces/ws_1/sources/batches/"); ok {
			a.removed = append(a.removed, strings.TrimSuffix(batch, "/removed"))
			w.WriteHeader(http.StatusNoContent)
			return
		}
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
	app := newUploadApp(t)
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
		app.fileLength != int64(len("%PDF-1.4 attached")) ||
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
// over a real connection, whose deadlines the upload route sets.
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
// answer's status, Retry-After and body; a body that is no *strings.Reader
// goes chunked, with no Content-Length.
func putLink(t *testing.T, server, path string, body io.Reader) (int, string, string) {
	t.Helper()
	req, err := http.NewRequest(http.MethodPut, server+path, body)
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

// Review findings 7, 10 and 11, on the direct upload: a refused PUT logs no
// row; a refused create, a failed bucket PUT (its upload cancelled) or a body
// that breaks off leaves the link usable, a complete spends it; a link the
// process no longer holds (a restart) answers 404 asking for a new one. The
// bucket takes a known length alone, so a chunked PUT is refused.
func TestUploadLinkSpentOnlyByTheComplete(t *testing.T) {
	app := newUploadApp(t)
	app.refuse = "create"
	st := &fakeStore{accounts: map[string]string{"user_mcp": ""}}
	server, session := uploadHandler(t, app, st)

	link := mintLink(t, session)
	minted := len(st.writes)
	if status, _, body := putLink(t, server, link, io.NopCloser(strings.NewReader("abc"))); status != http.StatusLengthRequired ||
		!strings.Contains(body, "length_required") {
		t.Fatalf("chunked = %d %s", status, body)
	}
	if status, _, body := putLink(t, server, link, strings.NewReader("abc")); status != http.StatusUnprocessableEntity ||
		!strings.Contains(body, "topic gone") {
		t.Fatalf("refused create = %d %s", status, body)
	}
	if len(st.writes) != minted {
		t.Fatalf("a refused PUT logged %+v", st.writes[minted:])
	}
	app.refuse, app.bucketFails = "", true
	if status, _, body := putLink(t, server, link, strings.NewReader("abc")); status != http.StatusBadGateway ||
		!strings.Contains(body, "upload_failed") || app.cancels != 1 {
		t.Fatalf("failed bucket PUT = %d %s, cancels %d", status, body, app.cancels)
	}
	app.bucketFails = false
	if status, body := cutPut(t, server, link); status != http.StatusBadRequest || !strings.Contains(body, "body_incomplete") ||
		app.cancels != 2 {
		t.Fatalf("broken-off body = %d %s, cancels %d", status, body, app.cancels)
	}
	app.refuse = "complete"
	if status, _, body := putLink(t, server, link, strings.NewReader("abc")); status != http.StatusUnprocessableEntity ||
		!strings.Contains(body, "not a PDF") || app.file != "abc" || app.fileType != "text/plain" || app.fileLength != 3 {
		t.Fatalf("refused complete = %d %s, bucket %q %q %d", status, body, app.file, app.fileType, app.fileLength)
	}
	if status, _, body := putLink(t, server, link, strings.NewReader("abc")); status != http.StatusGone || !strings.Contains(body, "link_used") {
		t.Fatalf("after its complete = %d %s", status, body)
	}

	app.refuse = ""
	forgotten := mintLink(t, session)
	restarted, _ := uploadHandler(t, app, st)
	if status, _, body := putLink(t, restarted, forgotten, strings.NewReader("abc")); status != http.StatusNotFound ||
		!strings.Contains(body, "ask for a new one with create_upload_link") {
		t.Fatalf("forgotten link = %d %s", status, body)
	}
	if status, _, body := putLink(t, server, forgotten, strings.NewReader("abc")); status != http.StatusCreated {
		t.Fatalf("held link = %d %s", status, body)
	}
}

// cutPut PUTs two of a link's three bytes and closes its side of the
// connection, then reads the answer.
func cutPut(t *testing.T, server, path string) (int, string) {
	t.Helper()
	conn, err := net.Dial("tcp", strings.TrimPrefix(server, "http://"))
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	if _, err := io.WriteString(conn, "PUT "+path+" HTTP/1.1\r\nHost: mcp\r\nContent-Length: 3\r\n\r\nab"); err != nil {
		t.Fatal(err)
	}
	_ = conn.(*net.TCPConn).CloseWrite()
	resp, err := http.ReadResponse(bufio.NewReader(conn), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	answer, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, string(answer)
}

// §5 row 19: a create the user's upload rate class puts off answers the PUT
// 503 with its wait as Retry-After, its batch's file counted removed so it
// notifies nothing, and the link stays usable.
func TestUploadWaitAnswers503(t *testing.T) {
	app := newUploadApp(t)
	app.wait = 2500 * time.Millisecond
	st := &fakeStore{accounts: map[string]string{"user_mcp": ""}}
	server, session := uploadHandler(t, app, st)
	link := mintLink(t, session)
	status, retry, body := putLink(t, server, link, strings.NewReader("abc"))
	if status != http.StatusServiceUnavailable || retry != "3" || !strings.Contains(body, "upload_wait") ||
		len(app.removed) != 1 || app.removed[0] != app.metadata["batchId"] {
		t.Fatalf("put off = %d %q %s, removed %v", status, retry, body, app.removed)
	}
	app.wait = 0
	if status, _, body := putLink(t, server, link, strings.NewReader("abc")); status != http.StatusCreated || app.file != "abc" {
		t.Fatalf("after the wait = %d %s", status, body)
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
	h := New(Options{Background: inline, Config: testConfig, Store: st, App: newUploadApp(t), fetch: k.fetch,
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
// locally"): an audio file's duration_seconds reaches the create's check and
// the create as the browser's length does; it goes with a file's link only.
func TestAudioUploadsCarryTheirDuration(t *testing.T) {
	app := newUploadApp(t)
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
	if status, _, body := putLink(t, server, link.Path, strings.NewReader("abc")); status != http.StatusCreated || app.metadata["durationSeconds"] != float64(95) {
		t.Fatalf("PUT = %d %s, metadata %+v", status, body, app.metadata)
	}
	res = callTool(t, session, "create_upload_link", map[string]any{"material_id": "mat_1", "name": "clip.mp3",
		"size_bytes": 3, "content_type": "audio/mpeg", "duration_seconds": 5})
	if !res.IsError || !strings.Contains(resultText(res), "duration_seconds goes with a link") {
		t.Fatalf("a clip's duration = %s", resultText(res))
	}
}

// Only a note places an audio clip over MCP (Epo 2026-12-05, "Place it in
// notes"), so a quiz's audio upload is refused before the app's check runs;
// a note's goes on to it.
func TestAudioClipsGoToNotes(t *testing.T) {
	for kind, refused := range map[string]bool{"note": false, "quiz": true} {
		_, session := uploadHandler(t, newUploadApp(t), &fakeStore{accounts: map[string]string{"user_mcp": ""}, placeKind: kind})
		res := callTool(t, session, "create_upload_link", map[string]any{"material_id": "mat_1", "name": "clip.mp3",
			"size_bytes": 3, "content_type": "audio/mpeg"})
		if strings.Contains(resultText(res), "only a note holds an audio clip") != refused {
			t.Errorf("a %s's audio = %s", kind, resultText(res))
		}
	}
}

// pngSquare is a side × side PNG of one colour.
func pngSquare(t *testing.T, side int, fill color.Color) []byte {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, side, side))
	for i := 0; i < side*side; i++ {
		img.Set(i%side, i/side, fill)
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

// Epo 2026-12-14: a banner takes the image's average colour, centred, as the
// app's picker sets it; an icon past the app's 256 px icon size is shrunk to
// fit it ("shrink ourselves, do not reject"); artwork past the app's limits or
// that Go cannot decode is refused with the app's refusals.
func TestArtworkUpload(t *testing.T) {
	art := pngSquare(t, 8, color.RGBA{0x2a, 0x78, 0xd6, 0xff})
	for _, tc := range []struct{ art, field, id, path string }{
		{"cover", "workspace_id", "ws_1", "/api/workspaces/ws_1"},
		{"icon", "workspace_id", "ws_1", "/api/workspaces/ws_1"},
		{"cover", "material_id", "mat_1", "/api/materials/mat_1/metadata"},
		{"cover", "bank_id", "b_1", "/api/item-banks/b_1"},
	} {
		t.Run(tc.field+tc.art, func(t *testing.T) {
			app := newUploadApp(t)
			server, session := uploadHandler(t, app, &fakeStore{accounts: map[string]string{"user_mcp": ""}, placeKind: "quiz"})
			res := callTool(t, session, "create_upload_link", map[string]any{tc.field: tc.id, "artwork": tc.art, "name": "art.png", "size_bytes": len(art), "content_type": "image/png"})
			var out uploadOut
			if res.IsError || json.Unmarshal([]byte(resultText(res)), &out) != nil || out.URL == "" {
				t.Fatalf("link = %s", resultText(res))
			}
			link, _ := url.Parse(out.URL)
			code, _, body := putLink(t, server, link.Path, bytes.NewReader(art))
			app.mu.Lock()
			defer app.mu.Unlock()
			if code != http.StatusCreated || app.patched != tc.path || app.metadata["purpose"] != "cover" || app.checked["purpose"] != "cover" {
				t.Fatalf("PUT %d %s, patch %s", code, body, app.patched)
			}
			if tc.art == "icon" {
				if app.patch["iconAsset"] != "asset_1" {
					t.Fatal(app.patch)
				}
			} else if cover, ok := app.patch["cover"].(map[string]any); !ok || cover["asset"] != "asset_1" || cover["style"] != "image" ||
				cover["color"] != "#2a78d6" || cover["x"] != 0.5 || cover["y"] != 0.5 {
				t.Fatal(app.patch)
			}
		})
	}
	// An icon past 256 px is stored shrunk to fit it, as a JPEG when opaque
	// and a PNG keeping its transparency, named, typed and charged as stored.
	for _, tc := range []struct {
		clear       bool
		name, ctype string
	}{{false, "logo.jpg", "image/jpeg"}, {true, "logo.png", "image/png"}} {
		t.Run("icon past 256 px as "+tc.ctype, func(t *testing.T) {
			// 512x256, its left half transparent when clear.
			wide := image.NewNRGBA(image.Rect(0, 0, 512, 256))
			for i := range 512 * 256 {
				if !tc.clear || i%512 >= 256 {
					wide.Set(i%512, i/512, color.NRGBA{0x2a, 0x78, 0xd6, 0xff})
				}
			}
			var big bytes.Buffer
			if err := png.Encode(&big, wide); err != nil {
				t.Fatal(err)
			}
			app, code, body := putArtwork(t, "icon", "logo.png", "image/png", big.Bytes())
			app.mu.Lock()
			defer app.mu.Unlock()
			stored, format, err := image.Decode(strings.NewReader(app.file))
			if code != http.StatusCreated || err != nil || "image/"+format != tc.ctype || stored.Bounds().Dx() != 256 || stored.Bounds().Dy() != 128 ||
				app.fileType != tc.ctype || app.metadata["name"] != tc.name || app.metadata["contentType"] != tc.ctype ||
				app.metadata["sizeBytes"] != float64(len(app.file)) || app.fileLength != int64(len(app.file)) || app.patch["iconAsset"] != "asset_1" {
				t.Fatalf("PUT %d %s; stored %v %s, type %s, metadata %+v, patch %+v", code, body, err, format, app.fileType, app.metadata, app.patch)
			}
			if _, _, _, a := stored.At(10, 64).RGBA(); tc.clear && a != 0 {
				t.Fatalf("the transparent half has alpha %d", a)
			}
		})
	}
	// Past the app's limits, the header refuses before any decode; pixels Go
	// cannot decode (an animated WebP) get the app's unreadable refusal.
	t.Run("refusals", func(t *testing.T) {
		var tall bytes.Buffer
		if err := png.Encode(&tall, image.NewNRGBA(image.Rect(0, 0, 1, 2401))); err != nil {
			t.Fatal(err)
		}
		// RIFF WEBP holding only a VP8X header, animation flagged, 4x4.
		animated := []byte("RIFF\x24\x00\x00\x00WEBPVP8X\x0a\x00\x00\x00\x02\x00\x00\x00\x03\x00\x00\x03\x00\x00" +
			"ANIM\x06\x00\x00\x00\x00\x00\x00\x00\x00\x00")
		for _, tc := range []struct {
			art, ctype, want string
			data             []byte
		}{
			{"icon", "image/png", "the image is 1x2401; each side may be at most 2400 px", tall.Bytes()},
			{"cover", "image/webp", "the image is not a PNG, JPEG, GIF or WebP whose size can be read", animated},
		} {
			app, code, body := putArtwork(t, tc.art, "art", tc.ctype, tc.data)
			app.mu.Lock()
			if code != http.StatusUnprocessableEntity || !strings.Contains(body, tc.want) || app.metadata != nil {
				t.Errorf("%s %s: PUT %d %s, create %+v", tc.art, tc.ctype, code, body, app.metadata)
			}
			app.mu.Unlock()
		}
	})
}

// putArtwork makes a workspace artwork link for data and PUTs it.
func putArtwork(t *testing.T, art, name, contentType string, data []byte) (*uploadApp, int, string) {
	t.Helper()
	app := newUploadApp(t)
	server, session := uploadHandler(t, app, &fakeStore{accounts: map[string]string{"user_mcp": ""}})
	res := callTool(t, session, "create_upload_link", map[string]any{"workspace_id": "ws_1", "artwork": art, "name": name, "size_bytes": len(data), "content_type": contentType})
	var out uploadOut
	if res.IsError || json.Unmarshal([]byte(resultText(res)), &out) != nil {
		t.Fatalf("link = %s", resultText(res))
	}
	link, _ := url.Parse(out.URL)
	code, _, body := putLink(t, server, link.Path, bytes.NewReader(data))
	return app, code, body
}
