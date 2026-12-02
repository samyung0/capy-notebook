package mcpserver

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"mime/multipart"
	"net/http"
	"net/textproto"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/samyung0/capy-notebook/server/internal/obs"
	"github.com/samyung0/capy-notebook/server/internal/ratelimit"
	"github.com/samyung0/capy-notebook/server/internal/sourceupload"
	"github.com/samyung0/capy-notebook/server/internal/store"
)

// Uploads (todo-mcp.md §5 row 19, D19). create_upload_link runs the app's
// ticket route as a check (?check=1: destination, name, type, size, the
// user's storage and credits) and mints a link good for 15 minutes; the
// client PUTs the bytes to /ul/{token} on the MCP host, which takes the
// app's ticket then, waits for its turn in the upload line while the request
// is held, and runs the app's upload route with the bytes as its file part.
// The ticket is taken at the PUT, not at the mint: a ticket's turn passes in
// 30 s (upload_queue.go), far inside the link's 15 minutes. ChatGPT's
// openai/fileParams hands a file the user attached as a download URL on
// OpenAI's file host, which the tool fetches into the same steps at once.

// uploadLinkLifetime is how long an upload link may be used.
const uploadLinkLifetime = 15 * time.Minute

// turnWait bounds how long an upload waits for its turn in the upload line;
// past it the PUT answers 503 with turnRetry as Retry-After, and the link
// stays usable. A variable so a test can wait less.
var turnWait = 20 * time.Second

const turnRetry = 10 * time.Second

// attachedFetchBound bounds an attached file's fetch and upload: the app's
// longest upload body deadline (uploadBodyDeadline) plus the turn's wait.
var attachedFetchBound = 5*time.Minute + turnWait

// uploadLink is a link create_upload_link minted: what its PUT must send and
// where it goes. Its id is the minting call's id.
type uploadLink struct {
	call store.MCPCallRef
	dest uploadDest
	// expires is the link's expiry; busy is set while a PUT runs, and spent
	// once the upload route read a PUT's file bytes.
	expires     time.Time
	busy, spent bool
	// attempts counts PUTs that took a ticket: each opens its own batch, so
	// one given up in line notifies nothing.
	attempts int
}

// uploadDest is an upload's destination and the claim its bytes must match.
type uploadDest struct {
	// workspaceID is "" for the user's files outside workspaces; materialID
	// names the note or quiz an asset goes in.
	workspaceID, topicID, materialID string
	name, contentType                string
	size                             int64
	// duration is an audio file's length in seconds, which the agent
	// measured from its local copy (Epo 2026-12-02), as the browser reads
	// it; 0 when not given.
	duration int
	// place is the workspace the activity names: the destination's, or the
	// material's.
	place string
}

// asset reports whether the upload is an image or audio clip of a material.
func (d uploadDest) asset() bool { return d.materialID != "" }

// paths are the app's ticket and upload routes for the destination.
func (d uploadDest) paths() (ticket, upload string) {
	switch {
	case d.asset():
		return pathOf("materials", d.materialID, "editor-assets", "uploads", "tickets"),
			pathOf("materials", d.materialID, "editor-assets", "uploads")
	case d.workspaceID == "":
		return "/api/sources/uploads/tickets", "/api/sources/uploads"
	}
	return pathOf("workspaces", d.workspaceID, "sources", "uploads", "tickets"),
		pathOf("workspaces", d.workspaceID, "sources", "uploads")
}

// metadata is the upload's metadata as the app's routes take it: an asset's
// purpose follows its type; a source is one file of a batch of one, whose
// kind and parse mode the app infers from the name.
func (d uploadDest) metadata(batch string) map[string]any {
	if d.asset() {
		purpose := "image"
		if strings.HasPrefix(d.contentType, "audio/") {
			purpose = "audio"
		}
		return map[string]any{"name": d.name, "purpose": purpose, "sizeBytes": d.size, "contentType": d.contentType}
	}
	meta := map[string]any{"name": d.name, "sizeBytes": d.size, "contentType": d.contentType,
		"batchId": batch, "batchTotal": 1}
	if d.topicID != "" {
		meta["topicId"] = d.topicID
	}
	if d.duration > 0 {
		meta["durationSeconds"] = d.duration
	}
	return meta
}

// uploadLinks holds the links minted and not yet expired. They live in this
// process, as the upload line does (upload_queue.go): the gateway is one
// process, and a restart forgets them, so their PUT answers 404 asking for a
// new link.
type uploadLinks struct {
	mu     sync.Mutex
	links  map[string]*uploadLink
	secret []byte
	origin string
	now    func() time.Time
}

func (u *uploadLinks) mac(id, userID, connectionID, expiry string) string {
	sum := hmac.New(sha256.New, u.secret)
	sum.Write([]byte("mcp-ul:v1:" + id + ":" + userID + ":" + connectionID + ":" + expiry))
	return base64.RawURLEncoding.EncodeToString(sum.Sum(nil))
}

// mint keeps link and returns its URL, /ul/{call}.{connection}.{expiry}.{mac},
// the MAC an HMAC-SHA256 over the call, user, connection and expiry under
// MCP_LINK_SECRET.
func (u *uploadLinks) mint(link *uploadLink) string {
	now := u.now()
	link.expires = now.Add(uploadLinkLifetime).Truncate(time.Second)
	expiry := strconv.FormatInt(link.expires.Unix(), 10)
	u.mu.Lock()
	for id, old := range u.links {
		if !now.Before(old.expires) {
			delete(u.links, id)
		}
	}
	u.links[link.call.CallID] = link
	u.mu.Unlock()
	token := link.call.CallID + "." + link.call.ConnectionID + "." + expiry + "." +
		u.mac(link.call.CallID, link.call.UserID, link.call.ConnectionID, expiry)
	return u.origin + "/ul/" + token
}

var (
	errUploadLinkUsed = errors.New("upload link used")
	errUploadLinkBusy = errors.New("upload link busy")
)

// claim checks a token's signature and expiry and marks its link busy for
// one PUT; release frees it again, spend uses it up.
func (u *uploadLinks) claim(token string) (*uploadLink, error) {
	parts := strings.Split(token, ".")
	if len(parts) != 4 {
		return nil, errLinkInvalid
	}
	u.mu.Lock()
	defer u.mu.Unlock()
	link := u.links[parts[0]]
	if link == nil || link.call.ConnectionID != parts[1] ||
		!hmac.Equal([]byte(parts[3]), []byte(u.mac(parts[0], link.call.UserID, parts[1], parts[2]))) {
		return nil, errLinkInvalid
	}
	switch {
	case !u.now().Before(link.expires):
		return nil, errLinkExpired
	case link.spent:
		return nil, errUploadLinkUsed
	case link.busy:
		return nil, errUploadLinkBusy
	}
	link.busy = true
	link.attempts++
	return link, nil
}

func (u *uploadLinks) release(link *uploadLink, spent bool) {
	u.mu.Lock()
	link.busy, link.spent = false, spent
	u.mu.Unlock()
}

type uploadIn struct {
	WorkspaceID string        `json:"workspace_id,omitempty"`
	TopicID     string        `json:"topic_id,omitempty"`
	MaterialID  string        `json:"material_id,omitempty"`
	Name        string        `json:"name"`
	SizeBytes   int64         `json:"size_bytes,omitempty"`
	ContentType string        `json:"content_type,omitempty"`
	Duration    int           `json:"duration_seconds,omitempty"`
	File        *attachedFile `json:"file,omitempty"`
}

// attachedFile is a file a ChatGPT user attached (openai/fileParams).
type attachedFile struct {
	DownloadURL string `json:"download_url"`
	FileID      string `json:"file_id"`
	MimeType    string `json:"mime_type,omitempty"`
	FileName    string `json:"file_name,omitempty"`
}

// aim is where the upload goes: the workspace, or a material's (its item).
func (in uploadIn) aim(ctx context.Context, s Store) store.MCPWrite {
	if in.MaterialID != "" {
		return aimAt(ctx, s, store.MCPItem{Kind: store.MCPItemMaterial, ID: in.MaterialID})
	}
	if in.WorkspaceID == "none" {
		return store.MCPWrite{}
	}
	return store.MCPWrite{WorkspaceID: in.WorkspaceID}
}

type uploadOut struct {
	// A link's: PUT the bytes to url before expires_at, as curl shows.
	URL       string     `json:"url,omitempty"`
	Method    string     `json:"method,omitempty"`
	Curl      string     `json:"curl,omitempty"`
	ExpiresAt *time.Time `json:"expires_at,omitempty"`
	// An attached file's, uploaded in the call: the new file or asset.
	Uploaded *uploaded `json:"uploaded,omitempty"`
}

// uploaded is what an upload made, as the PUT answers it too.
type uploaded struct {
	Type   string `json:"type" jsonschema:"file, or asset for an image or audio clip of a note or quiz"`
	ID     string `json:"id"`
	Name   string `json:"name"`
	Status string `json:"status,omitempty" jsonschema:"A file's processing status; list_files follows it"`
}

// createUploadLink checks the upload with the app's ticket route, then mints
// its link, or uploads an attached file at once.
func (t *tools) createUploadLink(ctx context.Context, c *call, in uploadIn) (uploadOut, error) {
	dest, err := t.uploadDest(ctx, c, in)
	if err != nil {
		return uploadOut{}, err
	}
	var resp *http.Response
	if in.File != nil {
		ctx, cancel := context.WithTimeout(ctx, attachedFetchBound)
		defer cancel()
		if resp, err = t.fetchAttached(ctx, in.File); err != nil {
			return uploadOut{}, err
		}
		defer resp.Body.Close()
		if dest.size != 0 && dest.size != resp.ContentLength {
			return uploadOut{}, refusal("size_bytes differs from the attached file's size")
		}
		dest.size = resp.ContentLength
		if dest.contentType == "" {
			dest.contentType = mediaType(in.File.MimeType, resp.Header.Get("Content-Type"))
		}
		if dest.contentType == "" {
			return uploadOut{}, refusal("give content_type: the attached file names no media type")
		}
		if audio(dest) && !dest.asset() {
			return uploadOut{}, refusal("an audio file attached in the chat cannot be uploaded: Capy needs its " +
				"length, which only a local copy gives (create_upload_link with duration_seconds, then a PUT of " +
				"the bytes)")
		}
	}
	if dest.asset() && !strings.HasPrefix(dest.contentType, "image/") && !strings.HasPrefix(dest.contentType, "audio/") {
		return uploadOut{}, refusal("a note's or quiz's upload is an image or an audio clip")
	}
	ticket, _ := dest.paths()
	if err := t.send(ctx, c, http.MethodPost, ticket, url.Values{"check": {"1"}}, dest.metadata(c.callID), nil); err != nil {
		return uploadOut{}, err
	}
	if resp != nil {
		made, _, err := t.upload(ratelimit.WithBaseTaken(ctx), c.userID, dest, c.callID, resp.Body, detached{})
		if err != nil {
			return uploadOut{}, err
		}
		c.wrote("upload", dest.place, made.item())
		return uploadOut{Uploaded: &made}, nil
	}
	var item store.MCPItem
	if dest.asset() {
		item = store.MCPItem{Kind: store.MCPItemMaterial, ID: dest.materialID}
	}
	link := &uploadLink{call: c.ref(), dest: dest}
	location := t.ul.mint(link)
	c.wrote("create_upload_link", dest.place, item)
	return uploadOut{URL: location, Method: http.MethodPut, ExpiresAt: &link.expires,
		Curl: "curl --fail-with-body -T " + shellQuote(dest.name) + " " + shellQuote(location)}, nil
}

// uploadDest checks the arguments' shape; the app's routes check the rest.
func (t *tools) uploadDest(ctx context.Context, c *call, in uploadIn) (uploadDest, error) {
	dest := uploadDest{materialID: in.MaterialID, topicID: in.TopicID, name: in.Name, size: in.SizeBytes,
		contentType: in.ContentType}
	switch {
	case (in.WorkspaceID == "") == (in.MaterialID == ""):
		return dest, refusal(`give workspace_id (or "none") for a file, or material_id for an image or audio clip of a note or quiz`)
	case in.MaterialID != "" && in.TopicID != "":
		return dest, refusal("topic_id goes with workspace_id")
	case in.File == nil && (in.SizeBytes == 0 || in.ContentType == ""):
		return dest, refusal("size_bytes and content_type describe the bytes the PUT sends: give both, or attach the file as file")
	case in.Duration != 0 && (in.MaterialID != "" || in.File != nil):
		return dest, refusal("duration_seconds goes with a link for an audio file in a workspace or outside workspaces")
	}
	dest.duration = in.Duration
	if in.WorkspaceID != "none" {
		dest.workspaceID, dest.place = in.WorkspaceID, in.WorkspaceID
	}
	if dest.asset() {
		place, err := t.store.MCPItemPlace(ctx, store.MCPItem{Kind: store.MCPItemMaterial, ID: in.MaterialID})
		if errors.Is(err, store.ErrNotFound) {
			return dest, refusal("not found or not allowed")
		}
		if err != nil {
			return dest, err
		}
		dest.place = place.WorkspaceID
	}
	if dest.contentType != "" {
		dest.contentType = mediaType(dest.contentType)
		if dest.contentType == "" {
			return dest, refusal("content_type is not a media type")
		}
	}
	return dest, nil
}

// audio says whether dest is an audio file: its type, or the kind its name
// gives, as the app infers it.
func audio(dest uploadDest) bool {
	return strings.HasPrefix(dest.contentType, "audio/") || sourceupload.KindFromName(dest.name) == string(store.FileAudio)
}

// mediaType is the first of values that parses as a media type, without its
// parameters, or "".
func mediaType(values ...string) string {
	for _, value := range values {
		if parsed, _, err := mime.ParseMediaType(value); err == nil && !strings.ContainsAny(value, "\r\n") {
			return parsed
		}
	}
	return ""
}

func (u uploaded) item() store.MCPItem {
	if u.Type == "asset" {
		return store.MCPItem{Kind: store.MCPItemAsset, ID: u.ID}
	}
	return store.MCPItem{Kind: store.MCPItemFile, ID: u.ID}
}

// errTurnWait is an upload whose turn did not come within turnWait.
var errTurnWait = refusal("the upload line is busy: send it again shortly")

// upload takes the app's ticket for dest as userID, waits for its turn, and
// runs the upload route with body as the file part. conn is the connection
// the body arrives on (the PUT's), whose read deadlines the route sets, or
// detached for a body the gateway fetched. A source upload's batch is
// batch, its own per attempt. The ticket takes one request of the user's
// general allowance unless ctx says it was taken; the rest take none. read
// reports whether the route read any of the file's bytes: before that,
// nothing of this upload can have been stored.
func (t *tools) upload(ctx context.Context, userID string, dest uploadDest, batch string, body io.Reader, conn http.ResponseWriter) (made uploaded, read bool, err error) {
	ticketPath, uploadPath := dest.paths()
	var turn struct {
		TicketID string `json:"ticketId"`
		Position int    `json:"position"`
	}
	if err := t.serve(ctx, userID, http.MethodPost, ticketPath, nil, dest.metadata(batch), &turn); err != nil {
		return uploaded{}, false, err
	}
	ctx = ratelimit.WithBaseTaken(ctx)
	deadline := time.Now().Add(turnWait)
	for turn.Position > 0 {
		if !time.Now().Before(deadline) {
			// Given up as removed: its batch notifies nothing.
			if err := t.serve(context.WithoutCancel(ctx), userID, http.MethodDelete, pathOf("uploads", "tickets", turn.TicketID),
				url.Values{"reason": {"removed"}}, nil, nil); err != nil {
				obs.Log(ctx).Warn("mcp upload ticket cancel", "error", err)
			}
			return uploaded{}, false, errTurnWait
		}
		poll, cancel := context.WithDeadline(ctx, deadline)
		err := t.serve(poll, userID, http.MethodGet, pathOf("uploads", "tickets", turn.TicketID),
			url.Values{"position": {strconv.Itoa(turn.Position)}}, nil, &turn)
		cancel()
		if err != nil {
			return uploaded{}, false, err
		}
	}
	// The metadata part, then the bytes as the file part, streamed. Counted
	// on the route's side of the pipe: a pipe write returns once the route
	// has read all of it, so when the file part's header is written, the
	// route has read head bytes, and any byte past them is the file's.
	pr, pw := io.Pipe()
	written := &countingWriter{w: pw}
	form := multipart.NewWriter(written)
	head := int64(-1)
	done := make(chan struct{})
	go func() {
		defer close(done)
		pw.CloseWithError(writeUploadForm(form, dest, batch, body, func() { head = written.n }))
	}()
	routeRead := &countingReader{r: pr}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, uploadPath+"?"+url.Values{"ticket": {turn.TicketID}}.Encode(), routeRead)
	if err != nil {
		pr.CloseWithError(io.ErrClosedPipe)
		<-done
		return uploaded{}, false, err
	}
	req.Header.Set("Content-Type", form.FormDataContentType())
	rec := t.dispatch(ctx, userID, req, conn)
	// A route that stopped reading leaves the writer blocked on the pipe.
	pr.CloseWithError(io.ErrClosedPipe)
	<-done
	read = head >= 0 && routeRead.n > head
	if rec.status >= http.StatusBadRequest {
		return uploaded{}, read, newRouteErr(rec)
	}
	if err := json.Unmarshal(rec.body.Bytes(), &made); err != nil {
		return uploaded{}, read, err
	}
	made.Type = "file"
	if dest.asset() {
		made.Type = "asset"
	}
	return made, read, nil
}

// writeUploadForm writes the upload's multipart body, calling atFile once the
// file part's header is written, right before its bytes.
func writeUploadForm(form *multipart.Writer, dest uploadDest, batch string, body io.Reader, atFile func()) error {
	meta, err := form.CreateFormField("metadata")
	if err != nil {
		return err
	}
	if err := json.NewEncoder(meta).Encode(dest.metadata(batch)); err != nil {
		return err
	}
	header := textproto.MIMEHeader{}
	header.Set("Content-Disposition", fmt.Sprintf(`form-data; name="file"; filename=%q`, dest.name))
	header.Set("Content-Type", dest.contentType)
	file, err := form.CreatePart(header)
	if err != nil {
		return err
	}
	atFile()
	if _, err := io.Copy(file, body); err != nil {
		return err
	}
	return form.Close()
}

// fetchAttached fetches an attached file from OpenAI's file host alone,
// following no redirect, and refuses one whose size is not given.
func (t *tools) fetchAttached(ctx context.Context, f *attachedFile) (*http.Response, error) {
	target, err := url.Parse(f.DownloadURL)
	if err != nil || !t.attachedHost(target) {
		return nil, refusal("file.download_url is not a file ChatGPT attached")
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, target.String(), nil)
	if err != nil {
		return nil, err
	}
	resp, err := t.attachedClient.Do(req)
	if err != nil {
		// The URL is signed: the error names its host and the inner error
		// alone, never the URL a *url.Error quotes.
		var ue *url.Error
		if errors.As(err, &ue) {
			err = ue.Err
		}
		return nil, fmt.Errorf("fetch attached file from %s: %w", target.Host, err)
	}
	switch {
	case resp.StatusCode != http.StatusOK:
		resp.Body.Close()
		return nil, refusal(fmt.Sprintf("the attached file could not be fetched (HTTP %d)", resp.StatusCode))
	case resp.ContentLength <= 0:
		resp.Body.Close()
		return nil, refusal("the attached file's size is not given")
	}
	return resp, nil
}

// openAIFileHost is ChatGPT's file host, where an attached file's
// download_url points (unverified against a live ChatGPT; S12).
func openAIFileHost(u *url.URL) bool {
	return u.Scheme == "https" && u.Port() == "" && strings.HasSuffix(u.Hostname(), ".oaiusercontent.com")
}

// attachedClient follows no redirect: one off the file host would leave it.
var attachedClient = &http.Client{
	CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
}

// uploadRoute serves PUT /ul/{token} on the MCP host: the signature and
// expiry, the link unused, the connection live and the account unlocked,
// then the upload as its user (tools.upload), recorded in the activity under
// the minting call once it finished. Answers are JSON: 201 with what it made,
// or the refusal.
type uploadRoute struct {
	links *uploadLinks
	store Store
	tools *tools
}

func (u *uploadRoute) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPut {
		w.Header().Set("Allow", "PUT")
		writeJSON(w, http.StatusMethodNotAllowed, "method_not_allowed", "method not allowed")
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	link, err := u.links.claim(strings.TrimPrefix(r.URL.Path, "/ul/"))
	switch {
	case errors.Is(err, errLinkExpired):
		writeJSON(w, http.StatusGone, "link_expired", "This upload link has expired: ask for a new one with create_upload_link.")
		return
	case errors.Is(err, errUploadLinkUsed):
		writeJSON(w, http.StatusGone, "link_used", "This upload link was used: ask for a new one with create_upload_link.")
		return
	case errors.Is(err, errUploadLinkBusy):
		writeJSON(w, http.StatusConflict, "link_busy", "An upload to this link is running.")
		return
	case err != nil:
		// A forged token, or a link this process does not hold: minted before
		// a restart, or by another process.
		writeJSON(w, http.StatusNotFound, "not_found",
			"This upload link is not one Capy holds now (a restart forgets links): ask for a new one with create_upload_link.")
		return
	}
	spent := false
	defer func() { u.links.release(link, spent) }()
	ctx := r.Context()
	userID, err := u.store.MCPConnectionUser(ctx, link.call.ConnectionID)
	if errors.Is(err, store.ErrNotFound) || (err == nil && userID != link.call.UserID) {
		writeJSON(w, http.StatusNotFound, "not_found", "not found")
		return
	}
	if refusedConnection(w, err) {
		return
	}
	allowed, code, err := u.store.MCPAccountAllowed(ctx, link.call.UserID)
	if err != nil {
		writeJSON(w, http.StatusServiceUnavailable, "account_state_unavailable", "account state unavailable")
		return
	}
	if !allowed {
		writeJSON(w, http.StatusForbidden, code, "account unavailable")
		return
	}
	if r.ContentLength >= 0 && r.ContentLength != link.dest.size {
		writeJSON(w, http.StatusBadRequest, "size_mismatch",
			fmt.Sprintf("This link takes exactly %d bytes, its size_bytes.", link.dest.size))
		return
	}
	made, read, err := u.tools.upload(ctx, link.call.UserID, link.dest, link.call.CallID+"_"+strconv.Itoa(link.attempts), r.Body, w)
	spent = read
	u.record(ctx, link, made, err, spent)
	var route *routeErr
	switch {
	case err == nil:
		writeResult(w, http.StatusCreated, made)
	case errors.Is(err, errTurnWait):
		// The line, not the caller, is busy: 503, as §5 row 19 says.
		w.Header().Set("Retry-After", strconv.Itoa(retrySeconds(turnRetry)))
		writeJSON(w, http.StatusServiceUnavailable, "upload_line_busy", string(errTurnWait))
	case errors.As(err, &route):
		if route.retry > 0 {
			w.Header().Set("Retry-After", strconv.Itoa(retrySeconds(route.retry)))
		}
		writeJSON(w, route.status, "upload_refused", route.message)
	default:
		obs.Log(ctx).Error("mcp upload", "error", obs.ScrubText(err.Error()))
		obs.CaptureErr(ctx, err, map[string]string{"surface": store.SurfaceMCP, "tool": link.call.Tool})
		writeJSON(w, http.StatusBadGateway, "upload_failed", fmt.Sprintf("the upload failed (trace %s)", obs.TraceID(ctx)))
	}
}

// record writes the PUT's activity row once it finished, under the minting
// call and off the response path, as a tool call's (tools.record): an upload
// succeeded with what it made, or unknown, aimed at the link's destination
// (a material's asset names the material), after a failure once the route
// read any of the file's bytes. One refused, or failed before that, made
// nothing and logs nothing.
func (u *uploadRoute) record(ctx context.Context, link *uploadLink, made uploaded, err error, read bool) {
	w, outcome := store.MCPWrite{Operation: "upload", WorkspaceID: link.dest.place, Item: made.item()}, store.MCPWriteSucceeded
	switch {
	case err != nil && (refused(err) || !read):
		return
	case err != nil:
		w.Item, outcome = store.MCPItem{}, store.MCPWriteUnknown
		if link.dest.asset() {
			w.Item = store.MCPItem{Kind: store.MCPItemMaterial, ID: link.dest.materialID}
		}
	}
	ctx, cancel := obs.Detach(ctx, activityTimeout)
	u.tools.background(ctx, func() {
		defer cancel()
		if logErr := u.store.RecordMCPWrite(ctx, link.call, w, outcome); logErr != nil {
			obs.Log(ctx).Error("mcp upload activity", "error", logErr)
			obs.CaptureErr(ctx, logErr, map[string]string{"surface": store.SurfaceMCP, "tool": link.call.Tool, "stage": "activity"})
		}
	})
}

// countingReader counts the bytes read through it.
type countingReader struct {
	r io.Reader
	n int64
}

func (c *countingReader) Read(p []byte) (int, error) {
	n, err := c.r.Read(p)
	c.n += int64(n)
	return n, err
}

// countingWriter counts the bytes written through it.
type countingWriter struct {
	w io.Writer
	n int64
}

func (c *countingWriter) Write(p []byte) (int, error) {
	n, err := c.w.Write(p)
	c.n += int64(n)
	return n, err
}

// writeResult writes v as a JSON answer.
func writeResult(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}
