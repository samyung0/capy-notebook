package models

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/samyung0/capy-notebook/server/internal/testdb"
)

const testLLMParams = `{"temperature":0.3}`

var (
	flashRef = Ref{ProviderSlug: "deepseek", ModelSlug: "deepseek-flash"}
	// The chat slot default since 0221_chat_muse_ember.sql.
	emberRef = Ref{ProviderSlug: "openrouter", ModelSlug: "meta/muse-ember-1.1:free"}
	embedRef = Ref{ProviderSlug: "deepinfra", ModelSlug: "Qwen/Qwen3-Embedding-4B"}
)

func openRegistry(t *testing.T) (*pgxpool.Pool, *Registry) {
	t.Helper()
	dsn := testdb.URL(t)
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	reg, err := New(ctx, pool)
	if err != nil {
		t.Fatal(err)
	}
	return pool, reg
}

func insertLLM(t *testing.T, pool *pgxpool.Pool, version int, slug string, slots, defaults string) Ref {
	t.Helper()
	_, err := pool.Exec(context.Background(), `
		INSERT INTO model_configs (
			version, provider_name, model_name, provider_slug, model_slug,
			context_window_tokens,
			thinking_levels, default_thinking, params, slots,
			micros_per_input_token, micros_per_output_token, micros_per_cached_input_token,
			enabled, is_default_for
		) VALUES (
			$1, 'Test', 'Model', 'deepseek', $2,
			100000,
			ARRAY['low','mid','high','max']::text[], 'high',
			$3::jsonb, $4::text[], 250, 1000, 250, true, $5::text[]
		)`, version, slug, testLLMParams, slots, defaults)
	if err != nil {
		t.Fatal(err)
	}
	return Ref{ProviderSlug: "deepseek", ModelSlug: slug}
}

func TestGetLoadsPinnedVersionOnMissAndNeverFallsBack(t *testing.T) {
	pool, reg := openRegistry(t)
	ctx := context.Background()
	slug := fmt.Sprintf("miss-%d", time.Now().UnixNano())
	ref := insertLLM(t, pool, 7, slug, "{chat}", "{}")
	t.Cleanup(func() {
		_, _ = pool.Exec(context.Background(), `DELETE FROM model_configs WHERE provider_slug=$1 AND model_slug=$2`, ref.ProviderSlug, ref.ModelSlug)
	})

	got, err := reg.Get(ctx, ref, 7)
	if err != nil {
		t.Fatalf("load-on-miss: %v", err)
	}
	if got.ModelSlug != slug || got.Version != 7 {
		t.Fatalf("loaded %#v", got)
	}

	_, err = reg.Get(ctx, flashRef, 9999)
	if !errors.Is(err, ErrNotFound) {
		t.Fatalf("missing pin must be an error, not a default, got %v", err)
	}
	def, err := reg.Default(ctx, SlotChat)
	if err != nil {
		t.Fatal(err)
	}
	if def.Version == 9999 || def.Ref() != emberRef || def.DefaultThinking != ThinkingMid {
		t.Fatalf("default mutated by a miss: %#v", def)
	}
}

func TestOldVersionStaysResolvableAfterNewerDefault(t *testing.T) {
	pool, reg := openRegistry(t)
	ctx := context.Background()
	var nextVersion int
	if err := pool.QueryRow(ctx, `SELECT max(version)+1 FROM model_configs
		WHERE provider_slug=$1 AND model_slug=$2`, flashRef.ProviderSlug, flashRef.ModelSlug).Scan(&nextVersion); err != nil {
		t.Fatal(err)
	}
	flash, err := reg.Get(ctx, flashRef, 1)
	if err != nil {
		t.Fatal(err)
	}
	// A newer Flash version takes the chat slot default over from its holder.
	var holder Ref
	var holderVersion int
	if err := pool.QueryRow(ctx, `
		UPDATE model_configs
		   SET is_default_for = array_remove(is_default_for, 'chat')
		 WHERE 'chat' = ANY(is_default_for)
		 RETURNING provider_slug, model_slug, version`).Scan(&holder.ProviderSlug, &holder.ModelSlug, &holderVersion); err != nil {
		t.Fatal(err)
	}
	_, err = pool.Exec(ctx, `
		INSERT INTO model_configs (
			version, provider_name, model_name, provider_slug, model_slug,
			context_window_tokens,
			thinking_levels, default_thinking, params, slots,
			micros_per_input_token, micros_per_output_token, micros_per_cached_input_token,
			enabled, is_default_for
		) VALUES ($2, 'DeepSeek', 'New Flash version', 'deepseek', 'deepseek-flash',
			1000000,
			ARRAY['low','mid','high','max']::text[], 'high',
			$1::jsonb, ARRAY['chat','editor','ingest'], 250, 1000, 250, true, ARRAY['chat'])`, testLLMParams, nextVersion)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_, _ = pool.Exec(context.Background(), `DELETE FROM model_configs WHERE provider_slug=$1 AND model_slug=$2 AND version=$3`, flashRef.ProviderSlug, flashRef.ModelSlug, nextVersion)
		_, _ = pool.Exec(context.Background(), `
			UPDATE model_configs
			   SET is_default_for = array_append(is_default_for, 'chat')
			 WHERE provider_slug=$1 AND model_slug=$2 AND version=$3`, holder.ProviderSlug, holder.ModelSlug, holderVersion)
	})
	old, err := reg.Get(ctx, flashRef, 1)
	if err != nil {
		t.Fatal(err)
	}
	if old.ModelSlug != flash.ModelSlug {
		t.Fatalf("v1 changed after a newer version landed: %q vs %q", old.ModelSlug, flash.ModelSlug)
	}
}

// TestChatDefaultRunsAtMidWithoutInstant: chat runs on the slot default at its
// default thinking (no per-user choice since 0222), and Muse Ember offers no
// instant because its thinking cannot be turned off (0221).
func TestChatDefaultRunsAtMidWithoutInstant(t *testing.T) {
	_, reg := openRegistry(t)
	cfg, err := reg.Default(context.Background(), SlotChat)
	if err != nil {
		t.Fatal(err)
	}
	if got, err := cfg.ResolveThinking(""); err != nil || cfg.Ref() != emberRef || got != ThinkingMid {
		t.Fatalf("chat default = %s at %q, error = %v", cfg.Ref(), got, err)
	}
	if _, err := cfg.ResolveThinking(ThinkingInstant); err == nil {
		t.Fatal("chat accepted instant")
	}
}

// TestExtractionDefaultsToTheOpenRouterVisionPin: Make a quiz runs on its own
// slot, pinned to OpenRouter's DeepSeek V4.1 Flash with vision and mid thinking,
// never direct DeepSeek (Epo 2026-11-03, migration 0141): 1214 since migration
// 0220 (Epo 2026-12-15).
func TestExtractionDefaultsToTheOpenRouterVisionPin(t *testing.T) {
	_, reg := openRegistry(t)
	cfg, err := reg.Default(context.Background(), SlotExtraction)
	if err != nil {
		t.Fatal(err)
	}
	if cfg.ProviderSlug != "openrouter" || cfg.ModelSlug != "deepseek/deepseek-v4.1-flash-1214" ||
		!slices.Contains(cfg.Capabilities, CapabilityVision) || !slices.Contains(cfg.ThinkingLevels, ThinkingMid) {
		t.Fatalf("extraction default = %+v", cfg)
	}
}

func TestEmbeddingDimRequiresADeclaredWidth(t *testing.T) {
	_, reg := openRegistry(t)
	ctx := context.Background()
	embed, err := reg.Default(ctx, SlotRetrieval)
	if err != nil {
		t.Fatal(err)
	}
	dim, err := embed.EmbeddingDim()
	if err != nil {
		t.Fatalf("seeded embedding default declares no dimensions: %v", err)
	}
	if dim != 2560 {
		t.Fatalf("dim %d has no vector table", dim)
	}

	chat, err := reg.Default(ctx, SlotChat)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := chat.EmbeddingDim(); !errors.Is(err, ErrNotFound) {
		t.Fatalf("a non-embedding config must not report a width, got %v", err)
	}
}

func TestEmbeddingRowsAreFrozen(t *testing.T) {
	pool, _ := openRegistry(t)
	ctx := context.Background()

	_, err := pool.Exec(ctx, `
		UPDATE model_configs SET enabled=false
		 WHERE provider_slug=$1 AND model_slug=$2 AND version=1`, embedRef.ProviderSlug, embedRef.ModelSlug)
	if err == nil {
		t.Fatal("disabled the seeded embedding row")
	}

	_, err = pool.Exec(ctx, `
		UPDATE model_configs SET slots=ARRAY['chat']
		 WHERE provider_slug=$1 AND model_slug=$2 AND version=1`, embedRef.ProviderSlug, embedRef.ModelSlug)
	if err == nil {
		t.Fatal("stripped embedding from the seeded row")
	}

	_, err = pool.Exec(ctx, `
		UPDATE model_configs SET model_slug='other-embed'
		 WHERE provider_slug=$1 AND model_slug=$2 AND version=1`, embedRef.ProviderSlug, embedRef.ModelSlug)
	if err == nil {
		t.Fatal("rewrote model_slug on the seeded embedding row")
	}

	_, err = pool.Exec(ctx, `
		UPDATE model_configs SET params='{"dimensions": 2560, "x": 1}'::jsonb
		 WHERE provider_slug=$1 AND model_slug=$2 AND version=1`, embedRef.ProviderSlug, embedRef.ModelSlug)
	if err == nil {
		t.Fatal("rewrote params on the seeded embedding row")
	}

	_, err = pool.Exec(ctx, `
		DELETE FROM model_configs WHERE provider_slug=$1 AND model_slug=$2 AND version=1`, embedRef.ProviderSlug, embedRef.ModelSlug)
	if err == nil {
		t.Fatal("deleted the seeded embedding row")
	}

	_, err = pool.Exec(ctx, `
		INSERT INTO model_configs (
			version, provider_name, model_name, provider_slug, model_slug,
			context_window_tokens,
			thinking_levels, default_thinking, params, slots,
			micros_per_input_token, micros_per_output_token, micros_per_cached_input_token,
			enabled, is_default_for
		) VALUES (
			1, 'Ghost', 'Ghost', 'embedtest', 'ghost',
			0, ARRAY[]::text[], '',
			'{"dimensions": 2560, "vector_table": "rag_chunk_vectors_2560"}'::jsonb,
			ARRAY['retrieval'], 50, 50, 0, false,
			ARRAY[]::text[])`)
	if err == nil {
		t.Fatal("inserted a disabled embedding row")
	}

	slug := fmt.Sprintf("chat-disable-%d", time.Now().UnixNano())
	ref := insertLLM(t, pool, 1, slug, "{chat}", "{}")
	t.Cleanup(func() {
		_, _ = pool.Exec(context.Background(), `DELETE FROM model_configs WHERE provider_slug=$1 AND model_slug=$2`, ref.ProviderSlug, ref.ModelSlug)
	})
	_, err = pool.Exec(ctx, `
		UPDATE model_configs
		   SET slots=ARRAY['chat','retrieval'],
		       params='{"dimensions": 2560}'::jsonb
		 WHERE provider_slug=$1 AND model_slug=$2`, ref.ProviderSlug, ref.ModelSlug)
	if err == nil {
		t.Fatal("added embedding to an existing chat row")
	}
	_, err = pool.Exec(ctx, `
		UPDATE model_configs SET model_slug='chat-disable-2'
		 WHERE provider_slug=$1 AND model_slug=$2`, ref.ProviderSlug, ref.ModelSlug)
	if err == nil {
		t.Fatal("changed the natural identity of a chat row")
	}
	_, err = pool.Exec(ctx, `UPDATE model_configs SET enabled=false WHERE provider_slug=$1 AND model_slug=$2`, ref.ProviderSlug, ref.ModelSlug)
	if err != nil {
		t.Fatalf("chat rows must still disable: %v", err)
	}

	tx, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(ctx)
	embedSlug := fmt.Sprintf("lock-embed-%d", time.Now().UnixNano())
	_, err = tx.Exec(ctx, `
		INSERT INTO model_configs (
			version, provider_name, model_name, provider_slug, model_slug,
			context_window_tokens,
			thinking_levels, default_thinking, params, slots,
			micros_per_input_token, micros_per_output_token, micros_per_cached_input_token,
			enabled, is_default_for
		) VALUES (1, 'Lock', 'Embed', 'embedtest', $1,
			0, ARRAY[]::text[], '',
			'{"dimensions": 2560, "vector_table": "rag_chunk_vectors_other_1"}'::jsonb,
			ARRAY['retrieval'], 50, 50, 0, true,
			ARRAY[]::text[])`, embedSlug)
	if err != nil {
		t.Fatalf("a new same-width embedding row must insert: %v", err)
	}
	if _, err = tx.Exec(ctx, `SAVEPOINT after_insert`); err != nil {
		t.Fatal(err)
	}
	_, err = tx.Exec(ctx, `
		UPDATE model_configs SET model_slug='nope' WHERE provider_slug='embedtest' AND model_slug=$1`, embedSlug)
	if err == nil {
		t.Fatal("rewrote model_slug on a new embedding row")
	}
	if _, err = tx.Exec(ctx, `ROLLBACK TO SAVEPOINT after_insert`); err != nil {
		t.Fatal(err)
	}
	_, err = tx.Exec(ctx, `
		UPDATE model_configs SET model_name='Lock Embed Moved' WHERE provider_slug='embedtest' AND model_slug=$1`, embedSlug)
	if err != nil {
		t.Fatalf("model_name must stay writable on embedding rows: %v", err)
	}
	_, err = tx.Exec(ctx, `
		UPDATE model_configs SET is_default_for=ARRAY['retrieval'] WHERE provider_slug='embedtest' AND model_slug=$1`, embedSlug)
	if err == nil {
		t.Fatal("two embedding defaults")
	}
}

func TestOneDefaultPerSlot(t *testing.T) {
	pool, _ := openRegistry(t)
	slug := fmt.Sprintf("dup-default-%d", time.Now().UnixNano())
	_, err := pool.Exec(context.Background(), `
		INSERT INTO model_configs (
			version, provider_name, model_name, provider_slug, model_slug,
			context_window_tokens,
			thinking_levels, default_thinking, params, slots,
			micros_per_input_token, micros_per_output_token, micros_per_cached_input_token,
			enabled, is_default_for
		) VALUES (1, 'Dup', 'Dup', 'deepseek', $1,
			100000,
			ARRAY['high']::text[], 'high',
			$2::jsonb, ARRAY['chat'], 250, 1000, 250, true, ARRAY['chat'])`, slug, testLLMParams)
	if err == nil {
		t.Fatal("two chat defaults")
	}
}

func TestResolveThinking(t *testing.T) {
	cfg := Config{ThinkingLevels: []string{"instant", "low", "high", "max"}, DefaultThinking: "instant"}
	if got, err := cfg.ResolveThinking(""); err != nil || got != ThinkingInstant {
		t.Fatalf("empty stored: %s", got)
	}
	if got, err := cfg.ResolveThinking("high"); err != nil || got != ThinkingHigh {
		t.Fatalf("user override: %s", got)
	}
	if got, err := cfg.ResolveThinking("medium"); err == nil || got != "" {
		t.Fatalf("invalid thinking accepted: %q, %v", got, err)
	}
	locked := Config{ThinkingLevels: []string{"low", "high"}, DefaultThinking: "high"}
	if got, err := locked.ResolveThinking(ThinkingInstant); err == nil || got != "" {
		t.Fatalf("unsupported instant accepted: %q, %v", got, err)
	}
	empty := Config{}
	if got, err := empty.ResolveThinking(""); err == nil || got != "" {
		t.Fatalf("invalid catalog default accepted: %q, %v", got, err)
	}
}

func TestValidateThinking(t *testing.T) {
	if err := ValidateThinking([]string{SlotChat, SlotEditor}, []string{"low", "high"}, "high"); err != nil {
		t.Fatal(err)
	}
	if err := ValidateThinking([]string{SlotRetrieval}, nil, ""); err != nil {
		t.Fatal(err)
	}
	if err := ValidateThinking([]string{SlotChat}, nil, ""); err == nil {
		t.Fatal("llm row without thinking")
	}
	if err := ValidateThinking([]string{SlotChat}, []string{"instant", "high"}, "mid"); err == nil {
		t.Fatal("default not in levels")
	}
	if err := ValidateThinking([]string{SlotCaptioning}, []string{"instant"}, "instant"); err == nil {
		t.Fatal("vision row with thinking")
	}
	if err := ValidateThinking([]string{SlotChat}, []string{"instant", "high"}, "high"); err == nil {
		t.Fatal("chat row offers instant")
	}
}

func TestCatalogRefusesBrokenThinking(t *testing.T) {
	pool, _ := openRegistry(t)
	ctx := context.Background()
	slug := fmt.Sprintf("bad-think-%d", time.Now().UnixNano())
	_, err := pool.Exec(ctx, `
		INSERT INTO model_configs (
			version, provider_name, model_name, provider_slug, model_slug,
			context_window_tokens,
			thinking_levels, default_thinking, params, slots,
			micros_per_input_token, micros_per_output_token, micros_per_cached_input_token,
			enabled, is_default_for
		) VALUES (1, 'Bad', 'Bad', 'deepseek', $1,
			100000, ARRAY[]::text[], '',
			'{}'::jsonb, ARRAY['chat'], 250, 1000, 250, true, ARRAY[]::text[])`, slug)
	if err == nil {
		t.Fatal("chat row without thinking")
	}
	_, err = pool.Exec(ctx, `
		INSERT INTO model_configs (
			version, provider_name, model_name, provider_slug, model_slug,
			context_window_tokens,
			thinking_levels, default_thinking, params, slots,
			micros_per_input_token, micros_per_output_token, micros_per_cached_input_token,
			enabled, is_default_for
		) VALUES (1, 'Bad', 'Default', 'deepseek', $1,
			100000, ARRAY['instant','low']::text[], 'high',
			'{}'::jsonb, ARRAY['chat'], 250, 1000, 250, true, ARRAY[]::text[])`, slug+"-default")
	if err == nil {
		t.Fatal("default thinking not in levels")
	}
	_, err = pool.Exec(ctx, `
		INSERT INTO model_configs (
			version, provider_name, model_name, provider_slug, model_slug,
			context_window_tokens,
			thinking_levels, default_thinking, params, slots,
			micros_per_input_token, micros_per_output_token, micros_per_cached_input_token,
			enabled, is_default_for
		) VALUES (1, 'Bad', 'Chat', 'deepseek', $1,
			100000, ARRAY['instant','high']::text[], 'high',
			'{}'::jsonb, ARRAY['chat'], 250, 1000, 250, true, ARRAY[]::text[])`, slug+"-chat")
	if err == nil {
		t.Fatal("chat row with instant")
	}
	_, err = pool.Exec(ctx, `
		INSERT INTO model_configs (
			version, provider_name, model_name, provider_slug, model_slug,
			thinking_levels, default_thinking, params, slots,
			micros_per_input_token, micros_per_output_token, micros_per_cached_input_token,
			enabled, is_default_for
		) VALUES (1, 'Bad', 'Window', 'deepseek', $1,
			ARRAY['instant']::text[], 'instant',
			'{}'::jsonb, ARRAY['chat'], 250, 1000, 250, true, ARRAY[]::text[])`, slug+"-window")
	if err == nil {
		t.Fatal("llm row without explicit context window")
	}
}

func TestSeedOmitsAnthropicModels(t *testing.T) {
	pool, _ := openRegistry(t)
	var count int
	if err := pool.QueryRow(context.Background(), `
		SELECT count(*) FROM model_configs WHERE provider_slug='anthropic'`).Scan(&count); err != nil {
		t.Fatal(err)
	}
	if count != 0 {
		t.Fatalf("seeded anthropic models = %d, want none", count)
	}
}
