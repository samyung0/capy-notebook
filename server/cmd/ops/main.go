package main

import (
	"context"
	"errors"
	"log"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"syscall"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/samyung0/capy-notebook/server/internal/obs"
	"github.com/samyung0/capy-notebook/server/internal/ops"
	"github.com/samyung0/capy-notebook/server/internal/store"
)

func env(key, fallback string) string {
	if value := os.Getenv(key); value != "" {
		return value
	}
	return fallback
}

func envInt(key string, fallback int) int {
	value, err := strconv.Atoi(os.Getenv(key))
	if err != nil {
		return fallback
	}
	return value
}

func openPool(ctx context.Context, dsn, name string) *pgxpool.Pool {
	if dsn == "" {
		log.Fatalf("%s is required", name)
	}
	config, err := pgxpool.ParseConfig(dsn)
	if err != nil {
		log.Fatalf("%s: %v", name, err)
	}
	config.MaxConns = 2
	if name == "OPS_DATABASE_URL" {
		config.MaxConns = 4
	}
	config.MinConns = 0
	config.MaxConnLifetime = 30 * time.Minute
	config.ConnConfig.RuntimeParams["statement_timeout"] = "15000"
	pool, err := pgxpool.NewWithConfig(ctx, config)
	if err != nil {
		log.Fatalf("%s: %v", name, err)
	}
	if err := pool.Ping(ctx); err != nil {
		pool.Close()
		log.Fatalf("%s ping: %v", name, err)
	}
	return pool
}

func main() {
	cfg := ops.ConfigFromEnv()
	if err := cfg.Validate(); err != nil {
		log.Fatalf("ops security configuration: %v", err)
	}

	obs.Init("ops", cfg.AppEnv)
	shutdownSentry := obs.InitSentry(obs.SentryConfig{
		DSN: env("SENTRY_DSN", ""), Environment: env("SENTRY_ENVIRONMENT", cfg.AppEnv),
		Release:    env("RELEASE_SHA", ""),
		SampleRate: env("SENTRY_TRACES_SAMPLE_RATE", "0.1"), Service: "ops",
	})
	defer shutdownSentry()

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	readPool := openPool(ctx, cfg.DatabaseURL, "OPS_DATABASE_URL")
	readApp := store.NewWithPool(readPool)
	defer readApp.Close()
	if !cfg.AllowOwnerDSN() {
		if err := ops.ValidateDatabaseRole(ctx, readPool, ops.ReadDatabaseRole); err != nil {
			log.Fatalf("OPS_DATABASE_URL: %v", err)
		}
		if err := ops.ProbeDatabaseRole(
			ctx, cfg.AdminDatabaseURL, ops.AdminDatabaseRole,
		); err != nil {
			log.Fatalf("OPS_ADMIN_DATABASE_URL: %v", err)
		}
	}
	if err := readApp.LoadPlanLimits(ctx); err != nil {
		log.Fatalf("plan limits: %v", err)
	}
	read := ops.NewReadStore(readApp)
	ingestSources := []ops.IngestReadSource{{
		Environment: cfg.IngestPrimaryEnv,
		DB:          readPool,
	}}
	secondaryPools := []*pgxpool.Pool{}
	for _, source := range []struct {
		environment string
		dsn         string
		name        string
	}{
		{environment: "uat", dsn: cfg.IngestUATDatabaseURL, name: "OPS_INGEST_UAT_DATABASE_URL"},
		{environment: "local", dsn: cfg.IngestLocalDatabaseURL, name: "OPS_INGEST_LOCAL_DATABASE_URL"},
	} {
		if source.dsn == "" {
			continue
		}
		pool := openPool(ctx, source.dsn, source.name)
		if !cfg.AllowOwnerDSN() {
			if err := ops.ValidateDatabaseRole(ctx, pool, ops.SecondaryReadDatabaseRole); err != nil {
				pool.Close()
				log.Fatalf("%s: %v", source.name, err)
			}
		}
		secondaryPools = append(secondaryPools, pool)
		ingestSources = append(ingestSources, ops.IngestReadSource{
			Environment: source.environment,
			DB:          pool,
		})
	}
	defer func() {
		for _, pool := range secondaryPools {
			pool.Close()
		}
	}()
	read.SetIngestSources(ingestSources)
	// The library database is owned by the library loader, not by migrations:
	// it has its own schema and its own read-only role, so the app role
	// contract does not apply. It also lives on another host, so it opens
	// lazily: an unreachable library fails its own routes and leaves the rest
	// of the dashboard working.
	if cfg.LibraryDatabaseURL != "" {
		read.SetLibraryDSN(cfg.LibraryDatabaseURL)
		defer read.CloseLibrary()
	}
	admin := ops.NewLazyAdminStore(cfg.AdminDatabaseURL)
	if cfg.AllowOwnerDSN() {
		admin.SkipRoleValidation()
	}
	defer admin.Close()
	registry := ops.NewRegistryStoreWithAdmin(readApp.Pool(), admin)
	handler := ops.NewHandler(read, registry, admin, ops.HandlerConfig{
		StaticDir:        env("OPS_STATIC_DIR", ""),
		StuckJobMinutes:  envInt("OPS_STUCK_JOB_MINUTES", 30),
		ClerkFrontendAPI: cfg.ClerkFrontendAPI(),
		Collaboration: ops.CollaborationMetrics{
			URL: cfg.CollaborationURL, Secret: cfg.CollaborationMetricsSecret, Client: &http.Client{},
		},
	})
	authenticator := ops.Authenticator{
		Operators:    ops.NewOperatorDirectory(read, ops.NewAuthStore(readPool)),
		AuthDisabled: cfg.AuthDisabled,
		DevUserID:    cfg.DevUserID,
	}
	var accessVerifier *ops.AccessVerifier
	if !cfg.AccessDisabled {
		var err error
		accessVerifier, err = ops.NewAccessVerifier(cfg.AccessConfig())
		if err != nil {
			log.Fatalf("Cloudflare Access: %v", err)
		}
	}
	if !cfg.AuthDisabled {
		clerkVerifier, err := ops.NewClerkVerifier(cfg.ClerkSecretKey, cfg.Origin)
		if err != nil {
			log.Fatalf("Clerk: %v", err)
		}
		authenticator.Clerk = clerkVerifier
	}
	handler = authenticator.Middleware(handler)
	if accessVerifier != nil {
		handler = ops.AccessMiddleware(accessVerifier)(handler)
	}
	handler = obs.Middleware(obs.SentryMiddleware(handler))

	server := &http.Server{
		Addr: env("OPS_ADDR", ":8082"), Handler: handler,
		ReadHeaderTimeout: 10 * time.Second, IdleTimeout: 60 * time.Second,
	}
	go func() {
		log.Printf("operator dashboard listening on %s", server.Addr)
		if err := server.ListenAndServe(); err != nil &&
			!errors.Is(err, http.ErrServerClosed) {
			log.Fatalf("serve: %v", err)
		}
	}()
	stop := make(chan os.Signal, 1)
	signal.Notify(stop, os.Interrupt, syscall.SIGTERM)
	<-stop
	cancel()
	shutdownCtx, shutdownCancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer shutdownCancel()
	_ = server.Shutdown(shutdownCtx)
}
