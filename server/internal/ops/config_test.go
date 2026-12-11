package ops

import (
	"encoding/base64"
	"strings"
	"testing"
)

func validOpsConfig(env string) Config {
	return Config{
		AppEnv:                     env,
		ClerkSecretKey:             "clerk",
		Origin:                     "https://ops.example.test",
		CloudflareAccessIssuer:     "https://team.cloudflareaccess.com",
		CloudflareAccessAUD:        "audience",
		CloudflareAccessJWKS:       "https://team.cloudflareaccess.com/cdn-cgi/access/certs",
		DatabaseURL:                "postgres://capy_ops@db/capy",
		AdminDatabaseURL:           "postgres://capy_ops_admin@db/capy",
		CollaborationURL:           "http://collaboration:1234",
		CollaborationMetricsSecret: "metrics-secret",
	}
}

// todo-collab-memory.md step 6: the Health page's memory card reads the
// collaboration server, so Ops starts only knowing where it is.
func TestConfigRequiresTheCollaborationServer(t *testing.T) {
	t.Parallel()
	for _, change := range []func(*Config){
		func(c *Config) { c.CollaborationURL = "" },
		func(c *Config) { c.CollaborationURL = "collaboration:1234" },
		func(c *Config) { c.CollaborationMetricsSecret = " " },
	} {
		config := validOpsConfig("production")
		change(&config)
		if config.Validate() == nil {
			t.Errorf("accepted %q with secret %q", config.CollaborationURL, config.CollaborationMetricsSecret)
		}
	}
}

// Security regression (human authorization 2026-10-21): with Clerk on outside
// development Ops refuses to start without its own origin, which its session
// tokens' azp must match, or with one spelled so no browser azp can equal it
// (http, capitals, a default port, userinfo); development may run without (no
// azp check).
func TestConfigRequiresTheOpsOriginWithClerk(t *testing.T) {
	t.Parallel()
	for _, test := range []struct {
		env, origin string
		ok          bool
	}{
		{"production", "https://ops.example.test", true},
		{"production", "https://ops.example.test:8443", true},
		{"production", "", false},
		{"production", "https://ops.example.test/", false},
		{"production", "ops.example.test", false},
		{"production", "http://ops.example.test", false},
		{"production", "https://Ops.example.test", false},
		{"production", "HTTPS://ops.example.test", false},
		{"production", "https://ops.example.test:443", false},
		{"production", "https://operator@ops.example.test", false},
		{"development", "", true},
		{"development", "http://localhost:8082", true},
		{"development", "http://localhost:80", false},
	} {
		config := validOpsConfig(test.env)
		config.Origin = test.origin
		if err := config.Validate(); (err == nil) != test.ok {
			t.Errorf("%s with OPS_ORIGIN %q: err = %v, want ok=%v", test.env, test.origin, err, test.ok)
		}
	}
}

func TestConfigStaysFailClosedWithoutUnsafeDevelopment(t *testing.T) {
	t.Parallel()
	closed := validOpsConfig("production")
	if err := closed.Validate(); err != nil {
		t.Fatalf("closed production configuration rejected: %v", err)
	}
	if closed.AllowOwnerDSN() {
		t.Fatal("production allowed an owner DSN")
	}

	development := validOpsConfig("development")
	if err := development.Validate(); err != nil {
		t.Fatalf("closed development configuration rejected: %v", err)
	}
	if development.AllowOwnerDSN() {
		t.Fatal("development allowed an owner DSN without OPS_UNSAFE_DEVELOPMENT")
	}

	cases := []Config{
		{},
		{CloudflareAccessIssuer: closed.CloudflareAccessIssuer},
		{
			CloudflareAccessIssuer: closed.CloudflareAccessIssuer,
			CloudflareAccessAUD:    closed.CloudflareAccessAUD,
		},
		{
			AppEnv:                 "production",
			ClerkSecretKey:         closed.ClerkSecretKey,
			CloudflareAccessIssuer: "https://team.cloudflareaccess.com/with/path",
			CloudflareAccessAUD:    closed.CloudflareAccessAUD,
			DatabaseURL:            closed.DatabaseURL,
			AdminDatabaseURL:       closed.AdminDatabaseURL,
		},
		{
			AppEnv:           "development",
			AccessDisabled:   true,
			ClerkSecretKey:   closed.ClerkSecretKey,
			DatabaseURL:      closed.DatabaseURL,
			AdminDatabaseURL: closed.AdminDatabaseURL,
		},
		{
			AppEnv:                 "development",
			AuthDisabled:           true,
			DevUserID:              "u_1",
			CloudflareAccessIssuer: closed.CloudflareAccessIssuer,
			CloudflareAccessAUD:    closed.CloudflareAccessAUD,
			DatabaseURL:            closed.DatabaseURL,
			AdminDatabaseURL:       closed.AdminDatabaseURL,
		},
		{
			AppEnv:                 "production",
			UnsafeDevelopment:      true,
			ClerkSecretKey:         closed.ClerkSecretKey,
			CloudflareAccessIssuer: closed.CloudflareAccessIssuer,
			CloudflareAccessAUD:    closed.CloudflareAccessAUD,
			DatabaseURL:            closed.DatabaseURL,
			AdminDatabaseURL:       closed.AdminDatabaseURL,
		},
		{
			AppEnv:            "production",
			AccessDisabled:    true,
			UnsafeDevelopment: true,
			ClerkSecretKey:    closed.ClerkSecretKey,
			DatabaseURL:       closed.DatabaseURL,
			AdminDatabaseURL:  closed.AdminDatabaseURL,
		},
		{
			AppEnv:            "development",
			UnsafeDevelopment: true,
			AccessDisabled:    true,
			DatabaseURL:       closed.DatabaseURL,
			AdminDatabaseURL:  closed.AdminDatabaseURL,
		},
		{
			AppEnv:                 "development",
			UnsafeDevelopment:      true,
			AuthDisabled:           true,
			CloudflareAccessIssuer: closed.CloudflareAccessIssuer,
			CloudflareAccessAUD:    closed.CloudflareAccessAUD,
			DatabaseURL:            closed.DatabaseURL,
			AdminDatabaseURL:       closed.AdminDatabaseURL,
		},
		{
			AppEnv:                 "development",
			UnsafeDevelopment:      true,
			ClerkSecretKey:         closed.ClerkSecretKey,
			CloudflareAccessIssuer: closed.CloudflareAccessIssuer,
			CloudflareAccessAUD:    closed.CloudflareAccessAUD,
			AdminDatabaseURL:       closed.AdminDatabaseURL,
		},
		{
			AppEnv:                 "development",
			UnsafeDevelopment:      true,
			ClerkSecretKey:         closed.ClerkSecretKey,
			CloudflareAccessIssuer: closed.CloudflareAccessIssuer,
			CloudflareAccessAUD:    closed.CloudflareAccessAUD,
			DatabaseURL:            closed.DatabaseURL,
		},
	}
	for _, config := range cases {
		if err := config.Validate(); err == nil {
			t.Fatalf("accepted %#v", config)
		}
	}
}

func TestConfigAllowsBypassAndOwnerDSNOnlyWithDevelopmentUnsafeOptIn(t *testing.T) {
	t.Parallel()
	owner := validOpsConfig("development")
	owner.UnsafeDevelopment = true
	if err := owner.Validate(); err != nil {
		t.Fatalf("owner-DSN mode rejected: %v", err)
	}
	if !owner.AllowOwnerDSN() {
		t.Fatal("development + OPS_UNSAFE_DEVELOPMENT did not allow owner DSNs")
	}

	accessBypass := owner
	accessBypass.AccessDisabled = true
	accessBypass.CloudflareAccessIssuer = ""
	accessBypass.CloudflareAccessAUD = ""
	accessBypass.CloudflareAccessJWKS = ""
	if err := accessBypass.Validate(); err != nil {
		t.Fatalf("Access bypass rejected: %v", err)
	}

	authBypass := owner
	authBypass.AuthDisabled = true
	authBypass.ClerkSecretKey = ""
	authBypass.DevUserID = "u_1"
	if err := authBypass.Validate(); err != nil {
		t.Fatalf("Clerk bypass rejected: %v", err)
	}

	both := owner
	both.AccessDisabled = true
	both.AuthDisabled = true
	both.ClerkSecretKey = ""
	both.CloudflareAccessIssuer = ""
	both.CloudflareAccessAUD = ""
	both.DevUserID = "local-operator"
	if err := both.Validate(); err != nil {
		t.Fatalf("combined bypass rejected: %v", err)
	}

	defaultsJWKS := validOpsConfig("production")
	defaultsJWKS.CloudflareAccessJWKS = ""
	if err := defaultsJWKS.Validate(); err != nil {
		t.Fatalf("issuer-derived JWKS rejected: %v", err)
	}
	if got := defaultsJWKS.resolvedJWKS(); got !=
		"https://team.cloudflareaccess.com/cdn-cgi/access/certs" {
		t.Fatalf("resolved JWKS = %q", got)
	}
}

func TestConfigRequiresAdminDatabaseURL(t *testing.T) {
	t.Parallel()
	config := validOpsConfig("production")
	config.AdminDatabaseURL = ""
	if err := config.Validate(); err == nil {
		t.Fatal("accepted missing OPS_ADMIN_DATABASE_URL")
	}
}

func TestConfigRejectsAmbiguousIngestDatabaseLabels(t *testing.T) {
	t.Parallel()
	unknown := validOpsConfig("production")
	unknown.IngestPrimaryEnv = "preview"
	if err := unknown.Validate(); err == nil {
		t.Fatal("accepted an unknown primary ingest environment")
	}

	duplicate := validOpsConfig("production")
	duplicate.IngestPrimaryEnv = "uat"
	duplicate.IngestUATDatabaseURL = "postgres://capy_ops@uat-db/capy"
	if err := duplicate.Validate(); err == nil {
		t.Fatal("accepted a duplicate UAT ingest database")
	}
}

func TestConfigFromEnvReadsDocumentedNames(t *testing.T) {
	t.Setenv("APP_ENV", "development")
	t.Setenv("OPS_UNSAFE_DEVELOPMENT", "true")
	t.Setenv("OPS_ACCESS_DISABLED", "true")
	t.Setenv("OPS_AUTH_DISABLED", "true")
	t.Setenv("OPS_DEV_USER_ID", "dev-operator")
	t.Setenv("CLERK_SECRET_KEY", "")
	t.Setenv("OPS_CF_ACCESS_ISSUER", "")
	t.Setenv("OPS_CF_ACCESS_AUDIENCE", "")
	t.Setenv("OPS_CF_ACCESS_JWKS_URL", "")
	t.Setenv("OPS_DATABASE_URL", "postgres://capy@db/capy")
	t.Setenv("OPS_ADMIN_DATABASE_URL", "postgres://capy_admin@db/capy")
	t.Setenv("OPS_INGEST_PRIMARY_ENVIRONMENT", "production")
	t.Setenv("OPS_INGEST_UAT_DATABASE_URL", "postgres://capy@uat-db/capy")
	t.Setenv("OPS_INGEST_LOCAL_DATABASE_URL", "postgres://capy@local-db/capy")
	t.Setenv("OPS_COLLABORATION_URL", "http://collaboration:1234")
	t.Setenv("OPS_COLLABORATION_METRICS_SECRET", "metrics-secret")

	config := ConfigFromEnv()
	if err := config.Validate(); err != nil {
		t.Fatalf("documented env rejected: %v", err)
	}
	if config.AdminDatabaseURL != "postgres://capy_admin@db/capy" {
		t.Fatalf("AdminDatabaseURL = %q", config.AdminDatabaseURL)
	}
	if config.IngestPrimaryEnv != "production" ||
		config.IngestUATDatabaseURL != "postgres://capy@uat-db/capy" ||
		config.IngestLocalDatabaseURL != "postgres://capy@local-db/capy" {
		t.Fatalf("ingest database config = %+v", config)
	}
	if config.CollaborationURL != "http://collaboration:1234" || config.CollaborationMetricsSecret != "metrics-secret" {
		t.Fatalf("collaboration config = %q", config.CollaborationURL)
	}
	if config.DevUserID != "dev-operator" || !config.AllowOwnerDSN() {
		t.Fatalf("config = %+v", config)
	}
}

func TestClerkFrontendAPIFollowsThePublishableKey(t *testing.T) {
	// pk_live_ carries base64 of "<host>$".
	live := Config{ClerkPublishableKey: "pk_live_" + base64.RawStdEncoding.EncodeToString([]byte("clerk.uat.example.com$"))}
	if got := live.ClerkFrontendAPI(); got != "https://clerk.uat.example.com" {
		t.Fatalf("live key: got %q", got)
	}
	padded := Config{ClerkPublishableKey: "pk_test_" + base64.StdEncoding.EncodeToString([]byte("clerk.example.com$"))}
	if got := padded.ClerkFrontendAPI(); got != "https://clerk.example.com" {
		t.Fatalf("padded test key: got %q", got)
	}
	// An unusable key must not widen the policy.
	for _, key := range []string{"", "not-a-key", "pk_live_%%%"} {
		if got := (Config{ClerkPublishableKey: key}).ClerkFrontendAPI(); got != "" {
			t.Fatalf("key %q should yield no origin, got %q", key, got)
		}
	}
}

func TestContentSecurityPolicyNamesClerkOnlyWhenKnown(t *testing.T) {
	with := contentSecurityPolicy("https://clerk.uat.example.com")
	if !strings.Contains(with, "script-src 'self' https://clerk.uat.example.com") ||
		!strings.Contains(with, "connect-src 'self' https://clerk.uat.example.com") {
		t.Fatalf("clerk origin missing: %s", with)
	}
	// img.clerk.com is always present, so check the frontend origin specifically.
	without := contentSecurityPolicy("")
	if strings.Contains(without, "clerk.uat.example.com") {
		t.Fatalf("unknown origin must not appear: %s", without)
	}
	if !strings.Contains(without, "script-src 'self';") {
		t.Fatalf("policy should stay at self: %s", without)
	}
}
