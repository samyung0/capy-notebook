package ratelimit

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"math"
	"net/http"
	"net/netip"
	"strconv"
	"strings"
	"time"

	"github.com/samyung0/capy-notebook/server/internal/obs"
	"github.com/samyung0/capy-notebook/server/internal/store"
)

// class is the route bucket a request falls into. Classes exist because a
// request's cost varies by four orders of magnitude across this API: listing
// workspaces touches one index, while a chat turn runs an agent loop of up to
// four model calls plus embeddings.
type class int

const (
	classExempt class = iota
	classDefault
	classAI
	classEditor
	classUpload
	// classImport is a Drive/OneDrive import route: an upload that also calls
	// Clerk, so it takes both the upload and the integration bucket.
	classImport
	classIntegration
	classIncident
	classThumbnail
	classVoice
	classReview
	classBankComment
	classAssignment
)

// aiSuffixes are the model-backed routes. Matching by suffix rather than exact
// path keeps this correct across the {id} parameter without re-deriving chi's
// route patterns.
var aiSuffixes = []string{
	"/chat/stream",
	"/generate",
	// Make a quiz: one start reads up to 40 pages with a vision model.
	"/extractions",
	// Server grading, which sends open answers to a model: a quiz, review or bank
	// check, one question each. A shared page's check, under /api/public/, calls
	// no model.
	"/check",
}

// editorAssetCheck reads which images and audio the caller may open and calls
// no model: the default class, though it ends in /check.
const editorAssetCheck = "/api/editor-assets/check"

var editorSuffixes = []string{
	"/ai/copilot",
}

var importSuffixes = []string{
	"/sources/import",
	"/sources/import-inspect",
	"/sources/import-content",
}

// A browser upload's create takes the upload class in its handler, which
// answers an upload past it when to send instead of a plain 429 (Q282,
// amended 2026-12-02: wait until T; ratelimit.Limiter.TakeUpload).
var uploadSuffixes = []string{
	// A blank Office file the Create tab stores, bytes and all.
	"/files/blank",
	// A file removed before it was sent, counted into its batch.
	"/removed",
}

// exemptPrefixes must never be limited.
//
// Webhooks are the important entry: Stripe and Clerk deliver subscription and
// identity changes here, and a 429 turns into billing state that silently
// drifts out of sync. They authenticate by signature, and both providers apply
// their own delivery rate; the edge treats any other source normally
// (deploy/cloudflare/rules.json).
var exemptPrefixes = []string{
	"/webhooks/",
	"/api/internal/",
	// Collaboration has no Clerk identity; all rooms share its service IP.
	// The gateway checks X-Collaboration-Secret before reading the body.
	"/internal/collaboration/",
}

func classify(method, path string) class {
	// Container health checks; only these exact paths.
	if path == "/healthz" || path == "/readyz" {
		return classExempt
	}
	for _, prefix := range exemptPrefixes {
		if strings.HasPrefix(path, prefix) {
			return classExempt
		}
	}
	// Share routes key on the client address, which a whole classroom shares;
	// a shared page's check calls no model, so it takes no AI burst guard.
	if strings.HasPrefix(path, "/api/public/") {
		return classDefault
	}
	if path == "/api/edit-incidents" {
		return classIncident
	}
	if path == editorAssetCheck {
		return classDefault
	}
	if (strings.HasPrefix(path, "/api/files/") || strings.HasPrefix(path, "/api/canvases/")) &&
		strings.HasSuffix(path, "/thumbnail") {
		return classThumbnail
	}
	// A drawing answer's board, image and pictures, up to about 11 MiB a
	// request (Done).
	if strings.HasPrefix(path, "/api/assignment-attempts/") && strings.Contains(path, "/drawings/") {
		return classUpload
	}
	// Clerk Backend API callers: the connected providers, picker tokens and
	// disconnects, and a profile save (which reads the Clerk photo).
	if path == "/api/integrations" || strings.HasPrefix(path, "/api/integrations/") ||
		(method == http.MethodPatch && path == "/api/me") {
		return classIntegration
	}
	// A workspace chat's recordings and the account chat's (review r1 F1).
	if path == "/api/voice-transcriptions" ||
		(strings.HasPrefix(path, "/api/workspaces/") && strings.HasSuffix(path, "/voice-transcriptions")) {
		return classVoice
	}
	// A new review session reads the whole review pool, every quiz and set
	// parsed, and so does its start dialog's question count; continuing one
	// reads only its own items.
	if strings.HasPrefix(path, "/api/workspaces/") && (strings.HasSuffix(path, "/review") || strings.HasSuffix(path, "/study/question-count")) {
		return classReview
	}
	if method == http.MethodPost && strings.HasPrefix(path, "/api/bank/questions/") && strings.HasSuffix(path, "/comments") {
		return classBankComment
	}
	// Making an assignment and publishing a draft: each reaches every member's
	// To do.
	if method == http.MethodPost &&
		((strings.HasPrefix(path, "/api/workspaces/") && strings.HasSuffix(path, "/assignments")) ||
			(strings.HasPrefix(path, "/api/assignments/") && strings.HasSuffix(path, "/publish"))) {
		return classAssignment
	}
	for _, suffix := range editorSuffixes {
		if strings.HasSuffix(path, suffix) {
			return classEditor
		}
	}
	for _, suffix := range aiSuffixes {
		if strings.HasSuffix(path, suffix) {
			return classAI
		}
	}
	for _, suffix := range importSuffixes {
		if strings.HasSuffix(path, suffix) {
			return classImport
		}
	}
	for _, suffix := range uploadSuffixes {
		if strings.HasSuffix(path, suffix) {
			return classUpload
		}
	}
	return classDefault
}

// ShareReadHeader is the site Worker's proof on its reads of /api/public/:
// "{unix seconds}.{visitor address}.{base64url HMAC-SHA256 with
// SHARE_LINK_SECRET over "share-read:v2:{unix seconds}:{address}:{path}"}"
// (workers/site/shareRead.ts). The address is the visitor's CF-Connecting-IP,
// which a same-zone Worker subrequest does not carry on its own.
const ShareReadHeader = "X-Capy-Share-Read"

// shareReadWindow is how far a header's time may be from the gateway's: a
// header is good for one path and about a minute.
const shareReadWindow = time.Minute

// publicShareToken returns the share token of a GET or HEAD read under
// /api/public/{kind}/{token}/.
func publicShareToken(r *http.Request) (string, bool) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		return "", false
	}
	parts := strings.SplitN(r.URL.Path, "/", 6)
	if len(parts) < 5 || parts[1] != "api" || parts[2] != "public" || parts[4] == "" {
		return "", false
	}
	return parts[4], true
}

// signedShareToken is whether token is a share link signed with
// SHARE_LINK_SECRET.
func (l *Limiter) signedShareToken(token string) bool {
	_, ok := store.VerifyShareToken(l.cfg.ShareReadSecret, token)
	return ok
}

// signedVisitor returns the visitor address a valid ShareReadHeader signs for
// this path, within shareReadWindow of now.
func signedVisitor(r *http.Request, secret []byte, now time.Time) (string, bool) {
	if len(secret) == 0 {
		return "", false
	}
	stamp, rest, ok := strings.Cut(r.Header.Get(ShareReadHeader), ".")
	dot := strings.LastIndex(rest, ".")
	if !ok || dot < 0 {
		return "", false
	}
	address, mac := rest[:dot], rest[dot+1:]
	if _, err := netip.ParseAddr(address); err != nil {
		return "", false
	}
	seconds, err := strconv.ParseInt(stamp, 10, 64)
	if err != nil {
		return "", false
	}
	if age := now.Sub(time.Unix(seconds, 0)); age > shareReadWindow || age < -shareReadWindow {
		return "", false
	}
	sum := hmac.New(sha256.New, secret)
	sum.Write([]byte("share-read:v2:" + stamp + ":" + address + ":" + r.URL.Path))
	want := base64.RawURLEncoding.EncodeToString(sum.Sum(nil))
	if !hmac.Equal([]byte(want), []byte(mac)) {
		return "", false
	}
	return address, true
}

// Middleware applies per-user (or per-address when anonymous) limits. It must
// run after authentication so userFunc can name the caller; unauthenticated
// requests fall back to the client address, which is only trustworthy while
// the origin refuses non-Cloudflare traffic.
func Middleware(l *Limiter, userFunc func(*http.Request) string) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		if l == nil {
			return next
		}
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			routeClass := classify(r.Method, r.URL.Path)
			if routeClass == classExempt {
				next.ServeHTTP(w, r)
				return
			}

			userID := userFunc(r)
			// Share reads count per visitor and shared page together (Epo
			// 2026-10-24, Q244): a signed-in visitor by user, a signed-out one
			// by address (IPv6 by its /56), the site Worker's reads by the
			// visitor address they sign; an unsigned or forged claim counts by
			// the request's own address. The bucket replaces the base one, so
			// a read is charged once. A token we did not sign counts in the
			// base bucket, so a made-up one gets no bucket of its own (Q308).
			if token, ok := publicShareToken(r); ok && l.signedShareToken(token) {
				visitor := "user:" + userID
				if userID == "" {
					address, signed := signedVisitor(r, l.cfg.ShareReadSecret, l.clock().Now())
					if !signed {
						address = obs.ClientIP(r)
					}
					visitor = "ip:" + obs.FoldAddress(address)
				}
				share := bucket{key: "share:" + visitor + ":" + token, rule: l.cfg.SharePage, code: "rate_limited"}
				if l.admitOrRefuse(w, r, []bucket{share}, time.Time{}) {
					next.ServeHTTP(w, r)
				}
				return
			}
			subject, scope := "ip:"+obs.ClientAddress(r), "ip"
			// The site Worker's sitemap reads count by the visitor address
			// they sign (Epo 2026-12-17); unsigned, every crawler would share
			// the Worker's one bucket.
			if r.URL.Path == "/api/public/sitemap.xml" {
				if address, signed := signedVisitor(r, l.cfg.ShareReadSecret, l.clock().Now()); signed {
					subject = "ip:" + obs.FoldAddress(address)
				}
			}
			rule := l.cfg.Anonymous
			if userID != "" {
				subject, scope = "user:"+userID, "user"
				rule = l.cfg.Authenticated
			}
			var base []bucket
			if !baseTaken(r.Context()) {
				base = []bucket{{key: scope + ":base:" + subject, rule: rule, code: "rate_limited"}}
			}
			class := l.classBuckets(routeClass, subject)
			buckets := append(base, class...)

			switch {
			case answerCheck(r.Method, r.URL.Path):
				// An answer check waits behind its spinner, then is graded or
				// refused.
				if !l.admitOrRefuse(w, r, buckets, l.clock().Now().Add(MaxWait)) {
					return
				}
			case chatSend(r.Method, r.URL.Path):
				// A chat send whose AI buckets admit it within MaxWait waits
				// in its stream, which shows the wait (PendingWait).
				deadline := l.clock().Now().Add(MaxWait)
				if !l.admitOrRefuse(w, r, base, time.Time{}) {
					return
				}
				rest, refusal, err := l.admit(r.Context(), class, time.Time{})
				switch {
				case err != nil:
					unavailable(w, r, err)
					return
				case refusal != nil && refusal.RetryAfter > MaxWait:
					reject(w, r, refusal.RetryAfter, refusal.Code)
					return
				case refusal != nil:
					wait := Wait(func(ctx context.Context) error {
						_, refusal, err := l.admit(ctx, rest, deadline)
						if err != nil {
							return &Refusal{Code: "rate_limit_unavailable", RetryAfter: unavailableRetrySeconds * time.Second}
						}
						if refusal != nil {
							return refusal
						}
						return nil
					})
					r = r.WithContext(context.WithValue(r.Context(), waitKey{}, wait))
				}
			default:
				if !l.admitOrRefuse(w, r, buckets, time.Time{}) {
					return
				}
			}
			next.ServeHTTP(w, r)
		})
	}
}

type baseTakenKey struct{}

// WithBaseTaken marks an in-process request whose caller already spent the
// general allowance for it: an MCP tool's request through the app router,
// whose MCP message took user:base once (TakeBase, todo-mcp.md §7). The
// middleware then takes only the route's class buckets, so one call is
// charged once. A context value, so no request from the network carries it.
func WithBaseTaken(ctx context.Context) context.Context {
	return context.WithValue(ctx, baseTakenKey{}, true)
}

func baseTaken(ctx context.Context) bool {
	taken, _ := ctx.Value(baseTakenKey{}).(bool)
	return taken
}

// classBuckets are the tighter budgets the expensive classes carry on top of
// the general one rather than replacing it, so a caller cannot spend their
// whole general allowance on model calls. The AI and upload buckets refuse
// while Redis cannot count them.
func (l *Limiter) classBuckets(routeClass class, subject string) []bucket {
	switch routeClass {
	case classAI:
		return []bucket{
			{key: "ai:" + subject, rule: l.cfg.AI, code: "ai_rate_limited", failClosed: true},
			{key: "ai-burst:" + subject, rule: l.cfg.AIBurst, code: "ai_rate_limited", failClosed: true},
		}
	case classEditor:
		return []bucket{{key: "editor:" + subject, rule: l.cfg.Editor, code: "ai_rate_limited"}}
	case classUpload:
		return []bucket{{key: "upload:" + subject, rule: l.cfg.Upload, code: "upload_rate_limited", failClosed: true}}
	case classImport:
		return []bucket{
			{key: "upload:" + subject, rule: l.cfg.Upload, code: "upload_rate_limited", failClosed: true},
			{key: "integration:" + subject, rule: l.cfg.Integration, code: "rate_limited"},
		}
	case classIntegration:
		return []bucket{{key: "integration:" + subject, rule: l.cfg.Integration, code: "rate_limited"}}
	case classIncident:
		return []bucket{{key: "incident:" + subject, rule: l.cfg.Incident, code: "rate_limited"}}
	case classThumbnail:
		return []bucket{{key: "thumbnail:" + subject, rule: l.cfg.Thumbnail, code: "rate_limited"}}
	case classVoice:
		// Each recording is a paid transcription, so it refuses like the AI
		// class while Redis cannot count it.
		return []bucket{{key: "voice:" + subject, rule: l.cfg.Voice, code: "ai_rate_limited", failClosed: true}}
	case classReview:
		return []bucket{{key: "review:" + subject, rule: l.cfg.Review, code: "rate_limited"}}
	case classBankComment:
		return []bucket{{key: "bank-comment:" + subject, rule: l.cfg.BankComment, code: "rate_limited"}}
	case classAssignment:
		return []bucket{{key: "assignment:" + subject, rule: l.cfg.Assignment, code: "rate_limited"}}
	}
	return nil
}

// admitOrRefuse admits the request through buckets by deadline, or answers
// the refusal (429, or 503 while a fail-closed bucket cannot be counted) and
// reports false.
func (l *Limiter) admitOrRefuse(w http.ResponseWriter, r *http.Request, buckets []bucket, deadline time.Time) bool {
	_, refusal, err := l.admit(r.Context(), buckets, deadline)
	switch {
	case err != nil:
		unavailable(w, r, err)
		return false
	case refusal != nil:
		reject(w, r, refusal.RetryAfter, refusal.Code)
		return false
	}
	return true
}

func reject(w http.ResponseWriter, r *http.Request, retry time.Duration, code string) {
	// Rounded up: a client that waits exactly this long is let through.
	seconds := max(int(math.Ceil(retry.Seconds())), 1)
	obs.Log(r.Context()).Warn("rate limited",
		"path", obs.LogPath(r.URL.Path),
		"code", code,
		"retry_after_s", seconds,
	)
	w.Header().Set("Retry-After", strconv.Itoa(seconds))
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusTooManyRequests)
	_, _ = w.Write([]byte(`{"code":"` + code + `","message":"too many requests","retryAfterSeconds":` + strconv.Itoa(seconds) + `}`))
}

// unavailableRetrySeconds is the wait a fail-closed refusal names.
const unavailableRetrySeconds = 5

func unavailable(w http.ResponseWriter, r *http.Request, err error) {
	obs.Log(r.Context()).Warn("rate limiter unavailable",
		"path", obs.LogPath(r.URL.Path),
		"error", err,
	)
	w.Header().Set("Retry-After", strconv.Itoa(unavailableRetrySeconds))
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusServiceUnavailable)
	_, _ = w.Write([]byte(`{"code":"rate_limit_unavailable","message":"try again shortly","retryAfterSeconds":` +
		strconv.Itoa(unavailableRetrySeconds) + `}`))
}
