package mcpserver

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/samyung0/capy-notebook/server/internal/httpapi/apimodel"
	"github.com/samyung0/capy-notebook/server/internal/pipeline"
	"github.com/samyung0/capy-notebook/server/internal/store"
)

// linkLifetime is how long a download link may be fetched (§5 Build notes).
const linkLifetime = time.Hour

// linkSigner makes and checks download links: /dl/{file}.{connection}.{expiry}.{mac}
// for a file, /dl/{kind}.{owner}.{file}.{connection}.{expiry}.{mac} for a
// submission's file (a paper's, its attempt the owner, or a hand-in's, its
// assignment), the MAC an HMAC-SHA256 under MCP_LINK_SECRET, which only the
// gateway holds, with a prefix of each shape's own. No table holds them.
type linkSigner struct {
	secret []byte
	origin string
	now    func() time.Time
}

// The submission kinds a download link names (dlTarget.kind).
const (
	dlPaper  = "paper"
	dlHandIn = "handin"
)

// dlTarget is what a download link reads: a file, or a submission's file
// with its owner (kind dlPaper, owner its attempt; dlHandIn, its assignment).
type dlTarget struct {
	kind, owner, file string
}

// route is the app route that admits the read and signs the bytes, run as
// the user at the mint and at every fetch.
func (d dlTarget) route() string {
	switch d.kind {
	case dlPaper:
		return pathOf("assignment-attempts", d.owner, "paper", d.file, "links")
	case dlHandIn:
		return pathOf("assignments", d.owner, "hand-in", d.file, "links")
	}
	return pathOf("files", d.file, "links")
}

// ids are what heldBack checks for it.
func (d dlTarget) ids() []string {
	return []string{d.file, d.owner}
}

func (l *linkSigner) mac(target dlTarget, connectionID, expiry string) string {
	sum := hmac.New(sha256.New, l.secret)
	if target.kind == "" {
		sum.Write([]byte("mcp-dl:v1:" + target.file + ":" + connectionID + ":" + expiry))
	} else {
		sum.Write([]byte("mcp-dl-submission:v1:" + target.kind + ":" + target.owner + ":" + target.file + ":" +
			connectionID + ":" + expiry))
	}
	return base64.RawURLEncoding.EncodeToString(sum.Sum(nil))
}

// mint signs a link to target for connectionID, good for linkLifetime.
func (l *linkSigner) mint(target dlTarget, connectionID string) (string, time.Time) {
	expires := l.now().Add(linkLifetime).Truncate(time.Second)
	expiry := strconv.FormatInt(expires.Unix(), 10)
	parts := []string{target.file, connectionID, expiry, l.mac(target, connectionID, expiry)}
	if target.kind != "" {
		parts = append([]string{target.kind, target.owner}, parts...)
	}
	return l.origin + "/dl/" + strings.Join(parts, "."), expires
}

var (
	errLinkInvalid = errors.New("download link invalid")
	errLinkExpired = errors.New("download link expired")
)

// open checks a token's signature, then its expiry, and returns the target
// and connection it names.
func (l *linkSigner) open(token string) (target dlTarget, connectionID string, err error) {
	parts := strings.Split(token, ".")
	switch {
	case len(parts) == 6 && (parts[0] == dlPaper || parts[0] == dlHandIn):
		target, parts = dlTarget{kind: parts[0], owner: parts[1], file: parts[2]}, parts[2:]
	case len(parts) == 4:
		target = dlTarget{file: parts[0]}
	default:
		return dlTarget{}, "", errLinkInvalid
	}
	if !hmac.Equal([]byte(parts[3]), []byte(l.mac(target, parts[1], parts[2]))) {
		return dlTarget{}, "", errLinkInvalid
	}
	expiry, err := strconv.ParseInt(parts[2], 10, 64)
	if err != nil {
		return dlTarget{}, "", errLinkInvalid
	}
	if !l.now().Before(time.Unix(expiry, 0)) {
		return dlTarget{}, "", errLinkExpired
	}
	return target, parts[1], nil
}

// downloads serves GET /dl/{token} on the MCP host: the signature and expiry,
// then that the connection is still live, the account unlocked, the target
// not held back from the user's agent (heldBack: a graded quiz live for
// them, their own work before its release), and the user still able to read
// it, as the target's app route checks it (a file's getFileLinks with
// fileReadOrPayer, a submission's link route), then a 302 to a freshly
// presigned URL (§5 Build notes; the resolve on click of
// human/authorization-permissions-lifecycles.md). Revoking the connection
// stops its links. Each fetch is one request of the user's general
// allowance, which the app router charges.
type downloads struct {
	links *linkSigner
	store Store
	tools *tools
}

func (d *downloads) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		w.Header().Set("Allow", "GET, HEAD")
		writeJSON(w, http.StatusMethodNotAllowed, "method_not_allowed", "method not allowed")
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Referrer-Policy", "no-referrer")
	target, connectionID, err := d.links.open(strings.TrimPrefix(r.URL.Path, "/dl/"))
	switch {
	case errors.Is(err, errLinkExpired):
		writeJSON(w, http.StatusGone, "link_expired", "This download link has expired: ask for a new one with download_file.")
		return
	case err != nil:
		writeJSON(w, http.StatusNotFound, "not_found", "not found")
		return
	}
	ctx := r.Context()
	userID, err := d.store.MCPConnectionUser(ctx, connectionID)
	if errors.Is(err, store.ErrNotFound) {
		writeJSON(w, http.StatusNotFound, "not_found", "not found")
		return
	}
	if refusedConnection(w, err) {
		return
	}
	allowed, code, err := d.store.MCPAccountAllowed(ctx, userID)
	if err != nil {
		writeJSON(w, http.StatusServiceUnavailable, "account_state_unavailable", "account state unavailable")
		return
	}
	if !allowed {
		writeJSON(w, http.StatusForbidden, code, "account unavailable")
		return
	}
	if err := d.tools.heldBack(ctx, &call{userID: userID}, target.ids()...); err != nil {
		var held refusal
		if errors.As(err, &held) {
			writeJSON(w, http.StatusForbidden, "download_refused", string(held))
			return
		}
		writeJSON(w, http.StatusBadGateway, "download_unavailable", "download unavailable")
		return
	}
	var links apimodel.FileLinks
	err = d.tools.serve(ctx, userID, http.MethodGet, target.route(), nil, nil, &links)
	var route *routeErr
	if errors.As(err, &route) {
		if route.retry > 0 {
			w.Header().Set("Retry-After", strconv.Itoa(retrySeconds(route.retry)))
		}
		writeJSON(w, route.status, "download_refused", route.message)
		return
	}
	if err != nil {
		writeJSON(w, http.StatusBadGateway, "download_unavailable", "download unavailable")
		return
	}
	http.Redirect(w, r, links.URL, http.StatusFound)
}

// callLifetime is how long a call token admits a pipeline write at Go's
// internal write routes: as long as the gateway waits on /tools/call, so no
// write lands after the gateway has answered the agent; the retrieval
// service's retries all run within that wait.
const callLifetime = pipeline.SyncTimeout

// The refusals of a call token.
var (
	ErrCallTokenInvalid = errors.New("call token invalid")
	ErrCallTokenExpired = errors.New("call token expired")
)

func callMAC(secret []byte, callID, connectionID, userID, expiry string) string {
	sum := hmac.New(sha256.New, secret)
	sum.Write([]byte("mcp-call:v1:" + callID + ":" + connectionID + ":" + userID + ":" + expiry))
	return base64.RawURLEncoding.EncodeToString(sum.Sum(nil))
}

// CallToken signs one MCP call for Go's internal write routes, in place of a
// stored row they would look up (Epo 2026-12-02): {expiry}.{mac}, an
// HMAC-SHA256 over the call id, the connection, the user and the expiry under
// MCP_LINK_SECRET with a prefix of its own, as download and upload links are.
// /tools/call carries it to the retrieval service, which forwards it with the
// call.
func CallToken(secret []byte, callID, connectionID, userID string, expires time.Time) string {
	expiry := strconv.FormatInt(expires.Unix(), 10)
	return expiry + "." + callMAC(secret, callID, connectionID, userID, expiry)
}

// VerifyCallToken checks that token signs this call and has not expired at
// now. With no secret (MCP off) no token verifies.
func VerifyCallToken(secret []byte, token, callID, connectionID, userID string, now time.Time) error {
	expiry, mac, ok := strings.Cut(token, ".")
	if len(secret) == 0 || !ok || !hmac.Equal([]byte(mac), []byte(callMAC(secret, callID, connectionID, userID, expiry))) {
		return ErrCallTokenInvalid
	}
	seconds, err := strconv.ParseInt(expiry, 10, 64)
	if err != nil {
		return ErrCallTokenInvalid
	}
	if !now.Before(time.Unix(seconds, 0)) {
		return ErrCallTokenExpired
	}
	return nil
}
