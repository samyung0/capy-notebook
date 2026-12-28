package mcpserver

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"image"
	"io"
	"mime"
	"net/http"
	"net/url"
	"path"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/samyung0/capy-notebook/server/internal/assetthumb"
	"github.com/samyung0/capy-notebook/server/internal/imagecheck"
	"github.com/samyung0/capy-notebook/server/internal/obs"
	"github.com/samyung0/capy-notebook/server/internal/ratelimit"
	"github.com/samyung0/capy-notebook/server/internal/sourceupload"
	"github.com/samyung0/capy-notebook/server/internal/store"
)

// Uploads (todo-mcp.md §5 row 19, D19). create_upload_link runs the app's
// upload create as a check (?check=1: destination, name, type, size, the
// user's storage and credits, with nothing opened) and mints a link good for
// 15 minutes; the client PUTs the bytes to /ul/{token} on the MCP host, which
// then uploads them as the browser does (Epo 2026-12-02): the app's create
// opens the upload, one of the user's 8 open uploads, and answers a presigned
// bucket PUT, which the host streams the bytes to with its signed
// Content-Type and exact Content-Length; then the app's complete checks the
// stored object and makes the file or asset. A create the user's upload rate
// class puts off (upload_wait) answers the PUT 503 with its Retry-After, the
// link still usable. ChatGPT's openai/fileParams hands a file the user
// attached as a download URL on OpenAI's file host, which the tool fetches
// into the same steps at once.

// uploadLinkLifetime is how long an upload link may be used.
const uploadLinkLifetime = 15 * time.Minute

// putBody is how long a PUT has to send size bytes (Epo 2026-10-22, the
// gateway upload's body deadline, which the host keeps for the bytes it
// relays): 30 s plus the size at 100 KB/s, at most 5 minutes.
func putBody(size int64) time.Duration {
	return min(30*time.Second+time.Duration(size)*time.Second/100_000, 5*time.Minute)
}

// bucketAnswer is how long the bucket has to answer once the bytes are sent
// (Epo 2026-10-21, a bucket call's bound), and putAnswer how long a PUT's
// answer may take past its body: the bucket's answer and the complete.
const (
	bucketAnswer = time.Minute
	putAnswer    = 2 * time.Minute
)

// attachedFetchBound bounds an attached file's fetch and its relay to the
// bucket: the longest body (putBody) plus the bucket's answer.
var attachedFetchBound = 5*time.Minute + bucketAnswer

// uploadLink is a link create_upload_link minted: what its PUT must send and
// where it goes. Its id is the minting call's id.
type uploadLink struct {
	call store.MCPCallRef
	dest uploadDest
	// expires is the link's expiry; busy is set while a PUT runs, and spent
	// once a PUT's bytes reached the bucket and its complete ran.
	expires     time.Time
	busy, spent bool
	// attempts counts PUTs: each opens its own batch.
	attempts int
}

// uploadDest is an upload's destination and the claim its bytes must match.
type uploadDest struct {
	// workspaceID is "" for the user's files outside workspaces; materialID
	// names the note, quiz, set or canvas an asset goes in.
	workspaceID, topicID, materialID, bankID string
	artwork                                  string
	model3d                                  bool
	name, contentType                        string
	size                                     int64
	// duration is an audio file's length in seconds, which the agent
	// measured from its local copy (Epo 2026-12-02), as the browser reads
	// it; 0 when not given.
	duration int
	// place is the workspace the activity names: the destination's, or the
	// material's.
	place string
}

// asset distinguishes editor images, clips and artwork from source files.
func (d uploadDest) asset() bool { return d.materialID != "" || d.artwork != "" }

func (d uploadDest) target() store.MCPItem {
	switch {
	case d.materialID != "":
		return store.MCPItem{Kind: store.MCPItemMaterial, ID: d.materialID}
	case d.bankID != "":
		return bankItem(d.bankID)
	case d.artwork != "":
		return store.MCPItem{Kind: store.MCPItemWorkspace, ID: d.workspaceID}
	}
	return store.MCPItem{}
}

// Use the same metadata-only patch as the picker. Each route checks access
// again at PUT time and only accepts a finished upload of this item.
func (d uploadDest) artworkPath() string {
	if d.bankID != "" {
		return pathOf("item-banks", d.bankID)
	}
	if d.materialID != "" {
		return pathOf("materials", d.materialID, "metadata")
	}
	return pathOf("workspaces", d.workspaceID)
}

// path is the app's upload route for the destination: POST creates an
// upload, POST {path}/{id}/complete finishes it and DELETE {path}/{id} gives
// it up.
func (d uploadDest) path() string {
	switch {
	case d.artwork != "":
		if d.materialID != "" {
			return pathOf("materials", d.materialID, "cover-uploads")
		}
		return d.artworkPath() + "/cover-uploads"
	case d.asset():
		return pathOf("materials", d.materialID, "editor-assets", "uploads")
	case d.workspaceID == "":
		return "/api/sources/uploads"
	}
	return pathOf("workspaces", d.workspaceID, "sources", "uploads")
}

// batchRemoved is the app's route counting a file of batch removed.
func (d uploadDest) batchRemoved(batch string) string {
	if d.workspaceID == "" {
		return pathOf("sources", "batches", batch, "removed")
	}
	return pathOf("workspaces", d.workspaceID, "sources", "batches", batch, "removed")
}

// metadata is the upload's metadata as the app's routes take it: an asset's
// purpose follows its type; a source is one file of a batch of one, whose
// kind and parse mode the app infers from the name.
func (d uploadDest) metadata(batch string) map[string]any {
	if d.asset() {
		purpose := "image"
		if d.artwork != "" {
			purpose = "cover"
		} else if strings.HasPrefix(d.contentType, "audio/") {
			purpose = "audio"
		}
		meta := map[string]any{"name": d.name, "purpose": purpose, "sizeBytes": d.size, "contentType": d.contentType}
		if d.model3d {
			meta["model3d"] = true
		}
		return meta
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
// process: the gateway is one process, and a restart forgets them, so their
// PUT answers 404 asking for a new link.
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
	BankID      string        `json:"bank_id,omitempty"`
	Artwork     string        `json:"artwork,omitempty"`
	Model3D     bool          `json:"model3d,omitempty"`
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
	if in.BankID != "" {
		return store.MCPWrite{Item: bankItem(in.BankID)}
	}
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
	Type   string `json:"type" jsonschema:"file, or asset for artwork, an image or an audio clip"`
	ID     string `json:"id"`
	Name   string `json:"name"`
	Status string `json:"status,omitempty" jsonschema:"A file's processing status; list_files follows it"`
}

// createUploadLink checks the upload with the app's create (?check=1), then
// mints its link, or uploads an attached file at once.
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
	if dest.artwork != "" && !strings.HasPrefix(dest.contentType, "image/") {
		return uploadOut{}, refusal("artwork requires an image")
	}
	if dest.asset() && !strings.HasPrefix(dest.contentType, "image/") && !strings.HasPrefix(dest.contentType, "audio/") {
		return uploadOut{}, refusal("a note's upload is an image or an audio clip, a quiz's or flashcard set's an image")
	}
	if err := t.send(ctx, c, http.MethodPost, dest.path(), url.Values{"check": {"1"}}, dest.metadata(c.callID), nil); err != nil {
		return uploadOut{}, err
	}
	if resp != nil {
		made, _, err := t.upload(ratelimit.WithBaseTaken(ctx), c.userID, dest, c.callID, resp.Body)
		var route *routeErr
		if errors.As(err, &route) && route.code == "too_many_open_uploads" {
			// A 429 that no wait ends: the user's other uploads hold every place.
			return uploadOut{}, refusal(route.message + "; call again once one of the user's uploads finishes")
		}
		if err != nil {
			return uploadOut{}, err
		}
		c.wrote("upload", dest.place, made.item())
		return uploadOut{Uploaded: &made}, nil
	}
	item := dest.target()
	link := &uploadLink{call: c.ref(), dest: dest}
	location := t.ul.mint(link)
	c.wrote("create_upload_link", dest.place, item)
	return uploadOut{URL: location, Method: http.MethodPut, ExpiresAt: &link.expires,
		Curl: "curl --fail-with-body -T " + shellQuote(dest.name) + " " + shellQuote(location)}, nil
}

// uploadDest checks the arguments' shape; the app's routes check the rest.
func (t *tools) uploadDest(ctx context.Context, c *call, in uploadIn) (uploadDest, error) {
	dest := uploadDest{artwork: in.Artwork, model3d: in.Model3D, bankID: in.BankID, materialID: in.MaterialID, topicID: in.TopicID, name: in.Name, size: in.SizeBytes,
		contentType: in.ContentType}
	switch {
	case in.Model3D && (in.MaterialID == "" || in.Artwork != ""):
		return dest, refusal("model3d requires a material_id and a model picture without artwork")
	case in.Artwork == "icon" && in.WorkspaceID == "":
		return dest, refusal("an icon requires workspace_id")
	case in.Artwork != "" && ((in.Artwork != "cover" && in.Artwork != "icon") || in.WorkspaceID == "none" || in.TopicID != "" || in.Duration != 0):
		return dest, refusal("give artwork=cover and one workspace_id, material_id or bank_id for a banner")
	case in.BankID != "" && (in.Artwork != "cover" || in.WorkspaceID != "" || in.MaterialID != ""):
		return dest, refusal("bank_id requires artwork=cover and no other destination")
	case in.BankID == "" && (in.WorkspaceID == "") == (in.MaterialID == ""):
		return dest, refusal(`give workspace_id (or "none") for a file, or material_id for an image of a note, quiz, set or canvas, or an audio clip of a note`)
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
	if in.MaterialID != "" {
		place, err := t.store.MCPItemPlace(ctx, store.MCPItem{Kind: store.MCPItemMaterial, ID: in.MaterialID})
		if errors.Is(err, store.ErrNotFound) {
			return dest, refusal("not found or not allowed")
		}
		if err != nil {
			return dest, err
		}
		// Only a note places an audio clip over MCP (Epo 2026-12-05, "Place
		// it in notes"): questions, cards and canvases hold none.
		if place.Kind != string(store.MaterialNote) && audio(dest) {
			return dest, refusal("only a note holds an audio clip: a quiz's questions, a flashcard set's " +
				"cards and a canvas hold none, so upload audio to a note")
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

// errBodyCut is an upload whose bytes broke off before its size: the
// client's PUT, or the attached file's fetch.
var errBodyCut = refusal("the file's bytes broke off before size_bytes: send it again")

// upload runs the app's upload of dest as userID, as the browser does: the
// create (a source's batch is batch, its own per attempt), the bytes from
// body to the bucket link it answers, then the complete. The create takes
// one request of the user's general allowance unless ctx says it was taken;
// the rest take none. stored reports whether the bytes reached the bucket
// and the complete ran: before that, no file or asset can have been made.
func (t *tools) upload(ctx context.Context, userID string, dest uploadDest, batch string, body io.Reader) (made uploaded, stored bool, err error) {
	color := ""
	if dest.artwork != "" {
		var data []byte
		if data, color, err = dest.readArtwork(ctx, body); err != nil {
			return uploaded{}, false, err
		}
		body = bytes.NewReader(data)
	}
	var start struct {
		UploadID string            `json:"uploadId"`
		URL      string            `json:"url"`
		Headers  map[string]string `json:"headers"`
	}
	if err := t.serve(ctx, userID, http.MethodPost, dest.path(), nil, dest.metadata(batch), &start); err != nil {
		var route *routeErr
		if errors.As(err, &route) && route.code == "upload_wait" && !dest.asset() {
			// The next PUT opens its own batch: this one's file counts as
			// removed, so it notifies nothing.
			if err := t.serve(context.WithoutCancel(ctx), userID, http.MethodPost, dest.batchRemoved(batch), nil,
				map[string]any{"source": "upload", "total": 1}, nil); err != nil {
				obs.Log(ctx).Warn("mcp upload batch removed", "error", err)
			}
		}
		return uploaded{}, false, err
	}
	ctx = ratelimit.WithBaseTaken(ctx)
	upload := dest.path() + "/" + url.PathEscape(start.UploadID)
	// An empty file has no link: the create wrote its object.
	if start.URL != "" {
		sent := &bodyWatch{r: body}
		if err := t.putBucket(ctx, userID, start.URL, start.Headers, sent, dest.size); err != nil {
			// Given up now rather than at its deadline, which frees its place
			// among the open uploads; its batch counts it failed.
			if err := t.serve(context.WithoutCancel(ctx), userID, http.MethodDelete, upload, nil, nil, nil); err != nil {
				obs.Log(ctx).Warn("mcp upload cancel", "error", err)
			}
			if sent.err != nil {
				return uploaded{}, false, errBodyCut
			}
			return uploaded{}, false, err
		}
	}
	var out struct {
		ID      string `json:"id"`
		AssetID string `json:"assetId"`
		Name    string `json:"name"`
		Status  string `json:"status"`
	}
	if err := t.serve(ctx, userID, http.MethodPost, upload+"/complete", nil, nil, &out); err != nil {
		return uploaded{}, true, err
	}
	if dest.artwork != "" {
		// The picker's default focal point, the centre.
		patch := map[string]any{"cover": map[string]any{"style": "image", "asset": out.AssetID, "color": color, "x": 0.5, "y": 0.5}}
		if dest.artwork == "icon" {
			patch = map[string]any{"iconAsset": out.AssetID}
		}
		if err := t.serve(ctx, userID, http.MethodPatch, dest.artworkPath(), nil, patch, nil); err != nil {
			return uploaded{}, true, err
		}
	}
	if dest.asset() {
		return uploaded{Type: "asset", ID: out.AssetID, Name: out.Name}, true, nil
	}
	return uploaded{Type: "file", ID: out.ID, Name: out.Name, Status: out.Status}, true, nil
}

// iconSide is the app's workspace icon size (fitWorkspaceIcon in
// src/api/covers.ts).
const iconSide = 256

// iconExt is a shrunk icon's extension by its content type.
var iconExt = map[string]string{"image/jpeg": ".jpg", "image/png": ".png"}

// readArtwork reads artwork's bytes whole, at most the 1 MiB cover cap the
// create checked, and refuses past the app's limits from its header and
// markers, before anything is decoded or stored, with the app's image
// refusals (Epo 2026-12-14). As the app's picker does, a banner takes the
// image's average colour, and an icon past iconSide on a side is shrunk to
// fit it: d then names the JPEG (opaque) or PNG stored, which is what its
// create charges.
// Pixels Go cannot decode (an animated WebP, an arithmetic-coded JPEG) get
// the app's unreadable image refusal; an icon within iconSide is stored as
// sent, undecoded.
func (d *uploadDest) readArtwork(ctx context.Context, body io.Reader) (data []byte, color string, err error) {
	data, err = io.ReadAll(io.LimitReader(body, d.size))
	if err != nil || int64(len(data)) < d.size {
		return nil, "", errBodyCut
	}
	if err := imagecheck.CheckEditorImage(bytes.NewReader(data)); err != nil {
		return nil, "", refusal(err.Error())
	}
	if d.artwork == "icon" {
		_, width, height, _ := imagecheck.Size(bytes.NewReader(data))
		if width <= iconSide && height <= iconSide {
			return data, "", nil
		}
		if data, d.contentType, err = assetthumb.FitIcon(ctx, data, iconSide); err != nil {
			return nil, "", undecodable(ctx)
		}
		d.name = strings.TrimSuffix(d.name, path.Ext(d.name)) + iconExt[d.contentType]
		d.size = int64(len(data))
		return data, "", nil
	}
	img, _, done, err := assetthumb.Open(ctx, data)
	if err != nil {
		return nil, "", undecodable(ctx)
	}
	defer done()
	return data, averageColor(img), nil
}

// undecodable is the app's refusal of an image Go cannot decode, or the end
// of a request that stopped while its image waited for a slot.
func undecodable(ctx context.Context) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	return refusal(imagecheck.Unreadable().Error())
}

// averageColor is img's alpha-weighted average colour as #rrggbb, as the
// picker reads it off the image drawn on one canvas pixel (averageColor in
// CoverPicker.tsx), from at most 256 samples a side.
func averageColor(img image.Image) string {
	b := img.Bounds()
	stepX, stepY := max(1, (b.Dx()+255)/256), max(1, (b.Dy()+255)/256)
	var r, g, bl, a uint64
	for y := b.Min.Y; y < b.Max.Y; y += stepY {
		for x := b.Min.X; x < b.Max.X; x += stepX {
			// RGBA is alpha-premultiplied: dividing by the alpha sum weighs
			// each pixel by its alpha, as the canvas does.
			pr, pg, pb, pa := img.At(x, y).RGBA()
			r, g, bl, a = r+uint64(pr), g+uint64(pg), bl+uint64(pb), a+uint64(pa)
		}
	}
	if a == 0 {
		// A transparent image reads as the canvas's transparent black.
		return "#000000"
	}
	channel := func(sum uint64) uint64 { return (sum*255 + a/2) / a }
	return fmt.Sprintf("#%02x%02x%02x", channel(r), channel(g), channel(bl))
}

// putBucket sends size bytes of body to the bucket link a create answered,
// with its signed headers and exact Content-Length. A path is the e2e
// stack's served store, run in process; any other link goes to the bucket.
// Neither the link nor an error names its signature.
func (t *tools) putBucket(ctx context.Context, userID, link string, headers map[string]string, body io.Reader, size int64) error {
	ctx, cancel := context.WithTimeout(ctx, putBody(size)+bucketAnswer)
	defer cancel()
	target, err := url.Parse(link)
	if err != nil {
		return errors.New("bucket PUT: the create answered an unparsable link")
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPut, target.String(), body)
	if err != nil {
		return err
	}
	req.ContentLength = size
	for name, value := range headers {
		req.Header.Set(name, value)
	}
	status := 0
	switch {
	case target.Scheme == "" && strings.HasPrefix(target.Path, "/"):
		status = t.dispatch(ctx, userID, req).status
	case target.Scheme == "https" || target.Scheme == "http":
		resp, err := t.bucketClient.Do(req)
		if err != nil {
			var ue *url.Error
			if errors.As(err, &ue) {
				err = ue.Err
			}
			return fmt.Errorf("bucket PUT to %s: %w", target.Host, err)
		}
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 64<<10))
		resp.Body.Close()
		status = resp.StatusCode
	default:
		return fmt.Errorf("bucket PUT: a %s link cannot be sent to", target.Scheme)
	}
	if status < 200 || status > 299 {
		return fmt.Errorf("bucket PUT to %s: status %d", target.Host, status)
	}
	return nil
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

// bucketClient sends an upload's bytes to its presigned link, following no
// redirect: the body is streamed once.
var bucketClient = &http.Client{
	CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
}

// uploadRoute serves PUT /ul/{token} on the MCP host: the signature and
// expiry, the link unused, the connection live, the account unlocked and a
// Content-Length of the link's size, then the upload as its user
// (tools.upload), recorded in the activity under the minting call once it
// finished. Answers are JSON: 201 with what it made, or the refusal.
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
	// The bucket takes a PUT of a known length alone: the host relays the
	// bytes as they come, with the length the link was signed for.
	if r.ContentLength != link.dest.size {
		status, code := http.StatusBadRequest, "size_mismatch"
		if r.ContentLength < 0 {
			status, code = http.StatusLengthRequired, "length_required"
		}
		writeJSON(w, status, code, fmt.Sprintf("This link takes exactly %d bytes, its size_bytes, sent with that "+
			"Content-Length (curl -T sends it).", link.dest.size))
		return
	}
	// The bytes have putBody to arrive, past the server's read timeout for a
	// slow allowed upload, and the answer putAnswer more.
	extendDeadlines(w, putBody(link.dest.size), putBody(link.dest.size)+putAnswer)
	made, stored, err := u.tools.upload(ctx, link.call.UserID, link.dest, link.call.CallID+"_"+strconv.Itoa(link.attempts), r.Body)
	spent = stored
	u.record(ctx, link, made, err, spent)
	var route *routeErr
	switch {
	case err == nil:
		writeResult(w, http.StatusCreated, made)
	case errors.As(err, &route) && route.code == "upload_wait":
		// The user's upload rate class puts the create off: 503 with its
		// wait, as §5 row 19 says; the link stays usable.
		w.Header().Set("Retry-After", strconv.Itoa(retrySeconds(route.retry)))
		writeJSON(w, http.StatusServiceUnavailable, "upload_wait",
			"Capy takes this account's uploads more slowly for now: PUT the file to this link again after Retry-After seconds.")
	case errors.Is(err, errBodyCut):
		writeJSON(w, http.StatusBadRequest, "body_incomplete", string(errBodyCut))
	case errors.As(err, new(refusal)):
		// The bytes' own refusal, before anything was stored: an artwork
		// image the app's cover upload refuses.
		writeJSON(w, http.StatusUnprocessableEntity, "upload_refused", err.Error())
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
// (a material's asset names the material), after a failure once its complete
// ran. One refused, or failed before that, made nothing and logs nothing.
func (u *uploadRoute) record(ctx context.Context, link *uploadLink, made uploaded, err error, stored bool) {
	w, outcome := store.MCPWrite{Operation: "upload", WorkspaceID: link.dest.place, Item: made.item()}, store.MCPWriteSucceeded
	switch {
	case err != nil && (refused(err) || !stored):
		return
	case err != nil:
		w.Item, outcome = store.MCPItem{}, store.MCPWriteUnknown
		if link.dest.asset() {
			w.Item = link.dest.target()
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

// bodyWatch keeps the first error other than io.EOF read through it: the
// body broke off (io.ErrUnexpectedEOF) or its connection failed.
type bodyWatch struct {
	r   io.Reader
	err error
}

func (c *bodyWatch) Read(p []byte) (int, error) {
	n, err := c.r.Read(p)
	if err != nil && err != io.EOF && c.err == nil {
		c.err = err
	}
	return n, err
}

// extendDeadlines lets a PUT read its body until read from now and write its
// answer until write; a writer without deadlines (a test recorder) keeps
// none.
func extendDeadlines(w http.ResponseWriter, read, write time.Duration) {
	conn := http.NewResponseController(w)
	now := time.Now()
	_ = conn.SetReadDeadline(now.Add(read))
	_ = conn.SetWriteDeadline(now.Add(write))
}

// writeResult writes v as a JSON answer.
func writeResult(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}
