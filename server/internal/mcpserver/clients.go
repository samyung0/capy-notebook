package mcpserver

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	clerk "github.com/clerk/clerk-sdk-go/v2"
	"github.com/clerk/clerk-sdk-go/v2/oauthapplication"

	"github.com/samyung0/capy-notebook/server/internal/fieldlimits"
	"github.com/samyung0/capy-notebook/server/internal/integrations"
	"github.com/samyung0/capy-notebook/server/internal/obs"
)

// A connection's row names its client's own name and logo (D20: shown as the
// client gives them, unmarked) and the official app it is, when that follows
// from facts the client cannot fake. They are read once, when the client's
// first call makes the row, off the response path: one attempt, and a failure
// leaves them unknown.

const (
	clientReadTimeout = 5 * time.Second
	clientDocMaxBytes = 64 << 10
	// dcrPage is how many of Clerk's dynamically registered applications are
	// searched, newest first, for a DCR client: it registers moments before
	// its first call. Clerk filters the list by no client id and reads no
	// application by one.
	dcrPage = 100
)

// ClientMetadata is what a client says about itself: its CIMD document, or
// the application Clerk registered for it (DCR).
type ClientMetadata struct {
	Name, LogoURI string
	RedirectURIs  []string
}

var errDCRClientNotListed = fmt.Errorf("client is not among Clerk's %d newest dynamically registered applications", dcrPage)

// clientDocs fetches CIMD documents: public addresses only, checked at every
// dial, no proxy (a fresh Transport has none) and no redirects. Each host is
// read once, so no connection is kept for another read.
var clientDocs = &http.Client{
	Transport:     &http.Transport{DialContext: integrations.PublicDialContext, DisableKeepAlives: true},
	CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
}

// clientReader reads a client's metadata: a CIMD client id (an https URL) is
// fetched through docs, and a DCR one is found in Clerk's applications.
type clientReader struct{ docs *http.Client }

func (c clientReader) read(ctx context.Context, clientID string) (ClientMetadata, error) {
	ctx, cancel := context.WithTimeout(ctx, clientReadTimeout)
	defer cancel()
	if strings.HasPrefix(clientID, "https://") {
		return c.cimd(ctx, clientID)
	}
	return dcrClient(ctx, clientID)
}

// cimd reads a client's metadata document, which counts only when its
// client_id is the URL it was read from (the CIMD rule).
func (c clientReader) cimd(ctx context.Context, clientID string) (ClientMetadata, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, clientID, nil)
	if err != nil {
		return ClientMetadata{}, err
	}
	req.Header.Set("Accept", "application/json")
	resp, err := c.docs.Do(req)
	if err != nil {
		return ClientMetadata{}, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return ClientMetadata{}, fmt.Errorf("metadata document status %d", resp.StatusCode)
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, clientDocMaxBytes+1))
	if err != nil {
		return ClientMetadata{}, err
	}
	if len(body) > clientDocMaxBytes {
		return ClientMetadata{}, errors.New("metadata document over 64 KiB")
	}
	var doc struct {
		ClientID     string   `json:"client_id"`
		ClientName   string   `json:"client_name"`
		LogoURI      string   `json:"logo_uri"`
		RedirectURIs []string `json:"redirect_uris"`
	}
	if err := json.Unmarshal(body, &doc); err != nil {
		return ClientMetadata{}, fmt.Errorf("metadata document: %w", err)
	}
	if doc.ClientID != clientID {
		return ClientMetadata{}, errors.New("metadata document names another client_id")
	}
	return ClientMetadata{Name: doc.ClientName, LogoURI: doc.LogoURI, RedirectURIs: doc.RedirectURIs}, nil
}

// dcrApplications is the page of Clerk's application list a DCR read decodes:
// clerk-sdk-go's OAuthApplication lacks the image and the redirect URIs.
type dcrApplications struct {
	clerk.APIResource
	Data []struct {
		ClientID       string   `json:"client_id"`
		Name           string   `json:"name"`
		ClientImageURL string   `json:"client_image_url"`
		RedirectURIs   []string `json:"redirect_uris"`
	} `json:"data"`
}

// dcrClient finds a DCR client among the newest dynamically registered
// applications, through the Backend API with CLERK_SECRET_KEY as the key read
// does.
func dcrClient(ctx context.Context, clientID string) (ClientMetadata, error) {
	req := clerk.NewAPIRequest(http.MethodGet, "/oauth_applications")
	req.SetParams(&oauthapplication.ListParams{
		ListParams:            clerk.ListParams{Limit: clerk.Int64(dcrPage)},
		OrderBy:               clerk.String("-created_at"),
		DynamicallyRegistered: clerk.Bool(true),
	})
	var page dcrApplications
	if err := clerk.GetBackend().Call(ctx, req, &page); err != nil {
		return ClientMetadata{}, err
	}
	for _, app := range page.Data {
		if app.ClientID == clientID {
			return ClientMetadata{Name: app.Name, LogoURI: app.ClientImageURL, RedirectURIs: app.RedirectURIs}, nil
		}
	}
	return ClientMetadata{}, errDCRClientNotListed
}

// knownApp is an official app a connection can be (client_app, migration
// 0209). cimd are its client id URLs; dcr its https redirect URIs on origins
// only it serves. Clerk sends a code only to a registered redirect, so a client
// that registers only these gets codes at the app's own servers, never its
// own. A loopback redirect or a custom scheme reaches whatever program on the
// user's machine claims it, so it names no app. A pattern is an https URL
// matched by host and path segments, where * is one segment and a final ** one
// or more; a URI with user info, a query or a fragment matches none. A desktop
// or CLI app's CIMD document lists loopback redirects, so a program on the
// user's machine can present that id: for those, client_app names the app the
// id belongs to, as Clerk's consent screen does, not proof of the program
// (kept for all seven, Epo 2026-12-03).
type knownApp struct {
	app       string
	cimd, dcr []string
}

// knownApps are matched in order, first match winning: codex comes before
// chatgpt, whose * would take codex's segment.
var knownApps = []knownApp{
	{app: "claude",
		cimd: []string{"https://claude.ai/oauth/mcp-oauth-client-metadata", "https://claude.ai/oauth/mcp-oauth-client-metadata/**"},
		dcr:  []string{"https://claude.ai/api/mcp/auth_callback", "https://claude.com/api/mcp/auth_callback"}},
	{app: "claude_code", cimd: []string{"https://claude.ai/oauth/claude-code-client-metadata"}},
	{app: "codex", cimd: []string{"https://chatgpt.com/oauth/codex/client.json", "https://chatgpt.com/oauth/codex/*/client.json"}},
	{app: "chatgpt",
		cimd: []string{"https://chatgpt.com/oauth/client.json", "https://chatgpt.com/oauth/*/client.json"},
		dcr:  []string{"https://chatgpt.com/connector_platform_oauth_redirect", "https://chatgpt.com/connector/oauth/*"}},
	// VS Code is named by CIMD alone: vscode.dev/redirect relays a code to
	// whatever address its state names, so it proves nothing about a DCR
	// client.
	{app: "vscode",
		cimd: []string{"https://vscode.dev/oauth/client-metadata.json", "https://insiders.vscode.dev/oauth/client-metadata.json"}},
	{app: "cursor", dcr: []string{"https://www.cursor.com/agents/mcp/oauth/callback", "https://cursor.com/agents/mcp/oauth/callback"}},
	{app: "zed", cimd: []string{"https://zed.dev/oauth/client-metadata.json"}},
}

// identifyApp names the official app a client is, or "", never from its
// self-declared name: a CIMD client by its id alone, a DCR client by its
// redirect URIs, every one of which must match the same app's.
func identifyApp(clientID string, redirects []string) string {
	if strings.HasPrefix(clientID, "https://") {
		return appOf(clientID, func(a knownApp) []string { return a.cimd })
	}
	app := ""
	for _, redirect := range redirects {
		of := appOf(redirect, func(a knownApp) []string { return a.dcr })
		if of == "" || (app != "" && of != app) {
			return ""
		}
		app = of
	}
	return app
}

// appOf is the first app one of whose patterns matches raw.
func appOf(raw string, patterns func(knownApp) []string) string {
	u, err := url.Parse(raw)
	if err != nil || u.Scheme != "https" || u.User != nil || u.RawQuery != "" || u.ForceQuery || u.Fragment != "" ||
		strings.ContainsFunc(u.Host, func(r rune) bool { return r >= utf8.RuneSelf }) {
		return ""
	}
	for _, a := range knownApps {
		for _, pattern := range patterns(a) {
			if matchesPattern(pattern, u) {
				return a.app
			}
		}
	}
	return ""
}

// matchesPattern compares the host in ASCII lower case (u's host is ASCII,
// so no Unicode folding makes another host equal) and the path by segments.
func matchesPattern(pattern string, u *url.URL) bool {
	p, err := url.Parse(pattern)
	if err != nil || strings.ToLower(u.Host) != p.Host {
		return false
	}
	want, got := strings.Split(p.Path, "/"), strings.Split(u.EscapedPath(), "/")
	for i, segment := range want {
		switch {
		case segment == "**":
			return len(got) > i && plainSegments(got[i:])
		case i >= len(got):
			return false
		case segment == "*":
			if !plainSegments(got[i : i+1]) {
				return false
			}
		case got[i] != segment:
			return false
		}
	}
	return len(got) == len(want)
}

// plainSegments are path segments a wildcard takes: unreserved characters
// only, and not a dot segment, so none can climb out of the path it names.
func plainSegments(segments []string) bool {
	for _, s := range segments {
		if s == "" || s == "." || s == ".." || strings.ContainsFunc(s, func(r rune) bool {
			return !(r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || strings.ContainsRune("-._~", r))
		}) {
			return false
		}
	}
	return true
}

// clientFill reads a new connection's client metadata through run (the
// server's Background) and saves its name, logo and app on every row of the
// user's for that client, so a reconnect made while it read gets them too. A
// failed read is logged and leaves them unknown, but a CIMD client's app
// follows from its id alone, so that is saved still.
type clientFill struct {
	store Store
	read  func(context.Context, string) (ClientMetadata, error)
	run   func(context.Context, func())
}

func (f clientFill) start(ctx context.Context, userID, clientID string) {
	ctx, cancel := obs.Detach(ctx, activityTimeout)
	f.run(ctx, func() {
		defer cancel()
		meta, err := f.read(ctx, clientID)
		if err != nil {
			obs.Log(ctx).Warn("mcp client metadata unread", "client", clientID, "error", err)
			meta = ClientMetadata{}
		}
		name, logo, app := clientName(meta.Name), clientLogo(meta.LogoURI), identifyApp(clientID, meta.RedirectURIs)
		if name == nil && logo == nil && app == "" {
			return
		}
		var appRef *string
		if app != "" {
			appRef = &app
		}
		if err := f.store.SetMCPConnectionClient(ctx, userID, clientID, name, logo, appRef); err != nil {
			obs.Log(ctx).Error("mcp client metadata unsaved", "client", clientID, "error", err)
		}
	})
}

// clientName is a client's name without control characters (Cc) or bidi
// controls, which could make it read as another's, trimmed and cut to the
// column; none is nil.
func clientName(name string) *string {
	name = strings.Map(func(r rune) rune {
		if unicode.IsControl(r) || unicode.Is(unicode.Bidi_Control, r) {
			return -1
		}
		return r
	}, name)
	if name = fieldlimits.Clamp(name, fieldlimits.MCPClientName); name == "" {
		return nil
	}
	return &name
}

// clientLogo keeps an absolute https logo URL that fits its column.
func clientLogo(raw string) *string {
	raw = strings.TrimSpace(raw)
	u, err := url.Parse(raw)
	if err != nil || u.Scheme != "https" || u.Host == "" || utf8.RuneCountInString(raw) > fieldlimits.MCPClientLogo {
		return nil
	}
	return &raw
}
