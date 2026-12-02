package mcpserver

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/samyung0/capy-notebook/server/internal/httpapi/apimodel"
	"github.com/samyung0/capy-notebook/server/internal/store"
)

// linkLifetime is how long a download link may be fetched (§5 Build notes).
const linkLifetime = time.Hour

// linkSigner makes and checks download links: /dl/{file}.{connection}.{expiry}.{mac},
// the MAC an HMAC-SHA256 over the three under MCP_LINK_SECRET, which only
// the gateway holds. No table holds them.
type linkSigner struct {
	secret []byte
	origin string
	now    func() time.Time
}

func (l *linkSigner) mac(fileID, connectionID, expiry string) string {
	sum := hmac.New(sha256.New, l.secret)
	sum.Write([]byte("mcp-dl:v1:" + fileID + ":" + connectionID + ":" + expiry))
	return base64.RawURLEncoding.EncodeToString(sum.Sum(nil))
}

// mint signs a link to fileID for connectionID, good for linkLifetime.
func (l *linkSigner) mint(fileID, connectionID string) (string, time.Time) {
	expires := l.now().Add(linkLifetime).Truncate(time.Second)
	expiry := strconv.FormatInt(expires.Unix(), 10)
	token := fileID + "." + connectionID + "." + expiry + "." + l.mac(fileID, connectionID, expiry)
	return l.origin + "/dl/" + token, expires
}

var (
	errLinkInvalid = errors.New("download link invalid")
	errLinkExpired = errors.New("download link expired")
)

// open checks a token's signature, then its expiry, and returns the file and
// connection it names.
func (l *linkSigner) open(token string) (fileID, connectionID string, err error) {
	parts := strings.Split(token, ".")
	if len(parts) != 4 {
		return "", "", errLinkInvalid
	}
	if !hmac.Equal([]byte(parts[3]), []byte(l.mac(parts[0], parts[1], parts[2]))) {
		return "", "", errLinkInvalid
	}
	expiry, err := strconv.ParseInt(parts[2], 10, 64)
	if err != nil {
		return "", "", errLinkInvalid
	}
	if !l.now().Before(time.Unix(expiry, 0)) {
		return "", "", errLinkExpired
	}
	return parts[0], parts[1], nil
}

// downloads serves GET /dl/{token} on the MCP host: the signature and expiry,
// then that the connection is still live, the account unlocked and the user
// still able to read the file, as getFileLinks checks it (fileReadOrPayer),
// then a 302 to a freshly presigned URL (§5 Build notes; the resolve on click
// of human/authorization-permissions-lifecycles.md). Revoking the connection
// stops its links. Each fetch is one request of the user's general allowance,
// which the app router charges.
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
	fileID, connectionID, err := d.links.open(strings.TrimPrefix(r.URL.Path, "/dl/"))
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
	location, err := d.presign(ctx, userID, fileID)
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
	http.Redirect(w, r, location, http.StatusFound)
}

// presign runs GET /api/files/{id}/links as the user and returns its source
// URL.
func (d *downloads) presign(ctx context.Context, userID, fileID string) (string, error) {
	var links apimodel.FileLinks
	if err := d.tools.serve(ctx, userID, http.MethodGet, pathOf("files", fileID, "links"), nil, nil, &links); err != nil {
		return "", err
	}
	return links.URL, nil
}

// callLifetime is how long a call token admits a pipeline write at Go's
// internal write routes: past the 90 s the gateway waits on /tools/call
// (pipeline.syncTimeout) and the retrieval service's retries within it.
const callLifetime = 2 * time.Minute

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
