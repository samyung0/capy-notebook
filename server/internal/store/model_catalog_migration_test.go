package store

import (
	"context"
	"fmt"
	"os"
	"strings"
	"testing"

	"github.com/samyung0/capy-notebook/server/migrations"
)

// preReserveSchema restores the interactive reserve 0144 dropped, which the
// earlier capacity migrations write.
const preReserveSchema = `ALTER TABLE model_capacities
	ADD COLUMN interactive_reserve integer NOT NULL DEFAULT 0`

// TestMuseEmberChatDefaultMigrationMovesTheSlot: from 0221 chat runs on Muse
// Ember 1.1 at mid (Epo 2026-12-15), on the paid slug from 0223, and DeepSeek
// Flash stays a chat row.
func TestMuseEmberChatDefaultMigrationMovesTheSlot(t *testing.T) {
	s := openMigrateTestStore(t)
	ctx := context.Background()
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	for name, query := range map[string]string{
		"chat slot default": `SELECT count(*)=1 AND bool_and(provider_slug='openrouter' AND model_slug='meta/muse-ember-1.1'
		  AND enabled AND default_thinking='mid' AND micros_per_input_token=140 AND micros_per_output_token=700 AND micros_per_cached_input_token=14)
		  FROM model_configs WHERE 'chat'=ANY(is_default_for)`,
		"flash still a chat choice": `SELECT count(*)>=1 FROM model_configs
		  WHERE provider_slug='deepseek' AND model_slug='deepseek-flash' AND enabled AND 'chat'=ANY(slots)`,
		// 0223 (Epo 2026-12-16): the free slug is gone, and the catalog carries
		// UAT's Ops-edited values.
		"free slug gone": `SELECT NOT EXISTS (SELECT 1 FROM model_configs WHERE model_slug='meta/muse-ember-1.1:free')`,
		"UAT's values": `SELECT count(*)=3 FROM model_configs WHERE enabled AND (
		  (model_slug='deepseek-flash' AND micros_per_input_token=600 AND micros_per_cached_input_token=12
		    AND micros_per_output_token=2400 AND thinking_levels='{mid,high,max}')
		  OR (model_slug='Qwen/Qwen3-Embedding-4B' AND micros_per_input_token=40 AND micros_per_output_token=40)
		  OR (model_slug='deepseek/deepseek-v4.1-flash-1017' AND context_window_tokens=1048576 AND provider_name='OpenRouter'))`,
	} {
		var ok bool
		if err := tx.QueryRow(ctx, query).Scan(&ok); err != nil || !ok {
			t.Fatalf("%s: ok=%v err=%v", name, ok, err)
		}
	}
}

func TestDirectDeepSeekMigrationMovesGhostTextCaptionsAndIngestToOpenRouter(t *testing.T) {
	s := openMigrateTestStore(t)
	ctx := context.Background()
	for name, query := range map[string]string{
		"ghost text and captions on 1017 at instant": `SELECT count(*)=2 AND bool_and(provider_slug='openrouter'
		  AND model_slug='deepseek/deepseek-v4.1-flash-1017' AND default_thinking='instant')
		  FROM model_configs m, unnest(ARRAY['editor','captioning']) AS slot
		  WHERE m.enabled AND slot=ANY(m.is_default_for)`,
		"ingest on 0731 at UAT's prices": `SELECT count(*)=1 AND bool_and(provider_slug='openrouter'
		  AND model_slug='deepseek/deepseek-v4-flash-0731' AND slots='{ingest}' AND thinking_levels='{instant}'
		  AND micros_per_input_token=42 AND micros_per_cached_input_token=12 AND micros_per_output_token=1056)
		  FROM model_configs WHERE enabled AND 'ingest'=ANY(is_default_for)`,
		// Ops tests commit capacity saves into the shared test database, so only
		// the row is checked here; the bootstrap test checks 0731's 32.
		"0731 has a capacity row": `SELECT count(*)=1 FROM model_capacities
		  WHERE provider='openrouter' AND model='deepseek/deepseek-v4-flash-0731'`,
		"direct DeepSeek defaults nothing": `SELECT NOT EXISTS (SELECT 1 FROM model_configs
		  WHERE enabled AND provider_slug='deepseek' AND is_default_for <> '{}')`,
		"GLM and MiniMax gone": `SELECT NOT EXISTS (SELECT 1 FROM model_configs
		  WHERE model_slug IN ('glm-5.3-flash', 'minimax/minimax-m3.1-flash'))
		  AND NOT EXISTS (SELECT 1 FROM model_capacities
		  WHERE model IN ('glm-5.3-flash', 'minimax/minimax-m3.1-flash'))`,
	} {
		var ok bool
		if err := s.pool.QueryRow(ctx, query).Scan(&ok); err != nil || !ok {
			t.Fatalf("%s: ok=%v err=%v", name, ok, err)
		}
	}
}

func TestModelCapacityBootstrapPreservesOverrides(t *testing.T) {
	s := openMigrateTestStore(t)
	ctx := context.Background()
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	if _, err := tx.Exec(ctx, `DELETE FROM model_capacities;
	  INSERT INTO model_capacities VALUES ('deepseek', 'deepseek-flash', 91)`); err != nil {
		t.Fatal(err)
	}
	body, err := os.ReadFile("../../../deploy/model-capacities.sql")
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 2; i++ {
		if _, err := tx.Exec(ctx, string(body)); err != nil {
			t.Fatal(err)
		}
	}
	var count int
	if err := tx.QueryRow(ctx, `SELECT count(*) FROM model_capacities`).Scan(&count); err != nil || count != 7 {
		t.Fatalf("bootstrap rows=%d err=%v", count, err)
	}
	for _, want := range []struct {
		provider, model string
		total           int
	}{
		{"deepseek", "deepseek-flash", 91},
		{"deepinfra", "Qwen/Qwen3-Embedding-4B", 200},
		{"alibaba", "qwen3-rerank", 64},
		{"openrouter", "deepseek/deepseek-v4-flash-0731", 32},
		{"openrouter", "deepseek/deepseek-v4.1-flash-1017", 84},
		{"openrouter", "deepseek/deepseek-v4.1-flash-1214", 84},
		{"openrouter", "meta/muse-ember-1.1", 64},
	} {
		var total int
		err := tx.QueryRow(ctx, `SELECT concurrency_total
		  FROM model_capacities WHERE provider=$1 AND model=$2`, want.provider, want.model).Scan(&total)
		if err != nil || total != want.total {
			t.Fatalf("%s/%s: %d err=%v", want.provider, want.model, total, err)
		}
	}
}

func TestZaiCapacityMigrationCopiesTheRelaceRowUnderZAIsCap(t *testing.T) {
	s := openMigrateTestStore(t)
	ctx := context.Background()
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	if _, err := tx.Exec(ctx, preReserveSchema+`; DELETE FROM model_capacities;
	  INSERT INTO model_capacities VALUES
	    ('relace', 'glm-5.3-flash', 100, 80), ('tencent', 'glm-5.3-flash', 30, 24)`); err != nil {
		t.Fatal(err)
	}
	body, err := migrations.FS.ReadFile("0097_zai_glm_capacity.sql")
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 2; i++ {
		if _, err := tx.Exec(ctx, string(body)); err != nil {
			t.Fatalf("migration application %d: %v", i+1, err)
		}
	}
	rows, err := tx.Query(ctx, `SELECT provider, concurrency_total, interactive_reserve
	  FROM model_capacities WHERE model = 'glm-5.3-flash' ORDER BY provider`)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var got []string
	for rows.Next() {
		var provider string
		var total, reserve int
		if err := rows.Scan(&provider, &total, &reserve); err != nil {
			t.Fatal(err)
		}
		got = append(got, fmt.Sprintf("%s %d/%d", provider, total, reserve))
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	// The relace row stays for the previous release's containers mid-deploy.
	if joined := strings.Join(got, ", "); joined != "relace 100/80, tencent 30/24, zai 48/40" {
		t.Fatalf("GLM capacities: %s", joined)
	}
}

// The rerank slot is Alibaba's (0134): DeepInfra may no longer hold a reranker
// row, and the slot's only default is qwen3-rerank with its capacity.
func TestRerankSlotIsAlibabaQwen3Rerank(t *testing.T) {
	s := openMigrateTestStore(t)
	ctx := context.Background()
	_, err := s.pool.Exec(ctx, `
		INSERT INTO model_configs (version, provider_name, model_name, provider_slug, model_slug,
		  context_window_tokens, slots, capabilities,
		  micros_per_input_token, micros_per_output_token, micros_per_cached_input_token)
		VALUES (2, 'Qwen', 'Reranker 4B', 'deepinfra', 'Qwen/Qwen3-Reranker-4B',
		  0, ARRAY['rerank'], ARRAY['rerank'], 63, 63, 63)`)
	if err == nil || !strings.Contains(err.Error(), "model_configs_deepinfra_check") {
		t.Fatalf("expected the deepinfra check, got %v", err)
	}
	var ok bool
	if err := s.pool.QueryRow(ctx, `SELECT count(*)=1 AND bool_and(provider_slug='alibaba'
	  AND model_slug='qwen3-rerank' AND enabled) FROM model_configs WHERE 'rerank'=ANY(is_default_for)`).Scan(&ok); err != nil || !ok {
		t.Fatalf("rerank default: ok=%v err=%v", ok, err)
	}
	if err := s.pool.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM model_capacities
	  WHERE provider='alibaba' AND model='qwen3-rerank')`).Scan(&ok); err != nil || !ok {
		t.Fatalf("rerank capacity: ok=%v err=%v", ok, err)
	}
}
