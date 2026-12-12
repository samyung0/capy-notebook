package main

import (
	"context"
	"errors"
	"fmt"
	"log"
	"net/http"
	netmail "net/mail"
	"net/url"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/redis/go-redis/v9"
	svix "github.com/svix/svix-webhooks/go"

	"github.com/samyung0/capy-notebook/server/internal/alibaba"
	"github.com/samyung0/capy-notebook/server/internal/assetcache"
	"github.com/samyung0/capy-notebook/server/internal/bank"
	"github.com/samyung0/capy-notebook/server/internal/blob"
	"github.com/samyung0/capy-notebook/server/internal/boardpictures"
	"github.com/samyung0/capy-notebook/server/internal/httpapi"
	"github.com/samyung0/capy-notebook/server/internal/mail"
	"github.com/samyung0/capy-notebook/server/internal/mcpserver"
	"github.com/samyung0/capy-notebook/server/internal/models"
	"github.com/samyung0/capy-notebook/server/internal/obs"
	"github.com/samyung0/capy-notebook/server/internal/pipeline"
	"github.com/samyung0/capy-notebook/server/internal/questions"
	"github.com/samyung0/capy-notebook/server/internal/ratelimit"
	"github.com/samyung0/capy-notebook/server/internal/reconcile"
	"github.com/samyung0/capy-notebook/server/internal/store"
)

func env(key, def string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return def
}

func envBool(key string) bool {
	return os.Getenv(key) == "true"
}

// envList splits a comma-separated env var, dropping blanks. Empty yields nil
// so callers can distinguish "unset" from "set to nothing".
func envList(key string) []string {
	raw := strings.Split(os.Getenv(key), ",")
	out := make([]string, 0, len(raw))
	for _, v := range raw {
		if v = strings.TrimSpace(v); v != "" {
			out = append(out, v)
		}
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

// rateLimitConfig disables limiting under e2e, where Playwright drives hundreds
// of requests per second through a handful of fixed users and would otherwise
// trip every budget.
func rateLimitConfig(appEnv, shareLinkSecret string) ratelimit.Config {
	cfg := ratelimit.DefaultConfig()
	cfg.ShareReadSecret = []byte(shareLinkSecret)
	if (appEnv == "e2e" && !loadTest) || envBool("RATE_LIMIT_DISABLED") {
		cfg.Disabled = true
		return cfg
	}
	if n := envInt("RATE_LIMIT_AI_PER_HOUR", 0); n > 0 {
		cfg.AI.Limit = n
	}
	return cfg
}

func envInt(key string, def int) int {
	if v := os.Getenv(key); v != "" {
		if n, err := strconv.Atoi(v); err == nil {
			return n
		}
	}
	return def
}

// requiredPageCap reads a parser page limit the API shares with the ingest host
// through deploy/env-manifest.json. There is no default: a missing or bad
// value stops the API instead of serving a limit the parser does not enforce.
func requiredPageCap(key string) (int, error) {
	n, err := strconv.Atoi(os.Getenv(key))
	if err != nil || n < 1 {
		return 0, fmt.Errorf("%s must be set to a positive page count", key)
	}
	return n, nil
}

// boardAssetCache opens the disk cache of the files collab draws boards with
// (assetcache): BOARD_ASSET_CACHE_DIR, which the image sets on its volume,
// and BOARD_ASSET_CACHE_BYTES, sized per host against its disk (Epo
// 2026-12-10: about 15-20 GB; deployment-runbook.md). Neither has a default.
func boardAssetCache(source assetcache.Source) (*assetcache.Cache, error) {
	dir := strings.TrimSpace(os.Getenv("BOARD_ASSET_CACHE_DIR"))
	if dir == "" {
		return nil, errors.New("BOARD_ASSET_CACHE_DIR must name the board asset cache's folder")
	}
	bytes, err := strconv.ParseInt(strings.TrimSpace(os.Getenv("BOARD_ASSET_CACHE_BYTES")), 10, 64)
	if err != nil || bytes < 1 {
		return nil, errors.New("BOARD_ASSET_CACHE_BYTES must be set to the board asset cache's size in bytes")
	}
	cache, err := assetcache.Open(dir, bytes, source)
	if err != nil {
		return nil, fmt.Errorf("board asset cache %s: %w", dir, err)
	}
	return cache, nil
}

func strongEmailSecret(value string) bool {
	if len(value) < 32 {
		return false
	}
	var classes uint8
	for _, ch := range value {
		switch {
		case ch >= 'a' && ch <= 'z':
			classes |= 1
		case ch >= 'A' && ch <= 'Z':
			classes |= 2
		case ch >= '0' && ch <= '9':
			classes |= 4
		default:
			classes |= 8
		}
	}
	count := 0
	for mask := uint8(1); mask <= 8; mask <<= 1 {
		if classes&mask != 0 {
			count++
		}
	}
	return count >= 3
}

// validateServiceSecrets refuses, outside development and e2e, a set
// PIPELINE_SECRET or the COLLABORATION_SECRET in use (its unset default is the
// development value) shorter than 32 characters, as SHARE_LINK_SECRET's floor.
// Local stacks keep their short development values.
func validateServiceSecrets(appEnv, pipelineSecret, collaborationSecret string) error {
	if appEnv == "development" || appEnv == "e2e" {
		return nil
	}
	if pipelineSecret != "" && len(pipelineSecret) < 32 {
		return errors.New("PIPELINE_SECRET must be at least 32 characters")
	}
	if len(collaborationSecret) < 32 {
		return errors.New("COLLABORATION_SECRET must be at least 32 characters and match the collaboration server's")
	}
	return nil
}

func validateAuthConfiguration(
	appEnv string,
	authDisabled, e2eAuth bool,
	clerkSecret, clerkWebhookSecret string,
) error {
	if authDisabled && appEnv != "development" && !e2eAuth {
		return errors.New("AUTH_DISABLED=true is only allowed when APP_ENV=development")
	}
	if !authDisabled && !e2eAuth && strings.TrimSpace(clerkSecret) == "" {
		return errors.New("CLERK_SECRET_KEY is required unless AUTH_DISABLED or E2E_AUTH is enabled")
	}
	if !authDisabled && !e2eAuth && strings.TrimSpace(clerkWebhookSecret) == "" {
		return errors.New("CLERK_WEBHOOK_SECRET is required unless AUTH_DISABLED or E2E_AUTH is enabled")
	}
	// A malformed secret would answer every delivery 500 after reading it,
	// which the provider retries.
	if strings.TrimSpace(clerkWebhookSecret) != "" {
		if _, err := svix.NewWebhook(clerkWebhookSecret); err != nil {
			return errors.New("CLERK_WEBHOOK_SECRET is not a Svix signing secret (whsec_ followed by base64)")
		}
	}
	return nil
}

// originConfiguration reads the CORS allowlist and the origins whose Clerk
// session tokens are accepted (their azp: COLLABORATION_ALLOWED_ORIGINS). A
// deployed gateway refuses to boot without the first or with a `*` in it, or
// with Clerk on and without the second (human deployment-runbook and
// authorization, 2026-10-21). Development and e2e reach the API through a
// same-origin proxy, so they may run without.
func originConfiguration(appEnv string, clerkOn bool) (corsOrigins, authorizedParties []string, err error) {
	corsOrigins = envList("CORS_ALLOWED_ORIGINS")
	authorizedParties = envList("COLLABORATION_ALLOWED_ORIGINS")
	if appEnv == "development" || appEnv == "e2e" {
		return corsOrigins, authorizedParties, nil
	}
	if len(corsOrigins) == 0 {
		return nil, nil, errors.New("CORS_ALLOWED_ORIGINS is required outside development and e2e")
	}
	if strings.Contains(strings.Join(corsOrigins, ","), "*") {
		return nil, nil, errors.New("CORS_ALLOWED_ORIGINS must list exact origins, without *, outside development and e2e")
	}
	if clerkOn && len(authorizedParties) == 0 {
		return nil, nil, errors.New("COLLABORATION_ALLOWED_ORIGINS is required with Clerk outside development and e2e")
	}
	return corsOrigins, authorizedParties, nil
}

func validateStripeConfiguration(secretKey, webhookSecret, pricePro string) error {
	billingEnabled := strings.TrimSpace(webhookSecret) != "" || strings.TrimSpace(pricePro) != ""
	if billingEnabled && strings.TrimSpace(secretKey) == "" {
		return errors.New("STRIPE_SECRET_KEY is required when Stripe billing is configured")
	}
	return nil
}

func openBlobStore(appEnv string) (blob.Store, error) {
	switch env("BLOB_BACKEND", "b2") {
	case "memory":
		if appEnv != "e2e" {
			return nil, errors.New("blob: memory backend is only allowed when APP_ENV=e2e")
		}
		log.Printf("blob store: in-memory (E2E; objects served under %s)", blob.ServedPath)
		return blob.NewServedMemory(), nil
	case "disk":
		if appEnv != "e2e" {
			return nil, errors.New("blob: disk backend is only allowed when APP_ENV=e2e")
		}
		root := env("BLOB_DISK_ROOT", os.TempDir()+"/capy-blobs")
		store, err := blob.NewDisk(root)
		if err != nil {
			return nil, err
		}
		log.Printf("blob store: disk root=%s", root)
		return store, nil
	default:
		b2, err := blob.NewB2(blob.B2Config{
			Endpoint:     env("B2_ENDPOINT", ""),
			Region:       env("B2_REGION", ""),
			Bucket:       env("B2_BUCKET", ""),
			KeyID:        env("B2_KEY_ID", ""),
			AppKey:       env("B2_APP_KEY", ""),
			UsePathStyle: envBool("B2_FORCE_PATH_STYLE"),
			PresignTTL:   time.Duration(envInt("B2_PRESIGN_TTL", 900)) * time.Second,
			LinkTTL:      time.Duration(envInt("B2_LINK_TTL", 300)) * time.Second,
		})
		if err != nil {
			return nil, err
		}
		hctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		if err := b2.HealthCheck(hctx); err != nil {
			return nil, err
		}
		// NewB2 parsed and checked the endpoint; only its scheme and host are logged.
		endpoint, _ := url.Parse(env("B2_ENDPOINT", ""))
		log.Printf("blob store: S3 bucket=%s endpoint=%s://%s (presigned URLs)", env("B2_BUCKET", ""), endpoint.Scheme, endpoint.Host)
		return b2, nil
	}
}

func main() {
	dsn := env("DATABASE_URL", "postgres://capy:capy@localhost:5432/capy?sslmode=disable")
	addr := env("ADDR", ":8080")
	parser := env("CAPY_PARSER", "opendataloader")
	appURL := env("APP_URL", "http://localhost:5173")
	// Every start names its environment, so local-only behaviour (AUTH_DISABLED,
	// API docs, the dev seed) never comes from a missing value.
	appEnv := os.Getenv("APP_ENV")
	if appEnv == "" {
		log.Fatal("APP_ENV must be set: development locally, e2e on the test stack, production when deployed")
	}
	authDisabled := envBool("AUTH_DISABLED")
	clerkSecret := env("CLERK_SECRET_KEY", "")
	clerkWebhookSecret := env("CLERK_WEBHOOK_SECRET", "")
	stripeSecretKey := env("STRIPE_SECRET_KEY", "")
	stripeWebhookSecret := env("STRIPE_WEBHOOK_SECRET", "")
	stripePricePro := env("STRIPE_PRICE_PRO", "")

	// Before anything else logs: this redirects the stdlib logger used
	// throughout the process into structured output.
	obs.Init("gateway", appEnv)
	shutdownSentry := obs.InitSentry(obs.SentryConfig{
		DSN:         env("SENTRY_DSN", ""),
		Environment: env("SENTRY_ENVIRONMENT", appEnv),
		Release:     env("RELEASE_SHA", ""),
		SampleRate:  env("SENTRY_TRACES_SAMPLE_RATE", "0.1"),
		Service:     "gateway",
	})
	defer shutdownSentry()

	emailBackend := env("EMAIL_BACKEND", "")
	cloudflareAccountID := env("CLOUDFLARE_ACCOUNT_ID", "")
	cloudflareEmailToken := env("CLOUDFLARE_EMAIL_TOKEN", "")
	emailFrom := env("EMAIL_FROM", "")
	emailReplyTo := env("EMAIL_REPLY_TO", "")
	emailUnsubscribeSecret := env("EMAIL_UNSUBSCRIBE_SECRET", "")
	if (emailBackend == "cloudflare" || (emailBackend == "" && cloudflareEmailToken != "")) &&
		!strongEmailSecret(emailUnsubscribeSecret) {
		log.Fatal("EMAIL_UNSUBSCRIBE_SECRET must be at least 32 bytes and contain at least 3 character classes when email delivery is enabled")
	}

	e2eAuth := envBool("E2E_AUTH")
	e2eSecret := env("E2E_AUTH_SECRET", "")
	e2eUserIDs := strings.Split(env("E2E_AUTH_USER_IDS", ""), ",")
	if e2eAuth && e2eSecret == "" {
		log.Fatal("E2E_AUTH=true requires a non-empty E2E_AUTH_SECRET")
	}
	if e2eAuth && appEnv != "e2e" {
		log.Fatal("E2E_AUTH=true is only allowed when APP_ENV=e2e")
	}
	if e2eAuth && (len(e2eUserIDs) == 0 || strings.TrimSpace(e2eUserIDs[0]) == "") {
		log.Fatal("E2E_AUTH=true requires E2E_AUTH_USER_IDS")
	}
	if err := validateAuthConfiguration(
		appEnv, authDisabled, e2eAuth, clerkSecret, clerkWebhookSecret,
	); err != nil {
		log.Fatal(err)
	}
	if err := validateStripeConfiguration(
		stripeSecretKey, stripeWebhookSecret, stripePricePro,
	); err != nil {
		log.Fatal(err)
	}
	corsOrigins, authorizedParties, err := originConfiguration(
		appEnv, strings.TrimSpace(clerkSecret) != "" && !authDisabled,
	)
	if err != nil {
		log.Fatal(err)
	}
	// The MCP endpoint for outside agents (openwiki/mcp.md): all three or
	// none, and with them the download links' own secret.
	mcpConfig := mcpserver.Config{
		Hosts:       envList("MCP_HOSTS"),
		ResourceURL: env("MCP_RESOURCE_URL", ""),
		Issuer:      env("MCP_CLERK_ISSUER", ""),
		LinkSecret:  []byte(os.Getenv("MCP_LINK_SECRET")),
	}
	if err := mcpConfig.Validate(); err != nil {
		log.Fatal(err)
	}
	if mcpConfig.Enabled() && strings.TrimSpace(clerkSecret) == "" {
		log.Fatal("MCP_HOSTS requires CLERK_SECRET_KEY: MCP tokens are checked against the Clerk instance's keys")
	}
	// Where send_feedback's digest goes (Epo 2026-12-03): Capy's support inbox.
	supportEmail := strings.TrimSpace(env("SUPPORT_EMAIL", ""))
	if mcpConfig.Enabled() {
		if _, err := netmail.ParseAddress(supportEmail); err != nil {
			log.Fatalf("MCP_HOSTS requires SUPPORT_EMAIL, the address MCP's send_feedback digest is emailed to: %v", err)
		}
	}
	parseMaxPages, err := requiredPageCap("CAPY_PARSE_MAX_PAGES")
	if err != nil {
		log.Fatal(err)
	}
	parseMaxOCRPages, err := requiredPageCap("CAPY_PARSE_OCR_PAGE_CAP")
	if err != nil {
		log.Fatal(err)
	}
	voice, err := alibaba.New(env("ALIBABA_MODELSTUDIO_KEY", ""), env("ALIBABA_MODELSTUDIO_URL", ""))
	if err != nil {
		log.Fatal(err)
	}
	for i := range e2eUserIDs {
		e2eUserIDs[i] = strings.TrimSpace(e2eUserIDs[i])
	}
	if e2eAuth {
		log.Println("E2E auth enabled (X-E2E-User-Id / X-E2E-Secret)")
	}

	ctx, cancelRuntime := context.WithCancel(context.Background())
	defer cancelRuntime()
	st, err := store.Open(ctx, dsn)
	if err != nil {
		log.Fatalf("db connect: %v", err)
	}
	defer st.Close()
	st.ConfigureCollaboration(
		env("COLLABORATION_INTERNAL_URL", ""),
		env("COLLABORATION_SECRET", ""),
	)
	shareLinkSecret := os.Getenv("SHARE_LINK_SECRET")
	if len(shareLinkSecret) < 32 {
		log.Fatal("SHARE_LINK_SECRET must be at least 32 characters and match the site Worker's")
	}
	st.ConfigureShareLinks(shareLinkSecret)

	blobStore, err := openBlobStore(appEnv)
	if err != nil {
		log.Fatalf("blob store: %v", err)
	}
	// The pictures collab draws canvases with, through the disk cache, and
	// the draws publishing waits on (todo-canvas-picture-renderer.md §2, §7).
	assets, err := boardAssetCache(blobStore)
	if err != nil {
		log.Fatal(err)
	}
	boardPictures := boardpictures.New(st, blobStore, assets)
	st.ConfigureCanvasPictures(boardPictures)
	// A draft publishing with many lost canvas pictures is drawn here, two at
	// a time, from what waits at start on (Epo 2026-12-12).
	go boardpictures.NewWorker(boardPictures, st).Run(ctx)

	pipeSecret := env("PIPELINE_SECRET", "")
	collaborationSecret := env("COLLABORATION_SECRET", "dev-collaboration-secret")
	if err := validateServiceSecrets(appEnv, pipeSecret, collaborationSecret); err != nil {
		log.Fatal(err)
	}
	var pipe *pipeline.Client
	if u := env("PIPELINE_URL", ""); u != "" {
		pipe = pipeline.New(u, pipeSecret)
		log.Printf("pipeline at %s", u)
	}

	var rdb *redis.Client
	if u := env("REDIS_URL", ""); u != "" {
		opt, err := redis.ParseURL(u)
		if err != nil {
			log.Fatalf("redis url: %v", err)
		}
		rdb = redis.NewClient(opt)
		defer rdb.Close()
		log.Printf("redis at %s", opt.Addr)
	}

	if env("MIGRATE", "true") == "true" {
		if err := st.Migrate(ctx); err != nil {
			log.Fatalf("migrate: %v", err)
		}
		if store.ShouldApplyDevSeed(appEnv) {
			if err := st.ApplyDevSeed(ctx); err != nil {
				log.Fatalf("dev seed: %v", err)
			}
		}
		log.Println("migrations applied")
	}
	if err := st.LoadPlanLimits(ctx); err != nil {
		log.Fatalf("plan limits: %v", err)
	}
	if err := st.AbortOrphanedStreams(ctx); err != nil {
		log.Fatalf("abort orphaned streams: %v", err)
	}
	if err := st.FailOrphanedExtractions(ctx); err != nil {
		log.Fatalf("fail orphaned extractions: %v", err)
	}

	modelReg, err := models.New(ctx, st.Pool())
	if err != nil {
		log.Fatalf("model registry: %v", err)
	}
	st.SetModelRegistry(modelReg)
	go modelReg.Poll(ctx)

	emailSender, err := newEmailSender(appEnv, emailBackend, cloudflareAccountID, cloudflareEmailToken, emailFrom, emailReplyTo)
	if err != nil {
		log.Fatalf("email sender: %v", err)
	}
	// E2E asserts on delivered mail over HTTP rather than by parsing container
	// stdout, which depends on the log driver and on flush timing.
	var mailRecorder *mail.RecordingSender
	if appEnv == "e2e" {
		mailRecorder = mail.NewRecordingSender(emailSender)
		emailSender = mailRecorder
	}
	emailDispatcherDone := make(chan struct{})
	go func() {
		defer close(emailDispatcherDone)
		runEmailDispatcher(ctx, st, emailSender, normalizeAppURL(appURL), emailUnsubscribeSecret)
	}()

	go func() {
		expire := func() {
			removed, count, err := st.ExpireWorkspaceInvitesWithResult(ctx)
			if err != nil {
				if ctx.Err() == nil {
					log.Printf("expire workspace invites: %v", err)
				}
				return
			}
			publishNotificationRemovals(ctx, rdb, removed)
			if count > 0 {
				log.Printf("expired %d workspace invite(s)", count)
			}
		}
		expire()
		ticker := time.NewTicker(time.Minute)
		defer ticker.Stop()
		for {
			select {
			case <-ticker.C:
				expire()
			case <-ctx.Done():
				return
			}
		}
	}()

	// Upload sweep. Both upload flows share one table, so this is one call; it
	// only writes off reservations and queues object paths. The bucket is never
	// touched here — the reaper below owns that, which is what lets objects
	// orphaned by cascading deletes be collected by the same path.
	go func() {
		sweep := func() {
			if _, err := st.SweepExpiredUploads(ctx, 100); err != nil && ctx.Err() == nil {
				log.Printf("sweep expired uploads: %v", err)
			}
			if err := st.PruneUploadSessions(ctx); err != nil && ctx.Err() == nil {
				log.Printf("prune upload sessions: %v", err)
			}
			if err := st.PruneDailyUsage(ctx); err != nil && ctx.Err() == nil {
				log.Printf("prune anonymous grading usage: %v", err)
			}
			if err := st.PruneEditIncidents(ctx); err != nil && ctx.Err() == nil {
				log.Printf("prune edit incidents: %v", err)
			}
			if err := st.PruneBankCommentNotices(ctx); err != nil && ctx.Err() == nil {
				log.Printf("prune bank comment notices: %v", err)
			}
			if err := st.PruneMCPActivity(ctx); err != nil && ctx.Err() == nil {
				log.Printf("prune MCP activity: %v", err)
			}
		}
		sweep()
		ticker := time.NewTicker(time.Minute)
		defer ticker.Stop()
		for {
			select {
			case <-ticker.C:
				sweep()
			case <-ctx.Done():
				return
			}
		}
	}()

	go runTrashSweep(ctx, st)
	go runBlobReaper(ctx, st, blobStore, artifactTTL{
		CaptionDays: envInt("CAPY_CAPTION_CACHE_TTL_DAYS", 90),
	}, assets)
	go runBlobSweep(ctx, st, blobStore)
	go runOverQuotaNoticeWorker(ctx, st)
	go runCollaborationEvictionWorker(ctx, st, rdb)
	go runSourceBatchWorker(ctx, st, rdb)
	go runIndexCopyWorker(ctx, st, rdb)
	go runBankCommentDigestWorker(ctx, st, emailSender, appURL)
	if mcpConfig.Enabled() {
		go runMCPFeedbackDigestWorker(ctx, st, emailSender, supportEmail, appURL)
	}

	bankStore := bank.New(env("BANK_DATABASE_URL", ""), env("BANK_EDITOR_DATABASE_URL", ""), env("BANK_ASSETS_URL", ""), env("LIBRARY_DATABASE_URL", ""))
	go runAccountPurgeWorker(ctx, st, bankStore.ForgetUser, clerkSecret != "")
	// Questions copied from the bank into quizzes keep linking its figures.
	questions.QuizBankAssetsURL = env("BANK_ASSETS_URL", "")
	defer bankStore.Close()
	var bankAssets bank.AssetWriter
	if bankStore.Editable() && env("BANK_PUBLIC_B2_BUCKET", "") != "" {
		assets, err := blob.NewB2(blob.B2Config{Endpoint: env("BANK_PUBLIC_B2_ENDPOINT", ""), Region: env("BANK_PUBLIC_B2_REGION", ""), Bucket: env("BANK_PUBLIC_B2_BUCKET", ""), KeyID: env("BANK_PUBLIC_B2_KEY_ID", ""), AppKey: env("BANK_PUBLIC_B2_APP_KEY", "")})
		if err != nil {
			log.Printf("bank asset upload unavailable: %v", err)
		} else {
			bankAssets = assets
		}
	}
	cfg := httpapi.Config{
		Bank:                   bankStore,
		BankAssets:             bankAssets,
		BankAssetsURL:          env("BANK_ASSETS_URL", ""),
		BankCommentEmail:       env("BANK_COMMENT_EMAIL", ""),
		ReleaseSHA:             env("RELEASE_SHA", ""),
		APIDocs:                appEnv == "development",
		ClerkSecretKey:         clerkSecret,
		ClerkWebhookSecret:     clerkWebhookSecret,
		AuthDisabled:           authDisabled,
		DevUserID:              env("DEV_USER_ID", "u_1"),
		E2EAuth:                e2eAuth,
		E2ESecret:              e2eSecret,
		E2EUserIDs:             e2eUserIDs,
		StripeSecretKey:        stripeSecretKey,
		StripeWebhookSecret:    stripeWebhookSecret,
		StripePricePro:         stripePricePro,
		AppURL:                 appURL,
		EmailUnsubscribeSecret: emailUnsubscribeSecret,
		CollaborationSecret:    collaborationSecret,
		CollaborationURL:       env("COLLABORATION_URL", "ws://localhost:1234"),
		PipelineSecret:         pipeSecret,
		ParseMaxPages:          parseMaxPages,
		ParseMaxOCRPages:       parseMaxOCRPages,
		AllowedOrigins:         corsOrigins,
		AuthorizedParties:      authorizedParties,
		RateLimit:              rateLimitConfig(appEnv, shareLinkSecret),
		ModelRegistry:          modelReg,
		Voice:                  voice,
		MCP:                    mcpConfig,
		BoardPictures:          boardPictures,
	}
	if mailRecorder != nil {
		cfg.MailRecorder = mailRecorder
	}

	// Read-back spools of completes a crashed run left behind.
	httpapi.RemoveUploadSpools(os.TempDir())
	srv := httpapi.NewServer(addr, httpapi.New(st, blobStore, pipe, rdb, parser, cfg))
	// After New: a paper the sweep submits starts its read through the handler.
	go runAssignmentSweep(ctx, st, rdb)
	runUsageWorkers(ctx, st, rdb, reconcile.Config{
		StripeSecretKey: cfg.StripeSecretKey,
		StripePricePro:  cfg.StripePricePro,
	})
	runPoolWaitLog(ctx, st.Pool())

	go func() {
		log.Printf("capy-notebook gateway listening on %s", addr)
		if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			log.Fatalf("serve: %v", err)
		}
	}()

	stop := make(chan os.Signal, 1)
	signal.Notify(stop, os.Interrupt, syscall.SIGTERM)
	<-stop

	log.Println("shutting down…")
	cancelRuntime()
	shutCtx, cancelShutdown := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancelShutdown()
	select {
	case <-emailDispatcherDone:
	case <-shutCtx.Done():
		log.Println("email dispatcher did not stop before shutdown deadline")
	}
	_ = srv.Shutdown(shutCtx)
}
